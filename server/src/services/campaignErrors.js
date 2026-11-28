/**
 * Códigos de error de Meta en los envíos de difusiones: qué significan, si
 * tiene sentido reintentar, y cuándo frenar una campaña en curso.
 *
 * Meta suele ACEPTAR el envío y avisar después por webhook que falló, así que
 * el loop de envío no se entera solo: el webhook cuenta los 131048 en el doc
 * de la campaña y el loop los mira cada tanto (ver campaign.service.js).
 */

export const SPAM_LIMIT_CODE = '131048';

/** Con tantos 131048 la campaña se pausa: seguir solo quema destinatarios
    (el 27/11 "black v3" siguió 1 h 45 m contra el límite y fallaron 4.000). */
export const SPAM_PAUSE_THRESHOLD = 10;

/** Cada cuántos envíos el loop relee la campaña (pausa manual / 131048). */
export const PAUSE_CHECK_EVERY = 10;

export const ERROR_INFO = {
  '131048': { label: 'Límite anti-spam de Meta', retryable: true },
  '131049': { label: 'Meta limitó marketing a esa persona', retryable: true },
  '130429': { label: 'Límite de velocidad de Meta', retryable: true },
  '131056': { label: 'Demasiados mensajes a ese número', retryable: true },
  '131000': { label: 'Error interno de Meta', retryable: true },
  '131016': { label: 'Meta no disponible', retryable: true },
  '130472': { label: 'Número en experimento de Meta (nunca le llega marketing)', retryable: false },
  '131026': { label: 'No se pudo entregar (sin WhatsApp o app vieja)', retryable: false },
  '131050': { label: 'La persona dejó de recibir marketing', retryable: false },
  '131009': { label: 'Parámetro inválido', retryable: false },
  '132000': { label: 'Cantidad de parámetros incorrecta', retryable: false },
  '132001': { label: 'La plantilla no existe', retryable: false },
  '131042': { label: 'Problema de pago de la cuenta de Meta', retryable: true },
};

export function errorLabel(code) {
  return ERROR_INFO[code]?.label ?? (code ? `Error ${code}` : 'Error');
}

/** Código de Meta de un error de axios ("(#131009) ..." o response.data.error.code). */
export function syncErrorCode(err) {
  const code = err?.response?.data?.error?.code;
  if (code) return String(code);
  const m = /\(#(\d+)\)/.exec(err?.response?.data?.error?.message ?? err?.message ?? '');
  return m ? m[1] : null;
}

/** ¿Vale la pena volver a mandarle? Sin código = error nuestro/red: sí. */
export function isRetryableSend(send) {
  if (!send || send.retriedIn) return false;
  if (send.status === 'not_sent') return true;
  if (send.status !== 'error') return false;
  if (!send.errorCode) return true;
  return ERROR_INFO[send.errorCode]?.retryable ?? false;
}

export function shouldPauseForSpam(campaign) {
  return (campaign?.stats?.spamLimit ?? 0) >= SPAM_PAUSE_THRESHOLD;
}
