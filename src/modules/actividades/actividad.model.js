const { Schema, model } = require('mongoose')
const { areas } = require('../../shared/validation')

const states = ['pendiente', 'en_curso', 'pausada', 'evidencia_pendiente', 'realizada', 'cancelada']

const event = new Schema({
  tipo: { type: String, required: true },
  fecha: { type: Date, required: true },
  actor: String,
  motivo: String,
  datos: Schema.Types.Mixed,
}, { _id: false })

const reminder = new Schema({
  id: { type: String, required: true },
  programadoPara: { type: Date, required: true },
  intentoDesde: { type: Date, required: true },
  venceEn: { type: Date, required: true },
  estado: { type: String, enum: ['pendiente', 'procesando', 'enviado', 'agotado'], required: true },
  intentos: { type: Number, default: 0 },
  reserva: String,
  reservaHasta: Date,
  enviadoEn: Date,
  ultimoError: String,
}, { _id: false })

const photo = new Schema({
  clave: { type: String, required: true, select: false },
  tipo: { type: String, required: true },
  bytes: { type: Number, required: true },
  guardadaEn: { type: Date, required: true },
}, { _id: false })

const schema = new Schema({
  area: { type: String, enum: areas, required: true, immutable: true },
  maestraId: {
    type: Schema.Types.ObjectId,
    required() { return this.origen !== 'imprevista' },
    immutable: true,
  },
  nombre: { type: String, required: true },
  unidad: { type: String, default: null },
  origen: { type: String, enum: ['programada', 'imprevista', 'rutina', 'directa'], required: true },
  serieId: { type: Schema.Types.ObjectId, default: undefined, immutable: true },
  diaOriginalSerie: { type: String, default: undefined, immutable: true },
  grupoId: { type: Schema.Types.ObjectId, immutable: true },
  diaOriginalGrupo: { type: String, immutable: true },
  responsableOriginalGrupo: { type: String, immutable: true },
  estado: { type: String, enum: states, required: true, default: 'pendiente' },
  dia: { type: String, required: true },
  hora: { type: String, default: null },
  horaAviso: { type: String, default: null },
  // Se conserva el índice único de actividades en curso. MongoDB indexa cada integrante del arreglo.
  asignadoA: {
    type: Schema.Types.Mixed, default: null,
    validate: value => value == null || (responsables(value).length > 0 &&
      responsables(value).every(id => typeof id === 'string' && id.length > 0)),
  },
  compartidaEn: Schema.Types.ObjectId,
  grupoConsolidado: { type: Boolean, select: false },
  iniciadaPor: String,
  cerradaPor: String,
  finalizadaPor: String,
  referencia: {
    type: new Schema({
      tipo: { type: String, enum: ['lote', 'entrada', 'alistamiento', 'salida'], required: true },
      id: { type: String, required: true },
    }, { _id: false }),
    default: undefined,
  },
  nota: String,
  creadoPor: { type: String, required: true },
  revision: { type: Number, default: 0 },
  primerInicioEn: { type: Date, default: null },
  tramoInicioEn: { type: Date, default: null },
  cierreEn: { type: Date, default: null },
  canceladaEn: Date,
  motivoCancelacion: String,
  solicitudCancelacion: {
    type: new Schema({
      id: String, estado: { type: String, enum: ['pendiente', 'aprobada', 'rechazada'] },
      solicitadaPor: String, solicitadaEn: Date, motivo: String,
      resueltaPor: String, resueltaEn: Date, motivoResolucion: String,
    }, { _id: false }),
    default: undefined,
  },
  milisegundosEfectivos: { type: Number, default: 0 },
  milisegundosAprobados: Number,
  referenciaTiempo: {
    type: new Schema({
      referenciaId: Schema.Types.ObjectId, version: Number,
      rangos: [new Schema({ desde: Number, hasta: Number, milisegundos: Number }, { _id: false })],
    }, { _id: false }),
    default: null,
  },
  correccionTiempo: {
    type: new Schema({
      id: String, estado: { type: String, enum: ['pendiente', 'aprobada', 'rechazada'] },
      solicitadaPor: String, solicitadaEn: Date, propuestaMilisegundos: Number, motivo: String,
      resueltaPor: String, resueltaEn: Date, motivoResolucion: String,
    }, { _id: false }),
    default: undefined,
  },
  cantidadValidadaEn: Date,
  cantidadValidada: Number,
  anomaliaTiempo: String,
  tiempoRevisadoEn: Date,
  cantidad: { type: Number, default: null },
  resultado: String,
  aviso: { type: reminder, default: null },
  foto: { type: photo, default: undefined },
  eventos: { type: [event], default: [], select: false },
}, { timestamps: true, versionKey: false })

schema.index({ asignadoA: 1 }, { unique: true, partialFilterExpression: { estado: 'en_curso' } })
schema.index({ serieId: 1, diaOriginalSerie: 1 }, { unique: true, partialFilterExpression: { serieId: { $exists: true } } })
schema.index({ grupoId: 1, diaOriginalGrupo: 1, responsableOriginalGrupo: 1 }, {
  unique: true, partialFilterExpression: { grupoId: { $exists: true } },
})
schema.index({ area: 1, dia: 1, hora: 1, _id: 1 })
schema.index({ area: 1, estado: 1, dia: 1 })
schema.index({ area: 1, estado: 1, cierreEn: 1 })
schema.index({ asignadoA: 1, area: 1, dia: 1 })
schema.index({ asignadoA: 1, area: 1, cierreEn: 1 })
schema.index({ area: 1, 'solicitudCancelacion.estado': 1, updatedAt: -1 })
schema.index({ maestraId: 1, estado: 1, cierreEn: -1 })
schema.index({ estado: 1, 'aviso.estado': 1, 'aviso.intentoDesde': 1 })

function responsables(value) {
  return Array.isArray(value) ? value : value ? [value] : []
}

module.exports = { responsables, Actividad: model('ActividadBodega', schema, 'actividades'), states }
