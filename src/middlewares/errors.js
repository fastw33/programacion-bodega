const multer = require('multer')
const { HttpError, conflict } = require('../shared/errors')
const evidencePath = /^\/api\/actividades\/[^/]+\/evidencia\/?$/i

function handleError(error, req, res, next) {
  if (res.headersSent) return next(error)
  let failure = error

  if (error.code === 11000) failure = conflict('La operación no se puede aplicar porque existe otro registro activo o equivalente.')
  if (error.code === 11000 && error.keyPattern?.asignadoA) {
    failure = conflict('Al menos una persona asignada ya tiene una actividad en curso. Debe pausarla o finalizarla antes de iniciar otra.')
  }
  if (error.type === 'entity.parse.failed') failure = new HttpError(400, 'JSON_INVALIDO', 'El cuerpo de la solicitud debe ser JSON válido.')
  if (error.type === 'encoding.unsupported' || error.type === 'charset.unsupported') {
    failure = new HttpError(415, 'CODIFICACION_INCOMPATIBLE', 'La solicitud usa una codificación no admitida.')
  }
  if (error.type === 'entity.too.large' || error.code === 'LIMIT_FILE_SIZE') {
    failure = new HttpError(413, 'ARCHIVO_GRANDE', 'La solicitud supera el tamaño permitido.')
  }
  if (failure === error && error instanceof multer.MulterError) {
    failure = new HttpError(400, 'ARCHIVO_INVALIDO', 'Envíe una sola foto en el campo foto.')
  }

  const evidenceRequest = evidencePath.test(req.originalUrl.split('?')[0])
  if (!(failure instanceof HttpError)) {
    if (!evidenceRequest) console.error(JSON.stringify({ event: 'api_error', requestId: req.id, name: error.name }))
    failure = new HttpError(500, 'ERROR_INTERNO', 'No fue posible completar la operación.')
  }
  if (evidenceRequest || failure.storageDiagnostic) {
    console.error(JSON.stringify({
      event: failure.storageDiagnostic ? 'error_almacenamiento' : 'error_evidencia',
      requestId: req.id, method: req.method, status: failure.status, code: failure.code,
      ...failure.storageDiagnostic,
    }))
  }
  return res.status(failure.status).json({
    error: { code: failure.code, message: failure.message },
    requestId: req.id,
  })
}

module.exports = { handleError }
