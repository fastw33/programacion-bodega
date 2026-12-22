const { z } = require('zod')
const { states } = require('./actividad.model')
const { area, date, time, personalId, objectId, paging } = require('../../shared/validation')

const reference = z.strictObject({
  tipo: z.enum(['lote', 'entrada', 'alistamiento', 'salida']),
  id: z.string().trim().min(1).max(120),
})

const plan = {
  dia: date,
  hora: time.nullable().default(null),
  horaAviso: time.nullable().default(null),
  asignadoA: personalId.nullable().default(null),
  nota: z.string().trim().max(480).default(''),
}
const base = { area, maestraId: objectId, referencia: reference.optional() }

const schedule = z.strictObject({ ...base, ...plan })
const destino = z.discriminatedUnion('tipo', [
  z.strictObject({ tipo: z.literal('equipo') }),
  z.strictObject({
    tipo: z.literal('seleccion'),
    personas: z.array(personalId).min(2).max(100).transform(ids => [...new Set(ids)].sort())
      .refine(ids => ids.length >= 2),
  }),
])
const reschedule = z.union([
  z.strictObject(plan),
  z.strictObject({ dia: plan.dia, hora: plan.hora, horaAviso: plan.horaAviso, nota: plan.nota, destino }),
])
const repeat = z.strictObject({ ...base, ...plan, dias: z.number().int().min(2).max(90) })
const group = z.strictObject({
  ...base,
  dia: plan.dia, hora: plan.hora, horaAviso: plan.horaAviso, nota: plan.nota,
  dias: z.number().int().min(1).max(90).default(1),
  destino,
})
const idempotency = z.string().regex(/^[a-zA-Z0-9_-]{8,100}$/)
const spontaneous = z.strictObject({
  ...base,
  nota: plan.nota,
})
const unexpected = z.union([
  z.strictObject({ area, nombre: z.string().trim().min(3).max(120), nota: plan.nota }),
  spontaneous,
])
const list = z.strictObject({
  ...paging,
  area,
  dia: date.optional(),
  desde: date.optional(),
  hasta: date.optional(),
  soloMias: z.enum(['true', 'false']).default('false'),
  soloProgramadas: z.enum(['true', 'false']).default('false'),
  estado: z.enum([...states, 'sin_asignar']).optional(),
})
  .refine(({ dia, desde, hasta }) => !dia || (!desde && !hasta), { path: ['dia'] })
  .refine(({ desde, hasta }) => !desde || !hasta || desde <= hasta, { path: ['hasta'] })
const personalPaging = {
  pagina: z.coerce.number().int().min(1).default(1),
  limite: paging.limite.default(30),
}
const followUp = z.strictObject({
  ...personalPaging,
  area: area.optional(),
  dia: date.optional(),
  estado: z.enum([...states, 'sin_asignar']).optional(),
  responsable: personalId.optional(),
  buscar: z.string().trim().max(80).default(''),
}).refine(({ pagina, limite }) => Number.isSafeInteger((pagina - 1) * limite), { path: ['pagina'] })
const averages = z.strictObject(personalPaging)
  .refine(({ pagina, limite }) => Number.isSafeInteger((pagina - 1) * limite), { path: ['pagina'] })
const history = z.strictObject({
  ...personalPaging,
  incluirPromedios: z.enum(['true', 'false']).default('true'),
  dia: date.optional(),
  desde: date.optional(),
  hasta: date.optional(),
  buscar: z.string().trim().max(80).default(''),
})
  .refine(({ dia, desde, hasta }) => !dia || (!desde && !hasta), { path: ['dia'] })
  .refine(({ desde, hasta }) => !desde || !hasta || desde <= hasta, { path: ['hasta'] })
const pause = z.strictObject({ motivo: z.string().trim().min(2).max(160) })
const cancel = z.strictObject({ motivo: z.string().trim().min(3).max(160) })
const resolverCancelacion = cancel.extend({ solicitudId: z.uuid(), decision: z.enum(['aprobar', 'rechazar']) })
const noFields = z.strictObject({})
const snooze = z.strictObject({
  minutos: z.union([z.literal(5), z.literal(10), z.literal(15), z.literal(30), z.literal(60)]),
  motivo: z.enum(['otra_tarea', 'espera_equipo', 'espera_material', 'prioridad_supervisor', 'otro']),
  detalle: z.string().trim().min(2).max(160).optional(),
}).refine(input => input.motivo === 'otro' ? !!input.detalle : input.detalle === undefined, { path: ['detalle'] })
const close = z.strictObject({
  cantidad: z.number().min(0).max(1000000000).optional(),
  resultado: z.string().trim().max(480).default(''),
})

module.exports = { schedule, reschedule, repeat, group, idempotency, spontaneous, unexpected, list, history, averages, followUp, pause, cancel, resolverCancelacion, noFields, snooze, close }
