import axios from 'axios';
import crypto from 'crypto';
import sharp from 'sharp';

const META_API_URL = 'https://graph.facebook.com/v20.0';
// Límite real de WhatsApp Cloud API para imágenes: una foto de celular
// moderna (8-12MB) se rechaza al enviarla si no se recomprime.
const WHATSAPP_MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const SEND_MAX_RETRIES = 3;
// Solo reintentamos casos donde es seguro asumir que el mensaje NUNCA llegó
// a Meta: la conexión ni se estableció (DNS/conexión rechazada), o Meta
// respondió con un error propio (5xx) o rate-limit (429) — nunca en un
// timeout ambiguo, para evitar mandar el mismo mensaje dos veces.
const SAFE_RETRY_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);
const SAFE_RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);

async function postWithSafeRetry(url, data, config) {
  let lastErr;
  for (let attempt = 1; attempt <= SEND_MAX_RETRIES; attempt++) {
    try {
      return await axios.post(url, data, config);
    } catch (err) {
      lastErr = err;
      const status = err.response?.status;
      const retryable = SAFE_RETRY_STATUSES.has(status) || (!err.response && SAFE_RETRY_CODES.has(err.code));
      if (!retryable || attempt === SEND_MAX_RETRIES) throw err;
      const waitMs = Math.min(1000 * attempt, 4000);
      console.warn(`[meta] Envío a ${url} intento ${attempt}/${SEND_MAX_RETRIES} falló (${status ?? err.code}) — reintentando en ${waitMs}ms`);
      await new Promise(r => setTimeout(r, waitMs));
    }
  }
  throw lastErr;
}

export function verifyWebhookSignature(rawBody, signature) {
  if (!signature || !process.env.META_APP_SECRET) return false;

  const expected = `sha256=${crypto
    .createHmac('sha256', process.env.META_APP_SECRET)
    .update(rawBody)
    .digest('hex')}`;

  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
}

