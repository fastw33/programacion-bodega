const { createHash, randomUUID } = require('node:crypto')
const { DateTime } = require('luxon')
const { Actividad, responsables } = require('./actividad.model')
const Serie = require('./serie.model')
const masters = require('../maestras/maestra.service')
const referencias = require('../rendimiento/referencia.service')
const { rendimiento } = require('../rendimiento/rendimiento.calculo')
const { requireArea, can, viewRoles } = require('../../middlewares/auth')
const { notFound, conflict, HttpError } = require('../../shared/errors')
const { areas, today, localInstant, ZONE, buscarLiteral } = require('../../shared/validation')

const managers = ['Supervisor', 'Administrar']
const operators = ['Operador']
const OPEN = ['en_curso', 'pausada', 'evidencia_pendiente']

function event(actor, tipo, fecha, extra = {}) {
  return { actor: actor.id, tipo, fecha, ...extra }
}

function reminder(at) {
  if (!at) return null
  return {
    id: randomUUID(),
    programadoPara: at,
    intentoDesde: at,
    venceEn: DateTime.fromJSDate(at, { zone: ZONE }).startOf('day').plus({ days: 1 }).toJSDate(),
    estado: 'pendiente',
    intentos: 0,
  }
}

function requireFutureSchedule(input) {
  if (!input.hora) {
    throw new HttpError(400, 'HORA_REQUERIDA', 'Indique la hora de la actividad.')
  }
  if (localInstant(input.dia, input.hora).getTime() <= Date.now()) {
    throw new HttpError(400, 'PROGRAMACION_PASADA', 'Elija una fecha y hora futuras (hora de Colombia).')
  }
  if (!input.destino && !input.asignadoA) {
    throw new HttpError(400, 'RESPONSABLE_REQUERIDO', 'Seleccione al menos un responsable.')
  }
}

function planFields(input) {
  const horaAviso = input.asignadoA ? (input.hora || input.horaAviso) : null
  const at = horaAviso && localInstant(input.dia, horaAviso)
  return {
    dia: input.dia,
    hora: input.hora,
    horaAviso,
    asignadoA: input.asignadoA,
    nota: input.nota,
    aviso: reminder(at),
  }
}

async function requireOperator(loadOperators, area, id) {
  if (id && loadOperators && !(await loadOperators(area)).some(person => person.id === id)) {
    throw new HttpError(400, 'OPERADOR_NO_HABILITADO', 'El responsable ya no puede operar en esta área. Selecciona un empleado habilitado.')
  }
}

async function resolveTeam(loadOperators, area, destino) {
  const eligible = new Set((await loadOperators(area)).map(person => person.id))
  const recipients = destino.tipo === 'equipo' ? [...eligible] : destino.personas
  if (!recipients.length) throw new HttpError(409, 'EQUIPO_VACIO', 'El área todavía no tiene empleados con permiso de operador.')
  if (recipients.some(id => !eligible.has(id))) {
    throw new HttpError(400, 'OPERADOR_NO_HABILITADO', 'Uno o más empleados ya no pueden operar en esta área. Actualiza el personal y vuelve a elegir.')
  }
  if (recipients.length > 1000) throw new HttpError(400, 'GRUPO_DEMASIADO_GRANDE', 'Selecciona hasta 1000 personas.')
  return recipients.sort()
}

function output(record, includeEvents = false) {
  const value = record.toObject()
  delete value.revision
  delete value.diaOriginalGrupo
  delete value.responsableOriginalGrupo
  if (!includeEvents) delete value.eventos
  if (value.aviso) {
    const { programadoPara, estado, enviadoEn } = value.aviso
    value.aviso = { programadoPara, estado, enviadoEn }
  }
  if (value.foto) delete value.foto.clave
  value.rendimiento = rendimiento(value)
  return value
}

