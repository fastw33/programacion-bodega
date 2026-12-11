const { z } = require('zod')
const { personalId } = require('../shared/validation')
const { HttpError } = require('../shared/errors')

const roster = z.object({ data: z.array(z.object({ id: personalId, nombre: z.string(), ingreso: z.iso.date().nullish() })) })

function createWmsRoster(apiUrl) {
  return async (area, authorization, contexto) => {
    if (!apiUrl) throw new HttpError(503, 'DIRECTORIO_SIN_CONFIGURAR', 'La conexión con el personal de WMS no está configurada.')
    try {
      const url = new URL(apiUrl.replace(/\/$/, '') + '/usuario/operadores-programacion')
      url.searchParams.set('area', area)
      if (contexto) url.searchParams.set('contexto', contexto)
      const response = await fetch(url, {
        headers: { authorization },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      })
      if (response.status === 401 || response.status === 403) {
        throw new HttpError(403, 'DIRECTORIO_SIN_PERMISO', 'Tu sesión no permite programar para este equipo. Ingresa de nuevo si cambiaron tus permisos.')
      }
      if (!response.ok) throw new Error()
      return roster.parse(await response.json()).data
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(502, 'DIRECTORIO_NO_DISPONIBLE', 'No se pudo consultar el personal habilitado en WMS. Intenta de nuevo.')
    }
  }
}

module.exports = { createWmsRoster }
