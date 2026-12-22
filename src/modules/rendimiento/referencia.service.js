const Referencia = require('./referencia.model')
const Maestra = require('../maestras/maestra.model')
const { Actividad } = require('../actividades/actividad.model')
const { can } = require('../../middlewares/auth')
const { conflict, notFound } = require('../../shared/errors')
const { tiempoEfectivo } = require('./rendimiento.calculo')

async function maestraSupervisada(actor, id) {
  const maestra = await Maestra.findById(id).lean()
  if (!maestra || !can(actor, maestra.area, ['Supervisor', 'Administrar'])) throw notFound()
  return maestra
}

async function vigente(maestraId, now = new Date()) {
  return Referencia.findOne({ maestraId, vigenteDesde: { $lte: now } }).sort({ version: -1 }).lean()
}

async function snapshot({ maestraId, unidad }, now) {
  if (!maestraId) return null
  const actual = await vigente(maestraId, now)
  if (!actual || actual.unidad !== (unidad || null)) return null
  return {
    referenciaId: actual._id, version: actual.version,
    rangos: actual.rangos.map(({ desde, hasta, milisegundos }) => ({ desde, hasta, milisegundos })),
  }
}

function filtroMuestras(maestra, actor, rango) {
  const filtro = {
    maestraId: maestra._id, area: maestra.area, unidad: maestra.unidad ?? null, estado: 'realizada',
    asignadoA: { $nin: [null, actor.id], $exists: true, $not: { $type: 'array' } }, 'foto.guardadaEn': { $exists: true },
    'correccionTiempo.estado': { $ne: 'pendiente' },
    $and: [{ $or: [{ anomaliaTiempo: null }, { tiempoRevisadoEn: { $type: 'date' } }] }],
    $or: [{ milisegundosAprobados: { $gt: 0 } }, { milisegundosAprobados: null, milisegundosEfectivos: { $gt: 0 } }],
  }
  if (maestra.unidad) {
    filtro.cantidadValidadaEn = { $type: 'date' }
    if (rango?.desde != null) {
      const limites = { $gte: rango.desde, $lte: rango.hasta }
      filtro.$and.push({ $or: [{ cantidadValidada: limites }, { cantidadValidada: null, cantidad: limites }] })
    }
  }
  return filtro
}

function mediana(valores) {
  const orden = valores.toSorted((a, b) => a - b)
  const mitad = Math.floor(orden.length / 2)
  return orden.length % 2 ? orden[mitad] : (orden[mitad - 1] + orden[mitad]) / 2
}

async function calibracion(actor, maestraId, { pagina, limite }) {
  const maestra = await maestraSupervisada(actor, maestraId)
  const filtro = filtroMuestras(maestra, actor)
  const [actual, total, registros] = await Promise.all([
    vigente(maestraId), Actividad.countDocuments(filtro),
    Actividad.find(filtro).select('dia cierreEn asignadoA cantidad cantidadValidada milisegundosEfectivos milisegundosAprobados')
      .sort({ cierreEn: -1, _id: -1 }).skip((pagina - 1) * limite).limit(limite).lean(),
  ])
  return {
    actual, total,
    muestras: registros.map(({ _id, dia, asignadoA, cantidad, cantidadValidada, ...valor }) => ({
      _id, dia, asignadoA, cantidad: cantidadValidada ?? cantidad, milisegundos: tiempoEfectivo(valor),
    })),
  }
}

async function aprobar(actor, maestraId, input) {
  const maestra = await maestraSupervisada(actor, maestraId)
  if (!maestra.activa) throw conflict('Activa la maestra antes de aprobar una referencia.')
  if (Boolean(maestra.unidad) !== (input.desde != null)) {
    throw conflict(maestra.unidad ? 'Indica el rango de cantidades comparable.' : 'Esta actividad usa un tiempo fijo por ejecución.')
  }
  const actual = await vigente(maestraId)
  if ((actual?.version ?? 0) !== input.versionAnterior) throw conflict('La referencia cambió. Recarga la calibración.')
  const vigentes = actual && actual.unidad === maestra.unidad ? actual.rangos : []
  const demasRangos = vigentes.filter(rango => rango.desde !== input.desde || rango.hasta !== input.hasta)
  if (demasRangos.some(rango => input.desde <= rango.hasta && rango.desde <= input.hasta)) {
    throw conflict('El rango se cruza con una referencia vigente. Usa el rango exacto para reemplazarla.')
  }
  if (demasRangos.length >= 20) throw conflict('Esta maestra alcanzó el máximo de 20 rangos de cantidad.')

  const registros = await Actividad.find({ ...filtroMuestras(maestra, actor, input), _id: { $in: input.muestras } })
    .select('asignadoA cantidad cantidadValidada milisegundosEfectivos milisegundosAprobados').lean()
  if (registros.length !== input.muestras.length) throw conflict('Una o más muestras ya no cumplen las condiciones de calibración.')
  const muestras = registros.map(row => ({
    actividadId: row._id, persona: row.asignadoA, milisegundos: tiempoEfectivo(row), cantidad: row.cantidadValidada ?? row.cantidad,
  }))
  const personas = new Map()
  for (const muestra of muestras) {
    if (!personas.has(muestra.persona)) personas.set(muestra.persona, [])
    personas.get(muestra.persona).push(muestra.milisegundos)
  }
  if (personas.size < 3 && !input.observadas) {
    throw conflict('Incluye tres operadores o confirma que las ejecuciones fueron observadas por supervisión.')
  }
  const milisegundos = Math.round(mediana([...personas.values()].map(mediana)))
  const now = new Date()
  const rango = {
    desde: input.desde, hasta: input.hasta, motivo: input.motivo, observadas: input.observadas,
    milisegundos, muestras, aprobadoPor: actor.id, aprobadoEn: now,
  }
  try {
    return await Referencia.create({
      maestraId, area: maestra.area, version: input.versionAnterior + 1, unidad: maestra.unidad ?? null,
      vigenteDesde: now, rangos: [...demasRangos, rango].sort((a, b) => a.desde - b.desde),
    })
  } catch (error) {
    if (error.code === 11000) throw conflict('La referencia cambió. Recarga la calibración.')
    throw error
  }
}

module.exports = { calibracion, aprobar, snapshot }
