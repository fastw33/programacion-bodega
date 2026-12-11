const { Schema, model } = require('mongoose')

const schema = new Schema({
  actor: { type: String, required: true },
  clave: { type: String, required: true },
  huella: { type: String, required: true },
  definicion: { type: Schema.Types.Mixed, required: true },
}, { timestamps: true, versionKey: false })

schema.index({ actor: 1, clave: 1 }, { unique: true })

module.exports = model('SerieActividad', schema, 'series_actividades')
