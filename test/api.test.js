const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { spawn } = require('node:child_process')
const { createServer } = require('node:net')
const { createServer: createHttpServer } = require('node:http')
const { Readable } = require('node:stream')
const jwt = require('jsonwebtoken')
const mongoose = require('mongoose')
const sharp = require('sharp')
const { DateTime } = require('luxon')
const { readConfig } = require('../src/config/env')
const { connectDb } = require('../src/config/db')
const { createApp } = require('../src/app')
const { createNotifications } = require('../src/integrations/notifications')
const { Actividad } = require('../src/modules/actividades/actividad.model')
const Serie = require('../src/modules/actividades/serie.model')
const Maestra = require('../src/modules/maestras/maestra.model')
const Referencia = require('../src/modules/rendimiento/referencia.model')
const { runReminderBatch } = require('../src/modules/actividades/recordatorio.service')
const { today } = require('../src/shared/validation')
const { datosPeriodo } = require('../src/modules/rendimiento/datos.service')
const { calcularJornada, calendarioLaboral, notaCoberturaJornada } = require('../src/modules/rendimiento/jornada.calculo')

const TEST_SECRET = 'programacion-bodega-credencial-solo-para-pruebas'
const origin = 'http://localhost:5173'
const objects = new Map()
let mongo
let dbDir
let server
let wms
let roster = ['operador', 'otro', 'tercero']
let config
let dbLog = ''
let unavailable = false

const tokens = {
  admin: token('admin', { esAdmin: true }),
  supervisor: token('supervisor', { programacionBodegaSupervisor: true }),
  assignedSupervisor: token('operador', { programacionBodegaSupervisor: true, programacionBodegaOperador: true }),
  otherSupervisor: token('otro', { programacionBodegaSupervisor: true }),
  servicesSupervisor: token('servicios', { programacionServiciosGeneralesSupervisor: true }),
  agenda: token('agenda', { programacionBodegaGerencia: true }),
  masters: token('maestras', { programacionBodegaAdministrar: true }),
  operator: token('operador', { programacionBodegaOperador: true }),
  other: token('otro', { programacionBodegaOperador: true }),
  outsider: token('sin-asignar', { programacionBodegaOperador: true }),
  limited: token('limite', { programacionBodegaOperador: true }),
  services: token('servicios', { programacionServiciosGeneralesOperador: true }),
}

function token(id, permissions, options = {}, key = TEST_SECRET) {
  return jwt.sign({
    id_usuario: 1, id_personal: id, personal: { id_personal: id },
    permisos: permissions, debe_cambiar_password: false,
  }, key, { expiresIn: '1h', ...options })
}

async function port() {
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const address = probe.address().port
  await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()))
  return address
}

before(async () => {
  const mongoPort = await port()
  dbDir = await fs.mkdtemp(path.join(os.tmpdir(), 'programacion-bodega-test-'))
  mongo = spawn(process.env.TEST_MONGOD || 'mongod', [
    '--bind_ip', '127.0.0.1', '--port', String(mongoPort), '--dbpath', dbDir, '--quiet',
  ], { windowsHide: true })
  mongo.on('error', error => { dbLog += error.message })
  mongo.stdout.on('data', chunk => { dbLog = (dbLog + chunk).slice(-4096) })
  mongo.stderr.on('data', chunk => { dbLog = (dbLog + chunk).slice(-4096) })

  wms = createHttpServer((req, res) => {
    const authorized = [tokens.supervisor, tokens.admin].some(jwt => req.headers.authorization === 'Bearer ' + jwt)
    const url = new URL(req.url, 'http://localhost')
    const area = url.searchParams.get('area')
    const people = {
      bodega: roster,
      servicios_generales: ['servicios'],
      residuos_industriales: ['operador-residuos'],
    }[area] ?? []
    res.writeHead(authorized && url.pathname === '/api/usuario/operadores-programacion' ? 200 : 403, {
      'Content-Type': 'application/json',
    })
    res.end(JSON.stringify({ data: people.map(id => ({ id, nombre: id })) }))
  }).listen(0, '127.0.0.1')
  await once(wms, 'listening')
  config = readConfig({
    NODE_ENV: 'test', WMS_JWT_SECRET: TEST_SECRET, CORS_ORIGINS: origin,
    WMS_API_URL: `http://127.0.0.1:${wms.address().port}/api`,
    MONGODB_URI: `mongodb://127.0.0.1:${mongoPort}/test_programacion_bodega`,
    RATE_LIMIT_IP: '1000', RATE_LIMIT_WRITES: '50', RATE_LIMIT_UPLOADS: '10',
  })
  await connectDb(config.MONGODB_URI).catch(error => {
    throw new Error(`No se pudo conectar a MongoDB temporal. ${dbLog}`, { cause: error })
  })
  await Promise.all([Actividad, Serie, Maestra, Referencia].map(model => model.createIndexes()))
  const storage = {
    put: async (key, bytes) => {
      if (unavailable) {
        const { HttpError } = require('../src/shared/errors')
        throw new HttpError(502, 'ALMACENAMIENTO_NO_DISPONIBLE', 'Intente nuevamente.')
      }
      objects.set(key, bytes)
    },
    get: async key => Readable.from([objects.get(key)]),
    remove: async key => objects.delete(key),
  }
  server = createApp(config, { storage, ready: () => true }).listen(0, '127.0.0.1')
  await once(server, 'listening')
})

after(async () => {
  if (server) await new Promise(resolve => server.close(resolve))
  if (wms) await new Promise(resolve => wms.close(resolve))
  await mongoose.disconnect()
  if (mongo?.pid && mongo.exitCode === null && mongo.signalCode === null) {
    const closed = once(mongo, 'exit')
    mongo.kill()
    await closed
  }
  if (dbDir) {
    const realRoot = await fs.realpath(os.tmpdir())
    const resolved = await fs.realpath(dbDir)
    assert.equal(path.dirname(resolved), realRoot)
    assert.match(path.basename(resolved), /^programacion-bodega-test-/)
    await fs.rm(resolved, { force: true, recursive: true, maxRetries: 3 })
  }
})

function request(endpoint, { role, bearer = tokens[role], method = 'GET', body, headers = {} } = {}) {
  if (bearer) headers.Authorization = `Bearer ${bearer}`
  if (body !== undefined && !(body instanceof FormData)) {
    body = JSON.stringify(body)
    headers['Content-Type'] = 'application/json'
  }
  return fetch(`http://127.0.0.1:${server.address().port}${endpoint}`, { method, headers, body })
}

async function call(endpoint, status, options = {}) {
  const response = await request(endpoint, options)
  const json = await response.json()
  assert.equal(response.status, status, JSON.stringify(json))
  return json.data ?? json.error ?? json
}

const post = (endpoint, role, body, status = 200, headers) => call(endpoint, status, {
  method: 'POST', role, body, headers,
})
const route = id => `/api/actividades/${id}`

async function master(nombre, unidad = null, area = 'bodega') {
  return post('/api/maestras', 'admin', { area, nombre, unidad }, 201)
}

function schedule(maestraId, extra = {}) {
  return post('/api/actividades', 'supervisor', {
    area: 'bodega', maestraId, dia: today(), hora: '23:59', asignadoA: 'operador', ...extra,
  }, 201)
}

function photo(bytes, type = 'image/png') {
  const form = new FormData()
  form.append('foto', new Blob([bytes], { type }), 'foto.png')
  return form
}

test('envía el aviso automático a la hora prevista en Colombia', async () => {
  const item = await master('Verificar aviso automático')
  const dia = DateTime.fromISO(today()).plus({ days: 1 }).toISODate()
  const recibido = []
  const notifications = createHttpServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    recibido.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks)) })
    res.writeHead(req.headers.authorization === `Bearer ${TEST_SECRET}` ? 201 : 401).end()
  }).listen(0, '127.0.0.1')
  try {
    await once(notifications, 'listening')
    const activity = await schedule(item._id, { dia, hora: '16:00', horaAviso: '15:00' })
    const due = new Date(`${dia}T16:00:00-05:00`)
    assert.equal(activity.horaAviso, '16:00')
    assert.equal(activity.aviso.programadoPara, due.toISOString())
    const group = await post('/api/actividades/grupos', 'admin', {
      area: 'bodega', maestraId: item._id, dia, hora: '16:00',
      destino: { tipo: 'seleccion', personas: ['otro', 'tercero'] },
    }, 201, { 'Idempotency-Key': 'avisos-automaticos-equipo' })
    assert.equal(group.total, 1)

    const send = createNotifications({
      NOTIFICATIONS_URL: `http://127.0.0.1:${notifications.address().port}/tikets/notifications/system`,
      NOTIFICATIONS_TOKEN: TEST_SECRET,
    })
    await runReminderBatch(send, new Date(due.getTime() - 1))
    assert.equal(recibido.length, 0)
    await runReminderBatch(send, due)
    await runReminderBatch(send, due)
    assert.deepEqual(recibido.flatMap(entry => entry.body.to_ids).sort(), ['operador', 'otro', 'tercero'])
    assert.ok(recibido.every(entry => entry.url === '/tikets/notifications/system'))
    const individual = recibido.find(entry => entry.body.to_ids[0] === 'operador')
    assert.equal(individual.body.target.params.actividadId, activity._id)
    assert.equal((await call(route(activity._id), 200, { role: 'operator' })).aviso.estado, 'enviado')
  } finally {
    await new Promise(resolve => notifications.close(resolve))
    await Actividad.deleteMany({ maestraId: item._id })
  }
})

test('rechaza programación pasada, sin hora o sin responsable por la API', async () => {
  const item = await master('Validar programación futura')
  const diaAnterior = DateTime.fromISO(today()).minus({ days: 1 }).toISODate()
  const diaSiguiente = DateTime.fromISO(today()).plus({ days: 1 }).toISODate()
  const base = { area: 'bodega', maestraId: item._id, dia: diaSiguiente, hora: '09:00', asignadoA: 'operador' }
  const programar = body => post('/api/actividades', 'admin', { ...base, ...body }, 400)
  assert.equal((await programar({ dia: diaAnterior })).code, 'PROGRAMACION_PASADA')
  assert.equal((await programar({ dia: today(), hora: '00:00' })).code, 'PROGRAMACION_PASADA')
  assert.equal((await programar({ hora: null, horaAviso: '09:00' })).code, 'HORA_REQUERIDA')
  assert.equal((await programar({ asignadoA: null })).code, 'RESPONSABLE_REQUERIDO')
  const series = await post('/api/actividades/series', 'admin', { ...base, dias: 2, asignadoA: null },
    400, { 'Idempotency-Key': 'serie-sin-responsable' })
  assert.equal(series.code, 'RESPONSABLE_REQUERIDO')
  const group = await post('/api/actividades/grupos', 'admin', {
    area: base.area, maestraId: base.maestraId, dia: diaAnterior, hora: base.hora, destino: { tipo: 'equipo' },
  }, 400, { 'Idempotency-Key': 'grupo-fecha-pasada' })
  assert.equal(group.code, 'PROGRAMACION_PASADA')
  assert.equal(await Actividad.countDocuments({ maestraId: item._id }), 0)

  const activity = await post('/api/actividades', 'admin', base, 201)
  const editar = body => call(`${route(activity._id)}/programacion`, 400, {
    method: 'PATCH', role: 'admin', body: { dia: diaSiguiente, hora: '09:00', asignadoA: 'operador', ...body },
  })
  assert.equal((await editar({ dia: diaAnterior })).code, 'PROGRAMACION_PASADA')
  assert.equal((await editar({ asignadoA: null })).code, 'RESPONSABLE_REQUERIDO')
  await Actividad.deleteOne({ _id: activity._id })
})