async function visible(actor, id, operation = 'ver', options = {}) {
  let query = Actividad.findById(id)
  if (options.events) query = query.select('+eventos')
  if (options.photo) query = query.select('+foto.clave')
  const record = await query
  if (record?.compartidaEn) return visible(actor, record.compartidaEn, operation, options)
  const own = record && responsables(record.asignadoA).includes(actor.id) && can(actor, record.area, operators)
  const allowed = record && (
    (operation === 'operar' && own) ||
    (operation === 'ejecutar' && (own || (record.asignadoA && can(actor, record.area, managers)))) ||
    (operation === 'gestionar' && can(actor, record.area, managers)) ||
    (operation === 'ver' && (own || can(actor, record.area, viewRoles)))
  )
  if (!allowed) throw notFound()
  if (['operar', 'ejecutar'].includes(operation) && record.estado === 'cancelada') throw conflict('Esta actividad fue cancelada por supervisión.')
  return record
}

async function apply(record, changes, log, conditional = {}) {
  const eventos = Array.isArray(log) ? { $each: log } : log
  const updated = await Actividad.findOneAndUpdate(
    { _id: record.id, revision: record.revision, ...conditional },
    { $set: changes, $inc: { revision: 1 }, $push: { eventos } },
    { returnDocument: 'after', runValidators: true },
  )
  if (!updated) throw conflict('La actividad cambió. Actualice la pantalla e inténtelo de nuevo.')
  return updated
}

async function list(actor, input) {
  const area = input.area
  requireArea(actor, area, ['Operador', ...viewRoles])
  const filtro = { area, compartidaEn: null }
  if (input.soloMias === 'true' || !can(actor, area, viewRoles)) filtro.asignadoA = actor.id
  if (input.soloProgramadas === 'true') filtro.origen = { $in: ['programada', 'rutina'] }
  if (input.estado === 'sin_asignar') {
    if (filtro.asignadoA) return []
    Object.assign(filtro, { estado: 'pendiente', asignadoA: null })
  } else if (input.estado) filtro.estado = input.estado
  if (input.dia) filtro.dia = input.dia
  else if (input.desde || input.hasta) {
    filtro.dia = { ...(input.desde && { $gte: input.desde }), ...(input.hasta && { $lte: input.hasta }) }
  } else filtro.$or = [{ dia: today() }, { estado: { $in: OPEN } }]
  const records = await Actividad.find(filtro).sort({ dia: 1, hora: 1, _id: 1 })
    .skip((input.pagina - 1) * input.limite).limit(input.limite)
  return records.map(record => output(record))
}

async function get(actor, id) {
  const record = await visible(actor, id, 'ver', { events: true })
  return output(record, true)
}

function filtroPersonal(actor) {
  const permittedAreas = areas.filter(area => can(actor, area, operators))
  if (!permittedAreas.length) {
    throw new HttpError(403, 'SIN_PERMISO', 'El historial personal requiere permiso de operador.')
  }
  return { compartidaEn: null, asignadoA: actor.id, area: { $in: permittedAreas } }
}

function filtroPorActividad({ area, maestraId, nombre }) {
  return maestraId ? { area, maestraId } : { area, maestraId: null, nombre }
}

function claveActividad(actividad) {
  return JSON.stringify(filtroPorActividad(actividad))
}

function agruparPromedios(personal, extra = {}) {
  const tiempo = { $ifNull: ['$milisegundosAprobados', '$milisegundosEfectivos'] }
  return [
    { $match: {
      ...personal, ...extra, dia: { $lte: today() }, estado: 'realizada', milisegundosEfectivos: { $gte: 0 },
    } },
    { $sort: { dia: 1, _id: 1 } },
    { $group: {
      _id: {
        area: '$area', maestraId: { $ifNull: ['$maestraId', null] },
        nombre: { $cond: ['$maestraId', null, '$nombre'] },
      },
      nombre: { $last: '$nombre' },
      realizadas: { $sum: 1 },
      promedioMilisegundos: { $avg: tiempo },
      totalMilisegundos: { $sum: tiempo },
      minimoMilisegundos: { $min: tiempo },
      maximoMilisegundos: { $max: tiempo },
    } },
  ]
}

