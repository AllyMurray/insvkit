// Build once, then test what a consumer actually installs.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const dir = mkdtempSync(join(tmpdir(), 'insvkit-consumer-'))
const archive = process.argv[2] ? resolve(process.argv[2]) : join(dir, 'package.tgz')
const modules = ['decode', 'index', 'inspect', 'movie', 'plan', 'reader', 'remux', 'trailer', 'verify', 'writer']
const expected = [
  'package/package.json',
  'package/README.md',
  'package/LICENSE',
  ...modules.flatMap(name => ['package/dist/' + name + '.js', 'package/dist/' + name + '.d.ts']),
]

try {
  execFileSync('bun', ['pm', 'pack', '--filename', archive], { stdio: 'inherit' })
  const files = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n')
  assert.deepEqual(files.sort(), expected.sort(), 'Unexpected package contents')
  const consumer = { cwd: dir, stdio: 'inherit' }
  writeFileSync(join(dir, 'package.json'), '{"private":true,"type":"module"}\n')
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--offline', archive], consumer)
  const installed = JSON.parse(readFileSync(join(dir, 'node_modules/insvkit/package.json')))
  assert.equal(installed.version, pkg.version)
  assert.equal(installed.license, pkg.license)
  writeFileSync(join(dir, 'smoke.mjs'), `
    import assert from 'node:assert/strict'
    import * as kit from 'insvkit'
    for (const name of ['inspect', 'inspectPair', 'parseName', 'planTrim', 'readRecord', 'trimPair', 'verifyTrim']) {
      assert.equal(typeof kit[name], 'function', name)
    }
    assert.equal(kit.parseName('VID_20000101_000000_00_001.insv').segment, '001')
  `)
  for (const runtime of ['node', 'bun']) execFileSync(runtime, ['smoke.mjs'], consumer)
  console.log('Checked package contents and imports in Node and Bun.')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