test('protege sesión, orígenes, IP y permisos, y no filtra secretos', async () => {
  await call('/api/mi-perfil', 401)
  await call('/api/mi-perfil', 401, { bearer: token('invalido', {}, {}, 'otro-secreto') })
  await call('/api/mi-perfil', 401, { bearer: token('invalido', {}, { algorithm: 'HS384' }) })
  await call('/api/mi-perfil', 401, { bearer: token('vencido', {}, { expiresIn: -600 }) })
  await call('/api/mi-perfil', 403, { role: 'operator', headers: { Origin: 'https://fuera.example' } })
  const health = await request('/health', { headers: { Origin: origin } })
  assert.equal(health.headers.get('access-control-allow-origin'), origin)
  assert.ok(health.headers.get('content-security-policy'))
  assert.equal(health.headers.get('cache-control'), 'no-store')
  const preflight = await request('/api/actividades', {
    method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' },
  })
  assert.equal(preflight.status, 204)
  assert.match(preflight.headers.get('access-control-allow-headers'), /Idempotency-Key/)
  const profile = await call('/api/mi-perfil', 200, {
    bearer: token('operador', JSON.stringify({ programacionBodegaOperador: true, esAdmin: 'true' })),
  })
  assert.deepEqual(profile.areas, [{ area: 'bodega', roles: ['Operador'] }])
  for (let index = 0; index < 50; index++) {
    await post('/api/maestras', 'limited', { area: 'bodega', nombre: 'Reservada' }, 403)
  }
  assert.equal((await post('/api/maestras', 'limited', { area: 'bodega', nombre: 'Reservada' }, 429)).code, 'LIMITE_SOLICITUDES')
})

test('valida HTTPS en producción con un proxy de confianza y limita solicitudes por IP', async () => {
  const production = readConfig({
    ...config, NODE_ENV: 'production', CORS_ORIGINS: 'https://portal.example',
    WMS_API_URL: 'https://wms.example/api',
    TRUST_PROXY: '127.0.0.1', RATE_LIMIT_IP: '3', S3_FORCE_PATH_STYLE: 'false',
  })
  const restricted = createApp(production, { storage: {}, ready: () => true }).listen(0, '127.0.0.1')
  await once(restricted, 'listening')
  try {
    const base = 'http://127.0.0.1:' + restricted.address().port
    const insecure = await fetch(base + '/api/mi-perfil', { headers: { Authorization: 'Bearer ' + tokens.operator } })
    assert.equal(insecure.status, 400)
    assert.equal((await insecure.json()).error.code, 'HTTPS_REQUERIDO')
    const secure = await fetch(base + '/api/mi-perfil', {
      headers: { Authorization: 'Bearer ' + tokens.operator, 'X-Forwarded-Proto': 'https' },
    })
    assert.equal(secure.status, 200)
    await secure.text()
    const health = await fetch(base + '/health')
    assert.equal(health.status, 200)
    await health.text()
    const blocked = await fetch(base + '/health')
    assert.equal(blocked.status, 429)
    assert.ok(blocked.headers.get('retry-after'))
    await blocked.text()
  } finally {
    await new Promise(resolve => restricted.close(resolve))
  }
})

test('acepta el tráfico interno detrás del proxy HTTPS de producción sin TRUST_PROXY', async () => {
  const production = readConfig({
    ...config, NODE_ENV: 'production', CORS_ORIGINS: 'https://portal.example',
    WMS_API_URL: 'https://wms.example/api', TRUST_PROXY: '', S3_FORCE_PATH_STYLE: 'false',
  })
  const proxied = createApp(production, { storage: {}, ready: () => true }).listen(0, '127.0.0.1')
  await once(proxied, 'listening')
  try {
    const endpoint = 'http://127.0.0.1:' + proxied.address().port + '/api/mi-perfil'
    const unsigned = await fetch(endpoint)
    assert.equal(unsigned.status, 401)
    await unsigned.text()
    const signed = await fetch(endpoint, { headers: { Authorization: 'Bearer ' + tokens.operator } })
    assert.equal(signed.status, 200)
    await signed.text()
  } finally {
    await new Promise(resolve => proxied.close(resolve))
  }
})

test('restringe las maestras por área y conserva el nombre histórico', async () => {
  const item = await master('Inspeccionar zona')
  await post('/api/maestras', 'admin', { area: 'bodega', nombre: 'inspeccionar  zona' }, 409)
  await master('Inspeccionar zona', null, 'servicios_generales')
  await call('/api/maestras?area=bodega', 403, { role: 'services' })
  await call('/api/maestras?area%5B%24ne%5D=0', 400, { role: 'operator' })
  await post('/api/actividades', 'operator', { area: 'bodega', maestraId: item._id, dia: today() }, 403)
  const task = await schedule(item._id, { asignadoA: 'operador' })
  await call(`/api/maestras/${item._id}`, 200, { role: 'admin', method: 'PATCH', body: { nombre: 'Inspeccionar nueva zona', activa: false } })
  await post('/api/actividades', 'supervisor', { area: 'bodega', maestraId: item._id, dia: today() }, 400)
  assert.equal((await call(route(task._id), 200, { role: 'operator' })).nombre, 'Inspeccionar zona')
  await call(route(task._id), 404, { role: 'services' })
})

test('separa los permisos, la maestra y el directorio de Residuos Industriales', async () => {
  const area = 'residuos_industriales'
  const bearer = token('operador-residuos', { programacionResiduosIndustrialesOperador: true })
  const perfil = await call('/api/mi-perfil', 200, { bearer })
  assert.deepEqual(perfil.areas, [{ area, roles: ['Operador'] }])

  const nombre = 'Clasificar material'
  const bodega = await master(nombre)
  const residuos = await master(nombre, null, area)
  assert.notEqual(residuos._id, bodega._id)
  await call(`/api/maestras?area=${area}`, 403, { bearer })
  const maestras = await call(`/api/maestras?area=${area}`, 200, { bearer: token('consulta', { programacionResiduosIndustrialesAdministrar: true }) })
  assert.deepEqual(maestras.map(item => item._id), [residuos._id])
  await call(`/api/maestras?area=${area}`, 403, { role: 'operator' })
  await call('/api/maestras?area=bodega', 403, { bearer })

  const body = {
    area, maestraId: residuos._id, dia: DateTime.fromISO(today()).plus({ days: 1 }).toISODate(), hora: '14:00',
  }
  const wrong = await post('/api/actividades', 'admin', { ...body, asignadoA: 'operador' }, 400)
  assert.equal(wrong.code, 'OPERADOR_NO_HABILITADO')
  const actividad = await post('/api/actividades', 'admin', { ...body, asignadoA: 'operador-residuos' }, 201)
  try {
    assert.equal(actividad.area, area)
    assert.equal(actividad.horaAviso, '14:00')
    await call(route(actividad._id), 200, { bearer })
    await call(route(actividad._id), 404, { role: 'operator' })
  } finally {
    await Actividad.deleteOne({ _id: actividad._id })
  }
})

test('no duplica una rutina y preserva las reprogramaciones ante reintentos', async () => {
  const item = await master('Revisión de montacargas')
  const args = { area: 'bodega', maestraId: item._id, dia: today(), dias: 3, hora: '23:59', asignadoA: 'operador' }
  const headers = { 'Idempotency-Key': 'rutina-primera' }
  const saved = await post('/api/actividades/series', 'supervisor', args, 201, headers)
  const activity = await Actividad.findOne({ serieId: saved.serieId, dia: args.dia })
  assert.ok(activity)
  const diaNuevo = DateTime.fromISO(args.dia).plus({ days: 4 }).toISODate()
  await call(`${route(activity.id)}/programacion`, 200, {
    role: 'supervisor', method: 'PATCH', body: { dia: diaNuevo, hora: '09:00', asignadoA: 'operador' },
  })
  const same = await post('/api/actividades/series', 'supervisor', args, 201, headers)
  assert.deepEqual(same, saved)
  assert.equal(await Actividad.countDocuments({ serieId: saved.serieId }), 3)
  const moved = await Actividad.findById(activity.id)
  assert.equal(moved.hora, '09:00')
  assert.equal(moved.dia, diaNuevo)
  await post('/api/actividades/series', 'supervisor', { ...args, dias: 4 }, 409, headers)
})

test('impide doble cronómetro, permite deshacer y cierra solo con foto válida', async () => {
  const item = await master('Limpiar tungsteno', 'kg')
  const first = await schedule(item._id)
  const second = await schedule(item._id)
  const starts = await Promise.all([first, second].map(activity =>
    request(`${route(activity._id)}/inicio`, { role: 'assignedSupervisor', method: 'POST' })))
  const statuses = starts.map(response => response.status)
  assert.deepEqual([...statuses].sort(), [200, 409])
  await Promise.all(starts.map(response => response.json()))
  const running = [first, second][statuses.indexOf(200)]
  const pending = await post(`${route(running._id)}/deshacer-inicio`, 'assignedSupervisor')
  assert.equal(pending.estado, 'pendiente')
  const started = await post(`${route(running._id)}/inicio`, 'assignedSupervisor')
  assert.ok(started.tramoInicioEn)
  const paused = await post(`${route(running._id)}/pausa`, 'assignedSupervisor', { motivo: 'Espera de equipo' })
  assert.equal(paused.estado, 'pausada')
  await post(`${route(running._id)}/inicio`, 'assignedSupervisor')
  await post(`${route(running._id)}/cierre`, 'assignedSupervisor', {}, 400)
  const closed = await post(`${route(running._id)}/cierre`, 'assignedSupervisor', { cantidad: 80 })
  assert.equal(closed.estado, 'evidencia_pendiente')
  const url = `${route(running._id)}/evidencia`
  await call(url, 404, { role: 'supervisor' })
  await call(url, 415, { role: 'assignedSupervisor', method: 'PUT', body: photo(Buffer.from('<svg/>')) })
  const bytes = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#22aa55' } }).png().toBuffer()
  unavailable = true
  try {
    await call(url, 502, { role: 'assignedSupervisor', method: 'PUT', body: photo(bytes) })
  } finally {
    unavailable = false
  }
  assert.equal((await call(route(running._id), 200, { role: 'operator' })).estado, 'evidencia_pendiente')
  const done = await call(url, 200, { role: 'assignedSupervisor', method: 'PUT', body: photo(bytes) })
  assert.equal(done.estado, 'realizada')
  assert.equal(done.cierreEn, closed.cierreEn)
  assert.ok(done.foto.bytes)
  assert.equal(done.foto.clave, undefined)
  await call(url, 200, { role: 'assignedSupervisor', method: 'PUT', body: photo(bytes) })
  assert.equal(objects.size, 1)
  const download = await request(url, { role: 'supervisor' })
  assert.equal(download.status, 200)
  assert.equal(download.headers.get('content-type'), 'image/webp')
  assert.equal((await download.arrayBuffer()).byteLength, done.foto.bytes)
  await call(url, 404, { role: 'services' })
})

