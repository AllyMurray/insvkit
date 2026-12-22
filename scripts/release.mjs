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

export function releaseMode({ version, previous, pending, requested, pushMessage = '' }) {
  checkVersion(version)
  if (requested !== undefined) {
    assert.equal(requested, version, 'Enter the exact version on main')
  } else if (pushMessage.split('\n').includes('[restage insvkit@' + version + ']')) {
    // A rejected, unpublished candidate can be replaced at the same version.
    // stageArchive still checks the public registry and the tested digest.
    assert.ok(previous && !previous.private && previous.version === version,
      'Restaging requires the same version on main')
  } else if (!previous || previous.private || previous.version === version) {
    // This includes the transition from a private prototype to the first public build.
    return pending ? 'prepare' : 'check'
  } else {
    const [, minor, patch] = checkVersion(previous.version).split('.').map(Number)
    const [, nextMinor, nextPatch] = version.split('.').map(Number)
    assert.ok(nextMinor > minor || (nextMinor === minor && nextPatch > patch), 'Version must increase')
  }
  assert.ok(!pending, 'A release must consume all pending changesets')
  return requested === undefined ? 'stage' : 'verify'
}

export function shouldDeployDocs(mode, changedPaths) {
  if (mode === 'verify') return false
  return mode === 'stage' || mode === 'prepare' || changedPaths.some(path =>
    path.startsWith('docs-site/') || path === '.github/workflows/deploy-docs.yml')
}

function plan(version) {
  const { BEFORE_SHA, GITHUB_EVENT_NAME, GITHUB_OUTPUT, REQUESTED_VERSION } = process.env
  const previous = BEFORE_SHA && !/^0+$/.test(BEFORE_SHA)
    ? JSON.parse(run('git', ['show', BEFORE_SHA + ':package.json']))
    : undefined
  const pending = readdirSync('.changeset').some(file => file.endsWith('.md') && file !== 'README.md')
  const requested = GITHUB_EVENT_NAME === 'workflow_dispatch' ? REQUESTED_VERSION : undefined
  const pushMessage = GITHUB_EVENT_NAME === 'push' && process.env.GITHUB_REF === 'refs/heads/main'
    ? run('git', ['log', '-1', '--format=%B'])
    : ''
  const mode = releaseMode({ version, previous, pending, requested, pushMessage })
  if (mode === 'stage' || mode === 'verify') {
    assert.ok(readFileSync('CHANGELOG.md', 'utf8').split('\n').includes('## ' + version), 'Missing changelog entry')
  }
  console.log('Release mode:', mode, version)
  appendFileSync(GITHUB_OUTPUT, 'mode=' + mode + '\nversion=' + version + '\n')
  if (GITHUB_EVENT_NAME === 'push') {
    const changedPaths = previous
      ? run('git', ['diff', '--name-only', BEFORE_SHA, 'HEAD']).split('\n')
      : ['docs-site/']
    if (shouldDeployDocs(mode, changedPaths)) {
      appendFileSync(GITHUB_OUTPUT, 'docs_ref=' + run('git', ['rev-parse', 'HEAD']) + '\n')
    }
  }
}

// Require the push run for the exact merged commit, including every consumer runtime.
export async function validateCi(sha, api = path => JSON.parse(run('gh', ['api', path])), sleep = delay) {
  assert.match(sha, /^[a-f0-9]{40}$/)
  const actions = 'repos/AllyMurray/insvkit/actions'
  for (let attempt = 0; attempt < 80; attempt++) {
    if (attempt) await sleep(15_000)
    const { workflow_runs } = api(`${actions}/workflows/ci.yml/runs?event=push&head_sha=${sha}`)
    const ci = workflow_runs.find(item =>
      item.head_sha === sha && item.head_branch === 'main' && item.event === 'push')
    if (ci?.status !== 'completed') continue
    assert.equal(ci.conclusion, 'success', 'Merged release CI failed: ' + ci.html_url)
    const { jobs } = api(`${actions}/runs/${ci.id}/jobs`)
    for (const name of ['validate (22.x)', 'validate (24.x)', 'docs']) {
      assert.ok(jobs.some(job =>
        job.name === name && job.head_sha === sha && job.conclusion === 'success'),
      'Required CI job did not pass: ' + name)
    }
    return
  }
  throw new Error('Timed out waiting for CI. Rerun the release after CI succeeds.')
}

