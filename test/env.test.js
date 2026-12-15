const assert = require('node:assert/strict')
const { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { loadProjectEnv, readConfig } = require('../src/config/env')

test('lee el almacenamiento actual del .env aunque el proceso haya heredado valores anteriores', () => {
  const dir = mkdtempSync(join(tmpdir(), 'programacion-bodega-env-'))
  const file = join(dir, '.env')
  const env = { S3_REGION: '', S3_ENDPOINT: '', S3_FORCE_PATH_STYLE: 'false', NODE_ENV: 'production' }
  writeFileSync(file, [
    'S3_REGION=region-de-prueba',
    'S3_ENDPOINT=https://storage.example.test',
    'S3_FORCE_PATH_STYLE=true',
    'NODE_ENV=development',
    'PORT=3048',
  ].join('\n'))
  try {
    loadProjectEnv(file, env)
    assert.deepEqual(env, {
      S3_REGION: 'region-de-prueba',
      S3_ENDPOINT: 'https://storage.example.test',
      S3_FORCE_PATH_STYLE: 'true',
      NODE_ENV: 'production',
      PORT: '3048',
    })
  } finally {
    unlinkSync(file)
    rmdirSync(dir)
  }
})

const productionEnv = {
  NODE_ENV: 'production',
  MONGODB_URI: 'mongodb://mongo-interno:27017/programacion_bodega',
  WMS_JWT_SECRET: 'clave-de-prueba',
  CORS_ORIGINS: 'https://portal.example.test',
  S3_REGION: 'region-de-prueba',
}

test('requiere HTTPS para S3 por defecto y admite HTTP en Docker con autorización explícita', () => {
  const endpoint = 'http://minio-interno:9000'
  assert.throws(() => readConfig({ ...productionEnv, S3_ENDPOINT: endpoint }), /URL inválida en S3_ENDPOINT/)
  const config = readConfig({
    ...productionEnv, S3_ENDPOINT: endpoint, S3_ALLOW_HTTP_INTERNAL: 'true',
  })
  assert.equal(config.S3_ENDPOINT, endpoint)
})

test('limita el permiso de HTTP al nombre interno de S3', () => {
  const env = { ...productionEnv, S3_ALLOW_HTTP_INTERNAL: 'true' }
  for (const endpoint of ['http://storage.example.test', 'http://203.0.113.10:9000', 'http://cuenta@minio-interno:9000']) {
    assert.throws(() => readConfig({ ...env, S3_ENDPOINT: endpoint }), /URL inválida en S3_ENDPOINT/)
  }
  assert.throws(() => readConfig({ ...env, WMS_API_URL: 'http://wms-interno/api' }), /URL inválida en WMS_API_URL/)
})
