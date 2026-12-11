const { DateTime } = require('luxon')
const Holidays = require('date-holidays')
const { ZONE } = require('../../shared/validation')

const msMinuto = 60000
const fechaLocal = dia => DateTime.fromISO(dia, { zone: ZONE })
const almuerzo = { inicio: '13:00', fin: '14:00', minutos: 60 }
const festivos = new Holidays('CO')

function calendarioLaboral(inicio, fin) {
  const dias = new Map()
  for (let fecha = DateTime.fromMillis(inicio, { zone: ZONE }).startOf('day').minus({ days: 1 }); fecha < fin; fecha = fecha.plus({ days: 1 })) {
    dias.set(fecha.toISODate(), fecha.weekday < 6 && !festivos.isHoliday(fecha.plus({ hours: 12 }).toJSDate()))
  }
  return dias
}

function turnoDelDia(horario, dia) {
  const inicio = DateTime.fromISO(`${dia}T${horario.entrada}`, { zone: ZONE })
  let salida = DateTime.fromISO(`${dia}T${horario.salida}`, { zone: ZONE })
  if (!inicio.isValid || !salida.isValid || +inicio === +salida) return { ventanas: [] }
  if (salida < inicio) salida = salida.plus({ days: 1 })
  // El reporte de Control de Ingresos descuenta 13:00–14:00 cuando el turno cubre la pausa completa.
  const pausa = [inicio.startOf('day'), salida.startOf('day')]
    .map(fecha => [fecha.plus({ hours: 13 }).toMillis(), fecha.plus({ hours: 14 }).toMillis()])
    .find(([desde, hasta]) => +inicio <= desde && +salida >= hasta)
  return {
    ventanas: pausa ? [[+inicio, pausa[0]], [pausa[1], +salida]] : [[+inicio, +salida]],
    almuerzo: pausa ? almuerzo : null,
    jornadaNetaMilisegundos: +salida - +inicio - (pausa ? almuerzo.minutos * msMinuto : 0),
  }
}

function solape([desde, hasta], inicio, fin) {
  return Math.max(0, Math.min(hasta, fin) - Math.max(desde, inicio))
}

function vacia(horario, fuente) {
  return { horario, fuenteJornada: fuente, diasEstimados: 0, jornadaMilisegundos: null, dentroJornadaMilisegundos: null, sinRegistro: null }
}

function presentar(horario, fuenteJornada, diasEstimados, esperado, registrado) {
  if (!diasEstimados) return vacia(horario, fuenteJornada)
  const jornadaMilisegundos = Math.round(esperado)
  const dentroJornadaMilisegundos = Math.round(registrado)
  return {
    horario, fuenteJornada, diasEstimados, jornadaMilisegundos, dentroJornadaMilisegundos,
    sinRegistro: jornadaMilisegundos - dentroJornadaMilisegundos,
  }
}

function notaCoberturaJornada({ fuenteJornada, jornadaMilisegundos, dentroJornadaMilisegundos, diasSinMedicion }) {
  if (fuenteJornada !== 'control_ingresos' || !(jornadaMilisegundos > 0) || dentroJornadaMilisegundos == null || diasSinMedicion > 0) return null
  if (dentroJornadaMilisegundos <= 0) return 0
  if (dentroJornadaMilisegundos >= jornadaMilisegundos) return 5
  const decimas = Math.round(dentroJornadaMilisegundos * 50 / jornadaMilisegundos)
  return Math.max(1, Math.min(49, decimas)) / 10
}

function jornadaManual(dias, hoy, minutos, calendario) {
  if (!minutos) return vacia(null, 'sin_horario')
  const jornadas = [...dias].filter(([dia]) => dia < hoy && calendario.get(dia))
  const diaMs = minutos * msMinuto
  const dentro = jornadas.reduce((total, [, tiempo]) => total + Math.min(tiempo, diaMs), 0)
  return presentar(null, 'manual', jornadas.length, jornadas.length * diaMs, dentro)
}

