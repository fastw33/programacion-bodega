const { DateTime } = require('luxon')
const { Actividad } = require('./actividad.model')
const { can, requireArea, viewRoles } = require('../../middlewares/auth')
const { HttpError } = require('../../shared/errors')
const { areas, buscarLiteral, today, ZONE } = require('../../shared/validation')

const ordenEstados = ['en_curso', 'pausada', 'evidencia_pendiente', 'sin_asignar', 'pendiente', 'realizada', 'cancelada']
const abiertas = ['en_curso', 'pausada', 'evidencia_pendiente']

function filtroFecha(dia, hoy) {
  const fecha = DateTime.fromISO(dia, { zone: ZONE })
  const opciones = [
    { dia },
    { estado: 'realizada', cierreEn: { $gte: fecha.toJSDate(), $lt: fecha.plus({ days: 1 }).toJSDate() } },
  ]
  if (dia === hoy) opciones.push({ dia: { $lt: dia }, estado: { $in: abiertas } })
  return { $or: opciones }
}

async function seguimiento(actor, input) {
  const permitidas = areas.filter(area => can(actor, area, viewRoles))
  if (!permitidas.length) throw new HttpError(403, 'SIN_PERMISO', 'El seguimiento requiere permiso de programación.')
  if (input.area) requireArea(actor, input.area, viewRoles)
  const hoy = today()
  const dia = input.dia || hoy
  if (dia > hoy) throw new HttpError(400, 'DIA_FUTURO', 'Selecciona hoy o una fecha anterior para el seguimiento.')

  const filtro = {}
  if (input.responsable) filtro.asignadoA = input.responsable
  if (input.buscar) {
    const literal = buscarLiteral(input.buscar)
    filtro.$or = [{ nombre: literal }, { nota: literal }, { 'referencia.id': literal }]
  }
  const detalle = input.estado ? { ...filtro, estadoSeguimiento: input.estado } : filtro
  const [resultado] = await Actividad.aggregate([
    { $match: { compartidaEn: null, area: input.area || { $in: permitidas }, ...filtroFecha(dia, hoy) } },
    { $project: {
      nombre: 1, area: 1, asignadoA: 1, dia: 1, hora: 1, origen: 1, estado: 1, grupoId: 1,
      unidad: 1, cantidad: 1, iniciadaPor: 1, cerradaPor: 1, finalizadaPor: 1,
      'solicitudCancelacion.estado': 1, 'aviso.programadoPara': 1,
      nota: 1, referencia: 1, primerInicioEn: 1, tramoInicioEn: 1, cierreEn: 1,
      milisegundosEfectivos: 1, milisegundosAprobados: 1,
      estadoSeguimiento: { $cond: [
        { $and: [{ $eq: ['$estado', 'pendiente'] }, { $in: [{ $ifNull: ['$asignadoA', null] }, [null, '']] }] },
        'sin_asignar', '$estado',
      ] },
    } },
    { $facet: {
      conteos: [{ $match: filtro }, { $group: { _id: '$estadoSeguimiento', total: { $sum: 1 } } }],
      responsables: [
        { $unwind: '$asignadoA' },
        { $match: { asignadoA: { $type: 'string', $ne: '' } } },
        { $group: { _id: '$asignadoA' } },
        { $sort: { _id: 1 } },
      ],
      actividades: [
        { $match: detalle },
        { $set: { prioridad: { $indexOfArray: [ordenEstados, '$estadoSeguimiento'] } } },
        { $sort: { prioridad: 1, dia: -1, hora: 1, primerInicioEn: -1, _id: -1 } },
        { $skip: (input.pagina - 1) * input.limite },
        { $limit: input.limite },
        { $unset: ['prioridad', 'estadoSeguimiento'] },
      ],
    } },
  ])

  const conteos = Object.fromEntries(resultado.conteos.map(({ _id, total }) => [_id, total]))
  const totalGeneral = Object.values(conteos).reduce((suma, total) => suma + total, 0)
  return {
    dia, actualizadoEn: new Date(), conteos, totalGeneral,
    total: input.estado ? conteos[input.estado] ?? 0 : totalGeneral,
    responsables: resultado.responsables.map(row => row._id), actividades: resultado.actividades,
  }
}

module.exports = { seguimiento }
