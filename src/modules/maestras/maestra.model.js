const { Schema, model } = require('mongoose')
const { areas } = require('../../shared/validation')

const schema = new Schema({
  area: { type: String, enum: areas, required: true, immutable: true },
  nombre: { type: String, required: true, maxlength: 120 },
  nombreNormalizado: { type: String, required: true, select: false },
  unidad: { type: String, maxlength: 40, default: null },
  activa: { type: Boolean, default: true },
  creadoPor: { type: String, required: true },
  actualizadoPor: { type: String, required: true },
}, { timestamps: true, versionKey: false, toJSON: { transform(doc, value) { delete value.nombreNormalizado } } })

schema.index({ area: 1, nombreNormalizado: 1 }, { unique: true })

module.exports = model('MaestraActividad', schema, 'maestras_actividades')
