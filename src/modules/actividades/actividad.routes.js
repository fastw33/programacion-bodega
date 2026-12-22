const { Router } = require('express')
const multer = require('multer')
const { pipeline } = require('node:stream/promises')
const { parse, objectId } = require('../../shared/validation')
const { HttpError } = require('../../shared/errors')
const { createWmsRoster } = require('../../integrations/wms')
const validators = require('./actividad.validator')
const service = require('./actividad.service')
const { seguimiento } = require('./seguimiento.service')
const evidence = require('./evidencia.service')

function actividadesRouter(limits, config, storage) {
  const router = Router()
  const operators = createWmsRoster(config.WMS_API_URL)
  const rosterFor = req => area => operators(area, req.get('authorization'))
  const assignmentRoster = req => config.WMS_API_URL ? rosterFor(req) : undefined
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: config.IMAGE_MAX_BYTES, files: 1, fields: 0, parts: 1 },
  }).single('foto')
  let uploading = 0
  const id = req => parse(objectId, req.params.id)

  router.get('/', async (req, res) => {
    res.json({ data: await service.list(req.actor, parse(validators.list, req.query)) })
  })
  router.get('/historial', async (req, res) => {
    res.json({ data: await service.history(req.actor, parse(validators.history, req.query)) })
  })
  router.get('/promedios', async (req, res) => {
    res.json({ data: await service.averages(req.actor, parse(validators.averages, req.query)) })
  })
  router.get('/seguimiento', async (req, res) => {
    res.json({ data: await seguimiento(req.actor, parse(validators.followUp, req.query)) })
  })
  router.get('/:id', async (req, res) => {
    res.json({ data: await service.get(req.actor, id(req)) })
  })
  router.post('/', limits.write, async (req, res) => {
    res.status(201).json({ data: await service.schedule(req.actor, parse(validators.schedule, req.body), assignmentRoster(req)) })
  })
  router.post('/series', limits.write, async (req, res) => {
    const key = parse(validators.idempotency, req.get('Idempotency-Key'))
    res.status(201).json({ data: await service.repeat(req.actor, parse(validators.repeat, req.body), key, assignmentRoster(req)) })
  })
  router.post('/grupos', limits.write, async (req, res) => {
    const key = parse(validators.idempotency, req.get('Idempotency-Key'))
    const group = parse(validators.group, req.body)
    res.status(201).json({
      data: await service.repeat(req.actor, group, key, rosterFor(req)),
    })
  })
  router.post('/directas', limits.write, async (req, res) => {
    res.status(201).json({ data: await service.startOwn(req.actor, parse(validators.spontaneous, req.body), 'directa') })
  })
  router.post('/imprevistas', limits.write, async (req, res) => {
    res.status(201).json({ data: await service.startOwn(req.actor, parse(validators.unexpected, req.body), 'imprevista') })
  })
  router.patch('/:id/programacion', limits.write, async (req, res) => {
    res.json({ data: await service.reschedule(req.actor, id(req), parse(validators.reschedule, req.body), req.body?.destino ? rosterFor(req) : assignmentRoster(req)) })
  })
  router.post('/:id/inicio', limits.write, async (req, res) => {
    parse(validators.noFields, req.body ?? {})
    res.json({ data: await service.start(req.actor, id(req)) })
  })
  router.post('/:id/pausa', limits.write, async (req, res) => {
    const { motivo } = parse(validators.pause, req.body)
    res.json({ data: await service.pause(req.actor, id(req), motivo) })
  })
  router.post('/:id/cancelar', limits.write, async (req, res) => {
    const { motivo } = parse(validators.cancel, req.body)
    res.json({ data: await service.cancel(req.actor, id(req), motivo) })
  })
  router.post('/:id/solicitud-cancelacion', limits.write, async (req, res) => {
    const { motivo } = parse(validators.cancel, req.body)
    res.json({ data: await service.solicitarCancelacion(req.actor, id(req), motivo) })
  })
  router.post('/:id/solicitud-cancelacion/resolver', limits.write, async (req, res) => {
    res.json({ data: await service.resolverCancelacion(req.actor, id(req), parse(validators.resolverCancelacion, req.body)) })
  })
  router.post('/:id/deshacer-inicio', limits.write, async (req, res) => {
    parse(validators.noFields, req.body ?? {})
    res.json({ data: await service.undo(req.actor, id(req)) })
  })
  router.post('/:id/aplazar', limits.write, async (req, res) => {
    res.json({ data: await service.snooze(req.actor, id(req), parse(validators.snooze, req.body)) })
  })
  router.post('/:id/cierre', limits.write, async (req, res) => {
    res.json({ data: await service.close(req.actor, id(req), parse(validators.close, req.body ?? {})) })
  })
  router.put('/:id/evidencia', limits.upload, async (req, res) => {
    const activityId = id(req)
    const record = await service.visible(req.actor, activityId, 'ejecutar')
    service.requireSinSolicitudCancelacion(record)
    if (record.estado === 'realizada') return res.json({ data: service.output(record) })
    if (record.estado !== 'evidencia_pendiente') {
      throw new HttpError(409, 'EVIDENCIA_NO_ADMITIDA', 'Registre el cierre antes de adjuntar la foto.')
    }
    if (!req.is('multipart/form-data')) {
      throw new HttpError(415, 'FORMATO_INCORRECTO', 'Use multipart/form-data para adjuntar la foto.')
    }
    if (uploading >= 4) {
      res.set('Retry-After', '3')
      throw new HttpError(503, 'CARGAS_OCUPADAS', 'El servicio está procesando otras fotos. Reintente en un momento.')
    }

    uploading += 1
    try {
      await new Promise((resolve, reject) => {
        upload(req, res, error => error ? reject(error) : resolve())
      })
      return res.json({ data: await evidence.upload(req.actor, activityId, req.file, storage) })
    } finally {
      uploading -= 1
    }
  })
  router.get('/:id/evidencia', async (req, res) => {
    const file = await evidence.download(req.actor, id(req), storage)
    res.set({
      'Content-Type': 'image/webp',
      'Content-Length': String(file.size),
      'Content-Disposition': 'attachment; filename="evidencia.webp"',
    })
    await pipeline(file.body, res)
  })

  return router
}

module.exports = { actividadesRouter }
