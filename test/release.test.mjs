import assert from 'node:assert/strict'
import test from 'node:test'
import { checkVersion, releaseMode } from '../scripts/release.mjs'

test('only plain zero-major versions can be packed and published', () => {
  for (const version of ['0.1.0', '0.1.9', '0.10.1']) assert.equal(checkVersion(version), version)
  for (const version of ['1.0.0', '2.0.0', '0.1.0-rc.1', '0.01.0', '0.x', 'v0.1.0']) {
    assert.throws(() => checkVersion(version))
  }
})

test('ordinary pushes and the first public build do not publish', () => {
  const version = '0.1.0'
  assert.equal(releaseMode({ version }), 'check')
  assert.equal(releaseMode({ version, previous: { version: '0.4.0', private: true } }), 'check')
  assert.equal(releaseMode({ version, previous: { version } }), 'check')
  assert.equal(releaseMode({ version, previous: { version }, pending: true }), 'prepare')
})

test('a release needs an increase or an exact manual request and no pending changesets', () => {
  const previous = { version: '0.9.3' }
  for (const version of ['0.9.4', '0.10.0']) {
    assert.equal(releaseMode({ version, previous }), 'publish')
    assert.throws(() => releaseMode({ version, previous, pending: true }))
  }
  const version = '0.1.0'
  assert.equal(releaseMode({ version, requested: version }), 'publish')
  assert.throws(() => releaseMode({ version, previous }))
  assert.throws(() => releaseMode({ version, requested: '0.1.1' }))
  assert.throws(() => releaseMode({ version, requested: version, pending: true }))
  assert.throws(() => releaseMode({ version: '1.0.0', requested: '1.0.0' }))
})