test('aplaza con motivo y entrega un aviso vigente una sola vez por ejecución', async () => {
  const item = await master('Organizar zona')
  const task = await schedule(item._id)
  const id = route(task._id)
  const activity = await post(`${id}/aplazar`, 'assignedSupervisor', { minutos: 15, motivo: 'espera_equipo' })
  assert.equal(activity.aviso.estado, 'pendiente')
  assert.equal((await call(id, 200, { role: 'supervisor' })).eventos.at(-1).motivo, 'espera_equipo')
  await post(`${id}/aplazar`, 'assignedSupervisor', { minutos: 15, motivo: 'otro' }, 400)
  await Actividad.updateOne({ _id: task._id }, { $set: { 'aviso.intentoDesde': new Date(Date.now() - 1000) } })
  const sent = []
  await Promise.all([runReminderBatch(record => sent.push(record.id)), runReminderBatch(record => sent.push(record.id))])
  assert.deepEqual(sent, [task._id])
  assert.equal((await call(id, 200, { role: 'operator' })).aviso.estado, 'enviado')
})

test('invalida avisos al iniciar o cerrar y omite pendientes con marcas de ejecución', async () => {
  const item = await master('Revisar aviso de ejecución')
  const tareas = []
  try {
    for (let i = 0; i < 3; i++) tareas.push(await schedule(item._id))
    const [actividad, iniciada, cerrada] = tareas
    const id = route(actividad._id)
    const avisoAnterior = (await Actividad.findById(actividad._id)).aviso.toObject()

    assert.equal((await post(`${id}/inicio`, 'assignedSupervisor')).aviso, null)
    assert.equal((await post(`${id}/deshacer-inicio`, 'assignedSupervisor')).aviso, null)
    await post(`${id}/inicio`, 'assignedSupervisor')
    await Actividad.updateOne({ _id: actividad._id }, { $set: { aviso: avisoAnterior } })
    assert.equal((await post(`${id}/cierre`, 'assignedSupervisor')).aviso, null)

    const vencido = new Date(Date.now() - 1000)
    await Actividad.updateOne({ _id: iniciada._id }, {
      $set: { primerInicioEn: vencido, 'aviso.intentoDesde': vencido },
    })
    await Actividad.updateOne({ _id: cerrada._id }, {
      $set: { cierreEn: vencido, 'aviso.intentoDesde': vencido },
    })
    const enviados = []
    await runReminderBatch(record => enviados.push(record.id))
    assert.deepEqual(enviados.filter(id => tareas.some(tarea => tarea._id === id)), [])
  } finally {
    await Actividad.deleteMany({ _id: { $in: tareas.map(tarea => tarea._id) } })
  }
})

test('editar la nota conserva el aviso enviado y cambiar su hora crea otro', async () => {
  const item = await master('Revisar aviso tras edición')
  const dia = DateTime.fromISO(today()).plus({ days: 1 }).toISODate()
  const task = await schedule(item._id, { dia, hora: '09:00' })
  try {
    const id = route(task._id)
    const original = await Actividad.findById(task._id)
    await Actividad.updateOne({ _id: task._id }, {
      $set: { 'aviso.intentoDesde': new Date(Date.now() - 1000) },
    })
    const sent = []
    await runReminderBatch(record => sent.push(record.id))
    const editar = hora => call(`${id}/programacion`, 200, {
      method: 'PATCH', role: 'supervisor',
      body: { dia: task.dia, asignadoA: 'operador', hora, nota: 'Nota editada' },
    })
    assert.equal((await editar('09:00')).aviso.estado, 'enviado')
    assert.equal((await Actividad.findById(task._id)).aviso.id, original.aviso.id)
    await runReminderBatch(record => sent.push(record.id))
    assert.deepEqual(sent.filter(id => id === task._id), [task._id])

    assert.equal((await editar('10:00')).aviso.estado, 'pendiente')
    assert.notEqual((await Actividad.findById(task._id)).aviso.id, original.aviso.id)
  } finally {
    await Actividad.deleteOne({ _id: task._id })
  }
})

test('registra y permite deshacer un imprevisto del otro perfil', async () => {
  const item = await master('Aseo de zona', null, 'servicios_generales')
  const input = { area: 'servicios_generales', maestraId: item._id }
  await post('/api/actividades/imprevistas', 'operator', input, 403)
  const activity = await post('/api/actividades/imprevistas', 'servicesSupervisor', input, 201)
  assert.equal(activity.estado, 'en_curso')
  assert.equal(activity.origen, 'imprevista')
  assert.equal((await post(`${route(activity._id)}/deshacer-inicio`, 'servicesSupervisor')).estado, 'pendiente')
})

test('permite iniciar directamente desde la maestra, con asignación propia y sin otro cronómetro activo', async () => {
  const item = await master('Verificar piso', null, 'servicios_generales')
  const input = { area: 'servicios_generales', maestraId: item._id }
  await post('/api/actividades/directas', 'operator', input, 403)
  const activity = await post('/api/actividades/directas', 'servicesSupervisor', input, 201)
  assert.equal(activity.estado, 'en_curso')
  assert.equal(activity.origen, 'directa')
  assert.equal(activity.asignadoA, 'servicios')
  await post('/api/actividades/imprevistas', 'servicesSupervisor', input, 409)
  const detail = await call(route(activity._id), 200, { role: 'services' })
  assert.equal(detail.eventos[0].tipo, 'iniciada')
  await post(route(activity._id) + '/deshacer-inicio', 'servicesSupervisor')
})

test('dos supervisores comparten la ejecución y los integrantes ven el mismo resultado', async () => {
  const item = await master('Cargue en equipo')
  const body = { area: 'bodega', maestraId: item._id, dia: today(), hora: '23:59', destino: { tipo: 'equipo' } }
  const headers = { 'Idempotency-Key': 'cargue-bodega-dia' }
  const endpoint = '/api/actividades/grupos'
  await post(endpoint, 'operator', body, 403, headers)
  await post(endpoint, 'supervisor', { ...body, destino: { tipo: 'seleccion', personas: ['operador', 'servicios'] } }, 400, headers)
  const [group, repeated] = await Promise.all([
    post(endpoint, 'supervisor', body, 201, headers),
    post(endpoint, 'supervisor', body, 201, headers),
  ])
  assert.deepEqual(repeated, group)
  assert.equal(group.total, 1)
  assert.equal(group.personas, 3)
  const records = await Actividad.find({ grupoId: group.grupoId })
  assert.equal(records.length, 1)
  const [task] = records
  assert.deepEqual(task.asignadoA, ['operador', 'otro', 'tercero'])
  assert.equal(task.horaAviso, '23:59')
  const id = route(task.id)
  for (const role of ['operator', 'other']) {
    const own = await call('/api/actividades?area=bodega&soloMias=true', 200, { role })
    assert.deepEqual(own.filter(row => row.grupoId === group.grupoId).map(row => row._id), [task.id])
  }
  await post(id + '/inicio', 'outsider', undefined, 404)
  const inicio = await post(id + '/inicio', 'assignedSupervisor')
  assert.equal(inicio.iniciadaPor, 'operador')
  assert.equal((await post(id + '/inicio', 'otherSupervisor')).primerInicioEn, inicio.primerInicioEn)
  await post(id + '/deshacer-inicio', 'otherSupervisor', undefined, 409)
  const extra = await schedule(item._id, { asignadoA: 'otro', dia: today() })
  await post(route(extra._id) + '/inicio', 'supervisor', undefined, 409)
  const consulta = await call('/api/actividades/seguimiento?estado=en_curso&responsable=otro&buscar=Cargue', 200, { role: 'supervisor' })
  assert.equal(consulta.total, 1)
  assert.deepEqual(consulta.actividades[0].asignadoA, task.asignadoA)
  assert.ok(consulta.responsables.includes('tercero'))
  await post(id + '/cierre', 'otherSupervisor', {})
  assert.equal((await call(id, 200, { role: 'operator' })).estado, 'evidencia_pendiente')
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#22aa55' } }).png().toBuffer()
  await call(id + '/evidencia', 404, { role: 'outsider', method: 'PUT', body: photo(bytes) })
  const done = await call(id + '/evidencia', 200, { role: 'otherSupervisor', method: 'PUT', body: photo(bytes) })
  assert.equal(done.estado, 'realizada')
  assert.equal(done.finalizadaPor, 'otro')
  assert.equal((await call(id, 200, { role: 'operator' })).cierreEn, done.cierreEn)

  roster = ['operador', 'otro', 'nuevo']
  try {
    assert.deepEqual(await post(endpoint, 'supervisor', body, 201, headers), group)
    assert.equal(await Actividad.countDocuments({ grupoId: group.grupoId }), 1)
    const selection = await post(endpoint, 'supervisor', {
      ...body, dias: 2, destino: { tipo: 'seleccion', personas: ['otro', 'operador'] },
    }, 201, { 'Idempotency-Key': 'cargue-seleccion-repetida' })
    assert.equal(selection.total, 2)
    assert.equal(await Actividad.countDocuments({ grupoId: selection.grupoId, asignadoA: 'nuevo' }), 0)
  } finally {
    roster = ['operador', 'otro', 'tercero']
  }
})

test('la agenda lista las tareas programadas y recurrentes al aplicar el filtro de origen', async () => {
  const area = 'servicios_generales'
  const maestra = await master('Agenda por origen', null, area)
  const records = await Actividad.insertMany(['programada', 'rutina', 'directa', 'imprevista'].map(origen => ({
    maestraId: maestra._id, nombre: maestra.nombre, area, dia: today(), origen, creadoPor: 'prueba', asignadoA: 'servicios',
  })))
  const url = `/api/actividades?area=${area}&dia=${today()}`
  const bearer = token('gerencia-servicios', { programacionServiciosGeneralesGerencia: true })
  try {
    const filas = actividades => actividades.filter(row => row.maestraId === maestra._id).map(row => row.origen)
    const agenda = await call(`${url}&soloProgramadas=true`, 200, { bearer })
    assert.deepEqual(new Set(filas(agenda)), new Set(['programada', 'rutina']))
    const todas = await call(url, 200, { role: 'services' })
    assert.deepEqual(new Set(filas(todas)), new Set(['programada', 'rutina', 'directa', 'imprevista']))
  } finally {
    await Actividad.deleteMany({ _id: { $in: records.map(row => row._id) } })
  }
})