async function averages(actor, { pagina, limite }) {
  const pipeline = agruparPromedios(filtroPersonal(actor))
  const offset = (pagina - 1) * limite

  const [result] = await Actividad.aggregate([
    ...pipeline,
    { $facet: {
      promedios: [
        { $sort: { '_id.area': 1, nombre: 1, _id: 1 } },
        { $skip: offset },
        { $limit: limite },
      ],
      conteo: [{ $count: 'total' }],
    } },
  ])
  return {
    promedios: result.promedios.map(({ _id, ...item }) => ({
      _id: claveActividad(_id), area: _id.area, ...item,
    })),
    total: result.conteo[0]?.total ?? 0,
  }
}

async function history(actor, { dia, desde, hasta, buscar, pagina, limite, incluirPromedios }) {
  const personal = filtroPersonal(actor)
  const hoy = today()
  const inicio = dia || desde
  const fin = dia || hasta
  const fechas = { $lte: fin && fin < hoy ? fin : hoy }
  if (inicio) fechas.$gte = inicio
  const filter = { ...personal, dia: fechas }
  if (buscar) {
    const match = buscarLiteral(buscar)
    filter.$or = [{ nombre: match }, { nota: match }, { 'referencia.id': match }]
  }
  const offset = (pagina - 1) * limite
  const total = await Actividad.countDocuments(filter)
  if (offset >= total) return { actividades: [], total, hayMas: false }

  const records = await Actividad.find(filter).sort({ dia: -1, hora: -1, _id: -1 })
    .skip(offset).limit(limite)
  const hayMas = offset + limite < total
  if (incluirPromedios === 'false') return { actividades: records.map(record => output(record)), total, hayMas }
  const grupos = new Map(records.map(record => [claveActividad(record), filtroPorActividad(record)]))
  const promedios = grupos.size
    ? await Actividad.aggregate(agruparPromedios(personal, { $or: [...grupos.values()] }))
    : []
  const promedioPorActividad = new Map(promedios.map(item => [claveActividad(item._id), item.promedioMilisegundos]))
  const actividades = records.map(record => ({
    ...output(record), promedioMilisegundos: promedioPorActividad.get(claveActividad(record)) ?? null,
  }))
  return { actividades, total, hayMas }
}

async function schedule(actor, input, loadOperators) {
  requireArea(actor, input.area, managers)
  await requireOperator(loadOperators, input.area, input.asignadoA)
  const master = await masters.snapshot(input.maestraId, input.area)
  requireFutureSchedule(input)
  const plan = planFields(input)
  const now = new Date()
  const record = await Actividad.create({
    ...master, ...plan, area: input.area, referencia: input.referencia,
    origen: 'programada', creadoPor: actor.id,
    eventos: [event(actor, 'programada', now)],
  })
  return output(record)
}