// Returns WA message ID on success, null if tokens not configured.
// `replyToWaMsgId`: si se pasa, el mensaje aparece como respuesta citada
// (context.message_id) en WhatsApp — misma función nativa de "responder" que
// ya se lee de los mensajes entrantes, ahora también disponible al enviar.
export async function sendWhatsAppMessage(to, text, replyToWaMsgId = null) {
  if (!process.env.META_ACCESS_TOKEN || !process.env.META_PHONE_NUMBER_ID) {
    console.log('[meta] sendWhatsAppMessage skipped — tokens not configured');
    return null;
  }
  const { data } = await postWithSafeRetry(
    `${META_API_URL}/${process.env.META_PHONE_NUMBER_ID}/messages`,
    {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { body: text },
      ...(replyToWaMsgId && { context: { message_id: replyToWaMsgId } }),
    },
    {
      headers: {
        Authorization: `Bearer ${process.env.META_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
      },
    }
  );
  return data.messages?.[0]?.id ?? null;
}

export async function sendInstagramMessage(recipientId, text) {
  if (!process.env.META_ACCESS_TOKEN || !process.env.META_IG_PAGE_ID) {
    console.log('[meta] sendInstagramMessage skipped — tokens not configured');
    return null;
  }
  const { data } = await postWithSafeRetry(
    `${META_API_URL}/${process.env.META_IG_PAGE_ID}/messages`,
    {
      recipient: { id: recipientId },
      message: { text },
      messaging_type: 'RESPONSE',
    },
    {
      headers: {
        Authorization: `Bearer ${process.env.META_ACCESS_TOKEN}`,
        'Content-Type': 'application/json',
      },
    }
  );
  return data.message_id ?? null;
}

export async function downloadMediaAsBase64(mediaId) {
  if (!process.env.META_ACCESS_TOKEN) return null;
  try {
    const { data: info } = await axios.get(`${META_API_URL}/${mediaId}`, {
      headers: { Authorization: `Bearer ${process.env.META_ACCESS_TOKEN}` },
    });
    const { data: buffer } = await axios.get(info.url, {
      headers: { Authorization: `Bearer ${process.env.META_ACCESS_TOKEN}` },
      responseType: 'arraybuffer',
    });
    return {
      base64: Buffer.from(buffer).toString('base64'),
      mimeType: info.mime_type ?? 'image/jpeg',
    };
  } catch (err) {
    console.error('[meta] Error descargando media:', err.message);
    return null;
  }
}

// Arma el objeto `template` del payload de Meta. `urlButtonParam`: si se pasa,
// agrega el parámetro dinámico del botón de URL en la posición 0 (la plantilla
// tiene que tener un botón URL con {{1}} aprobado en Meta).
// `headerImageId`: si se pasa, agrega el header de imagen antes que body/botón.
export function buildTemplateObject(templateName, language, params = [], urlButtonParam = null, headerImageId = null) {
  const template = { name: templateName, language: { code: language } };
  const components = [];
  if (headerImageId) {
    components.push({ type: 'header', parameters: [{ type: 'image', image: { id: headerImageId } }] });
  }
  if (params.length > 0) {
    components.push({ type: 'body', parameters: params.map(p => ({ type: 'text', text: String(p) })) });
  }
  if (urlButtonParam) {
    components.push({
      type: 'button',
      sub_type: 'url',
      index: '0',
      parameters: [{ type: 'text', text: String(urlButtonParam) }],
    });
  }
  if (components.length > 0) template.components = components;
  return template;
}

export async function sendWhatsAppTemplate(to, templateName, language = 'es_AR', params = [], urlButtonParam = null, headerImageId = null) {
  if (!process.env.META_ACCESS_TOKEN || !process.env.META_PHONE_NUMBER_ID) {
    console.log('[meta] sendWhatsAppTemplate skipped — tokens not configured');
    return null;
  }
  const template = buildTemplateObject(templateName, language, params, urlButtonParam, headerImageId);
  const { data } = await axios.post(
    `${META_API_URL}/${process.env.META_PHONE_NUMBER_ID}/messages`,
    { messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template', template },
    { headers: { Authorization: `Bearer ${process.env.META_ACCESS_TOKEN}`, 'Content-Type': 'application/json' } }
  );
  return data.messages?.[0]?.id ?? null;
}

// Si es una imagen y supera el límite de WhatsApp, la re-comprime como JPEG
// bajando resolución/calidad hasta entrar. No toca video/audio/documento.
export async function ensureWhatsAppImageSize(buffer, mimeType) {
  if (!mimeType?.startsWith('image/') || buffer.length <= WHATSAPP_MAX_IMAGE_BYTES) {
    return { buffer, mimeType };
  }
  let output = buffer;
  let width = 2000;
  let quality = 82;
  for (let attempt = 0; attempt < 6; attempt++) {
    output = await sharp(buffer)
      .rotate() // respeta la orientación EXIF antes de reescalar
      .resize({ width, withoutEnlargement: true })
      .jpeg({ quality })
      .toBuffer();
    if (output.length <= WHATSAPP_MAX_IMAGE_BYTES) {
      return { buffer: output, mimeType: 'image/jpeg' };
    }
    width = Math.round(width * 0.75);
    quality = Math.max(quality - 15, 40);
  }
  return { buffer: output, mimeType: 'image/jpeg' };
}

// Meta sólo acepta JPEG o PNG como imagen de header de plantilla. Un formato
// distinto (webp, heic, etc.) puede colarse acá porque ensureWhatsAppImageSize
// sólo recomprime si supera el límite de tamaño — si ya pesaba poco, llega
// intacto y Meta lo rechaza sin avisar bien. Lo convertimos siempre a JPEG.
const ALLOWED_HEADER_MIME_TYPES = new Set(['image/jpeg', 'image/png']);

export async function normalizeHeaderImage(buffer, mimeType) {
  if (ALLOWED_HEADER_MIME_TYPES.has(mimeType)) return { buffer, mimeType };
  const output = await sharp(buffer).rotate().jpeg({ quality: 85 }).toBuffer();
  return { buffer: output, mimeType: 'image/jpeg' };
}

export async function uploadMetaMedia(buffer, mimeType, fileName = 'upload') {
  if (!process.env.META_ACCESS_TOKEN || !process.env.META_PHONE_NUMBER_ID) return null;
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mimeType);
  form.append('file', new Blob([buffer], { type: mimeType }), fileName);
  const { data } = await axios.post(
    `${META_API_URL}/${process.env.META_PHONE_NUMBER_ID}/media`,
    form,
    {
      headers: { Authorization: `Bearer ${process.env.META_ACCESS_TOKEN}` },
      // Documentos de hasta 100 MB — sin esto axios corta en ~10 MB.
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
    }
  );
  return data.id;
}

// Mapea un MIME type al tipo de mensaje que espera la API de WhatsApp.
// Cualquier archivo que no sea audio/video/imagen (PDFs, Word, etc.) es 'document' —
// enviarlo como 'image' hace que Meta acepte el request pero el cliente nunca reciba el archivo.
export function resolveMetaMediaType(mimeType) {
  if (mimeType?.startsWith('audio/')) return 'audio';
  if (mimeType?.startsWith('video/')) return 'video';
  if (mimeType?.startsWith('image/')) return 'image';
  return 'document';
}

// Returns WA message ID on success, null if tokens not configured (mismo
// contrato que sendWhatsAppMessage — antes no devolvía nada, así que un
// archivo/audio enviado nunca podía recibir tildes de entregado/leído ni
// ser citado más adelante).
// `options.type` fuerza el tipo de mensaje (ej. una imagen de más de 5 MB que
// se manda como 'document'); `options.caption` es el texto que acompaña a una
// imagen/video/documento (los audios no admiten caption en WhatsApp).
export async function sendWhatsAppMedia(to, mediaId, mimeType, fileName = null, replyToWaMsgId = null, options = {}) {
  if (!process.env.META_ACCESS_TOKEN || !process.env.META_PHONE_NUMBER_ID) return null;
  const type = options.type ?? resolveMetaMediaType(mimeType);
  const mediaObject = type === 'document' && fileName ? { id: mediaId, filename: fileName } : { id: mediaId };
  if (options.caption && type !== 'audio') mediaObject.caption = options.caption;
  const { data } = await axios.post(
    `${META_API_URL}/${process.env.META_PHONE_NUMBER_ID}/messages`,
    {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type,
      [type]: mediaObject,
      ...(replyToWaMsgId && { context: { message_id: replyToWaMsgId } }),
    },
    { headers: { Authorization: `Bearer ${process.env.META_ACCESS_TOKEN}`, 'Content-Type': 'application/json' } }
  );
  return data.messages?.[0]?.id ?? null;
}

async function fetchMetaMediaInfo(mediaId) {
  const { data: info } = await axios.get(`${META_API_URL}/${mediaId}`, {
    headers: { Authorization: `Bearer ${process.env.META_ACCESS_TOKEN}` },
  });
  return info; // { url, mime_type, ... }
}

// `fileName` (opcional): nombre original del archivo — sin él, al abrir un
// .docx/.xlsx en una pestaña nueva el navegador lo bajaba con el mediaId de
// Meta como nombre y sin extensión.
export async function getMetaMediaStream(mediaId, res, fileName = null) {
  if (!process.env.META_ACCESS_TOKEN) throw new Error('No META_ACCESS_TOKEN');
  const info = await fetchMetaMediaInfo(mediaId);
  const response = await axios.get(info.url, {
    headers: { Authorization: `Bearer ${process.env.META_ACCESS_TOKEN}` },
    responseType: 'stream',
  });
  res.setHeader('Content-Type', info.mime_type || 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, max-age=3600');
  if (info.file_size) res.setHeader('Content-Length', String(info.file_size));
  if (fileName) {
    const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '');
    res.setHeader('Content-Disposition', `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  }
  response.data.pipe(res);
}

// Descarga un adjunto que vino por URL (Instagram manda links de CDN en vez de
// mediaId) — para poder reenviarlo por WhatsApp.
export async function downloadUrlMedia(url) {
  const response = await axios.get(url, { responseType: 'arraybuffer', maxContentLength: Infinity });
  return {
    buffer: Buffer.from(response.data),
    mimeType: String(response.headers['content-type'] ?? 'application/octet-stream').split(';')[0],
  };
}

export async function downloadMetaMedia(mediaId) {
  if (!process.env.META_ACCESS_TOKEN) throw new Error('No META_ACCESS_TOKEN');
  const info = await fetchMetaMediaInfo(mediaId);
  const response = await axios.get(info.url, {
    headers: { Authorization: `Bearer ${process.env.META_ACCESS_TOKEN}` },
    responseType: 'arraybuffer',
  });
  return { buffer: Buffer.from(response.data), mimeType: info.mime_type || 'application/octet-stream' };
}

/** Arma el body de POST /{waba}/message_templates. Pura para poder testearla. */
export function buildTemplateCreatePayload({ name, language, category, bodyText, params = [], bodyExamples = null, header = null, button = null }) {
  const components = [];
  if (header?.format === 'IMAGE') {
    components.push({ type: 'HEADER', format: 'IMAGE', example: { header_handle: [header.handle] } });
  }
  const bodyComponent = { type: 'BODY', text: bodyText };
  // Meta exige un valor de ejemplo por cada variable del body
  const examples = bodyExamples ?? params.map((_, i) => `ejemplo${i + 1}`);
  if (examples.length > 0) bodyComponent.example = { body_text: [examples] };
  components.push(bodyComponent);
  if (button) {
    components.push({
      type: 'BUTTONS',
      buttons: [{
        type: 'URL',
        text: button.text,
        url: `${button.urlBase}/r/{{1}}`,
        example: [`${button.urlBase}/r/ejemplo1`],
      }],
    });
  }
  return { name, language, category, components };
}

export async function createMetaTemplate(opts) {
  const wabaId = process.env.META_WHATSAPP_BUSINESS_ACCOUNT_ID;
  const token  = process.env.META_ACCESS_TOKEN;
  if (!wabaId || !token) {
    throw new Error('META_WHATSAPP_BUSINESS_ACCOUNT_ID o META_ACCESS_TOKEN no configurados');
  }
  const { data } = await axios.post(
    `${META_API_URL}/${wabaId}/message_templates`,
    buildTemplateCreatePayload(opts),
    { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
  );
  return data; // { id, status, ... }
}

let cachedAppId = null;

/** La Resumable Upload API cuelga del App ID, no del WABA. Se saca del
    propio token (debug_token) para no pedir otra variable en Railway;
    META_APP_ID la pisa si alguna vez el token no alcanza. */
export async function getMetaAppId() {
  if (process.env.META_APP_ID) return process.env.META_APP_ID;
  if (cachedAppId) return cachedAppId;
  const token = process.env.META_ACCESS_TOKEN;
  try {
    const { data } = await axios.get(`${META_API_URL}/debug_token`, {
      params: { input_token: token, access_token: token },
    });
    cachedAppId = data?.data?.app_id ?? null;
  } catch (err) {
    console.error('[meta] getMetaAppId error:', err.response?.data ?? err.message);
  }
  if (!cachedAppId) throw new Error('No se pudo obtener el App ID de Meta; cargá META_APP_ID en Railway');
  return cachedAppId;
}

/** Sube la imagen de ejemplo que Meta exige para aprobar un header IMAGE y
    devuelve el handle. No sirve para enviar — para eso está uploadMetaMedia. */
export async function uploadTemplateSampleImage(buffer, mimeType) {
  const token = process.env.META_ACCESS_TOKEN;
  if (!token) throw new Error('META_ACCESS_TOKEN no configurado');
  const appId = await getMetaAppId();
  const { data: session } = await axios.post(`${META_API_URL}/${appId}/uploads`, null, {
    params: { file_name: 'header', file_length: buffer.length, file_type: mimeType, access_token: token },
  });
  const { data } = await axios.post(`${META_API_URL}/${session.id}`, buffer, {
    headers: { Authorization: `OAuth ${token}`, file_offset: '0', 'Content-Type': mimeType },
    maxBodyLength: Infinity,
  });
  if (!data?.h) throw new Error('Meta no devolvió el handle de la imagen');
  return data.h;
}

export async function fetchMetaTemplateStatuses() {
  if (!process.env.META_ACCESS_TOKEN || !process.env.META_WHATSAPP_BUSINESS_ACCOUNT_ID) return [];
  try {
    const { data } = await axios.get(
      `${META_API_URL}/${process.env.META_WHATSAPP_BUSINESS_ACCOUNT_ID}/message_templates`,
      {
        headers: { Authorization: `Bearer ${process.env.META_ACCESS_TOKEN}` },
        params: { fields: 'name,status,language,category,previous_category,components,rejected_reason', limit: 100 },
      }
    );
    return data.data ?? [];
  } catch (err) {
    console.error('[meta] fetchMetaTemplateStatuses error:', err.response?.data ?? err.message);
    return [];
  }
}

// A diferencia de fetchMetaTemplateStatuses (todas, hasta 100, sin paginar —
// una difusión con más de 100 plantillas en la cuenta podía quedar afuera y
// el polling de "esperando aprobación" nunca la encontraba), esta busca una
// sola plantilla por nombre. No traga errores: el polling necesita enterarse
// si Meta no respondió, en vez de asumir silenciosamente que sigue pendiente.
export async function fetchMetaTemplateByName(name) {
  const { data } = await axios.get(
    `${META_API_URL}/${process.env.META_WHATSAPP_BUSINESS_ACCOUNT_ID}/message_templates`,
    {
      headers: { Authorization: `Bearer ${process.env.META_ACCESS_TOKEN}` },
      params: { name, fields: 'name,status,language,category,previous_category,components,rejected_reason', limit: 100 },
    }
  );
  return data.data ?? [];
}

export function parseWhatsAppMessage(webhookBody) {
  try {
    const entry = webhookBody.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;

    if (!value?.messages?.[0]) return null;

    const msg = value.messages[0];
    const contactName = value.contacts?.[0]?.profile?.name ?? 'Cliente';
    const replyToWaMsgId = msg.context?.id ?? null;

    if (msg.type === 'interactive') {
      const reply = msg.interactive?.list_reply ?? msg.interactive?.button_reply;
      return {
        channel: 'whatsapp',
        from: msg.from,
        messageId: msg.id,
        text: reply?.title ?? '',
        type: 'interactive',
        interactiveId: reply?.id ?? null,
        mediaId: null,
        timestamp: msg.timestamp,
        contactName,
        replyToWaMsgId,
      };
    }

    const MEDIA_TYPES = ['image', 'audio', 'video', 'document', 'sticker'];
    const media = MEDIA_TYPES.includes(msg.type) ? msg[msg.type] : null;
    const mediaId = media?.id ?? null;
    const caption = media?.caption ?? '';

    return {
      channel: 'whatsapp',
      from: msg.from,
      messageId: msg.id,
      text: msg.text?.body ?? caption,
      type: msg.type,
      mediaId,
      // Sólo los documentos traen nombre de archivo; sin él el panel mostraba
      // "Abrir archivo" genérico y bajaba todo como "imagen-123.pdf".
      fileName: media?.filename ?? null,
      mimeType: media?.mime_type ?? null,
      timestamp: msg.timestamp,
      contactName,
      replyToWaMsgId,
    };
  } catch {
    return null;
  }
}

// Parses WA delivery status updates from webhook
export function parseWhatsAppStatusUpdate(webhookBody) {
  try {
    const entry = webhookBody.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;
    if (!value?.statuses?.[0]) return null;
    const s = value.statuses[0];
    return {
      waMsgId: s.id,
      status: s.status, // 'sent', 'delivered', 'read', 'failed'
      recipientId: s.recipient_id,
      timestamp: s.timestamp,
      errors: s.errors ?? [],
    };
  } catch {
    return null;
  }
}

export function parseInstagramMessage(webhookBody) {
  try {
    const entry = webhookBody.entry?.[0];
    const messaging = entry?.messaging?.[0];

    if (!messaging?.message) return null;

    const attachments = messaging.message.attachments ?? [];
    // Instagram manda los adjuntos como URL de CDN (no hay mediaId como en
    // WhatsApp). 'file' es el equivalente a 'document'.
    const IG_TYPE_MAP = { image: 'image', audio: 'audio', video: 'video', file: 'document', ig_reel: 'video', reel: 'video' };
    const attachment = attachments.find(a => a.type === 'image') ?? attachments.find(a => IG_TYPE_MAP[a.type]) ?? attachments[0];
    const mappedType = attachment ? (IG_TYPE_MAP[attachment.type] ?? attachment.type) : 'text';

    return {
      channel: 'instagram',
      from: messaging.sender.id,
      messageId: messaging.message.mid,
      text: messaging.message.text ?? '',
      type: mappedType,
      mediaUrl: IG_TYPE_MAP[attachment?.type] ? (attachment.payload?.url ?? null) : null,
      timestamp: messaging.timestamp,
      contactName: 'Cliente',
    };
  } catch {
    return null;
  }
}
