const { Schema, model } = require('mongoose')
const { areas } = require('../../shared/validation')

const muestra = new Schema({
  actividadId: Schema.Types.ObjectId, persona: String, milisegundos: Number, cantidad: Number,
}, { _id: false })
const rango = new Schema({
  desde: Number, hasta: Number, milisegundos: Number,
  muestras: [muestra], motivo: String, observadas: Boolean, aprobadoPor: String, aprobadoEn: Date,
}, { _id: false })
const schema = new Schema({
  maestraId: { type: Schema.Types.ObjectId, required: true, immutable: true },
  area: { type: String, enum: areas, required: true },
  version: { type: Number, required: true },
  unidad: String,
  vigenteDesde: { type: Date, required: true },
  rangos: [rango],
}, { versionKey: false })

schema.index({ maestraId: 1, version: -1 }, { unique: true })

module.exports = model('ReferenciaTiempo', schema, 'referencias_tiempo')
