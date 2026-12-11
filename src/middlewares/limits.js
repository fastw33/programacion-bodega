const { rateLimit } = require('express-rate-limit')

function buildLimits(config) {
  const base = {
    windowMs: 60000,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { error: { code: 'LIMITE_SOLICITUDES', message: 'Demasiadas solicitudes. Intente de nuevo en un momento.' } },
  }
  const byUser = req => req.actor.id
  return {
    global: rateLimit({ ...base, identifier: 'api', limit: config.RATE_LIMIT_IP }),
    write: rateLimit({ ...base, identifier: 'escrituras', limit: config.RATE_LIMIT_WRITES, keyGenerator: byUser }),
    upload: rateLimit({ ...base, identifier: 'evidencias', limit: config.RATE_LIMIT_UPLOADS, keyGenerator: byUser }),
  }
}

module.exports = { buildLimits }
