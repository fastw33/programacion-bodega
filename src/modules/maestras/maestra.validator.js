const { z } = require('zod')
const { area, paging } = require('../../shared/validation')

const fields = {
  nombre: z.string().trim().min(2).max(120),
  unidad: z.string().trim().min(1).max(40).nullable(),
}

const create = z.strictObject({ area, nombre: fields.nombre, unidad: fields.unidad.default(null) })
const update = z.strictObject({
  nombre: fields.nombre.optional(),
  unidad: fields.unidad.optional(),
  activa: z.boolean().optional(),
}).refine(value => Object.keys(value).length > 0)
const list = z.strictObject({ ...paging, area, incluirInactivas: z.enum(['true', 'false']).default('false') })

module.exports = { create, update, list }
