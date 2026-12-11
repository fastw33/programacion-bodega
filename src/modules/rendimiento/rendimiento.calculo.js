const CUATRO_HORAS = 4 * 60 * 60 * 1000

function tiempoEfectivo(actividad) {
  return actividad.milisegundosAprobados ?? actividad.milisegundosEfectivos ?? 0
}

function esperado(actividad) {
  const cantidad = actividad.cantidadValidada ?? actividad.cantidad
  const rango = actividad.referenciaTiempo?.rangos.find(({ desde, hasta }) => desde == null ||
    (cantidad != null && cantidad >= desde && cantidad <= hasta))
  return rango?.milisegundos ?? null
}

function porcentaje(numerador, denominador) {
  return Math.min(100, Math.round(1000 * numerador / denominador) / 10)
}

function calificacion({ registrado, medido, referencia, exigibles, cumplidas }) {
  const coberturaMinima = 70
  const cobertura = registrado > 0 ? porcentaje(medido, registrado) : 0
  const eficiencia = cobertura >= coberturaMinima && medido > 0 ? porcentaje(referencia, medido) : null
  const cumplimiento = exigibles ? porcentaje(cumplidas, exigibles) : null
  const nota = eficiencia != null && cumplimiento != null ? Math.round((eficiencia * 0.7 + cumplimiento * 0.3) * 10) / 10 : null
  return { cobertura, coberturaMinima, eficiencia, cumplimiento, nota }
}

function rendimiento(actividad) {
  if (actividad.estado !== 'realizada') return null
  if (actividad.referenciaTiempo && actividad.unidad && !actividad.cantidadValidadaEn) return { estado: 'cantidad_pendiente' }
  const referencia = esperado(actividad)
  if (referencia == null) return { estado: 'calibracion' }
  const efectivo = tiempoEfectivo(actividad)
  return {
    estado: efectivo > 0 ? 'evaluada' : 'tiempo_pendiente', esperadoMilisegundos: referencia,
    eficiencia: efectivo > 0 ? porcentaje(referencia, efectivo) : null,
  }
}

function motivoAtipico(actividad) {
  const efectivo = tiempoEfectivo(actividad)
  const referencia = esperado(actividad)
  if (efectivo <= 0) return 'tiempo_cero'
  if (referencia && efectivo > referencia * 2) return 'tiempo_atipico'
  if (efectivo >= CUATRO_HORAS && !referencia) return 'tiempo_extenso'
  return null
}

module.exports = { CUATRO_HORAS, tiempoEfectivo, esperado, rendimiento, porcentaje, calificacion, motivoAtipico }
