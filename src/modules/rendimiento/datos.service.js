const { DateTime } = require('luxon')
const { Actividad, responsables } = require('../actividades/actividad.model')
const { can, requireArea, viewRoles } = require('../../middlewares/auth')
const { HttpError } = require('../../shared/errors')
const { areas, today, ZONE } = require('../../shared/validation')
const { calificacion, rendimiento, tiempoEfectivo } = require('./rendimiento.calculo')
const { calcularJornada, calendarioLaboral, notaCoberturaJornada } = require('./jornada.calculo')

const origenesProgramados = ['programada', 'rutina']
const inicios = new Set(['iniciada', 'inicio_imprevisto', 'reanudada'])
const cierres = new Set(['pausada', 'cierre_pendiente_de_foto', 'cancelada'])
const diaLocal = fecha => DateTime.fromJSDate(fecha, { zone: ZONE }).toISODate()
const fechaLocal = dia => DateTime.fromISO(dia, { zone: ZONE })

function tramosDe(actividad, ahora) {
  const tramos = []
  let inicio = null
  for (const evento of actividad.eventos || []) {
    if (inicios.has(evento.tipo)) inicio = +evento.fecha
    else if (evento.tipo === 'inicio_deshecho') inicio = null
    else if (cierres.has(evento.tipo)) {
      if (inicio != null && +evento.fecha > inicio) tramos.push([inicio, +evento.fecha])
      inicio = null
    }
  }
  if (actividad.estado === 'en_curso' && actividad.tramoInicioEn && +actividad.tramoInicioEn < ahora) {
    tramos.push([+actividad.tramoInicioEn, ahora])
  }
  return tramos
}

function sumarTiempo(mapa, dia, tiempo) {
  mapa.set(dia, (mapa.get(dia) ?? 0) + tiempo)
}

function trabajoPorDia(actividad, inicio, fin, ahora) {
  const tramos = tramosDe(actividad, ahora)
  const observado = tramos.reduce((total, [desde, hasta]) => total + hasta - desde, 0)
  const activo = actividad.estado === 'en_curso' && actividad.tramoInicioEn ? Math.max(0, ahora - +actividad.tramoInicioEn) : 0
  const total = tiempoEfectivo(actividad) + activo
  const conciliado = actividad.milisegundosAprobados != null ? total : Math.min(total, observado)
  const proporcion = observado ? conciliado / observado : 0
  const porDia = new Map()
  const tramosMedidos = []
  let diaIncierto = null
  for (const [desde, hasta] of tramos) {
    let cursor = Math.max(desde, inicio)
    const limite = Math.min(hasta, fin)
    while (cursor < limite) {
      const fecha = DateTime.fromMillis(cursor, { zone: ZONE })
      const siguiente = Math.min(fecha.startOf('day').plus({ days: 1 }).toMillis(), limite)
      const dia = fecha.toISODate()
      sumarTiempo(porDia, dia, (siguiente - cursor) * proporcion)
      tramosMedidos.push({ dia, desde: cursor, hasta: siguiente, proporcion })
      cursor = siguiente
    }
  }
  // Los registros antiguos pueden conservar una duración total sin el detalle de todos sus tramos.
  const restante = total - (observado ? conciliado : 0)
  if (restante > 0) {
    const marca = actividad.cierreEn || actividad.canceladaEn || actividad.primerInicioEn
    const fechaRegistro = marca ? +marca : fechaLocal(actividad.dia).toMillis()
    if (fechaRegistro >= inicio && fechaRegistro < fin) {
      diaIncierto = marca ? diaLocal(marca) : actividad.dia
      sumarTiempo(porDia, diaIncierto, restante)
    }
  }
  return { porDia, tramosMedidos, diaIncierto }
}

function registroNuevo() {
  return {
    realizadas: 0, canceladas: 0, enCurso: 0, cancelacionesPendientes: 0, tiempoCanceladasMilisegundos: 0,
    imprevistos: 0, faltaEvidencia: 0, exigibles: 0, cumplidas: 0, evaluadas: 0,
    conCorreccion: 0, tiempoTrabajado: 0, registrado: 0, medido: 0, referencia: 0,
    minimoMilisegundos: null, maximoMilisegundos: null,
  }
}