const sha512 = data => createHash('sha512').update(data).digest('base64')

async function registryGet(path) {
  const response = await fetch(registry + 'insvkit/' + path, { signal: AbortSignal.timeout(15000) })
  if (response.status === 404) return null
  assert.ok(response.ok, 'Registry returned HTTP ' + response.status)
  return response
}

// npm may accept an upload minutes before the public tag and download are ready.
// Only retry reads. Never resubmit an upload during verification.
export async function verifyPublication(version, digest, get = registryGet, sleep = delay) {
  for (let attempt = 0; attempt <= 60; attempt++) {
    if (attempt) await sleep(10_000)
    const release = await get(version)
    if (!release) continue
    const { dist } = await release.json()
    assert.equal(dist.integrity, 'sha512-' + digest, 'npm has different bytes for this version')
    const latest = await get('latest')
    if (!latest || (await latest.json()).version !== version) continue
    const path = '-/insvkit-' + version + '.tgz'
    assert.equal(dist.tarball, registry + 'insvkit/' + path)
    const file = await get(path)
    if (!file) continue
    assert.equal(sha512(Buffer.from(await file.arrayBuffer())), digest, 'Public archive mismatch')
    return
  }
  throw new Error('insvkit@' + version + ' is not yet available as latest. After npm approval, rerun only the verification job.')
}

export async function stageArchive(version, archive, digest, get = registryGet, execute = run) {
  checkVersion(version)
  assert.equal(sha512(readFileSync(archive)), digest, 'Downloaded tarball differs from the tested artifact')
  const packed = JSON.parse(run('tar', ['-xOzf', archive, 'package/package.json']))
  assert.equal(packed.name, 'insvkit')
  assert.equal(packed.version, version)

  const published = await get(version)
  if (published) {
    const { dist } = await published.json()
    assert.equal(dist.integrity, 'sha512-' + digest, 'npm has different bytes for this version')
    return false
  }
  execute('npm', [
    'stage', 'publish', archive, '--access=public', '--provenance', '--tag=latest', '--registry=' + registry,
  ])
  return true
}

function releaseDigest(version) {
  assert.equal(process.env.GITHUB_REF, 'refs/heads/main')
  assert.equal(process.env.GITHUB_REPOSITORY, 'AllyMurray/insvkit')
  assert.equal(process.env.RELEASE_VERSION, version)
  const digest = process.env.EXPECTED_SHA512
  assert.match(digest, /^[A-Za-z0-9+/]{86}==$/, 'Missing or invalid archive digest')
  return digest
}

async function stage(version, archive) {
  assert.equal(process.env.GITHUB_EVENT_NAME, 'push')
  const digest = releaseDigest(version)
  if (!await stageArchive(version, archive, digest)) {
    console.log('This archive is already public. Skipping staging.')
    return
  }
  const message = [
    '## Awaiting npm approval for insvkit@' + version,
    '',
    'Review the archive in the Staged Packages tab on npm and approve it with 2FA.',
    process.env.STAGE_ONLY === 'true'
      ? 'Staged only. After approval, rerun this workflow for the original commit while this version is latest.'
      : 'If verification times out, rerun only the finalize job after approval.',
    '',
    'Integrity `sha512-' + digest + '`',
    '',
  ].join('\n')
  console.log(message)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, message)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pkg = json('package.json')
  assert.equal(pkg.name, 'insvkit')
  const version = checkVersion(pkg.version)
  switch (process.argv[2]) {
    case 'check': break
    case 'plan': plan(version); break
    case 'validate-ci': await validateCi(process.env.GITHUB_SHA); break
    case 'stage': await stage(version, process.argv[3]); break
    case 'verify':
      await verifyPublication(version, releaseDigest(version))
      console.log('Verified public npm package insvkit@' + version)
      break
    default: throw new Error('Expected check, plan, validate-ci, stage or verify')
  }
}