test('consulta los horarios por HTTP con el JWT de la sesión y mantiene el tablero disponible si falla esa API', async () => {
  const persona = 'horario-por-api'
  const dia = today()
  const maestra = await master('Actividad de horario por API')
  const registro = await Actividad.create({
    maestraId: maestra._id, nombre: maestra.nombre, area: 'bodega', origen: 'programada',
    dia, asignadoA: persona, creadoPor: 'prueba',
  })
  let responder = true
  let consulta
  const control = createHttpServer((req, res) => {
    consulta = { ruta: req.url, metodo: req.method, authorization: req.headers.authorization }
    res.writeHead(responder ? 200 : 401, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(responder ? [
      { documento: persona, horario_int: '08:00:00', horario_off: '17:00:00' },
      { documento: 'otro-personal', horario_int: '09:00:00', horario_off: '18:00:00' },
    ] : { detail: 'Sin acceso' }))
  }).listen(0, '127.0.0.1')
  await once(control, 'listening')
  const testApp = createApp({
    ...config, WMS_API_URL: undefined,
    CONTROL_INGRESOS_API_URL: `http://127.0.0.1:${control.address().port}/`,
  }, { storage: {}, ready: () => true }).listen(0, '127.0.0.1')
  await once(testApp, 'listening')

  const authorization = `Bearer ${tokens.supervisor}`
  const url = `http://127.0.0.1:${testApp.address().port}/api/rendimiento/datos?area=bodega&desde=${dia}&hasta=${dia}&responsable=${persona}`
  try {
    const conectado = await fetch(url, { headers: { Authorization: authorization } })
    assert.equal(conectado.status, 200)
    const { data } = await conectado.json()
    assert.deepEqual(consulta, { ruta: '/app/personal', metodo: 'GET', authorization })
    assert.equal(data.estadoHorarios, 'disponible')
    assert.equal(data.resumen.conHorario, 1)
    assert.deepEqual(data.personas.map(item => item._id), [persona])

    responder = false
    const sinHorarios = await fetch(url, { headers: { Authorization: authorization } })
    assert.equal(sinHorarios.status, 200)
    assert.equal((await sinHorarios.json()).data.estadoHorarios, 'no_disponible')
  } finally {
    await Promise.all([
      new Promise(resolve => testApp.close(resolve)),
      new Promise(resolve => control.close(resolve)),
      Actividad.deleteOne({ _id: registro._id }),
    ])
  }
})

test('lista una semana completa de actividades propias sin mezclar áreas, fechas ni personas', async () => {
  const area = 'servicios_generales'
  const maestra = await master('Agenda de siete días', null, area)
  const base = DateTime.fromISO(today(), { zone: 'America/Bogota' })
  const day = offset => base.plus({ days: offset }).toISODate()
  const fixtures = [
    { offset: 0 }, { offset: 1 }, { offset: 7, origen: 'rutina' }, { offset: 8 },
    { offset: 2, asignadoA: 'otro' }, { offset: 3, area: 'bodega' },
    { offset: 4, estado: 'cancelada' }, { offset: 5, origen: 'imprevista' },
  ]
  const records = await Actividad.insertMany(fixtures.map(({ offset, ...extra }) => ({
    maestraId: maestra._id, nombre: maestra.nombre, area, dia: day(offset),
    origen: 'programada', creadoPor: 'prueba', asignadoA: 'servicios', ...extra,
  })))
  const url = `/api/actividades?area=${area}&soloMias=true&soloProgramadas=true&estado=pendiente`
  try {
    const result = await call(`${url}&desde=${day(1)}&hasta=${day(7)}`, 200, { role: 'services' })
    assert.deepEqual(result.filter(row => row.maestraId === maestra._id).map(row => row._id),
      [records[1].id, records[2].id])
    await call(`${url}&desde=${day(7)}&hasta=${day(1)}`, 400, { role: 'services' })
    await call(`${url}&dia=${day(1)}&desde=${day(1)}`, 400, { role: 'services' })
  } finally {
    await Actividad.deleteMany({ _id: { $in: records.map(row => row._id) } })
  }
})

test('seguimiento combina las áreas autorizadas, prioriza el trabajo en curso y pagina el día', async () => {
  const dia = DateTime.fromISO(today(), { zone: 'America/Bogota' })
  const ayer = dia.minus({ days: 1 }).toISODate()
  const asunto = 'Seguimiento [turno]'
  const base = { dia: dia.toISODate(), area: 'bodega', origen: 'imprevista', creadoPor: 'prueba', estado: 'pendiente' }
  const rows = await Actividad.insertMany([
    { ...base, nombre: `${asunto} cargue`, dia: ayer, asignadoA: 'persona-seguimiento', estado: 'en_curso',
      primerInicioEn: new Date(), tramoInicioEn: new Date(), foto: { clave: 'privada', tipo: 'image/webp', bytes: 1, guardadaEn: new Date() } },
    { ...base, nombre: `${asunto} servicio`, area: 'servicios_generales', asignadoA: 'persona-servicios' },
    { ...base, nombre: `${asunto} pendiente anterior`, dia: ayer, asignadoA: 'persona-anterior' },
    { ...base, nombre: `${asunto} finalizada`, dia: ayer, asignadoA: 'persona-seguimiento', estado: 'realizada',
      cierreEn: dia.plus({ hours: 8 }).toJSDate() },
    { ...base, nombre: `${asunto} mañana`, dia: dia.plus({ days: 1 }).toISODate() },
    ...Array.from({ length: 30 }, (_, index) => ({ ...base, nombre: `${asunto} por asignar ${index + 1}` })),
  ])
  const unaArea = token('gerencia-bodega', { programacionBodegaGerencia: true })
  const ambasAreas = token('gerencia-general', { programacionBodegaGerencia: true, programacionServiciosGeneralesGerencia: true })
  const endpoint = '/api/actividades/seguimiento'
  const url = `${endpoint}?buscar=${encodeURIComponent(asunto)}`
  try {
    await call(endpoint, 403, { role: 'operator' })
    await call(`${url}&area=servicios_generales`, 403, { bearer: unaArea })
    await call(`${url}&dia=${dia.plus({ days: 1 }).toISODate()}`, 400, { bearer: unaArea })
    const primera = await call(url, 200, { bearer: ambasAreas })
    assert.equal(primera.total, 33)
    assert.equal(primera.actividades.length, 30)
    assert.equal(primera.actividades[0]._id, rows[0].id)
    assert.equal('foto' in primera.actividades[0], false)
    assert.equal(primera.conteos.en_curso, 1)
    assert.equal(primera.conteos.sin_asignar, 30)
    assert.equal(primera.responsables.includes('persona-anterior'), false)
    const segunda = await call(`${url}&pagina=2`, 200, { bearer: ambasAreas })
    assert.equal(segunda.actividades.length, 3)
    assert.equal(segunda.total, 33)
    assert.equal(segunda.actividades.at(-1)._id, rows[3].id)
    assert.equal(new Set([...primera.actividades, ...segunda.actividades].map(row => row._id)).size, 33)
    const bodega = await call(url, 200, { bearer: unaArea })
    assert.equal(bodega.total, 32)
    assert.ok(bodega.actividades.every(row => row.area === 'bodega'))
    const servicio = await call(`${url}&area=servicios_generales&estado=pendiente`, 200, { bearer: ambasAreas })
    assert.deepEqual(servicio.actividades.map(row => row._id), [rows[1].id])
    const responsable = await call(`${url}&responsable=persona-seguimiento&estado=en_curso`, 200, { bearer: ambasAreas })
    assert.equal(responsable.total, 1)
    assert.equal(responsable.totalGeneral, 2)
    const anterior = await call(`${url}&dia=${ayer}`, 200, { bearer: ambasAreas })
    assert.ok(anterior.actividades.some(row => row._id === rows[2].id))
    await call(`${route(rows[0].id)}/cancelar`, 404, { bearer: unaArea, method: 'POST', body: { motivo: 'No autorizado' } })
  } finally {
    await Actividad.deleteMany({ _id: { $in: rows.map(row => row._id) } })
  }
})

test('el historial incluye hoy y solo devuelve tareas propias de las áreas operables', async () => {
  const item = await master('Auditoría histórica')
  const yesterday = DateTime.fromISO(today()).minus({ days: 1 }).toISODate()
  const older = DateTime.fromISO(today()).minus({ days: 2 }).toISODate()
  const historical = { maestraId: item._id, nombre: item.nombre, area: 'bodega', origen: 'programada', creadoPor: 'supervisor' }
  const [newest, prior] = (await Actividad.insertMany([
    { ...historical, dia: yesterday, asignadoA: 'operador', nota: 'Revisar lote [A]' },
    { ...historical, dia: older, asignadoA: 'operador', referencia: { tipo: 'lote', id: 'REFERENCIA-B' } },
    { ...historical, dia: yesterday, asignadoA: 'otro' },
  ])).map(record => ({ _id: record.id }))
  const actual = await schedule(item._id)
  const tomorrow = DateTime.fromISO(today()).plus({ days: 1 }).toISODate()
  await schedule(item._id, { dia: tomorrow })
  const services = await Actividad.create({
    maestraId: item._id, nombre: item.nombre, area: 'servicios_generales', dia: yesterday,
    origen: 'programada', asignadoA: 'operador', creadoPor: 'supervisor',
  })

  const url = '/api/actividades/historial'
  const buscar = encodeURIComponent('auditoría histórica')
  await call(url, 403, { role: 'agenda' })
  await call(url + '?asignadoA=otro', 400, { role: 'operator' })
  const primera = await call(`${url}?buscar=${buscar}&limite=1`, 200, { role: 'operator' })
  assert.deepEqual(primera.actividades.map(row => row._id), [actual._id])
  assert.equal(primera.total, 3)
  assert.equal(primera.hayMas, true)

  const exacta = await call(`${url}?dia=${yesterday}&buscar=${encodeURIComponent('LOTE [a]')}`, 200, { role: 'operator' })
  assert.deepEqual(exacta.actividades.map(row => row._id), [newest._id])
  const rango = await call(`${url}?desde=${older}&hasta=${yesterday}&buscar=${buscar}`, 200, { role: 'operator' })
  assert.deepEqual(rango.actividades.map(row => row._id), [newest._id, prior._id])
  const desde = await call(`${url}?desde=${yesterday}&buscar=${buscar}`, 200, { role: 'operator' })
  assert.deepEqual(desde.actividades.map(row => row._id), [actual._id, newest._id])
  const hasta = await call(`${url}?hasta=${older}&buscar=${buscar}`, 200, { role: 'operator' })
  assert.deepEqual(hasta.actividades.map(row => row._id), [prior._id])
  await call(`${url}?desde=${yesterday}&hasta=${older}`, 400, { role: 'operator' })
  const referencia = await call(`${url}?buscar=referencia-b`, 200, { role: 'operator' })
  assert.deepEqual(referencia.actividades.map(row => row._id), [prior._id])
  const hoy = await call(`${url}?dia=${today()}&buscar=${buscar}`, 200, { role: 'operator' })
  assert.deepEqual(hoy.actividades.map(row => row._id), [actual._id])
  assert.equal(hoy.total, 1)
  const futuro = await call(`${url}?dia=${tomorrow}&buscar=${buscar}`, 200, { role: 'operator' })
  assert.deepEqual(futuro, { actividades: [], total: 0, hayMas: false })
  const rangoFuturo = await call(`${url}?desde=${today()}&hasta=${tomorrow}&buscar=${buscar}`, 200, { role: 'operator' })
  assert.deepEqual(rangoFuturo.actividades.map(row => row._id), [actual._id])

  const bearer = token('operador', { programacionBodegaOperador: true, programacionServiciosGeneralesOperador: true })
  const ambas = await call(`${url}?dia=${yesterday}&buscar=${buscar}`, 200, { bearer })
  assert.deepEqual(new Set(ambas.actividades.map(row => row._id)), new Set([newest._id, services.id]))
})

