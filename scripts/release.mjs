import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync, readdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const json = file => JSON.parse(readFileSync(file, 'utf8'))
const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim()
const registry = 'https://registry.npmjs.org/'

export function checkVersion(version) {
  assert.match(version, /^0\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, 'Only 0.x.y releases are enabled')
  return version
}

export function releaseMode({ version, previous, pending, requested }) {
  checkVersion(version)
  if (requested !== undefined) {
    assert.equal(requested, version, 'Enter the exact version on main')
  } else if (!previous || previous.private || previous.version === version) {
    // This includes the transition from a private prototype to the first public build.
    return pending ? 'prepare' : 'check'
  } else {
    const [, minor, patch] = checkVersion(previous.version).split('.').map(Number)
    const [, nextMinor, nextPatch] = version.split('.').map(Number)
    assert.ok(nextMinor > minor || (nextMinor === minor && nextPatch > patch), 'Version must increase')
  }
  assert.ok(!pending, 'A release must consume all pending changesets')
  return 'publish'
}

function plan(version) {
  const { BEFORE_SHA, GITHUB_EVENT_NAME, GITHUB_OUTPUT, REQUESTED_VERSION } = process.env
  const previous = BEFORE_SHA && !/^0+$/.test(BEFORE_SHA)
    ? JSON.parse(run('git', ['show', BEFORE_SHA + ':package.json']))
    : undefined
  const pending = readdirSync('.changeset').some(file => file.endsWith('.md') && file !== 'README.md')
  const requested = GITHUB_EVENT_NAME === 'workflow_dispatch' ? REQUESTED_VERSION : undefined
  const mode = releaseMode({ version, previous, pending, requested })
  if (mode === 'publish') {
    assert.ok(readFileSync('CHANGELOG.md', 'utf8').split('\n').includes('## ' + version), 'Missing changelog entry')
  }
  console.log('Release mode:', mode, version)
  appendFileSync(GITHUB_OUTPUT, 'mode=' + mode + '\nversion=' + version + '\n')
}

async function publishedIntegrity(version) {
  const response = await fetch(registry + 'insvkit/' + version, { signal: AbortSignal.timeout(15000) })
  if (response.status === 404) return null
  assert.ok(response.ok, 'Registry returned HTTP ' + response.status)
  const { dist } = await response.json()
  assert.ok(dist.integrity, 'Missing registry integrity')
  return dist.integrity
}

async function publish(version, archive) {
  assert.equal(process.env.GITHUB_REF, 'refs/heads/main')
  assert.equal(process.env.GITHUB_REPOSITORY, 'AllyMurray/insvkit')
  assert.equal(process.env.RELEASE_VERSION, version)
  const packed = JSON.parse(run('tar', ['-xOzf', archive, 'package/package.json']))
  assert.equal(packed.name, 'insvkit')
  assert.equal(packed.version, version)
  const digest = createHash('sha512').update(readFileSync(archive)).digest('base64')
  assert.equal(digest, process.env.EXPECTED_SHA512, 'Downloaded tarball differs from the tested artifact')
  let remote = await publishedIntegrity(version)
  if (remote === null) {
    execFileSync('npm', ['publish', archive, '--access=public', '--provenance', '--tag=latest', '--registry=' + registry], { stdio: 'inherit' })
    for (let i = 0; i < 12 && remote === null; i++) {
      await delay(5000)
      remote = await publishedIntegrity(version)
    }
  }
  assert.equal(remote, 'sha512-' + digest, 'npm does not have the tested bytes')
  console.log('Verified npm package integrity for insvkit@' + version)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pkg = json('package.json')
  assert.equal(pkg.name, 'insvkit')
  const version = checkVersion(pkg.version)
  switch (process.argv[2]) {
    case 'check': break
    case 'plan': plan(version); break
    case 'publish': await publish(version, process.argv[3]); break
    default: throw new Error('Expected check, plan or publish')
  }
}
