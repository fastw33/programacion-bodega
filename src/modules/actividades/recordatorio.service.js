const { randomUUID } = require('node:crypto')
const { Actividad } = require('./actividad.model')

const MAX_ATTEMPTS = 5
const avisoPendiente = {
  estado: 'pendiente',
  compartidaEn: null,
  primerInicioEn: null,
  cierreEn: null,
  'solicitudCancelacion.estado': { $ne: 'pendiente' },
}

async function runReminderBatch(send, now = new Date()) {
  await Actividad.updateMany({
    estado: 'pendiente', 'aviso.venceEn': { $lte: now }, 'aviso.estado': { $in: ['pendiente', 'procesando'] },
  }, { $set: { 'aviso.estado': 'agotado' }, $unset: { 'aviso.reserva': '', 'aviso.reservaHasta': '' } })
  await Actividad.updateMany({
    estado: 'pendiente', 'aviso.estado': 'procesando', 'aviso.reservaHasta': { $lte: now },
    'aviso.intentos': { $gte: MAX_ATTEMPTS },
  }, { $set: { 'aviso.estado': 'agotado' }, $unset: { 'aviso.reserva': '', 'aviso.reservaHasta': '' } })

  for (let index = 0; index < 10; index++) {
    const reservation = randomUUID()
    const activity = await Actividad.findOneAndUpdate({
      ...avisoPendiente,
      asignadoA: { $type: 'string' },
      'aviso.venceEn': { $gt: now },
      'aviso.intentos': { $lt: MAX_ATTEMPTS },
      $or: [
        { 'aviso.estado': 'pendiente', 'aviso.intentoDesde': { $lte: now } },
        { 'aviso.estado': 'procesando', 'aviso.reservaHasta': { $lte: now } },
      ],
    }, {
      $set: {
        'aviso.estado': 'procesando',
        'aviso.reserva': reservation,
        'aviso.reservaHasta': new Date(Date.now() + 30000),
      },
      $inc: { 'aviso.intentos': 1 },
    }, { sort: { 'aviso.intentoDesde': 1, _id: 1 }, returnDocument: 'after' })
    if (!activity) return

    const filter = {
      ...avisoPendiente, _id: activity.id, 'aviso.id': activity.aviso.id,
      'aviso.reserva': reservation, 'aviso.venceEn': { $gt: new Date() },
    }
    if (!await Actividad.exists(filter)) continue
    const done = { $unset: { 'aviso.reserva': '', 'aviso.reservaHasta': '', 'aviso.ultimoError': '' } }
    try {
      await send(activity)
    } catch (error) {
      const retryAt = new Date(Date.now() + 30000 * activity.aviso.intentos)
      const exhausted = activity.aviso.intentos >= MAX_ATTEMPTS || retryAt >= activity.aviso.venceEn
      console.warn(JSON.stringify({
        event: 'recordatorio_envio_fallido', actividadId: activity.id, status: error?.status,
        intento: activity.aviso.intentos, agotado: exhausted,
      }))
      await Actividad.updateOne(filter, {
        $set: { 'aviso.estado': exhausted ? 'agotado' : 'pendiente', 'aviso.intentoDesde': retryAt, 'aviso.ultimoError': 'envio' },
        $unset: { 'aviso.reserva': '', 'aviso.reservaHasta': '' },
      })
      continue
    }
    await Actividad.updateOne(filter, {
      ...done, $set: { 'aviso.estado': 'enviado', 'aviso.enviadoEn': new Date() },
    })
  }
}

function startReminderWorker(send) {
  if (!send) return async () => {}
  let running = null
  function tick() {
    if (running) return
    running = runReminderBatch(send).catch(error => {
      console.error(JSON.stringify({ event: 'error_recordatorios', name: error.name }))
    }).finally(() => { running = null })
  }
  const timer = setInterval(tick, 15000)
  timer.unref()
  tick()
  return async () => {
    clearInterval(timer)
    await running
  }
}

module.exports = { runReminderBatch, startReminderWorker }
