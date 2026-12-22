const { responsables } = require('../modules/actividades/actividad.model')

function createNotifications(config) {
  if (!config.NOTIFICATIONS_URL) return null
  return async activity => {
    const activityId = activity.id
    const response = await fetch(config.NOTIFICATIONS_URL, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: {
        Authorization: `Bearer ${config.NOTIFICATIONS_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        to_ids: responsables(activity.asignadoA),
        type: 'programacion_bodega_recordatorio',
        title: 'Actividad pendiente',
        body: 'Abre Mi turno para iniciar o aplazar.',
        target: {
          type: 'actividad_bodega',
          url: `/programacion-bodega/mi-turno?actividad=${activityId}`,
          params: { actividadId: activityId },
        },
        dedupeKey: `programacion-bodega:${activity.aviso.id}`,
      }),
    })
    const ok = response.ok
    await response.body?.cancel()
    if (!ok) {
      const error = new Error('Notificaciones rechazó el envío')
      error.status = response.status
      throw error
    }
  }
}

module.exports = { createNotifications }
