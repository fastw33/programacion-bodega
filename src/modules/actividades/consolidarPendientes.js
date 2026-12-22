const { Actividad } = require('./actividad.model')

// Las versiones anteriores creaban una copia por operador. Solo consolidamos
// ocurrencias intactas. Los identificadores de avisos ya enviados siguen siendo válidos.
async function consolidarPendientes() {
  const grupos = Actividad.aggregate([
    { $match: { responsableOriginalGrupo: { $exists: true }, grupoId: { $exists: true } } },
    { $sort: { _id: 1 } },
    { $group: {
      _id: { grupo: '$grupoId', dia: '$diaOriginalGrupo' },
      copias: { $push: {
        consolidado: '$grupoConsolidado', id: '$_id', estado: '$estado', revision: '$revision', destino: '$compartidaEn',
        asignado: '$asignadoA', original: '$responsableOriginalGrupo',
      } },
    } },
    { $match: { 'copias.1': { $exists: true }, 'copias.0.consolidado': { $ne: true } } },
  ]).allowDiskUse(true).cursor()
  for await (const { copias } of grupos) {
    const [principal, ...otras] = copias
    const ids = otras.map(c => c.id)
    const reservadas = { _id: { $in: ids }, compartidaEn: principal.id }
    const intactas = copias.every(c => c.estado === 'pendiente' && c.asignado === c.original &&
      (c.destino ? c.destino.equals(principal.id) : c.revision === 0))
    if (!intactas && !otras.some(c => c.destino)) continue

    // Reservar las copias por revisión evita sobrescribir un inicio concurrente.
    // Si el proceso se interrumpe, el siguiente arranque reconoce las reservas.
    if (intactas) {
      await Actividad.updateMany({ _id: { $in: ids }, revision: 0, estado: 'pendiente', compartidaEn: null },
        { $set: { compartidaEn: principal.id }, $inc: { revision: 1 } })
      if (await Actividad.countDocuments(reservadas) === ids.length) {
        await Actividad.updateOne({ _id: principal.id, revision: 0, estado: 'pendiente' },
          { $set: { asignadoA: copias.map(c => c.original), grupoConsolidado: true }, $inc: { revision: 1 } })
      }
    }
    if (!await Actividad.exists({ _id: principal.id, grupoConsolidado: true })) {
      await Actividad.updateMany(reservadas, { $unset: { compartidaEn: 1 }, $inc: { revision: 1 } })
    }
  }
}

module.exports = { consolidarPendientes }
