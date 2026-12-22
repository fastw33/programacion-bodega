const { randomUUID } = require('node:crypto')
const { DateTime } = require('luxon')
const { Actividad, responsables } = require('../actividades/actividad.model')
const actividades = require('../actividades/actividad.service')
const { can, requireArea } = require('../../middlewares/auth')
const { areas, today, ZONE } = require('../../shared/validation')
const { conflict, HttpError } = require('../../shared/errors')
const { CUATRO_HORAS, tiempoEfectivo, esperado, rendimiento, calificacion, motivoAtipico } = require('./rendimiento.calculo')

const gestores = ['Supervisor', 'Administrar']

async function miDia(actor, { dia = today(), pagina, limite }) {
  const permitidas = areas.filter(area => can(actor, area, ['Operador']))
  if (!permitidas.length) throw new HttpError(403, 'SIN_PERMISO', 'El rendimiento personal requiere permiso de operador.')
  if (dia > today()) throw new HttpError(400, 'DIA_FUTURO', 'Selecciona hoy o una fecha anterior.')
  const fecha = DateTime.fromISO(dia, { zone: ZONE })
  const inicio = fecha.toJSDate()
  const fin = fecha.plus({ days: 1 }).toJSDate()
  const personal = { compartidaEn: null, asignadoA: actor.id, area: { $in: permitidas } }
  const [registros, exigibles, cumplidas] = await Promise.all([
    Actividad.find({ ...personal, estado: 'realizada', $or: [
      { cierreEn: { $gte: inicio, $lt: fin } }, { dia, cierreEn: null },
    ] }).select('nombre area cierreEn unidad cantidad cantidadValidada cantidadValidadaEn referenciaTiempo estado milisegundosEfectivos milisegundosAprobados')
      .sort({ cierreEn: -1, _id: -1 }).lean(),
    Actividad.countDocuments({ ...personal, dia, origen: { $in: ['programada', 'rutina'] }, estado: { $ne: 'cancelada' } }),
    Actividad.countDocuments({ ...personal, dia, origen: { $in: ['programada', 'rutina'] }, estado: 'realizada', $or: [
      { 'foto.guardadaEn': { $lt: fin } }, { 'foto.guardadaEn': { $exists: false }, cierreEn: { $lt: fin } },
    ] }),
  ])
  let posibles = 0
  let registrado = 0
  let medido = 0
  let referencia = 0
  for (const actividad of registros) {
    const tiempo = tiempoEfectivo(actividad)
    registrado += tiempo
    if (rendimiento(actividad).estado === 'evaluada') {
      posibles += 1
      medido += tiempo
      referencia += esperado(actividad)
    }
  }
  const offset = (pagina - 1) * limite
  const actividadesDia = registros.slice(offset, offset + limite).map(actividad => ({
    _id: actividad._id, nombre: actividad.nombre, area: actividad.area, cierreEn: actividad.cierreEn,
    tiempoMilisegundos: tiempoEfectivo(actividad), rendimiento: rendimiento(actividad),
  }))
  return {
    dia, realizadas: registros.length, evaluadas: posibles, registradoMilisegundos: registrado,
    ...calificacion({ registrado, medido, referencia, exigibles, cumplidas }), exigibles, cumplidas,
    actividades: actividadesDia,
  }
}

async function solicitada(actor, id, input) {
  const registro = await actividades.visible(actor, id, 'operar')
  if (registro.estado !== 'realizada') throw conflict('Finaliza la actividad con evidencia antes de solicitar una corrección.')
  if (registro.correccionTiempo?.estado === 'pendiente') throw conflict('Esta actividad ya tiene una corrección pendiente.')
  const propuestaMilisegundos = input.segundos * 1000
  if (propuestaMilisegundos === tiempoEfectivo(registro)) throw conflict('Indica un tiempo diferente al registrado.')
  const now = new Date()
  const correccionTiempo = {
    id: randomUUID(), estado: 'pendiente', solicitadaPor: actor.id, solicitadaEn: now,
    propuestaMilisegundos, motivo: input.motivo,
  }
  const log = actividades.event(actor, 'correccion_solicitada', now, {
    motivo: input.motivo, datos: { solicitudId: correccionTiempo.id, propuestaMilisegundos },
  })
  return actividades.output(await actividades.apply(registro, { correccionTiempo }, log))
}

async function supervisada(actor, id) {
  const registro = await actividades.visible(actor, id, 'gestionar')
  if (responsables(registro.asignadoA).includes(actor.id)) throw conflict('Otra persona de supervisión debe revisar esta actividad.')
  if (registro.estado !== 'realizada') throw conflict('La actividad sigue abierta.')
  return registro
}