async function repeat(actor, input, key, loadOperators) {
  requireArea(actor, input.area, managers)
  const group = Boolean(input.destino)
  const huella = createHash('sha256').update(JSON.stringify(input)).digest('hex')
  const filter = { actor: actor.id, clave: key }
  let series = await Serie.findOne(filter)
  if (!series) {
    const { dias, destino, ...scheduleInput } = input
    let recipients
    if (group) {
      recipients = await resolveTeam(loadOperators, input.area, destino)
      if (recipients.length * dias > 1000) {
        throw new HttpError(400, 'GRUPO_DEMASIADO_GRANDE', 'Reduce los días o selecciona menos personas. El máximo es de 1000 asignaciones por programación.')
      }
    } else {
      await requireOperator(loadOperators, input.area, scheduleInput.asignadoA)
    }
    const master = await masters.snapshot(input.maestraId, input.area)
    requireFutureSchedule(input)
    const entry = { ...filter, huella, definicion: { master, scheduleInput, dias, recipients } }
    try {
      series = await Serie.create(entry)
    } catch (error) {
      if (error.code !== 11000) throw error
      series = await Serie.findOne(filter)
      if (!series) throw error
    }
  }
  if (series.huella !== huella) throw conflict('Esta clave de idempotencia ya se usó para otra programación.')

  const { master, scheduleInput, dias, recipients } = series.definicion
  const firstDay = DateTime.fromISO(scheduleInput.dia, { zone: ZONE })
  const operations = Array.from({ length: dias }, (_, offset) => {
    const day = firstDay.plus({ days: offset }).toISODate()
    const identity = recipients
      ? { grupoId: series._id, diaOriginalGrupo: day }
      : { serieId: series._id, diaOriginalSerie: day }
    const plan = planFields({ ...scheduleInput, dia: day, asignadoA: recipients?.length === 1 ? recipients[0] : recipients ?? scheduleInput.asignadoA })
    return {
      updateOne: {
        filter: identity,
        update: {
          $setOnInsert: {
            ...identity, ...plan, ...master, area: scheduleInput.area, referencia: scheduleInput.referencia,
            estado: 'pendiente', origen: dias > 1 ? 'rutina' : 'programada', creadoPor: actor.id,
            createdAt: series.createdAt, updatedAt: series.createdAt,
            eventos: [event(actor, 'programada', series.createdAt)],
          },
        },
        upsert: true,
        timestamps: false,
      },
    }
  })

  try {
    await Actividad.bulkWrite(operations, { ordered: false })
  } catch (error) {
    if (error.code !== 11000 || error.writeErrors?.some(write => write.code !== 11000)) throw error
    await Actividad.bulkWrite(operations, { ordered: false })
  }
  if (recipients) return { grupoId: series.id, total: operations.length, personas: recipients.length }
  return { serieId: series.id, total: operations.length }
}

async function startOwn(actor, input, origin) {
  requireArea(actor, input.area, operators)
  const activity = input.maestraId ? await masters.snapshot(input.maestraId, input.area) : { nombre: input.nombre }
  const now = new Date()
  const referenciaTiempo = await referencias.snapshot(activity, now)
  const record = await Actividad.create({
    ...activity, area: input.area, referencia: input.referencia, nota: input.nota,
    origen: origin, dia: today(), asignadoA: actor.id, creadoPor: actor.id,
    estado: 'en_curso', primerInicioEn: now, tramoInicioEn: now, iniciadaPor: actor.id, referenciaTiempo,
    eventos: [event(actor, origin === 'imprevista' ? 'inicio_imprevisto' : 'iniciada', now)],
  })
  return output(record)
}

async function reschedule(actor, id, input, loadOperators) {
  const record = await visible(actor, id, 'gestionar')
  requireSinSolicitudCancelacion(record)
  if (record.estado !== 'pendiente') throw conflict('Solo se puede reprogramar una actividad pendiente.')
  const asignadoA = input.destino ? await resolveTeam(loadOperators, record.area, input.destino) : input.asignadoA
  if (!input.destino) await requireOperator(loadOperators, record.area, asignadoA)
  requireFutureSchedule(input)
  const plan = planFields({ ...input, asignadoA: Array.isArray(asignadoA) && asignadoA.length === 1 ? asignadoA[0] : asignadoA })
  if (JSON.stringify(record.asignadoA) === JSON.stringify(plan.asignadoA) && record.dia === plan.dia && record.horaAviso === plan.horaAviso) {
    delete plan.aviso
  }
  const prior = {
    dia: record.dia, hora: record.hora, horaAviso: record.horaAviso, asignadoA: record.asignadoA,
  }
  return output(await apply(record, plan, event(actor, 'reprogramada', new Date(), { datos: prior })))
}

