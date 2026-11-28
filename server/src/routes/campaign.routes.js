import { Router } from 'express';
import multer from 'multer';
import {
  listCampaigns,
  getCampaign,
  getCampaignSends,
  createCampaign,
  createCampaignWithTemplate,
  setCampaignImage,
  refreshTemplateStatus,
  deleteCampaign,
  sendCampaign,
  sendCampaignTest,
  pauseCampaign,
  createRetryCampaign,
  computeCampaignAttribution,
  resolveSegment,
  resolveSegmentRecipients,
} from '../services/campaign.service.js';
import { listOrdersForBroadcast } from '../services/tiendanube.service.js';

const router = Router();
// 16MB como en conversation.routes.js: la foto se recomprime a ≤5MB después.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 16 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, file.mimetype.startsWith('image/')),
});
const publicBaseUrl = () => process.env.PUBLIC_BASE_URL?.replace(/\/$/, '') || null;

router.get('/', async (req, res) => {
  try {
    res.json({ campaigns: await listCampaigns() });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/meta-info', (req, res) => {
  res.json({ canUseButton: !!publicBaseUrl() });
});

// Previsualización del segmento antes de crear/mandar la campaña — misma
// función que usa el envío real, así el conteo que ve el agente es exacto.
router.post('/preview-segment', async (req, res) => {
  try {
    const segment = req.body.segment ?? {};
    const recipients = await resolveSegment(segment);
    const whatsappOnly = recipients.filter(c => c.channel === 'whatsapp');
    // Con "al azar" el envío sortea al mandar; acá sólo se informa cuántos van.
    const limit = Math.floor(Number(segment.randomLimit)) || 0;
    res.json({
      total: recipients.length,
      whatsappCount: limit > 0 ? Math.min(limit, whatsappOnly.length) : whatsappOnly.length,
      whatsappAvailable: whatsappOnly.length,
      random: limit > 0 && limit < whatsappOnly.length,
      sample: whatsappOnly.slice(0, 10).map(c => ({ contactId: c.contactId, contactName: c.contactName })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Pedidos de Tienda Nube para elegir destinatarios a mano (modo "pedidos").
router.get('/tn-orders', async (req, res) => {
  try {
    const { page, perPage, q, status, paymentStatus, shippingStatus, from, to } = req.query;
    res.json(await listOrdersForBroadcast({
      page, perPage, q, status, paymentStatus, shippingStatus,
      createdAtMin: from || null,
      // "hasta" inclusive: fin del día elegido (hora Argentina)
      createdAtMax: to ? `${to}T23:59:59-03:00` : null,
    }));
  } catch (err) {
    console.error('[campaigns] tn-orders:', err.response?.data ?? err.message);
    res.status(502).json({ error: 'No se pudieron traer los pedidos de Tienda Nube' });
  }
});

router.post('/with-template', upload.single('image'), async (req, res) => {
  try {
    let data;
    try { data = JSON.parse(req.body.data ?? '{}'); } catch { return res.status(400).json({ error: 'Datos inválidos' }); }
    const campaign = await createCampaignWithTemplate({
      data, imageFile: req.file ?? null, publicBaseUrl: publicBaseUrl(), createdBy: req.agent?.email ?? null,
    });
    res.status(201).json({ campaign });
  } catch (err) {
    res.status(err.status ?? 500).json({ error: err.message });
  }
});

router.post('/', async (req, res) => {
  try {
    const { name, templateName, language, category, paramsTemplate, targetUrl, segment, varOrder, linkMode, templateHasImage, orders } = req.body;
    const campaign = await createCampaign({
      name, templateName, language, category, paramsTemplate, targetUrl, segment, varOrder, linkMode, templateHasImage, orders,
      createdBy: req.agent?.email ?? null,
    });
    res.status(201).json({ campaign });
  } catch (err) {
    res.status(err.status ?? 500).json({ error: err.message });
  }
});

router.get('/:id', async (req, res) => {
  try {
    const campaign = await getCampaign(req.params.id);
    if (!campaign) return res.status(404).json({ error: 'Campaña no encontrada' });
    const sends = await getCampaignSends(req.params.id);
    res.json({ campaign, sends });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/:id/image', upload.single('image'), async (req, res) => {
  try {
    res.json({ campaign: await setCampaignImage(req.params.id, req.file ?? null) });
  } catch (err) {
    res.status(err.status ?? 500).json({ error: err.message });
  }
});

router.get('/:id/template-status', async (req, res) => {
  try {
    res.json({ campaign: await refreshTemplateStatus(req.params.id) });
  } catch (err) {
    res.status(err.status ?? 500).json({ error: err.message });
  }
});

router.post('/:id/send', async (req, res) => {
  try {
    // PUBLIC_BASE_URL: si no está seteada, la campaña igual se manda pero
    // sin link corto trackeable (ver campaign.service.js:sendCampaign).
    const result = await sendCampaign(req.params.id, publicBaseUrl());
    res.json(result);
  } catch (err) {
    res.status(err.status ?? 500).json({ error: err.message });
  }
});

router.post('/:id/pause', async (req, res) => {
  try {
    res.json({ campaign: await pauseCampaign(req.params.id) });
  } catch (err) {
    res.status(err.status ?? 500).json({ error: err.message });
  }
});

// Crea una difusión nueva (borrador) para los que fallaron por algo temporal.
router.post('/:id/retry', async (req, res) => {
  try {
    res.status(201).json(await createRetryCampaign(req.params.id, { limit: req.body?.limit, createdBy: req.agent?.email ?? null }));
  } catch (err) {
    res.status(err.status ?? 500).json({ error: err.message });
  }
});

router.post('/:id/attribution', async (req, res) => {
  try {
    res.json({ campaign: await computeCampaignAttribution(req.params.id) });
  } catch (err) {
    res.status(err.status ?? 500).json({ error: err.message });
  }
});

router.post('/:id/test', async (req, res) => {
  try {
    const result = await sendCampaignTest(req.params.id, req.body.phones, {
      publicBaseUrl: publicBaseUrl(), sentBy: req.agent?.email ?? null,
    });
    res.json(result);
  } catch (err) {
    res.status(err.status ?? 500).json({ error: err.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    await deleteCampaign(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Multer (ej: imagen > 16MB) u otro error no manejado en las rutas de arriba
// llega acá en vez de tirar el HTML por defecto de Express — sin esto el
// cliente rompe al hacer res.json() y el agente no sabe qué pasó.
router.use((err, req, res, next) => {
  if (err?.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'La imagen supera los 16 MB' });
  res.status(err?.status ?? 500).json({ error: err?.message ?? 'Error interno' });
});

export default router;