test('el historial devuelve lotes de 30 y el total para la búsqueda aplicada', async () => {
  const nombre = 'Conteo del historial'
  const fixtures = await Actividad.insertMany(Array.from({ length: 65 }, (_, indice) => ({
    area: 'bodega', nombre, dia: today(), origen: 'imprevista', estado: 'realizada',
    asignadoA: 'operador', creadoPor: 'operador', nota: `Lote ${indice + 1}`,
  })))
  try {
    const url = `/api/actividades/historial?buscar=${encodeURIComponent(nombre)}`
    const ids = fixtures.map(row => row.id).sort().reverse()
    for (const pagina of [1, 2, 3, 4]) {
      const { actividades, total, hayMas } = await call(`${url}&pagina=${pagina}`, 200, { role: 'operator' })
      assert.deepEqual(actividades.map(row => row._id), ids.slice((pagina - 1) * 30, pagina * 30))
      assert.equal(total, 65)
      assert.equal(hayMas, pagina < 3)
    }
  } finally {
    await Actividad.deleteMany({ _id: { $in: fixtures.map(row => row._id) } })
  }
})

test('los promedios usan el tiempo efectivo de las tareas propias realizadas en áreas operables', async () => {
  const item = await master('Control de pasillos')
  const yesterday = DateTime.fromISO(today()).minus({ days: 1 }).toISODate()
  const tomorrow = DateTime.fromISO(today()).plus({ days: 1 }).toISODate()
  const base = {
    maestraId: item._id, nombre: item.nombre, dia: today(), area: 'bodega',
    origen: 'directa', estado: 'realizada', asignadoA: 'promedios', creadoPor: 'promedios', milisegundosEfectivos: 120000,
  }
  const imprevisto = { ...base, maestraId: undefined, nombre: 'Recoger materiales', origen: 'imprevista' }
  const rows = await Actividad.insertMany([
    { ...base, dia: yesterday, nombre: 'Control anterior' },
    { ...base, milisegundosEfectivos: 240000 },
    { ...base, milisegundosEfectivos: 999000, estado: 'cancelada' },
    { ...base, milisegundosEfectivos: 999000, estado: 'evidencia_pendiente' },
    { ...base, milisegundosEfectivos: 999000, asignadoA: 'otro' },
    { ...base, milisegundosEfectivos: 999000, area: 'servicios_generales' },
    { ...base, milisegundosEfectivos: 999000, dia: tomorrow },
    imprevisto,
    { ...imprevisto, milisegundosEfectivos: 60000 },
    { ...imprevisto, nombre: 'Registrar novedad', estado: 'pendiente' },
  ])
  const bearer = token('promedios', { programacionBodegaOperador: true })

  try {
    const url = '/api/actividades/promedios'
    await call(url, 403, { role: 'agenda' })
    await call(url + '?asignadoA=otro', 400, { bearer })
    const { total, promedios } = await call(url + '?limite=1', 200, { bearer })
    assert.equal(total, 2)
    assert.equal(promedios.length, 1)
    assert.equal(promedios[0].nombre, item.nombre)
    assert.equal(promedios[0].realizadas, 2)
    assert.equal(promedios[0].promedioMilisegundos, 180000)
    assert.equal(promedios[0].totalMilisegundos, 360000)
    assert.equal(promedios[0].minimoMilisegundos, 120000)
    assert.equal(promedios[0].maximoMilisegundos, 240000)
    const segunda = await call(url + '?limite=1&pagina=2', 200, { bearer })
    assert.equal(segunda.promedios[0].nombre, imprevisto.nombre)
    assert.equal(segunda.promedios[0].promedioMilisegundos, 90000)

    const historial = await call(`/api/actividades/historial?dia=${yesterday}&limite=1`, 200, { bearer })
    assert.equal(historial.actividades[0]._id, rows[0].id)
    assert.equal(historial.actividades[0].promedioMilisegundos, 180000)
    const sinPromedios = await call(`/api/actividades/historial?dia=${yesterday}&limite=1&incluirPromedios=false`, 200, { bearer })
    assert.equal(sinPromedios.actividades[0]._id, rows[0].id)
    assert.equal('promedioMilisegundos' in sinPromedios.actividades[0], false)
    const pendiente = await call('/api/actividades/historial?buscar=Registrar+novedad', 200, { bearer })
    assert.equal(pendiente.actividades[0].promedioMilisegundos, null)
  } finally {
    await Actividad.deleteMany({ _id: { $in: rows.map(row => row._id) } })
  }
})

test('Datos calcula actividad, nota y jornada estimada por persona con los permisos de área', async () => {
  const maestra = await master('Medición de la agenda')
  const maestraRutina = await master('Tarea con horario')
  let prev = DateTime.fromISO(today(), { zone: 'America/Bogota' }).minus({ days: 1 })
  const calendario = calendarioLaboral(+prev.minus({ days: 14 }), +prev.plus({ days: 1 }))
  while (!calendario.get(prev.toISODate())) prev = prev.minus({ days: 1 })
  const ayer = prev.toISODate()
  const antes = prev.minus({ days: 1 }).toISODate()
  const minutos = valor => valor * 60000
  const hora = valor => prev.plus({ minutes: valor }).toJSDate()
  const base = {
    nombre: 'Actividad de datos', dia: ayer, area: 'bodega', estado: 'realizada',
    origen: 'imprevista', creadoPor: 'prueba', asignadoA: 'medicion-ana',
  }
  const registros = await Actividad.insertMany([
    {
      ...base, nombre: 'Turno anterior', dia: antes, primerInicioEn: hora(-30), cierreEn: hora(55),
      milisegundosEfectivos: minutos(65), milisegundosAprobados: minutos(78),
      referenciaTiempo: { version: 1, rangos: [{ desde: null, hasta: null, milisegundos: minutos(60) }] },
      eventos: [
        { tipo: 'inicio_imprevisto', fecha: hora(-30) }, { tipo: 'pausada', fecha: hora(15) },
        { tipo: 'reanudada', fecha: hora(35) }, { tipo: 'cierre_pendiente_de_foto', fecha: hora(55) },
      ],
    },
    {
      ...base, maestraId: maestraRutina._id, nombre: 'Tarea con horario', origen: 'rutina', primerInicioEn: hora(480), cierreEn: hora(510),
      milisegundosEfectivos: minutos(30),
      referenciaTiempo: { version: 1, rangos: [{ desde: null, hasta: null, milisegundos: minutos(30) }] },
      eventos: [{ tipo: 'iniciada', fecha: hora(480) }, { tipo: 'cierre_pendiente_de_foto', fecha: hora(510) }],
    },
    { ...base, maestraId: maestra._id, nombre: 'Pendiente asignada', origen: 'programada', estado: 'pendiente' },
    { ...base, maestraId: maestra._id, nombre: 'Tarea sin asignar', asignadoA: null, origen: 'programada', estado: 'pendiente' },
    { ...base, area: 'servicios_generales', nombre: 'Tarea del otro equipo', cierreEn: hora(730), milisegundosEfectivos: minutos(12) },
    { ...base, maestraId: maestra._id, nombre: 'Otra persona', asignadoA: 'medicion-david', origen: 'programada', estado: 'pendiente' },
    { ...base, maestraId: maestra._id, nombre: 'Operación de hoy', dia: today(), asignadoA: 'medicion-hoy', origen: 'programada', estado: 'pendiente' },
  ])
  const unaArea = token('medicion-supervisor', { programacionBodegaSupervisor: true })
  const todas = token('medicion-supervisor-total', { programacionBodegaSupervisor: true, programacionServiciosGeneralesSupervisor: true })
  const atajo = '/api/rendimiento/datos'
  const url = `${atajo}?desde=${ayer}&hasta=${ayer}`
  try {
    await call(url, 403, { role: 'operator' })
    await call(`${url}&area=servicios_generales`, 403, { bearer: unaArea })
    const resumen = await call(`${url}&minutosJornada=480`, 200, { bearer: unaArea })
    const ana = resumen.personas.find(row => row._id === 'medicion-ana')
    const david = resumen.personas.find(row => row._id === 'medicion-david')
    assert.deepEqual(ana.areas, ['bodega'])
    assert.equal(ana.realizadas, 2)
    assert.equal(ana.imprevistos, 1)
    assert.equal(ana.conCorreccion, 1)
    assert.equal(ana.eficiencia, 83.3)
    assert.equal(ana.cumplimiento, 50)
    assert.equal(ana.nota, 73.3)
    assert.equal(ana.tiempoTrabajado, minutos(72))
    assert.equal(ana.sinRegistro, minutos(408))
    assert.equal(david.realizadas, 0)
    assert.equal(david.sinRegistro, minutos(480))
    assert.ok(resumen.resumen.sinAsignar > 0)
    assert.equal(resumen.dias.length, 1)

    const detalle = await call(`${url}&responsable=medicion-ana`, 200, { bearer: unaArea })
    assert.equal(detalle.personas.length, 1)
    assert.equal(detalle.personas[0].sinRegistro, null)
    assert.equal(detalle.actividades.find(row => row.nombre === 'Turno anterior').promedioMilisegundos, minutos(78))
    const conectado = await datosPeriodo({ id: 'gerencia', permissions: { programacionBodegaSupervisor: true } }, {
      desde: ayer, hasta: ayer,
    }, async ids => {
      assert.ok(ids.includes('medicion-ana'))
      assert.ok(ids.includes('medicion-sin-tareas'))
      const horario = { entrada: '08:00:00', salida: '17:00:00' }
      return { estado: 'disponible', horarios: new Map([['medicion-ana', horario], ['medicion-sin-tareas', horario]]) }
    }, async zona => {
      assert.equal(zona, 'bodega')
      return [{ id: 'medicion-sin-tareas', ingreso: ayer }]
    })
    const horarioAna = conectado.personas.find(row => row._id === 'medicion-ana')
    assert.equal(conectado.estadoHorarios, 'disponible')
    assert.equal(conectado.resumen.conHorario, 2)
    assert.equal(horarioAna.jornadaMilisegundos, minutos(480))
    assert.equal(horarioAna.dentroJornadaMilisegundos, minutos(30))
    assert.equal(horarioAna.notaCoberturaJornada, 0.3)
    assert.equal(horarioAna.sinRegistro, minutos(450))
    assert.equal(horarioAna.tiempoTrabajado, minutos(72))
    assert.equal(horarioAna.nota, ana.nota)
    const sinTareas = conectado.personas.find(row => row._id === 'medicion-sin-tareas')
    assert.equal(sinTareas.realizadas, 0)
    assert.equal(sinTareas.sinRegistro, minutos(480))
    assert.equal(sinTareas.notaCoberturaJornada, 0)
    const grupo = resumen.grupos.find(row => row.nombre === 'Tarea con horario')
    const comparacion = await call(`${url}&actividad=${encodeURIComponent(grupo._id)}&minutosJornada=480`, 200, { bearer: unaArea })
    assert.equal(comparacion.resumen.realizadas, 1)
    assert.equal(comparacion.personas[0].promedioMilisegundos, minutos(30))
    assert.equal(comparacion.personas[0].nota, 100)
    assert.equal(comparacion.resumen.sinRegistro, null)
    assert.ok(comparacion.grupos.some(row => row.nombre === 'Turno anterior'))
    const dosAreas = await call(`${url}&responsable=medicion-ana`, 200, { bearer: todas })
    assert.equal(dosAreas.personas[0].realizadas, 3)
    assert.deepEqual(new Set(dosAreas.personas[0].areas), new Set(['bodega', 'servicios_generales']))
    const hoySinEstimar = await call(`${atajo}?desde=${today()}&hasta=${today()}&minutosJornada=480&responsable=medicion-hoy`, 200, { bearer: unaArea })
    assert.equal(hoySinEstimar.personas[0].sinRegistro, null)
    await call(`${atajo}?desde=2020-01-01&hasta=${ayer}`, 400, { bearer: unaArea })
  } finally {
    await Actividad.deleteMany({ _id: { $in: registros.map(row => row._id) } })
  }
})