async function start(actor, id) {
  const record = await visible(actor, id, 'ejecutar')
  requireSinSolicitudCancelacion(record)
  if (record.estado === 'en_curso') return output(record)
  if (record.estado !== 'pendiente' && record.estado !== 'pausada') {
    throw conflict('La actividad no está disponible para iniciar.')
  }
  const now = new Date()
  if (record.estado === 'pendiente' && record.dia > today()) {
    throw conflict('El turno de esta actividad aún no llega. Solicite una reprogramación si debe adelantarla.')
  }
  const changes = { estado: 'en_curso', primerInicioEn: record.primerInicioEn || now, tramoInicioEn: now, aviso: null }
  if (!record.primerInicioEn) {
    changes.iniciadaPor = actor.id
    changes.referenciaTiempo = await referencias.snapshot(record, now)
  }
  return output(await apply(record, changes, event(actor, record.estado === 'pausada' ? 'reanudada' : 'iniciada', now)))
}

function effective(record, now) {
  return record.milisegundosEfectivos + (record.tramoInicioEn ? Math.max(0, +now - +record.tramoInicioEn) : 0)
}

function cambiosPausa(record, now) {
  return { estado: 'pausada', tramoInicioEn: null, milisegundosEfectivos: effective(record, now) }
}

async function pause(actor, id, motivo) {
  const record = await visible(actor, id, 'operar')
  if (record.estado === 'pausada') return output(record)
  if (record.estado !== 'en_curso') throw conflict('Solo se puede pausar una actividad en curso.')
  const now = new Date()
  return output(await apply(record, cambiosPausa(record, now), event(actor, 'pausada', now, { motivo })))
}

function requireSinSolicitudCancelacion(record) {
  if (record.solicitudCancelacion?.estado === 'pendiente') throw conflict('La solicitud de cancelación está pendiente de un administrador.')
}

function cambiosCancelacion(record, now, motivo) {
  return {
    estado: 'cancelada', canceladaEn: now, motivoCancelacion: motivo,
    tramoInicioEn: null, milisegundosEfectivos: effective(record, now), aviso: null,
  }
}

async function cancel(actor, id, motivo) {
  const record = await visible(actor, id, 'gestionar')
  requireSinSolicitudCancelacion(record)
  if (record.estado === 'cancelada') return output(record)
  if (record.estado === 'realizada') throw conflict('Una actividad realizada no se puede cancelar.')
  const now = new Date()
  return output(await apply(record, cambiosCancelacion(record, now, motivo), event(actor, 'cancelada', now, {
    motivo, datos: { estadoAnterior: record.estado },
  })))
}

async function solicitarCancelacion(actor, id, motivo) {
  const record = await visible(actor, id, 'operar')
  if (record.estado === 'realizada') throw conflict('Una actividad realizada no se puede cancelar.')
  if (record.solicitudCancelacion?.estado === 'pendiente' && record.solicitudCancelacion.motivo === motivo) return output(record)
  requireSinSolicitudCancelacion(record)
  const now = new Date()
  const solicitudCancelacion = { id: randomUUID(), estado: 'pendiente', solicitadaPor: actor.id, solicitadaEn: now, motivo }
  const eventos = []
  const enCurso = record.estado === 'en_curso'
  if (enCurso) eventos.push(event(actor, 'pausada', now, { motivo: 'Solicitud de cancelación' }))
  eventos.push(event(actor, 'cancelacion_solicitada', now, { motivo, datos: { solicitudId: solicitudCancelacion.id } }))
  return output(await apply(record, { ...(enCurso ? cambiosPausa(record, now) : {}), solicitudCancelacion }, eventos))
}

