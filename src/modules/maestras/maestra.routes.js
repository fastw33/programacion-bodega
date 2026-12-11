const { Router } = require('express')
const { parse, objectId } = require('../../shared/validation')
const schema = require('./maestra.validator')
const service = require('./maestra.service')

function maestrasRouter(limits) {
  const router = Router()
  router.get('/', async (req, res) => {
    res.json({ data: await service.list(req.actor, parse(schema.list, req.query)) })
  })
  router.post('/', limits.write, async (req, res) => {
    res.status(201).json({ data: await service.create(req.actor, parse(schema.create, req.body)) })
  })
  router.patch('/:id', limits.write, async (req, res) => {
    res.json({ data: await service.update(req.actor, parse(objectId, req.params.id), parse(schema.update, req.body)) })
  })
  return router
}

module.exports = { maestrasRouter }
