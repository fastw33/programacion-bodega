const Maestra = require('./maestra.model')
const { requireArea, roles, can } = require('../../middlewares/auth')
const { HttpError, notFound } = require('../../shared/errors')

const normalizedName = value => value.normalize('NFKC').toLocaleLowerCase('es-CO').replace(/\s+/g, ' ')

async function list(actor, query) {
  requireArea(actor, query.area, roles)
  if (query.incluirInactivas === 'true') requireArea(actor, query.area, ['Administrar'])
  const filter = { area: query.area }
  if (query.incluirInactivas === 'false') filter.activa = true
  return Maestra.find(filter).sort({ nombreNormalizado: 1, _id: 1 })
    .skip((query.pagina - 1) * query.limite).limit(query.limite)
}

async function create(actor, input) {
  requireArea(actor, input.area, ['Administrar'])
  return Maestra.create({
    ...input,
    nombreNormalizado: normalizedName(input.nombre),
    creadoPor: actor.id,
    actualizadoPor: actor.id,
  })
}

async function update(actor, id, input) {
  const area = (await Maestra.findById(id).select('area'))?.area
  if (!area || !can(actor, area, ['Administrar'])) throw notFound()
  const updates = { ...input, actualizadoPor: actor.id }
  if (input.nombre !== undefined) updates.nombreNormalizado = normalizedName(input.nombre)
  const result = await Maestra.findOneAndUpdate({ _id: id, area }, { $set: updates }, { returnDocument: 'after', runValidators: true })
  if (!result) throw notFound()
  return result
}

async function snapshot(id, area) {
  const master = await Maestra.findOne({ _id: id, area, activa: true })
  if (!master) throw new HttpError(400, 'MAESTRA_INVALIDA', 'Seleccione una actividad activa de esta maestra.')
  return { maestraId: master.id, nombre: master.nombre, unidad: master.unidad }
}

module.exports = { list, create, update, snapshot }
