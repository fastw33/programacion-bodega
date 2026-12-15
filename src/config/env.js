const { readFileSync } = require('node:fs')
const { isIP } = require('node:net')
const { resolve } = require('node:path')
const { parseEnv } = require('node:util')
const { z } = require('zod')

const storageKeys = new Set([
  'S3_BUCKET', 'S3_REGION', 'S3_ENDPOINT', 'S3_FORCE_PATH_STYLE', 'S3_ALLOW_HTTP_INTERNAL',
  'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
])

function loadProjectEnv(file = resolve(__dirname, '../../.env'), env = process.env) {
  let values
  try {
    values = parseEnv(readFileSync(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return
    throw new Error('Configuración inválida: no se pudo leer el archivo .env')
  }

  for (const [key, value] of Object.entries(values)) {
    // El proceso de watch puede heredar una configuración anterior de almacenamiento.
    if (storageKeys.has(key) || env[key] === undefined) env[key] = value
  }
}

const integer = (min, max, fallback) => z.coerce.number().int().min(min).max(max).default(fallback)
const optional = z.string().trim().optional().transform(value => value || undefined)
const csv = (value = '') => [...new Set(value.split(',').map(item => item.trim()).filter(Boolean))]

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().min(1).default('127.0.0.1'),
  PORT: integer(1, 65535, 3048),
  MONGODB_URI: z.string().regex(/^mongodb(?:\+srv)?:\/\/\S+$/),
  WMS_JWT_SECRET: z.string().refine(value => value.trim().length > 0),
  WMS_JWT_ISSUER: optional,
  WMS_JWT_AUDIENCE: optional,
  WMS_API_URL: optional,
  CONTROL_INGRESOS_API_URL: optional,
  CONTROL_INGRESOS_DB_ENV: optional,
  CORS_ORIGINS: z.string().transform(csv).refine(value => value.length > 0),
  TRUST_PROXY: z.string().optional().transform(csv),
  RATE_LIMIT_IP: integer(1, 10000, 300),
  RATE_LIMIT_WRITES: integer(1, 10000, 90),
  RATE_LIMIT_UPLOADS: integer(1, 1000, 20),
  S3_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/).default('programacionbodega'),
  S3_REGION: optional,
  S3_ENDPOINT: optional,
  S3_FORCE_PATH_STYLE: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  S3_ALLOW_HTTP_INTERNAL: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  IMAGE_MAX_BYTES: integer(1024, 12582912, 8388608),
  NOTIFICATIONS_URL: optional,
  NOTIFICATIONS_TOKEN: optional,
})

function parseUrl(value, name, production, allowInternalHttp = false) {
  let url
  try {
    url = new URL(value)
  } catch {
    throw new Error(`URL inválida en ${name}`)
  }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  const internalDnsName = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(url.hostname)
  const allowHttp = (!production && loopback) || (allowInternalHttp && internalDnsName)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && allowHttp)) ||
      url.username || url.password || url.hash || url.search) {
    throw new Error(`URL inválida en ${name}`)
  }
  return url
}

function validProxy(value) {
  const [ip, length, extra] = value.split('/')
  const family = isIP(ip)
  return !!family && extra === undefined && (length === undefined ||
    (/^\d+$/.test(length) && Number(length) > 0 && Number(length) <= (family === 4 ? 32 : 128)))
}

function readConfig(env = process.env) {
  const checked = schema.safeParse(env)
  if (!checked.success) {
    const keys = [...new Set(checked.error.issues.map(issue => issue.path.join('.')))]
    throw new Error(`Configuración inválida: ${keys.join(', ')}`)
  }

  const { S3_ALLOW_HTTP_INTERNAL: allowS3Http, ...config } = checked.data
  const production = config.NODE_ENV === 'production'
  const origins = config.CORS_ORIGINS.map(value => {
    const url = parseUrl(value, 'CORS_ORIGINS', production)
    if (url.pathname !== '/') throw new Error('CORS_ORIGINS solo admite orígenes')
    return url.origin
  })
  if (!config.TRUST_PROXY.every(validProxy)) {
    throw new Error('TRUST_PROXY solo admite IP o CIDR explícitos')
  }
  if (Boolean(config.NOTIFICATIONS_URL) !== Boolean(config.NOTIFICATIONS_TOKEN)) {
    throw new Error('NOTIFICATIONS_URL y NOTIFICATIONS_TOKEN deben configurarse juntos')
  }
  if (config.S3_ENDPOINT && !config.S3_REGION) {
    throw new Error('S3_REGION es obligatorio al configurar S3_ENDPOINT')
  }
  if (config.S3_ENDPOINT) {
    parseUrl(config.S3_ENDPOINT, 'S3_ENDPOINT', production, allowS3Http)
  }
  if (config.WMS_API_URL) parseUrl(config.WMS_API_URL, 'WMS_API_URL', production)
  if (config.CONTROL_INGRESOS_API_URL) parseUrl(config.CONTROL_INGRESOS_API_URL, 'CONTROL_INGRESOS_API_URL', production)
  if (config.NOTIFICATIONS_URL) parseUrl(config.NOTIFICATIONS_URL, 'NOTIFICATIONS_URL', production)

  return Object.freeze({
    ...config,
    CORS_ORIGINS: Object.freeze(origins),
    TRUST_PROXY: Object.freeze(config.TRUST_PROXY),
  })
}

module.exports = { loadProjectEnv, readConfig }
