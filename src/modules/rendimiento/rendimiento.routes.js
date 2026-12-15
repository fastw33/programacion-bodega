const { Router } = require('express')
const { objectId, parse } = require('../../shared/validation')
const schema = require('./rendimiento.validator')
const referencias = require('./referencia.service')
const service = require('./rendimiento.service')
const { datosPeriodo } = require('./datos.service')
const { createWmsRoster } = require('../../integrations/wms')

function rendimientoRouter(limits, consultarHorarios, wmsUrl) {
  const router = Router()
  const consultarPersonal = wmsUrl && createWmsRoster(wmsUrl)
  const id = req => parse(objectId, req.params.id)
  router.get('/mi-dia', async (req, res) => res.json({ data: await service.miDia(req.actor, parse(schema.miDia, req.query)) }))
  router.get('/datos', async (req, res) => {
    const authorization = req.get('authorization')
    res.json({ data: await datosPeriodo(
      req.actor, parse(schema.datos, req.query),
      ids => consultarHorarios(ids, authorization),
      consultarPersonal ? area => consultarPersonal(area, authorization, 'datos') : undefined,
    ) })
  })
  router.get('/revisiones', async (req, res) => res.json({ data: await service.bandeja(req.actor, parse(schema.bandeja, req.query)) }))
  router.get('/referencias/:id', async (req, res) => {
    res.json({ data: await referencias.calibracion(req.actor, id(req), parse(schema.calibracion, req.query)) })
  })
  router.post('/referencias/:id', limits.write, async (req, res) => {
    res.status(201).json({ data: await referencias.aprobar(req.actor, id(req), parse(schema.aprobar, req.body)) })
  })
  router.post('/correcciones/:id', limits.write, async (req, res) => {
    res.status(201).json({ data: await service.solicitada(req.actor, id(req), parse(schema.solicitud, req.body)) })
  })
  router.post('/correcciones/:id/resolver', limits.write, async (req, res) => {
    res.json({ data: await service.resuelta(req.actor, id(req), parse(schema.resolver, req.body)) })
  })
  router.post('/revisiones/:id/cantidad', limits.write, async (req, res) => {
    res.json({ data: await service.cantidadValidada(req.actor, id(req), parse(schema.validarCantidad, req.body)) })
  })
  router.post('/revisiones/:id/tiempo', limits.write, async (req, res) => {
    res.json({ data: await service.tiempoRevisado(req.actor, id(req), parse(schema.revision, req.body)) })
  })
  return router
}

module.exports = { rendimientoRouter }
