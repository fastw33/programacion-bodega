const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3')
const { HttpError } = require('../shared/errors')

const accessFailure = [502, 'ALMACENAMIENTO_ACCESO_DENEGADO', 'El almacenamiento rechazó el acceso del servidor de Programación Bodega.']
const unavailable = [502, 'ALMACENAMIENTO_NO_DISPONIBLE', 'No fue posible acceder al almacenamiento de evidencias. Intenta de nuevo.']
const timeout = [504, 'ALMACENAMIENTO_TIEMPO_AGOTADO', 'El almacenamiento tardó demasiado en responder. Intenta de nuevo.']
const providerFailures = new Map([
  ['CredentialsProviderError', [503, 'ALMACENAMIENTO_SIN_CREDENCIALES', 'El servidor de Programación Bodega no tiene credenciales de almacenamiento disponibles.']],
  ['NoSuchBucket', [502, 'ALMACENAMIENTO_BUCKET_NO_ENCONTRADO', 'El almacenamiento no encuentra el bucket de Programación Bodega.']],
  ['NoSuchKey', [404, 'EVIDENCIA_NO_ENCONTRADA', 'El almacenamiento no encuentra la foto de evidencia.']],
  ...['AccessDenied', 'Forbidden', 'InvalidAccessKeyId', 'InvalidToken', 'ExpiredToken', 'SignatureDoesNotMatch'].map(code => [code, accessFailure]),
  ...['TimeoutError', 'RequestTimeout', 'AbortError', 'ETIMEDOUT'].map(code => [code, timeout]),
  ...['ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'ServiceUnavailable', 'SlowDown', 'InternalError'].map(code => [code, unavailable]),
])

function storageFailure(operation, providerCode, response, providerStatus) {
  const failure = new HttpError(...response)
  failure.storageDiagnostic = { operation, providerCode, providerStatus }
  return failure
}

function createStorage(config) {
  const client = config.S3_REGION && new S3Client({
    region: config.S3_REGION,
    ...(config.S3_ENDPOINT && { endpoint: config.S3_ENDPOINT, forcePathStyle: config.S3_FORCE_PATH_STYLE }),
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 2,
  })

  async function send(operation, command, fields) {
    if (!client) {
      throw storageFailure(operation, 'SIN_REGION', [
        503, 'ALMACENAMIENTO_NO_CONFIGURADO', 'El almacenamiento de evidencias no está configurado en el servidor de Programación Bodega.',
      ])
    }
    try {
      return await client.send(new command({ Bucket: config.S3_BUCKET, ...fields }), {
        abortSignal: AbortSignal.timeout(12000),
      })
    } catch (error) {
      const providerCode = [error.name, error.Code, error.code, error.cause?.code].find(code => providerFailures.has(code))
      const status = error.$metadata?.httpStatusCode
      const providerStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined
      const fallback = providerStatus === 401 || providerStatus === 403 ? accessFailure : unavailable
      throw storageFailure(operation, providerCode || 'DESCONOCIDO', providerFailures.get(providerCode) || fallback, providerStatus)
    }
  }

  return {
    put(key, bytes) {
      return send('subir', PutObjectCommand, {
        Key: key, Body: bytes, ContentType: 'image/webp', CacheControl: 'private, no-store',
      })
    },
    async get(key) {
      const object = await send('leer', GetObjectCommand, { Key: key })
      if (!object.Body) {
        throw storageFailure('leer', 'RESPUESTA_SIN_ARCHIVO', [502, 'ARCHIVO_NO_DISPONIBLE', 'No se pudo recuperar la evidencia.'])
      }
      return object.Body
    },
    remove: key => send('eliminar', DeleteObjectCommand, { Key: key }),
    destroy: () => client?.destroy(),
  }
}

module.exports = { createStorage }
