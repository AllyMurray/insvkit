import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkVersion, releaseMode, shouldDeployDocs, stageArchive, validateCi, verifyPublication } from '../scripts/release.mjs'

test('main deploys docs changes and releases, while manual verification stays read-only', () => {
  assert.equal(shouldDeployDocs('check', ['README.md', 'src/index.ts']), false)
  assert.equal(shouldDeployDocs('check', ['docs-site/src/content/docs/index.mdx']), true)
  assert.equal(shouldDeployDocs('check', ['.github/workflows/deploy-docs.yml']), true)
  assert.equal(shouldDeployDocs('prepare', []), true)
  assert.equal(shouldDeployDocs('stage', []), true)
  assert.equal(shouldDeployDocs('verify', ['docs-site/package.json']), false)
})

test('release waits for successful push CI including both Node builds and docs on the same SHA', async () => {
  const sha = 'a'.repeat(40)
  const ci = { id: 12, head_sha: sha, head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success' }
  const jobs = ['validate (22.x)', 'validate (24.x)', 'docs'].map(name => ({ ...ci, name }))
  let waits = 0
  const sleep = async () => { waits++ }
  const api = path => path.endsWith('/12/jobs') ? { jobs } : {
    workflow_runs: [waits ? ci : { ...ci, event: 'pull_request' }],
  }
  await validateCi(sha, api, sleep)
  assert.equal(waits, 1)
  jobs[2].head_sha = 'b'.repeat(40)
  await assert.rejects(validateCi(sha, api, sleep), /docs/)
  ci.conclusion = 'failure'
  await assert.rejects(validateCi(sha, api, sleep), /CI failed/)
  ci.head_branch = 'feature'
  await assert.rejects(validateCi(sha, api, sleep), /Timed out/)
})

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

test('version increases stage a release and manual runs are read-only', () => {
  const previous = { version: '0.9.3' }
  for (const version of ['0.9.4', '0.10.0']) {
    assert.equal(releaseMode({ version, previous }), 'stage')
    assert.throws(() => releaseMode({ version, previous, pending: true }))
  }
  const version = '0.1.0'
  assert.equal(releaseMode({ version, requested: version }), 'verify')
  assert.throws(() => releaseMode({ version, previous }))
  assert.throws(() => releaseMode({ version, requested: '0.1.1' }))
  assert.throws(() => releaseMode({ version, requested: version, pending: true }))
  assert.throws(() => releaseMode({ version: '1.0.0', requested: '1.0.0' }))
})

test('restaging requires an explicit marker for the unchanged version and no pending changesets', () => {
  const version = '0.9.0'
  const previous = { version }
  const pushMessage = 'Fix telemetry\n\n[restage insvkit@0.9.0]\n[stage-only]'
  const options = { version, previous, pushMessage }
  assert.equal(releaseMode(options), 'stage')
  assert.equal(releaseMode({ ...options, requested: version }), 'verify')
  for (const message of ['[stage-only]', '[restage insvkit@0.8.0]', 'Example [restage insvkit@0.9.0]']) {
    assert.equal(releaseMode({ ...options, pushMessage: message }), 'check')
  }
  assert.throws(() => releaseMode({ ...options, pending: true }))
  assert.throws(() => releaseMode({ ...options, previous: undefined }))
  assert.throws(() => releaseMode({ ...options, previous: { version, private: true } }))
  assert.throws(() => releaseMode({ ...options, previous: { version: '0.9.1' } }))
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

test('staging only submits the tested archive for approval, never retries or publishes directly', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'stage-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'package'))
  const version = '0.1.1'
  writeFileSync(join(dir, 'package/package.json'), JSON.stringify({ name: 'insvkit', version }))
  const archive = join(dir, 'package.tgz')
  execFileSync('tar', ['-czf', archive, '-C', dir, 'package/package.json'])
  const hash = createHash('sha512').update(readFileSync(archive)).digest('base64')
  const uploads = []
  const execute = (cmd, args) => uploads.push([cmd, ...args])
  const absent = async () => null
  const existing = async () => Response.json({ dist: { integrity: 'sha512-' + hash } })
  assert.equal(await stageArchive(version, archive, hash, existing, execute), false)
  await assert.rejects(stageArchive(version, archive, digest, absent, execute), /differs/)
  await assert.rejects(stageArchive('1.0.0', archive, hash, absent, execute), /Only 0/)
  await assert.rejects(stageArchive('0.2.0', archive, hash, absent, execute))
  await assert.rejects(stageArchive(version, archive, hash, async () => Response.json({ dist }), execute), /different bytes/)
  assert.equal(uploads.length, 0)
  assert.equal(await stageArchive(version, archive, hash, absent, execute), true)
  assert.deepEqual(uploads, [[
    'npm', 'stage', 'publish', archive, '--access=public', '--provenance', '--tag=latest',
    '--registry=https://registry.npmjs.org/',
  ]])
  let attempts = 0
  await assert.rejects(stageArchive(version, archive, hash, absent, () => {
    attempts++
    throw new Error('Upload failed')
  }), /Upload failed/)
  assert.equal(attempts, 1)
})
