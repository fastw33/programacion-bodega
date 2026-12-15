const { readFile } = require('node:fs/promises')
const { resolve } = require('node:path')
const { parseEnv } = require('node:util')
const mysql = require('mysql2/promise')

const horaValida = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/

function agregarHorarios(horarios, filas, ids) {
  const documentos = new Set(ids)
  for (const fila of filas) {
    if (fila?.documento == null) continue
    const documento = String(fila.documento).trim()
    if (!documentos.has(documento) || !horaValida.test(fila.horario_int) ||
        !horaValida.test(fila.horario_off) || fila.horario_int === fila.horario_off) continue
    horarios.set(documento, { entrada: fila.horario_int, salida: fila.horario_off })
  }
}

function createControlIngresos({ apiUrl, archivo }) {
  return async function consultarHorarios(ids, authorization) {
    const horarios = new Map()
    if (!apiUrl && !archivo) return { estado: 'sin_configurar', horarios }
    if (!ids.length) return { estado: 'disponible', horarios }
    if (apiUrl) {
      if (!authorization) return { estado: 'no_disponible', horarios }
      try {
        const url = apiUrl.replace(/\/+$/, '') + '/app/personal'
        const response = await fetch(url, {
          headers: { authorization, Accept: 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(4000),
        })
        if (!response.ok) {
          await response.body?.cancel()
          return { estado: 'no_disponible', horarios }
        }
        const filas = await response.json()
        if (!Array.isArray(filas)) return { estado: 'no_disponible', horarios }
        agregarHorarios(horarios, filas, ids)
        return { estado: 'disponible', horarios }
      } catch {
        return { estado: 'no_disponible', horarios: new Map() }
      }
    }

    let conexion
    try {
      const env = parseEnv(await readFile(resolve(__dirname, '../../', archivo), 'utf8'))
      const valor = clave => env[clave] ?? env[clave.toLowerCase()]
      const database = valor('DB_NAME')
      const user = valor('DB_USER')
      if (!database || !user) return { estado: 'no_disponible', horarios }
      conexion = await mysql.createConnection({
        host: valor('DB_HOST') || 'localhost', port: Number(valor('DB_PORT') || 3306), database, user,
        password: valor('DB_PASSWORD'), connectTimeout: 4000,
      })
      await conexion.query({ sql: 'START TRANSACTION READ ONLY', timeout: 4000 })
      for (let offset = 0; offset < ids.length; offset += 500) {
        const lote = ids.slice(offset, offset + 500)
        const sql = `SELECT documento, horario_int, horario_off FROM personal WHERE documento IN (${lote.map(() => '?').join(',')})`
        const [filas] = await conexion.execute({ sql, timeout: 4000 }, lote)
        agregarHorarios(horarios, filas, lote)
      }
      await conexion.rollback()
      return { estado: 'disponible', horarios }
    } catch {
      return { estado: 'no_disponible', horarios: new Map() }
    } finally {
      if (conexion) await conexion.end().catch(() => {})
    }
  }
}

module.exports = { createControlIngresos }