function sumarRealizada(cuenta, actividad, medicion) {
  const tiempo = tiempoEfectivo(actividad)
  cuenta.realizadas += 1
  cuenta.registrado += tiempo
  cuenta.minimoMilisegundos = Math.min(cuenta.minimoMilisegundos ?? tiempo, tiempo)
  cuenta.maximoMilisegundos = Math.max(cuenta.maximoMilisegundos ?? tiempo, tiempo)
  if (actividad.origen === 'imprevista') cuenta.imprevistos += 1
  if (actividad.milisegundosAprobados != null) cuenta.conCorreccion += 1
  if (medicion.estado === 'evaluada') {
    cuenta.evaluadas += 1
    cuenta.medido += tiempo
    cuenta.referencia += medicion.esperadoMilisegundos
  }
}

function presentar(cuenta) {
  const { registrado, medido, referencia, ...datos } = cuenta
  return {
    ...datos, tiempoTrabajado: Math.round(datos.tiempoTrabajado),
    tiempoCanceladasMilisegundos: Math.round(datos.tiempoCanceladasMilisegundos),
    promedioMilisegundos: datos.realizadas ? Math.round(registrado / datos.realizadas) : null,
    referenciaPromedioMilisegundos: datos.evaluadas ? Math.round(referencia / datos.evaluadas) : null,
    ...calificacion({ registrado, medido, referencia, exigibles: datos.exigibles, cumplidas: datos.cumplidas }),
  }
}

function agruparActividad(actividad) {
  return JSON.stringify([actividad.area, actividad.maestraId ? 'maestra' : 'libre', actividad.maestraId || actividad.nombre])
}

function registrarGrupo(grupos, clave, actividad) {
  const orden = `${actividad.dia}/${actividad._id}`
  if (grupos.has(clave) && grupos.get(clave).orden >= orden) return
  grupos.set(clave, { _id: clave, nombre: actividad.nombre, area: actividad.area, orden })
}

