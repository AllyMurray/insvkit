import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { checkVersion, releaseMode, verifyPublication } from '../scripts/release.mjs'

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

const digest = createHash('sha512').update('test archive').digest('base64')
const dist = {
  integrity: 'sha512-' + digest,
  tarball: 'https://registry.npmjs.org/insvkit/-/insvkit-0.1.0.tgz',
}

test('publication waits for the version, latest tag and actual downloadable archive', async () => {
  let elapsed = 0
  const sleep = async ms => { elapsed += ms }
  const get = async path => {
    switch (path) {
      case '0.1.0': return elapsed < 90_000 ? null : Response.json({ dist })
      case 'latest': return Response.json({ version: elapsed < 100_000 ? '0.0.0-stage' : '0.1.0' })
      case '-/insvkit-0.1.0.tgz': return elapsed < 120_000 ? null : new Response('test archive')
      default: throw new Error('Unexpected path')
    }
  }
  await verifyPublication('0.1.0', digest, get, sleep)
  assert.equal(elapsed, 120_000)
})

test('release verification stops on timeout, registry errors or mismatched bytes', async () => {
  const verify = get => verifyPublication('0.1.0', digest, get, async () => {})
  await assert.rejects(verify(async () => null), /not yet available/)
  await assert.rejects(verify(async () => { throw new Error('HTTP 403') }), /403/)
  await assert.rejects(verify(async () => Response.json({ dist: { integrity: 'other' } })), /different bytes/)
  await assert.rejects(verify(async path => path.endsWith('.tgz')
    ? new Response('corrupted')
    : Response.json({ version: '0.1.0', dist })), /archive mismatch/)
})
