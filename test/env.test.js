const assert = require('node:assert/strict')
const { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { loadProjectEnv } = require('../src/config/env')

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