test('Datos distingue canceladas con y sin tiempo, solicitudes pendientes y tareas en curso', async () => {
  const ahora = DateTime.now().setZone('America/Bogota')
  const ayer = ahora.minus({ days: 1 }).startOf('day')
  const diaAnterior = ayer.minus({ days: 1 }).toISODate()
  const veinteMinutos = 20 * 60_000
  const maestra = await master('Medición de cancelaciones')
  const base = {
    area: 'bodega', nombre: maestra.nombre, maestraId: maestra._id, creadoPor: 'datos-cancelacion',
    asignadoA: 'medicion-cancelada', dia: diaAnterior, origen: 'programada',
  }
  const inicio = ayer.plus({ hours: 9 }).toJSDate()
  const cierre = ayer.plus({ hours: 9, minutes: 20 }).toJSDate()
  const motivo = 'El despacho fue suspendido'
  const registros = await Actividad.insertMany([
    { ...base, estado: 'cancelada', canceladaEn: cierre, primerInicioEn: inicio, motivoCancelacion: motivo, milisegundosEfectivos: veinteMinutos,
      eventos: [{ tipo: 'iniciada', fecha: inicio }, { tipo: 'cancelada', fecha: cierre }] },
    { ...base, estado: 'cancelada', canceladaEn: ayer.plus({ hours: 10 }).toJSDate(), motivoCancelacion: 'Tarea duplicada' },
    { ...base, asignadoA: null, estado: 'cancelada', canceladaEn: ayer.plus({ hours: 10 }).toJSDate() },
    { ...base, estado: 'pendiente', solicitudCancelacion: { estado: 'pendiente', solicitadaEn: ahora.toJSDate() } },
    { ...base, asignadoA: 'medicion-otra-en-curso', dia: ahora.toISODate(), estado: 'en_curso',
      primerInicioEn: ahora.minus({ minutes: 1 }).toJSDate(), tramoInicioEn: ahora.minus({ minutes: 1 }).toJSDate() },
  ])
  const periodo = `/api/rendimiento/datos?desde=${ayer.toISODate()}&hasta=${ayer.toISODate()}`
  const grupo = encodeURIComponent(JSON.stringify(['bodega', 'maestra', maestra._id]))
  try {
    const equipo = await call(`${periodo}&actividad=${grupo}`, 200, { role: 'admin' })
    assert.equal(equipo.resumen.canceladas, 3)
    assert.equal(equipo.resumen.enCurso, 0)
    assert.equal(equipo.resumen.realizadas, 0)
    assert.equal(equipo.resumen.exigibles, 0)
    assert.equal(equipo.resumen.tiempoTrabajado, veinteMinutos)
    assert.equal(equipo.resumen.tiempoCanceladasMilisegundos, veinteMinutos)
    assert.equal(equipo.dias[0].canceladas, 3)

    const persona = await call(`${periodo}&responsable=${base.asignadoA}`, 200, { role: 'admin' })
    assert.equal(persona.personas[0].canceladas, 2)
    assert.equal(persona.cancelaciones.length, 2)
    assert.deepEqual(persona.cancelaciones.map(row => row.estado), ['cancelada', 'cancelada'])
    assert.equal(persona.cancelaciones.find(row => row.motivo === motivo).tiempoMilisegundos, veinteMinutos)
    assert.equal(persona.cancelaciones[0].tiempoMilisegundos, 0)

    const actual = await call(`/api/rendimiento/datos?desde=${today()}&hasta=${today()}&actividad=${grupo}`, 200, { role: 'admin' })
    assert.equal(actual.resumen.canceladas, 0)
    assert.equal(actual.resumen.cancelacionesPendientes, 1)
    assert.equal(actual.resumen.enCurso, 1)
  } finally {
    await Actividad.deleteMany({ _id: { $in: registros.map(row => row._id) } })
  }
})

test('la nota de cobertura usa la proporción de jornada medida y reserva sus extremos', () => {
  const calcular = (registrados, jornada, otros) => notaCoberturaJornada({
    fuenteJornada: 'control_ingresos', jornadaMilisegundos: jornada * 60000,
    dentroJornadaMilisegundos: registrados * 60000, diasSinMedicion: 0, ...otros,
  })
  assert.equal(calcular(0, 480), 0)
  assert.equal(calcular(1, 4072), 0.1)
  assert.equal(calcular(31, 4072), 0.1)
  assert.equal(calcular(120, 480), 1.3)
  assert.equal(calcular(240, 540), 2.2)
  assert.equal(calcular(240, 480), 2.5)
  assert.equal(calcular(479, 480), 4.9)
  assert.equal(calcular(480, 480), 5)
  assert.equal(calcular(0, 0), null)
  assert.equal(calcular(480, 480, { fuenteJornada: 'manual' }), null)
  assert.equal(calcular(480, 480, { diasSinMedicion: 1 }), null)
})

test('la jornada nocturna conserva el turno de origen y respeta los límites del período', () => {
  const dia = '2026-06-03'
  const inicio = DateTime.fromISO(dia, { zone: 'America/Bogota' }).toMillis()
  const hora = 60 * 60 * 1000
  const persona = {
    dias: new Map([[dia, 3 * hora]]), diasProgramados: new Set(), diasInciertos: new Set(),
    tramos: [{ dia, desde: inicio, hasta: inicio + 3 * hora, proporcion: 1 }],
  }
  const jornada = calcularJornada(persona, { entrada: '22:00', salida: '06:00' }, {
    hoy: '2026-06-04', inicio, fin: inicio + 24 * hora,
  })
  assert.equal(jornada.diasEstimados, 2)
  assert.equal(jornada.jornadaMilisegundos, 8 * hora)
  assert.equal(jornada.dentroJornadaMilisegundos, 3 * hora)
  assert.equal(jornada.sinRegistro, 5 * hora)
})

test('la jornada de hoy se corta a la hora consultada y excluye el almuerzo de ambos tiempos', () => {
  const dia = '2026-06-03'
  const instante = hora => DateTime.fromISO(`${dia}T${hora}`, { zone: 'America/Bogota' }).toMillis()
  const minutos = cantidad => cantidad * 60_000
  const persona = {
    dias: new Map([[dia, minutos(30)]]), diasProgramados: new Set(), diasInciertos: new Set(),
    tramos: [{ dia, desde: instante('12:45'), hasta: instante('13:15'), proporcion: 1 }],
  }
  const ahora = instante('13:30')
  const jornada = calcularJornada(persona, { entrada: '07:45', salida: '17:30' }, {
    hoy: dia, inicio: instante('00:00'), fin: ahora, ahora, incluirDetalle: true,
  })
  assert.deepEqual(jornada.horario.almuerzo, { inicio: '13:00', fin: '14:00', minutos: 60 })
  assert.equal(jornada.horario.jornadaNetaMilisegundos, minutos(525))
  assert.deepEqual(jornada.jornadas, [{
    dia, jornadaMilisegundos: minutos(315), dentroJornadaMilisegundos: minutos(15), sinRegistro: minutos(300), enCurso: true,
  }])
})

test('el balance mensual usa el calendario colombiano e incluye días hábiles sin tareas', () => {
  const instante = iso => +DateTime.fromISO(iso, { zone: 'America/Bogota' })
  const minutos = cantidad => cantidad * 60_000
  const persona = {
    dias: new Map(), diasInciertos: new Set(), tramos: [
      { dia: '2026-12-08', desde: instante('2026-12-08T08:00'), hasta: instante('2026-12-08T09:00'), proporcion: 1 },
      { dia: '2026-12-11', desde: instante('2026-12-11T12:45'), hasta: instante('2026-12-11T13:15'), proporcion: 1 },
    ],
  }
  const fin = instante('2026-12-11T13:30')
  const jornada = calcularJornada(persona, { entrada: '07:45', salida: '17:30' }, {
    hoy: '2026-12-11', inicio: instante('2026-12-01'), fin, ahora: fin, finPrevisto: instante('2027-01-01'), incluirDetalle: true,
  })
  assert.equal(jornada.diasHabiles, 21)
  assert.equal(jornada.jornadaPrevistaMilisegundos, minutos(21 * 525))
  assert.equal(jornada.jornadaTranscurridaMilisegundos, minutos(7 * 525 + 315))
  assert.equal(jornada.dentroJornadaMilisegundos, minutos(15))
  assert.equal(jornada.fueraJornadaMilisegundos, minutos(75))
  assert.equal(jornada.jornadas.find(dia => dia.dia === '2026-12-09').dentroJornadaMilisegundos, 0)
  assert.ok(!jornada.jornadas.some(dia => ['2026-12-05', '2026-12-06', '2026-12-08'].includes(dia.dia)))
})

test('el detalle del día pagina sus actividades y mantiene el resumen completo', async () => {
  const persona = 'operador-detalle'
  const bearer = token(persona, { programacionBodegaOperador: true })
  const fecha = DateTime.fromISO(today(), { zone: 'America/Bogota' }).minus({ days: 1 })
  const base = {
    dia: fecha.toISODate(), area: 'bodega', nombre: 'Detalle por día', estado: 'realizada',
    origen: 'imprevista', creadoPor: persona, asignadoA: persona, milisegundosEfectivos: 120000,
  }
  const registros = await Actividad.insertMany([
    ...Array.from({ length: 31 }, (_, index) => ({ ...base, cierreEn: fecha.plus({ minutes: index }).toJSDate() })),
    { ...base, area: 'servicios_generales', cierreEn: fecha.toJSDate() },
    { ...base, asignadoA: 'otro', cierreEn: fecha.toJSDate() },
    { ...base, cierreEn: fecha.plus({ days: 1 }).toJSDate() },
  ])
  try {
    const url = `/api/rendimiento/mi-dia?dia=${base.dia}`
    const primera = await call(url, 200, { bearer })
    const segunda = await call(`${url}&pagina=2`, 200, { bearer })
    assert.equal(primera.actividades.length, 30)
    assert.equal(segunda.actividades.length, 1)
    assert.equal(segunda.actividades[0]._id, registros[0].id)
    assert.equal(segunda.actividades[0].tiempoMilisegundos, 120000)
    assert.equal(primera.realizadas, 31)
    assert.equal(segunda.realizadas, 31)
    assert.equal(segunda.registradoMilisegundos, 31 * 120000)
  } finally {
    await Actividad.deleteMany({ _id: { $in: registros.map(row => row._id) } })
  }
})

