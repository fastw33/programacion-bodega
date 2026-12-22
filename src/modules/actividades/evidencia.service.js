const { randomUUID } = require('node:crypto')
const sharp = require('sharp')
const activities = require('./actividad.service')
const { motivoAtipico } = require('../rendimiento/rendimiento.calculo')
const { HttpError, conflict, notFound } = require('../../shared/errors')

const formats = new Set(['jpeg', 'png', 'webp'])
const png = Buffer.from('89504e470d0a1a0a', 'hex')

function allowedSignature(bytes) {
  return (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
    bytes.subarray(0, 8).equals(png) ||
    (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP')
}

async function preparePhoto(file) {
  if (!file?.buffer?.length) {
    throw new HttpError(400, 'FOTO_REQUERIDA', 'Adjunte una foto en el campo foto.')
  }
  try {
    if (!allowedSignature(file.buffer)) throw new Error('Firma no admitida')
    const image = sharp(file.buffer, { limitInputPixels: 20000000, failOn: 'warning' })
    const meta = await image.metadata()
    if (!formats.has(meta.format) || (meta.pages || 1) !== 1) throw new Error('Formato no admitido')
    return await image.autoOrient().resize(1920, 1920, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 }).toBuffer()
  } catch {
    throw new HttpError(415, 'FOTO_INVALIDA', 'Envíe una imagen JPEG, PNG o WebP válida.')
  }
}

async function upload(actor, id, file, storage) {
  const record = await activities.visible(actor, id, 'ejecutar')
  activities.requireSinSolicitudCancelacion(record)
  if (record.estado === 'realizada') return activities.output(record)
  if (record.estado !== 'evidencia_pendiente') throw conflict('Registre el cierre antes de adjuntar la foto.')

  const bytes = await preparePhoto(file)
  const key = `evidencias/${record.area}/${record.id}/${randomUUID()}.webp`
  await storage.put(key, bytes)
  const now = new Date()
  try {
    const signed = await activities.apply(record, {
      estado: 'realizada', finalizadaPor: actor.id,
      anomaliaTiempo: motivoAtipico(record),
      foto: { clave: key, tipo: 'image/webp', bytes: bytes.length, guardadaEn: now },
    }, activities.event(actor, 'evidencia_guardada', now))
    return activities.output(signed)
  } catch (error) {
    // Una escritura con resultado desconocido podría haber publicado esta foto.
    if (!(error instanceof HttpError) || error.status !== 409) throw error
    try {
      await storage.remove(key)
    } catch {
      console.warn(JSON.stringify({ event: 'evidencia_retiro_pendiente', actividadId: record.id }))
    }
    const current = await activities.visible(actor, id, 'ejecutar')
    if (current.estado === 'realizada') return activities.output(current)
    throw error
  }
}

async function download(actor, id, storage) {
  const record = await activities.visible(actor, id, 'ver', { photo: true })
  if (record.estado !== 'realizada' || !record.foto?.clave) throw notFound()
  return { body: await storage.get(record.foto.clave), size: record.foto.bytes }
}

module.exports = { upload, download }