async function datosPeriodo(actor, { desde, hasta, hastaPrevisto = hasta, area, responsable, actividad: grupoSeleccionado, minutosJornada },
  consultarHorarios = async () => ({ estado: 'sin_configurar', horarios: new Map() }), consultarPersonal) {
  const permitidas = areas.filter(nombre => can(actor, nombre, viewRoles))
  if (!permitidas.length) throw new HttpError(403, 'SIN_PERMISO', 'El tablero requiere permiso de programación.')
  if (area) requireArea(actor, area, viewRoles)
  const hoy = today()
  const primeraFecha = fechaLocal(desde)
  const ultimoCorte = fechaLocal(hasta).plus({ days: 1 })
  const cortePrevisto = fechaLocal(hastaPrevisto).plus({ days: 1 })
  if (hasta > hoy || cortePrevisto < ultimoCorte || cortePrevisto.diff(primeraFecha, 'days').days > 366) {
    throw new HttpError(400, 'PERIODO_INVALIDO', 'Selecciona hasta 366 días, con fecha final de hoy o anterior.')
  }

  const ahora = Date.now()
  const inicio = primeraFecha.toMillis()
  const fin = Math.min(ultimoCorte.toMillis(), ahora)
  const finPrevisto = cortePrevisto.toMillis()
  const calendario = calendarioLaboral(inicio, finPrevisto)
  const fechas = { $gte: new Date(inicio), $lt: ultimoCorte.toJSDate() }
  const filtro = {
    compartidaEn: null,
    area: area || { $in: permitidas },
    ...(responsable ? { asignadoA: responsable } : {}),
    $or: [
      { dia: { $gte: desde, $lte: hasta } },
      { estado: { $in: ['realizada', 'evidencia_pendiente'] }, cierreEn: fechas },
      { estado: 'cancelada', canceladaEn: fechas },
      { 'solicitudCancelacion.estado': 'pendiente', 'solicitudCancelacion.solicitadaEn': fechas },
      {
        primerInicioEn: { $lt: ultimoCorte.toJSDate() },
        $or: [
          { estado: { $in: ['realizada', 'evidencia_pendiente'] }, cierreEn: { $gte: new Date(inicio) } },
          { estado: 'cancelada', canceladaEn: { $gte: new Date(inicio) } },
          { estado: { $in: ['en_curso', 'pausada'] } },
        ],
      },
    ],
  }
  const personas = new Map()
  const actividades = new Map()
  const cancelaciones = []
  const grupos = new Map()
  const dias = new Map()
  const resumen = registroNuevo()
  const nuevaPersona = () => ({ cuenta: registroNuevo(), areas: new Set(), dias: new Map(), diasInciertos: new Set(), tramos: [] })
  const areasPersonal = consultarPersonal && !grupoSeleccionado ? (area ? [area] : permitidas) : []
  const [ids, equipos] = await Promise.all([
    Actividad.distinct('asignadoA', filtro),
    Promise.allSettled(areasPersonal.map(async zona => ({ zona, personal: await consultarPersonal(zona) }))),
  ])
  for (const equipo of equipos) {
    if (equipo.status !== 'fulfilled') continue
    const { zona, personal } = equipo.value
    for (const { id, ingreso } of personal) {
      if ((responsable && id !== responsable) || (ingreso && ingreso > hastaPrevisto)) continue
      if (!personas.has(id)) personas.set(id, { ...nuevaPersona(), ingreso })
      personas.get(id).areas.add(zona)
    }
  }
  const fuente = await consultarHorarios([...new Set([...ids.filter(Boolean), ...personas.keys()])])
  let sinAsignar = 0
  for (let fecha = primeraFecha; fecha < ultimoCorte; fecha = fecha.plus({ days: 1 })) {
    const dia = fecha.toISODate()
    dias.set(dia, { dia, realizadas: 0, canceladas: 0, tiempoTrabajado: 0 })
  }

  const cursor = Actividad.find(filtro)
    .select('nombre maestraId area asignadoA dia origen estado primerInicioEn tramoInicioEn cierreEn canceladaEn motivoCancelacion solicitudCancelacion.estado solicitudCancelacion.solicitadaEn unidad cantidad cantidadValidada cantidadValidadaEn referenciaTiempo milisegundosEfectivos milisegundosAprobados foto.guardadaEn +eventos')
    .lean().cursor()
  for await (const actividad of cursor) {
    const enAgenda = dias.has(actividad.dia) && origenesProgramados.includes(actividad.origen) && actividad.estado !== 'cancelada'
    const diaCancelacion = actividad.canceladaEn ? diaLocal(actividad.canceladaEn) : actividad.dia
    const cancelada = actividad.estado === 'cancelada' && dias.has(diaCancelacion)
    if (!actividad.asignadoA) {
      if (cancelada || (enAgenda && actividad.estado === 'pendiente')) {
        const clave = agruparActividad(actividad)
        registrarGrupo(grupos, clave, actividad)
        if (grupoSeleccionado && clave !== grupoSeleccionado) continue
        if (cancelada) {
          resumen.canceladas += 1
          dias.get(diaCancelacion).canceladas += 1
        } else sinAsignar += 1
      }
      continue
    }
    const fechaCierre = actividad.cierreEn ? diaLocal(actividad.cierreEn) : actividad.dia
    const enPeriodo = dias.has(fechaCierre)
    const realizada = enPeriodo && actividad.estado === 'realizada'
    const faltaEvidencia = enPeriodo && actividad.estado === 'evidencia_pendiente'
    const enCurso = hasta === hoy && actividad.estado === 'en_curso' && actividad.tramoInicioEn && +actividad.tramoInicioEn <= ahora
    const solicitud = actividad.solicitudCancelacion
    const cancelacionPendiente = solicitud?.estado === 'pendiente' && solicitud.solicitadaEn && dias.has(diaLocal(solicitud.solicitadaEn))
    const { porDia: trabajo, tramosMedidos, diaIncierto } = trabajoPorDia(actividad, inicio, fin, ahora)
    if (!enAgenda && !realizada && !faltaEvidencia && !cancelada && !enCurso && !cancelacionPendiente && !trabajo.size) continue
    const clave = agruparActividad(actividad)
    registrarGrupo(grupos, clave, actividad)
    if (grupoSeleccionado && clave !== grupoSeleccionado) continue

    const integrantes = responsable ? [responsable] : responsables(actividad.asignadoA)
    const equipo = integrantes.map(id => {
      if (!personas.has(id)) personas.set(id, nuevaPersona())
      const persona = personas.get(id)
      persona.areas.add(actividad.area)
      if (fuente.horarios.has(id)) {
        persona.tramos.push(...tramosMedidos)
        if (diaIncierto) persona.diasInciertos.add(diaIncierto)
      }
      return persona
    })
    // La ejecución cuenta una vez en el período y una vez en la jornada de cada integrante.
    const cuentas = [resumen, ...equipo.map(persona => persona.cuenta)]
    if (enAgenda) {
      const confirmacion = actividad.foto?.guardadaEn || actividad.cierreEn
      const cumplida = actividad.estado === 'realizada' && confirmacion && diaLocal(confirmacion) <= actividad.dia
      for (const persona of equipo) sumarTiempo(persona.dias, actividad.dia, 0)
      for (const cuenta of cuentas) {
        cuenta.exigibles += 1
        if (cumplida) cuenta.cumplidas += 1
      }
    }
    for (const cuenta of cuentas) {
      if (faltaEvidencia) cuenta.faltaEvidencia += 1
      if (enCurso) cuenta.enCurso += 1
      if (cancelacionPendiente) cuenta.cancelacionesPendientes += 1
      if (cancelada) cuenta.canceladas += 1
    }
    if (cancelada) {
      dias.get(diaCancelacion).canceladas += 1
      if (responsable) cancelaciones.push({
        _id: actividad._id, nombre: actividad.nombre, area: actividad.area, estado: actividad.estado,
        dia: diaCancelacion, canceladaEn: actividad.canceladaEn, motivo: actividad.motivoCancelacion,
        tiempoMilisegundos: Math.round([...trabajo.values()].reduce((total, tiempo) => total + tiempo, 0)),
      })
    }
    if (realizada) {
      const medicion = rendimiento(actividad)
      for (const cuenta of cuentas) sumarRealizada(cuenta, actividad, medicion)
      for (const persona of equipo) sumarTiempo(persona.dias, fechaCierre, 0)
      dias.get(fechaCierre).realizadas += 1
      if (responsable) {
        if (!actividades.has(clave)) actividades.set(clave, registroNuevo())
        sumarRealizada(actividades.get(clave), actividad, medicion)
      }
    }
    for (const [dia, tiempo] of trabajo) {
      dias.get(dia).tiempoTrabajado += tiempo
      for (const persona of equipo) sumarTiempo(persona.dias, dia, tiempo)
      for (const cuenta of cuentas) {
        cuenta.tiempoTrabajado += tiempo
        if (actividad.estado === 'cancelada') cuenta.tiempoCanceladasMilisegundos += tiempo
      }
    }
  }

  const filas = [...personas].map(([id, persona]) => {
    const jornada = calcularJornada(persona, fuente.horarios.get(id) ?? null, {
      hoy, inicio, fin, ahora, finPrevisto, calendario, minutosJornada, grupoSeleccionado, incluirDetalle: Boolean(responsable),
    })
    return {
      _id: id, areas: [...persona.areas], diasRegistrados: persona.dias.size,
      ...presentar(persona.cuenta), ...jornada,
      notaCoberturaJornada: area || grupoSeleccionado ? null : notaCoberturaJornada(jornada),
    }
  })
  const disponibles = filas.filter(fila => fila.sinRegistro != null)
  const vinculadas = filas.filter(fila => fila.horario)
  const horas = (personas, clave) => personas.length ? personas.reduce((total, fila) => total + (fila[clave] ?? 0), 0) : null
  return {
    desde, hasta, hastaPrevisto, minutosJornada: minutosJornada ?? null, estadoHorarios: fuente.estado,
    directorioIncompleto: equipos.some(equipo => equipo.status === 'rejected'),
    resumen: {
      ...presentar(resumen), personas: filas.length, sinAsignar,
      conHorario: vinculadas.length,
      jornadaPrevistaMilisegundos: horas(vinculadas, 'jornadaPrevistaMilisegundos'),
      jornadaTranscurridaMilisegundos: horas(vinculadas, 'jornadaTranscurridaMilisegundos'),
      diasSinMedicion: horas(vinculadas, 'diasSinMedicion'),
      jornadaMilisegundos: horas(disponibles, 'jornadaMilisegundos'),
      dentroJornadaConfirmadaMilisegundos: horas(vinculadas, 'dentroJornadaConfirmadaMilisegundos'),
      sinRegistroOficial: horas(disponibles.filter(fila => fila.horario), 'sinRegistro'),
      sinRegistro: horas(disponibles, 'sinRegistro'),
    },
    personas: filas,
    grupos: [...grupos.values()].map(({ _id, nombre, area }) => ({ _id, nombre, area })),
    dias: [...dias.values()].map(dia => ({ ...dia, tiempoTrabajado: Math.round(dia.tiempoTrabajado) })),
    actividades: [...actividades].map(([_id, cuenta]) => ({
      _id, nombre: grupos.get(_id).nombre, area: grupos.get(_id).area, ...presentar(cuenta),
    })),
    cancelaciones: cancelaciones.sort((a, b) => b.dia.localeCompare(a.dia) || (b.canceladaEn ?? 0) - (a.canceladaEn ?? 0)),
  }
}

module.exports = { datosPeriodo }
