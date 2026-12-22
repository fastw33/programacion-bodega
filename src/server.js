const mongoose = require('mongoose')
const { createApp } = require('./app')
const { loadProjectEnv, readConfig } = require('./config/env')
const { connectDb } = require('./config/db')
const { createStorage } = require('./integrations/storage')
const { createNotifications } = require('./integrations/notifications')
const { startReminderWorker } = require('./modules/actividades/recordatorio.service')
const { Actividad } = require('./modules/actividades/actividad.model')
const { consolidarPendientes } = require('./modules/actividades/consolidarPendientes')
const Serie = require('./modules/actividades/serie.model')
const Maestra = require('./modules/maestras/maestra.model')
const Referencia = require('./modules/rendimiento/referencia.model')

async function start() {
  loadProjectEnv()
  const config = readConfig()
  await connectDb(config.MONGODB_URI)
  await Promise.all([Actividad, Serie, Maestra, Referencia].map(model => model.createIndexes()))
  await consolidarPendientes()
  const storage = createStorage(config)
  const app = createApp(config, { storage, ready: () => mongoose.connection.readyState === 1 })
  const server = app.listen(config.PORT, config.HOST)
  server.requestTimeout = 45000
  server.headersTimeout = 15000
  server.keepAliveTimeout = 5000
  await new Promise((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  const send = createNotifications(config)
  const stopWorker = startReminderWorker(send)
  console.log(JSON.stringify({
    event: 'api_lista', host: config.HOST, port: config.PORT,
    storage: Boolean(config.S3_REGION), recordatorios: Boolean(send),
  }))

  let stopping = false
  async function shutdown() {
    if (stopping) return
    stopping = true
    const forceClose = setTimeout(() => server.closeAllConnections(), 7000)
    forceClose.unref()
    await Promise.all([stopWorker(), new Promise(resolve => server.close(resolve))])
    clearTimeout(forceClose)
    storage.destroy()
    await mongoose.disconnect()
  }
  const stop = () => shutdown().catch(() => { process.exitCode = 1 })
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}

start().catch(async error => {
  const configError = /^(Configuración inválida|URL inválida|CORS_ORIGINS|TRUST_PROXY|NOTIFICATIONS_URL|S3_REGION)/.test(error.message)
  console.error(JSON.stringify({ event: 'inicio_fallido', name: error.name, ...(configError && { message: error.message }) }))
  process.exitCode = 1
  await mongoose.disconnect().catch(() => {})
})
