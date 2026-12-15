const { randomUUID } = require('node:crypto')
const express = require('express')
const helmet = require('helmet')
const cors = require('cors')
const { authenticate, profile } = require('./middlewares/auth')
const { buildLimits } = require('./middlewares/limits')
const { handleError } = require('./middlewares/errors')
const { HttpError, notFound } = require('./shared/errors')
const { maestrasRouter } = require('./modules/maestras/maestra.routes')
const { actividadesRouter } = require('./modules/actividades/actividad.routes')
const { rendimientoRouter } = require('./modules/rendimiento/rendimiento.routes')
const { createControlIngresos } = require('./integrations/controlIngresos')

function createApp(config, { storage, ready }) {
  const app = express()
  const limits = buildLimits(config)
  const origins = new Set(config.CORS_ORIGINS)
  const trustProxy = config.TRUST_PROXY.length ? config.TRUST_PROXY : false
  app.disable('x-powered-by')
  app.set('query parser', 'simple')
  app.set('trust proxy', trustProxy)
  app.use(helmet())
  app.use((req, res, next) => {
    req.id = randomUUID()
    res.set('X-Request-Id', req.id)
    res.set('Cache-Control', 'no-store')
    next()
  })
  app.use(limits.global)
  app.use(cors({
    origin(value, callback) {
      if (!value) return callback(null, false)
      if (origins.has(value)) return callback(null, true)
      return callback(new HttpError(403, 'ORIGEN_NO_PERMITIDO', 'El origen de esta solicitud no está autorizado.'))
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'OPTIONS'],
    allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'],
    exposedHeaders: ['X-Request-Id', 'RateLimit', 'RateLimit-Policy', 'Retry-After'],
    maxAge: 600,
  }))
  app.get('/health', (req, res) => {
    const available = ready()
    res.status(available ? 200 : 503).json({ status: available ? 'ok' : 'unavailable' })
  })
  app.use('/api', (req, res, next) => {
    if (config.NODE_ENV === 'production' && trustProxy && !req.secure) {
      return next(new HttpError(400, 'HTTPS_REQUERIDO', 'Use HTTPS para acceder a la API.'))
    }
    return next()
  }, authenticate(config), express.json({ limit: '24kb', inflate: false }))
  app.get('/api/mi-perfil', (req, res) => res.json({ data: profile(req.actor) }))
  app.use('/api/maestras', maestrasRouter(limits))
  app.use('/api/actividades', actividadesRouter(limits, config, storage))
  const consultarHorarios = createControlIngresos({
    apiUrl: config.CONTROL_INGRESOS_API_URL,
    archivo: config.CONTROL_INGRESOS_DB_ENV,
  })
  app.use('/api/rendimiento', rendimientoRouter(limits, consultarHorarios, config.WMS_API_URL))
  app.use((req, res, next) => next(notFound()))
  app.use(handleError)
  return app
}

module.exports = { createApp }
