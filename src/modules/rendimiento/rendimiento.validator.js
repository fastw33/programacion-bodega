const { z } = require('zod')
const { area, date, objectId, paging, personalId } = require('../../shared/validation')

const motivo = z.string().trim().min(3).max(240)
const cantidad = z.number().min(0).max(1000000000).nullable()
const paginacion = { ...paging, limite: paging.limite.default(30) }
const calibracion = z.strictObject(paginacion)
const aprobar = z.strictObject({
  versionAnterior: z.number().int().min(0), muestras: z.array(objectId).min(10).max(50),
  desde: cantidad, hasta: cantidad, motivo, observadas: z.boolean().default(false),
}).refine(input => new Set(input.muestras.map(id => id.toLowerCase())).size === input.muestras.length, { path: ['muestras'] })
  .refine(({ desde, hasta }) => (desde === null && hasta === null) ||
    (desde !== null && hasta !== null && desde <= hasta), { path: ['hasta'] })
const miDia = z.strictObject({ dia: date.optional(), ...paginacion })
const datos = z.strictObject({
  desde: date,
  hasta: date,
  hastaPrevisto: date.optional(),
  area: area.optional(),
  responsable: personalId.optional(),
  actividad: z.string().min(1).max(512).optional(),
  minutosJornada: z.coerce.number().int().min(1).max(1440).optional(),
}).refine(({ desde, hasta }) => desde <= hasta, { path: ['hasta'] })
  .refine(({ hasta, hastaPrevisto }) => !hastaPrevisto || hasta <= hastaPrevisto, { path: ['hastaPrevisto'] })
const bandeja = z.strictObject({ area, ...paginacion })
const solicitud = z.strictObject({ segundos: z.number().int().min(1).max(86400), motivo })
const resolver = z.strictObject({
  solicitudId: z.uuid(), decision: z.enum(['aprobar', 'rechazar']), motivo,
})
const revision = z.strictObject({ motivo })
const validarCantidad = z.strictObject({
  cantidad: z.number().min(0).max(1000000000), cantidadVerificada: z.number().min(0).max(1000000000).optional(),
  motivo: motivo.optional(),
}).refine(input => input.cantidadVerificada == null || input.cantidad === input.cantidadVerificada || input.motivo,
  { path: ['motivo'] })

module.exports = { calibracion, aprobar, miDia, datos, bandeja, solicitud, resolver, revision, validarCantidad }
