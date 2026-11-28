// Espejo de server/src/services/campaignErrors.js (etiquetas + qué se reintenta).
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

export function isRetryableSend(send) {
  if (!send || send.retriedIn) return false;
  if (send.status === 'not_sent') return true;
  if (send.status !== 'error') return false;
  if (!send.errorCode) return true;
  return ERROR_INFO[send.errorCode]?.retryable ?? false;
}