test('fija la referencia al iniciar y exige supervisión independiente para corregir el tiempo', async () => {
  const item = await master('Calibración de cargue')
  const persona = 'operador-calibracion'
  const bearer = token(persona, { programacionBodegaOperador: true, programacionBodegaSupervisor: true })
  const operar = (endpoint, body, status = 200) => call(endpoint, status, { bearer, body, method: 'POST' })
  const api = '/api/rendimiento'
  const endpoint = `${api}/referencias/${item._id}`
  const foto = await sharp({ create: { width: 5, height: 5, channels: 3, background: '#fff' } }).png().toBuffer()
  roster.push(persona)
  const programa = await schedule(item._id, { asignadoA: persona }).finally(() => roster.pop())
  const diaCero = await call(`${api}/mi-dia`, 200, { bearer })
  assert.equal(diaCero.eficiencia, null)
  assert.equal(diaCero.coberturaMinima, 70)

  const ayer = DateTime.fromISO(today()).minus({ days: 1 }).toISODate()
  const fixtures = Array.from({ length: 20 }, (_, indice) => ({
    maestraId: item._id, area: item.area, nombre: item.nombre, dia: ayer,
    estado: 'realizada', origen: 'directa', creadoPor: 'operador', asignadoA: ['operador', 'otro', 'tercero'][indice % 3],
    milisegundosEfectivos: indice < 10 ? 24 * 60000 : 18 * 60000,
    foto: { clave: 'fixture.webp', tipo: 'image/webp', bytes: 1, guardadaEn: new Date() },
  }))
  const rows = await Actividad.insertMany(fixtures)
  const calibrar = (versionAnterior, muestras) => ({
    versionAnterior, muestras: muestras.map(row => row.id), desde: null, hasta: null, motivo: 'Muestras comparables de bodega',
  })
  const consultar = await call(endpoint, 200, { role: 'supervisor' })
  assert.equal(consultar.total, 20)
  await call(endpoint, 404, { role: 'operator' })
  await post(endpoint, 'supervisor', calibrar(0, rows.slice(0, 9)), 400)
  const version1 = await post(endpoint, 'supervisor', calibrar(0, rows.slice(0, 10)), 201)
  assert.equal(version1.rangos[0].milisegundos, 24 * 60000)

  const inicia = await operar(`${route(programa._id)}/inicio`)
  assert.equal(inicia.referenciaTiempo.version, 1)
  const version2 = await post(endpoint, 'supervisor', calibrar(1, rows.slice(10)), 201)
  assert.equal(version2.rangos[0].milisegundos, 18 * 60000)
  await post(endpoint, 'supervisor', calibrar(1, rows.slice(10)), 409)
  await operar(`${route(programa._id)}/pausa`, { motivo: 'Cambio de tarea' })
  const reanuda = await operar(`${route(programa._id)}/inicio`)
  assert.equal(reanuda.referenciaTiempo.version, 1)

  await Actividad.updateOne({ _id: programa._id }, { $set: { tramoInicioEn: new Date(Date.now() - 60 * 60000) } })
  const cierre = await operar(`${route(programa._id)}/cierre`)
  assert.equal(cierre.rendimiento, null)
  const realizada = await call(`${route(programa._id)}/evidencia`, 200, { bearer, method: 'PUT', body: photo(foto) })
  assert.equal(realizada.rendimiento.eficiencia, 40)
  assert.equal(realizada.anomaliaTiempo, 'tiempo_atipico')
  const propia = await call(`${api}/mi-dia`, 200, { bearer })
  assert.equal(propia.eficiencia, 40)
  assert.equal(propia.cobertura, 100)

  const correccion = `${api}/correcciones/${programa._id}`
  await post(correccion, 'other', { segundos: 2400, motivo: 'Cronómetro abierto' }, 404)
  const solicitada = await operar(correccion, { segundos: 2400, motivo: 'Cronómetro abierto' }, 201)
  await operar(correccion, { segundos: 1500, motivo: 'Otra solicitud' }, 409)
  assert.equal(solicitada.rendimiento.eficiencia, 40)
  const resolver = { solicitudId: solicitada.correccionTiempo.id, decision: 'aprobar', motivo: 'Comprobación por supervisión' }
  await call(`${correccion}/resolver`, 409, { bearer, method: 'POST', body: resolver })
  await call(`${api}/revisiones?area=bodega`, 403, { role: 'operator' })
  const bandeja = await call(`${api}/revisiones?area=bodega`, 200, { role: 'supervisor' })
  assert.deepEqual(bandeja.revisiones.find(row => row._id === programa._id).motivos, ['correccion', 'tiempo_atipico'])
  const aprobada = await post(`${correccion}/resolver`, 'supervisor', resolver)
  assert.equal(aprobada.milisegundosEfectivos, realizada.milisegundosEfectivos)
  assert.equal(aprobada.milisegundosAprobados, 2400000)
  assert.equal(aprobada.rendimiento.eficiencia, 60)
  const detalle = await call(route(programa._id), 200, { bearer })
  const audit = detalle.eventos.find(evento => evento.tipo === 'correccion_aprobada')
  assert.equal(audit.actor, 'supervisor')
  assert.equal(audit.datos.originalMilisegundos, realizada.milisegundosEfectivos)
  assert.equal((await call(`${api}/mi-dia`, 200, { bearer })).eficiencia, 60)
  const nueva = await operar('/api/actividades/directas', { area: 'bodega', maestraId: item._id }, 201)
  assert.equal(nueva.referenciaTiempo.version, 2)
  await operar(`${route(nueva._id)}/deshacer-inicio`)
  await Actividad.deleteMany({ maestraId: item._id })
})

test('un rango de cantidad exige validación antes de calificar o calibrar', async () => {
  const item = await master('Calibración por peso', 'kg')
  const api = '/api/rendimiento'
  const endpoint = `${api}/referencias/${item._id}`
  const foto = await sharp({ create: { width: 5, height: 5, channels: 3, background: '#fff' } }).png().toBuffer()
  const fixtures = await Actividad.insertMany(Array.from({ length: 10 }, () => ({
    maestraId: item._id, area: item.area, nombre: item.nombre, unidad: 'kg', dia: today(),
    estado: 'realizada', origen: 'directa', creadoPor: 'operador', asignadoA: 'operador',
    milisegundosEfectivos: 20 * 60000, cantidad: 50, cantidadValidadaEn: new Date(),
    foto: { clave: 'fixture.webp', tipo: 'image/webp', bytes: 1, guardadaEn: new Date() },
  })))
  const input = { versionAnterior: 0, muestras: fixtures.map(row => row.id), desde: 40, hasta: 60, motivo: 'Lotes observados' }
  await post(endpoint, 'supervisor', input, 409)
  await post(endpoint, 'supervisor', { ...input, observadas: true }, 201)
  await post(endpoint, 'supervisor', { ...input, observadas: true, versionAnterior: 1, hasta: 70 }, 409)

  const itemActual = await post('/api/actividades/directas', 'assignedSupervisor', { area: 'bodega', maestraId: item._id }, 201)
  const id = itemActual._id
  await Actividad.updateOne({ _id: id }, { $set: { tramoInicioEn: new Date(Date.now() - 30 * 60000) } })
  await post(`${route(id)}/cierre`, 'assignedSupervisor', { cantidad: 90 })
  const cierre = await call(`${route(id)}/evidencia`, 200, { role: 'assignedSupervisor', method: 'PUT', body: photo(foto) })
  assert.equal(cierre.rendimiento.estado, 'cantidad_pendiente')
  assert.equal((await call(endpoint, 200, { role: 'supervisor' })).total, 10)
  await post(`${api}/revisiones/${id}/cantidad`, 'supervisor', { cantidad: 60 }, 409)
  await post(`${api}/revisiones/${id}/cantidad`, 'supervisor', { cantidad: 90, cantidadVerificada: 55 }, 400)
  const validada = await post(`${api}/revisiones/${id}/cantidad`, 'supervisor', {
    cantidad: 90, cantidadVerificada: 55, motivo: 'Peso verificado en planilla',
  })
  assert.equal(validada.cantidad, 90)
  assert.equal(validada.cantidadValidada, 55)
  assert.equal(validada.rendimiento.eficiencia, 66.7)
  assert.equal((await call(endpoint, 200, { role: 'supervisor' })).total, 11)
  await Actividad.deleteMany({ maestraId: item._id })
})

test('permite cambiar de tarea con una pausa y reserva la cancelación con motivo a supervisión', async () => {
  const item = await master('Revisión del área de cargue')
  const original = await schedule(item._id)
  await post(`${route(original._id)}/inicio`, 'assignedSupervisor')
  const pausada = await post(`${route(original._id)}/pausa`, 'assignedSupervisor', { motivo: 'Cambio de actividad' })
  assert.equal(pausada.estado, 'pausada')

  const inesperada = { area: 'bodega', nombre: 'Recoger material derramado', nota: 'Pasillo principal' }
  await post('/api/actividades/imprevistas', 'assignedSupervisor', { ...inesperada, nombre: ' ' }, 400)
  const imprevisto = await post('/api/actividades/imprevistas', 'assignedSupervisor', inesperada, 201)
  assert.equal(imprevisto.maestraId, undefined)
  assert.equal(imprevisto.nombre, inesperada.nombre)
  assert.equal(imprevisto.nota, inesperada.nota)
  assert.equal(imprevisto.origen, 'imprevista')
  assert.equal(imprevisto.estado, 'en_curso')
  assert.equal(imprevisto.asignadoA, 'operador')
  await post(`${route(original._id)}/inicio`, 'assignedSupervisor', undefined, 409)

  const cancel = `${route(imprevisto._id)}/cancelar`
  const body = { motivo: 'El equipo de mantenimiento se hizo cargo' }
  await post(cancel, 'operator', body, 404)
  await call(cancel, 404, {
    method: 'POST', body, bearer: token('supervisor-servicios', { programacionServiciosGeneralesSupervisor: true }),
  })
  await post(cancel, 'supervisor', { motivo: ' ' }, 400)
  await Actividad.findByIdAndUpdate(imprevisto._id, { tramoInicioEn: new Date(Date.now() - 2000) })
  const cancelada = await post(cancel, 'supervisor', body)
  assert.equal(cancelada.estado, 'cancelada')
  assert.equal(cancelada.motivoCancelacion, body.motivo)
  assert.ok(cancelada.canceladaEn)
  assert.equal(cancelada.tramoInicioEn, null)
  assert.ok(cancelada.milisegundosEfectivos >= 2000)
  await post(cancel, 'supervisor', { motivo: 'Otro motivo' })
  const auditada = await call(route(imprevisto._id), 200, { role: 'operator' })
  const eventos = auditada.eventos.filter(item => item.tipo === 'cancelada')
  assert.equal(eventos.length, 1)
  assert.equal(eventos[0].motivo, body.motivo)
  assert.equal(eventos[0].actor, 'supervisor')
  assert.equal(eventos[0].datos.estadoAnterior, 'en_curso')
  assert.equal(auditada.milisegundosEfectivos, cancelada.milisegundosEfectivos)
  await post(`${route(imprevisto._id)}/inicio`, 'assignedSupervisor', undefined, 409)
  await call(`${route(imprevisto._id)}/evidencia`, 409, { method: 'PUT', role: 'assignedSupervisor' })

  const retomada = await post(`${route(original._id)}/inicio`, 'assignedSupervisor')
  assert.equal(retomada.estado, 'en_curso')
  assert.equal(retomada.milisegundosEfectivos, pausada.milisegundosEfectivos)
  const retirada = await post(`${route(original._id)}/cancelar`, 'supervisor', { motivo: 'Se suspendió la revisión' })
  assert.equal(retirada.aviso, null)
  const listado = await call(`/api/actividades?area=bodega&dia=${today()}&estado=cancelada`, 200, { role: 'supervisor' })
  assert.ok(listado.some(activity => activity._id === imprevisto._id))
})