function calcularJornada(persona, horario, {
  hoy, inicio, fin, ahora, finPrevisto = fin, calendario = calendarioLaboral(inicio, finPrevisto), minutosJornada, grupoSeleccionado, incluirDetalle,
}) {
  const turnoTipo = horario && turnoDelDia(horario, hoy)
  if (turnoTipo?.ventanas.length) horario = { ...horario, almuerzo: turnoTipo.almuerzo, jornadaNetaMilisegundos: turnoTipo.jornadaNetaMilisegundos }
  if (!horario) return grupoSeleccionado ? vacia(null, 'actividad_filtrada') : jornadaManual(persona.dias, hoy, minutosJornada, calendario)
  const nocturna = horario.salida < horario.entrada
  const porTurno = new Map()
  const turnos = new Map()
  for (const [dia, laborable] of calendario) {
    if (!laborable || (persona.ingreso && dia < persona.ingreso)) continue
    const siguiente = fechaLocal(dia).plus({ days: 1 })
    const ventanas = turnoDelDia(horario, dia).ventanas.map(([desde, hasta]) =>
      [desde, nocturna && !calendario.get(siguiente.toISODate()) ? Math.min(hasta, +siguiente) : hasta])
    turnos.set(dia, ventanas)
  }

  let totalUbicado = 0
  let totalDentro = 0
  for (const { dia, desde, hasta, proporcion } of persona.tramos) {
    totalUbicado += (hasta - desde) * proporcion
    const dias = nocturna ? [fechaLocal(dia).minus({ days: 1 }).toISODate(), dia] : [dia]
    for (const turno of dias) {
      const milisegundos = (turnos.get(turno) ?? []).reduce((total, ventana) => total + solape(ventana, desde, hasta), 0)
      if (milisegundos > 0) {
        porTurno.set(turno, (porTurno.get(turno) ?? 0) + milisegundos * proporcion)
        totalDentro += milisegundos * proporcion
      }
    }
  }

  let esperado = 0
  let registrado = 0
  let diasEstimados = 0
  let previsto = 0
  let transcurrido = 0
  let diasHabiles = 0
  let diasSinMedicion = 0
  const detalle = incluirDetalle ? [] : null
  for (const [dia, tramos] of turnos) {
    const planDia = tramos.reduce((total, ventana) => total + solape(ventana, inicio, finPrevisto), 0)
    if (planDia > 0) diasHabiles += 1
    previsto += planDia
    const jornada = tramos.reduce((total, ventana) => total + solape(ventana, inicio, fin), 0)
    if (jornada <= 0) continue
    transcurrido += jornada
    const tiempoRegistrado = Math.min(jornada, porTurno.get(dia) ?? 0)
    const siguiente = fechaLocal(dia).plus({ days: 1 }).toISODate()
    const incierto = persona.diasInciertos.has(dia) || (nocturna && persona.diasInciertos.has(siguiente))
    if (incierto) diasSinMedicion += 1
    else {
      diasEstimados += 1
      esperado += jornada
      registrado += tiempoRegistrado
    }
    detalle?.push({
      dia, jornadaMilisegundos: jornada, dentroJornadaMilisegundos: Math.round(tiempoRegistrado),
      sinRegistro: incierto || grupoSeleccionado ? null : jornada - Math.round(tiempoRegistrado),
      enCurso: fin === ahora && fin < tramos.at(-1)[1],
    })
  }
  const medicion = presentar(horario, 'control_ingresos', diasEstimados, esperado, registrado)
  if (!grupoSeleccionado && !transcurrido) medicion.dentroJornadaMilisegundos = 0
  return {
    ...medicion,
    ...(grupoSeleccionado ? { sinRegistro: null, dentroJornadaMilisegundos: Math.round(totalDentro) } : {}),
    jornadaPrevistaMilisegundos: previsto, jornadaTranscurridaMilisegundos: transcurrido, diasHabiles, diasSinMedicion,
    dentroJornadaConfirmadaMilisegundos: Math.round(totalDentro),
    fueraJornadaMilisegundos: Math.round(Math.max(0, totalUbicado - totalDentro)),
    ...(detalle ? { jornadas: detalle.reverse() } : {}),
  }
}

module.exports = { calcularJornada, calendarioLaboral, notaCoberturaJornada }
