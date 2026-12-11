class HttpError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

function notFound() {
  return new HttpError(404, 'NO_ENCONTRADO', 'El registro no está disponible.')
}

function conflict(message) {
  return new HttpError(409, 'CONFLICTO', message)
}

module.exports = { HttpError, notFound, conflict }