async function resolverCancelacion(actor, id, { solicitudId, decision, motivo }) {
  const record = await visible(actor, id, 'gestionar')
  requireArea(actor, record.area, ['Administrar'])
  const solicitud = record.solicitudCancelacion
  if (responsables(record.asignadoA).includes(actor.id) || solicitud?.solicitadaPor === actor.id) throw conflict('Otro administrador debe resolver esta solicitud.')
  if (solicitud?.id !== solicitudId) throw conflict('La solicitud ya cambió.')
  const aprobada = decision === 'aprobar'
  const estado = aprobada ? 'aprobada' : 'rechazada'
  if (solicitud.estado === estado && solicitud.resueltaPor === actor.id) return output(record)
  if (solicitud.estado !== 'pendiente' || ['realizada', 'cancelada'].includes(record.estado)) throw conflict('La solicitud ya no está pendiente.')
  const now = new Date()
  const cambios = {
    'solicitudCancelacion.estado': estado, 'solicitudCancelacion.resueltaPor': actor.id,
    'solicitudCancelacion.resueltaEn': now, 'solicitudCancelacion.motivoResolucion': motivo,
  }
  const eventos = [event(actor, aprobada ? 'cancelacion_aprobada' : 'cancelacion_rechazada', now, { motivo, datos: { solicitudId } })]
  if (aprobada) {
    Object.assign(cambios, cambiosCancelacion(record, now, solicitud.motivo))
    eventos.push(event(actor, 'cancelada', now, { motivo: solicitud.motivo, datos: { estadoAnterior: record.estado, solicitudId } }))
  }
  return output(await apply(record, cambios, eventos))
}

async function undo(actor, id) {
  const record = await visible(actor, id, 'operar')
  const now = new Date()
  if ((record.iniciadaPor && record.iniciadaPor !== actor.id) || record.estado !== 'en_curso' ||
      !record.tramoInicioEn || +record.tramoInicioEn !== +record.primerInicioEn ||
      record.milisegundosEfectivos !== 0 || +now - +record.tramoInicioEn > 30000) {
    throw conflict('Este inicio ya no se puede deshacer.')
  }
  const changes = { estado: 'pendiente', iniciadaPor: null, primerInicioEn: null, tramoInicioEn: null, referenciaTiempo: null, aviso: null }
  return output(await apply(record, changes, event(actor, 'inicio_deshecho', now, { datos: { inicio: record.primerInicioEn } })))
}

async function snooze(actor, id, input) {
  const record = await visible(actor, id, 'operar')
  requireSinSolicitudCancelacion(record)
  if (record.estado !== 'pendiente' || record.dia !== today()) {
    throw conflict('Solo se puede aplazar el aviso de una actividad pendiente de hoy.')
  }
  const now = new Date()
  const at = new Date(+now + input.minutos * 60000)
  if (DateTime.fromJSDate(at, { zone: ZONE }).toISODate() !== record.dia) {
    throw conflict('El nuevo aviso queda fuera de la fecha programada.')
  }
  const changes = { aviso: reminder(at) }
  const datos = { anterior: record.aviso?.programadoPara, nueva: at, detalle: input.detalle }
  return output(await apply(record, changes, event(actor, 'aplazada', now, { motivo: input.motivo, datos })))
}

async function close(actor, id, input) {
  const record = await visible(actor, id, 'ejecutar')
  requireSinSolicitudCancelacion(record)
  if (['evidencia_pendiente', 'realizada'].includes(record.estado)) {
    if ((input.cantidad ?? null) !== record.cantidad || input.resultado !== record.resultado) {
      throw conflict('La actividad ya tiene otro resultado registrado.')
    }
    return output(record)
  }
  if (record.estado !== 'en_curso' && record.estado !== 'pausada') {
    throw conflict('Debe iniciar la actividad antes de finalizarla.')
  }
  if (Boolean(record.unidad) !== (input.cantidad !== undefined)) {
    throw new HttpError(400, 'CANTIDAD_INVALIDA', record.unidad
      ? `Registre la cantidad en ${record.unidad}.`
      : 'Esta maestra no tiene una unidad definida.')
  }
  const now = new Date()
  return output(await apply(record, {
    estado: 'evidencia_pendiente', cerradaPor: actor.id, cierreEn: now, tramoInicioEn: null, aviso: null,
    milisegundosEfectivos: effective(record, now), cantidad: input.cantidad ?? null,
    resultado: input.resultado,
  }, event(actor, 'cierre_pendiente_de_foto', now)))
}

module.exports = {
  list, get, history, averages, schedule, repeat, startOwn, reschedule, start, pause, cancel, undo, snooze, close,
  visible, apply, event, output, solicitarCancelacion, resolverCancelacion, requireSinSolicitudCancelacion,
}