async function resuelta(actor, id, input) {
  const registro = await supervisada(actor, id)
  const solicitud = registro.correccionTiempo
  if (solicitud?.estado !== 'pendiente' || solicitud.id !== input.solicitudId) throw conflict('La solicitud ya cambió.')
  const now = new Date()
  const aprobada = input.decision === 'aprobar'
  const cambios = {
    'correccionTiempo.estado': aprobada ? 'aprobada' : 'rechazada', 'correccionTiempo.resueltaPor': actor.id,
    'correccionTiempo.resueltaEn': now, 'correccionTiempo.motivoResolucion': input.motivo,
  }
  if (aprobada) {
    cambios.milisegundosAprobados = solicitud.propuestaMilisegundos
    cambios.anomaliaTiempo = motivoAtipico({ ...registro.toObject(), milisegundosAprobados: cambios.milisegundosAprobados })
    cambios.tiempoRevisadoEn = null
  }
  const log = actividades.event(actor, aprobada ? 'correccion_aprobada' : 'correccion_rechazada', now, {
    motivo: input.motivo, datos: {
      solicitudId: solicitud.id, originalMilisegundos: registro.milisegundosEfectivos,
      anteriorMilisegundos: tiempoEfectivo(registro), propuestaMilisegundos: solicitud.propuestaMilisegundos,
    },
  })
  return actividades.output(await actividades.apply(registro, cambios, log))
}

async function cantidadValidada(actor, id, { cantidad, cantidadVerificada = cantidad, motivo }) {
  const registro = await supervisada(actor, id)
  if (!registro.unidad || cantidad !== registro.cantidad) throw conflict('La cantidad registrada cambió. Actualiza el detalle.')
  if (registro.cantidadValidadaEn) return actividades.output(registro)
  const now = new Date()
  const anomalia = motivoAtipico({ ...registro.toObject(), cantidadValidada: cantidadVerificada })
  const cambios = { cantidadValidadaEn: now, cantidadValidada: cantidadVerificada, anomaliaTiempo: anomalia }
  if (anomalia !== registro.anomaliaTiempo) cambios.tiempoRevisadoEn = null
  return actividades.output(await actividades.apply(registro, cambios,
    actividades.event(actor, 'cantidad_validada', now, { motivo, datos: { cantidad, cantidadVerificada } })))
}

async function tiempoRevisado(actor, id, { motivo }) {
  const registro = await supervisada(actor, id)
  if (!registro.anomaliaTiempo || registro.tiempoRevisadoEn) throw conflict('El tiempo ya fue revisado.')
  const now = new Date()
  return actividades.output(await actividades.apply(registro, { tiempoRevisadoEn: now },
    actividades.event(actor, 'tiempo_revisado', now, { motivo })))
}

function motivosRevision(row, limite, puedeValidarCancelacion) {
  const motivos = []
  if (puedeValidarCancelacion && row.solicitudCancelacion?.estado === 'pendiente') motivos.push('cancelacion')
  if (row.correccionTiempo?.estado === 'pendiente') motivos.push('correccion')
  if (row.estado === 'realizada' && row.unidad && row.cantidad != null && !row.cantidadValidadaEn) motivos.push('cantidad')
  if (row.anomaliaTiempo && !row.tiempoRevisadoEn) motivos.push(row.anomaliaTiempo)
  if (row.estado === 'en_curso' && row.tramoInicioEn < limite) motivos.push('cronometro_abierto')
  return motivos
}

async function bandeja(actor, { area, pagina, limite }) {
  requireArea(actor, area, gestores)
  const puedeValidarCancelacion = can(actor, area, ['Administrar'])
  const corte = new Date(Date.now() - CUATRO_HORAS)
  const filtro = { area, $or: [
    ...(puedeValidarCancelacion ? [{ 'solicitudCancelacion.estado': 'pendiente' }] : []),
    { 'correccionTiempo.estado': 'pendiente' },
    { estado: 'realizada', unidad: { $type: 'string' }, cantidad: { $type: 'number' }, cantidadValidadaEn: null },
    { anomaliaTiempo: { $type: 'string' }, tiempoRevisadoEn: null },
    { estado: 'en_curso', tramoInicioEn: { $lt: corte } },
  ] }
  const [total, registros] = await Promise.all([
    Actividad.countDocuments(filtro),
    Actividad.find(filtro).sort({ updatedAt: -1, _id: -1 }).skip((pagina - 1) * limite).limit(limite),
  ])
  const personas = [...new Set(registros.flatMap(row => responsables(row.asignadoA)))]
  const desde = new Date(Date.now() - 7 * 86400000)
  const correccion = { tipo: 'correccion_solicitada', fecha: { $gte: desde } }
  const frecuencia = personas.length ? await Actividad.aggregate([
    { $match: { area, asignadoA: { $in: personas }, eventos: { $elemMatch: correccion } } },
    { $unwind: '$eventos' }, { $match: { 'eventos.tipo': correccion.tipo, 'eventos.fecha': correccion.fecha } },
    { $group: { _id: '$eventos.actor', total: { $sum: 1 } } },
  ]) : []
  const totales = new Map(frecuencia.map(row => [row._id, row.total]))
  return {
    total, revisiones: registros.map(row => ({
      ...actividades.output(row), motivos: motivosRevision(row, corte, puedeValidarCancelacion), solicitudesRecientes: totales.get(row.correccionTiempo?.solicitadaPor ?? row.asignadoA) ?? 0,
    })),
  }
}

module.exports = { miDia, solicitada, resuelta, bandeja, cantidadValidada, tiempoRevisado }
