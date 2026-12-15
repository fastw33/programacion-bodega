const { z } = require('zod')
const { DateTime } = require('luxon')
const { HttpError } = require('./errors')

const ZONE = 'America/Bogota'
const areas = ['bodega', 'servicios_generales', 'residuos_industriales']
const area = z.enum(areas)
const objectId = z.string().regex(/^[a-f0-9]{24}$/i)
const personalId = z.string().trim().min(1).max(80).regex(/^[^\x00-\x1f\x7f]+$/)
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(value => DateTime.fromISO(value, { zone: ZONE }).isValid)
const time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/)
const instant = z.iso.datetime({ offset: true }).transform(value => new Date(value))
const paging = {
  pagina: z.coerce.number().int().min(1).max(1000).default(1),
  limite: z.coerce.number().int().min(1).max(100).default(25),
}

function parse(schema, value) {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  const fields = [...new Set(result.error.issues.map(issue => issue.path.join('.') || 'solicitud'))]
  throw new HttpError(400, 'DATOS_INVALIDOS', `Revise los campos: ${fields.join(', ')}.`)
}

function today() {
  return DateTime.now().setZone(ZONE).toISODate()
}

function localInstant(day, hour) {
  return DateTime.fromISO(`${day}T${hour}`, { zone: ZONE }).toJSDate()
}

function buscarLiteral(value) {
  return new RegExp(value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&'), 'i')
}

module.exports = { ZONE, areas, area, objectId, personalId, date, time, instant, paging, parse, today, localInstant, buscarLiteral }