test('un supervisor asignado solicita la cancelación y otro supervisor decide sin perder el tiempo', async () => {
  const idOperador = 'tercero'
  const bearer = token(idOperador, { programacionBodegaOperador: true, programacionBodegaSupervisor: true })
  const propioAdmin = token(idOperador, { esAdmin: true })
  const item = await master('Solicitud de cancelación de operador')
  const activity = await schedule(item._id, { asignadoA: idOperador })
  const url = route(activity._id)
  const solicitar = `${url}/solicitud-cancelacion`
  const resolver = `${solicitar}/resolver`
  const motivo = { motivo: 'Orden duplicada' }
  const propio = (endpoint, status, body) => call(endpoint, status, { bearer, method: 'POST', body })
  try {
    await post(solicitar, 'other', motivo, 404)
    await propio(solicitar, 400, { motivo: '  ' })
    await propio(`${url}/inicio`, 200)
    const inicio = new Date(Date.now() - 5000)
    await Actividad.updateOne({ _id: activity._id }, { $set: { primerInicioEn: inicio, tramoInicioEn: inicio, 'eventos.1.fecha': inicio } })
    const pausada = await propio(solicitar, 200, motivo)
    assert.equal(pausada.estado, 'pausada')
    assert.equal(pausada.tramoInicioEn, null)
    assert.equal(pausada.solicitudCancelacion.estado, 'pendiente')
    assert.ok(pausada.milisegundosEfectivos >= 5000)
    await propio(`${url}/inicio`, 409)
    await propio(`${url}/cierre`, 409, {})
    await post(`${url}/cancelar`, 'supervisor', motivo, 409)
    const repetida = await propio(solicitar, 200, motivo)
    assert.equal(repetida.solicitudCancelacion.id, pausada.solicitudCancelacion.id)
    await propio(solicitar, 409, { motivo: 'Cambio de motivo con una solicitud pendiente' })

    const bandeja = '/api/rendimiento/revisiones?area=bodega'
    const paraAdmin = await call(bandeja, 200, { role: 'admin' })
    assert.ok(paraAdmin.revisiones.find(row => row._id === activity._id)?.motivos.includes('cancelacion'))
    const paraSupervisor = await call(bandeja, 200, { role: 'supervisor' })
    assert.ok(paraSupervisor.revisiones.some(row => row._id === activity._id))

    const rechazo = { solicitudId: pausada.solicitudCancelacion.id, decision: 'rechazar', motivo: 'Verifiqué que la orden es distinta' }
    await post(resolver, 'masters', rechazo, 404)
    await call(resolver, 409, { bearer: propioAdmin, method: 'POST', body: rechazo })
    const rechazada = await post(resolver, 'supervisor', rechazo)
    assert.equal(rechazada.estado, 'pausada')
    assert.equal(rechazada.solicitudCancelacion.motivoResolucion, rechazo.motivo)
    assert.equal(rechazada.solicitudCancelacion.estado, 'rechazada')
    assert.equal((await propio(`${url}/inicio`, 200)).estado, 'en_curso')

    const nueva = await propio(solicitar, 200, { motivo: 'El cliente canceló la orden' })
    assert.notEqual(nueva.solicitudCancelacion.id, pausada.solicitudCancelacion.id)
    await post(resolver, 'admin', { ...rechazo, decision: 'aprobar' }, 409)
    const aprobacion = { solicitudId: nueva.solicitudCancelacion.id, decision: 'aprobar', motivo: 'Confirmado con el cliente' }
    const cancelada = await post(resolver, 'admin', aprobacion)
    assert.equal(cancelada.estado, 'cancelada')
    assert.equal(cancelada.solicitudCancelacion.estado, 'aprobada')
    assert.equal(cancelada.milisegundosEfectivos, nueva.milisegundosEfectivos)
    assert.equal(cancelada.aviso, null)
    await post(resolver, 'admin', aprobacion)
    assert.ok(!(await call(bandeja, 200, { role: 'admin' })).revisiones.some(row => row._id === activity._id))
    const detalle = await call(url, 200, { bearer })
    assert.deepEqual(detalle.eventos.filter(log => log.tipo.startsWith('cancelacion_')).map(log => log.tipo), [
      'cancelacion_solicitada', 'cancelacion_rechazada', 'cancelacion_solicitada', 'cancelacion_aprobada',
    ])
  } finally {
    await Actividad.deleteOne({ _id: activity._id })
  }
})

test('el supervisor inicia y finaliza con cantidad y foto sin estar asignado, gerencia solo consulta', async () => {
  const item = await master('Embalaje supervisado', 'cajas')
  const task = await schedule(item._id)
  const id = route(task._id)
  const body = { dia: today(), hora: '23:59', destino: { tipo: 'seleccion', personas: ['operador', 'otro'] } }
  const editada = await call(id + '/programacion', 200, { method: 'PATCH', role: 'supervisor', body })
  assert.deepEqual(editada.asignadoA, body.destino.personas)
  const gerente = token('gerente', { programacionBodegaGerencia: true })
  const externo = token('externo', { programacionServiciosGeneralesSupervisor: true })
  for (const bearer of [gerente, externo]) {
    await call(id + '/inicio', 404, { method: 'POST', bearer })
  }
  const started = await post(id + '/inicio', 'supervisor')
  assert.equal(started.iniciadaPor, 'supervisor')
  await post(id + '/cierre', 'supervisor', {}, 400)
  await post(id + '/cierre', 'supervisor', { cantidad: 10 })
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#22aa55' } }).png().toBuffer()
  await call(id + '/evidencia', 200, { role: 'supervisor', method: 'PUT', body: photo(bytes) })
  const done = await call(id, 200, { role: 'other' })
  assert.equal(done.estado, 'realizada')
  assert.equal(done.finalizadaPor, 'supervisor')
  assert.equal(done.cantidad, 10)
  assert.deepEqual(done.eventos.slice(-3).map(event => event.actor), Array(3).fill('supervisor'))
  const grupo = encodeURIComponent(JSON.stringify(['bodega', 'maestra', item._id]))
  const datos = await call(`/api/rendimiento/datos?desde=${today()}&hasta=${today()}&actividad=${grupo}`, 200, { role: 'supervisor' })
  assert.equal(datos.resumen.realizadas, 1)
  assert.equal(datos.personas.length, 2)
  assert.ok(datos.personas.every(persona => persona.realizadas === 1))
})

test('consolida grupos pendientes anteriores sin borrar las copias ni mezclar días o trabajos intervenidos', async () => {
  const { consolidarPendientes } = require('../src/modules/actividades/consolidarPendientes')
  const item = await master('Pendientes anteriores')
  const grupoId = new mongoose.Types.ObjectId()
  const dia = today()
  const base = { area: 'bodega', dia, diaOriginalGrupo: dia, grupoId, maestraId: item._id, nombre: item.nombre,
    origen: 'programada', estado: 'pendiente', creadoPor: 'supervisor' }
  const [original, copia] = await Actividad.insertMany(['operador', 'otro'].map(asignadoA => ({
    ...base, asignadoA, responsableOriginalGrupo: asignadoA,
  })))
  const manana = DateTime.fromISO(dia).plus({ days: 1 }).toISODate()
  await Actividad.insertMany(['operador', 'otro'].map((asignadoA, revision) => ({
    ...base, dia: manana, diaOriginalGrupo: manana, asignadoA, revision, responsableOriginalGrupo: asignadoA,
  })))
  await consolidarPendientes()
  await consolidarPendientes()
  assert.equal(await Actividad.countDocuments({ grupoId }), 4)
  assert.equal(await Actividad.countDocuments({ grupoId, compartidaEn: null }), 3)
  const alias = await call(route(copia.id), 200, { role: 'other' })
  assert.equal(alias._id, original.id)
  assert.deepEqual(alias.asignadoA, ['operador', 'otro'])
  const consulta = await call('/api/actividades/seguimiento?buscar=Pendientes%20anteriores', 200, { role: 'supervisor' })
  assert.equal(consulta.total, 1)
})

test('cada menú de consulta limita las lecturas y bloquea cambios incluso sobre tareas propias', async () => {
  const item = await master('Controles de acceso por menú')
  const task = await Actividad.create({
    maestraId: item._id, nombre: item.nombre, area: 'bodega', dia: today(),
    origen: 'programada', asignadoA: 'operador', creadoPor: 'supervisor',
  })
  const id = route(task._id)
  const datos = `/api/rendimiento/datos?area=bodega&desde=${today()}&hasta=${today()}`
  const agenda = '/api/actividades/seguimiento?area=bodega'
  const maestras = '/api/maestras?area=bodega'
  for (const role of ['operator', 'agenda', 'masters']) {
    await call(agenda, role === 'agenda' ? 200 : 403, { role })
    await call(maestras, role === 'masters' ? 200 : 403, { role })
    await call('/api/actividades/historial', role === 'operator' ? 200 : 403, { role })
    await call(id, role === 'masters' ? 404 : 200, { role })
    await call(datos, 403, { role })
    await call('/api/rendimiento/revisiones?area=bodega', 403, { role })
    await post(maestras, role, { area: 'bodega', nombre: 'Nueva' }, 403)
    await call('/api/maestras/' + item._id, 404, { role, method: 'PATCH', body: { activa: false } })
    await post('/api/actividades/directas', role, { area: 'bodega', maestraId: item._id }, 403)
    await post('/api/actividades/imprevistas', role, { area: 'bodega', nombre: 'Otra tarea' }, 403)
    for (const [accion, body] of [
      ['inicio', {}], ['pausa', { motivo: 'Espera' }], ['cierre', {}], ['deshacer-inicio', {}],
      ['cancelar', { motivo: 'Duplicada' }], ['solicitud-cancelacion', { motivo: 'Duplicada' }],
      ['aplazar', { minutos: 15, motivo: 'otra_tarea' }],
    ]) await post(id + '/' + accion, role, body, 404)
    await call(id + '/evidencia', 404, { role, method: 'PUT' })
    await post('/api/rendimiento/correcciones/' + task._id, role, { segundos: 30, motivo: 'Revisar registro' }, 404)
  }
  const bearer = token('operador', { programacionBodegaOperador: true, programacionBodegaGerencia: true,
    programacionBodegaAdministrar: true, programacionServiciosGeneralesSupervisor: true })
  await call(datos, 403, { bearer })
  await call(id + '/inicio', 404, { bearer, method: 'POST' })
  await call(agenda, 200, { bearer })
  await call(maestras, 200, { bearer })
  assert.equal((await call(id, 200, { bearer })).estado, 'pendiente')
  await call(datos, 200, { role: 'supervisor' })
  await post(id + '/inicio', 'otherSupervisor')
  await post(id + '/pausa', 'otherSupervisor', { motivo: 'Espera de material' })
  await post(id + '/cierre', 'operator', {}, 404)
  await post(id + '/cancelar', 'otherSupervisor', { motivo: 'Fin de la prueba' })
})
