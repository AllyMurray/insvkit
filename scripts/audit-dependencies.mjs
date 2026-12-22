import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { lockGraph } from './lockfile.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
const levels = ['info', 'low', 'moderate', 'high', 'critical']

// Compare both trees against the same registry response, even if new advisories
// have appeared since the base commit was built.
export function findings(graph, advisories, satisfies = Bun.semver.satisfies) {
  const result = new Map()
  for (const [key, { name, version }] of graph.nodes) {
    for (const advisory of advisories[name] ?? []) {
      const { url, severity, vulnerable_versions: range } = advisory
      const id = url?.match(/GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/)?.[0]
      assert(id && levels.includes(severity) && typeof range === 'string' && range, 'Invalid advisory')
      if (!satisfies(version, range)) continue
      const identity = [id, name, version].join(' ')
      const runtime = graph.runtime.has(key) || result.get(identity)?.runtime === true
      result.set(identity, { severity, runtime })
    }
  }
  return result
}

export function regressions(base, head) {
  return [...head].filter(([key, current]) => {
    const previous = base.get(key)
    return !previous || (current.runtime && !previous.runtime) ||
      levels.indexOf(current.severity) > levels.indexOf(previous.severity)
  })
}

async function audit(project, sha) {
  assert(project === '.' || project === 'docs-site')
  assert.match(sha, /^[a-f0-9]{40}$/)
  const path = project === '.' ? 'bun.lock' : 'docs-site/bun.lock'
  // The first docs PR has no docs lock on its base. Still require a real base commit.
  const exists = git('ls-tree', '--name-only', sha, '--', path).trim()
  const base = exists ? lockGraph(Bun.JSONC.parse(git('show', sha + ':' + path))) : { nodes: new Map() }
  const head = lockGraph(Bun.JSONC.parse(readFileSync(root + path, 'utf8')))
  const inventory = Object.create(null)
  for (const graph of [base, head]) {
    for (const { name, version } of graph.nodes.values()) {
      const versions = inventory[name] ??= []
      if (!versions.includes(version)) versions.push(version)
    }
  }
  const response = await fetch('https://registry.npmjs.org/-/npm/v1/security/advisories/bulk', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(inventory),
    signal: AbortSignal.timeout(120_000),
  })
  assert(response.ok, 'Audit failed with HTTP ' + response.status)
  const reports = await response.json()
  assert(reports && typeof reports === 'object' && !Array.isArray(reports) && !reports.error)
  for (const [name, entries] of Object.entries(reports)) {
    assert(inventory[name] && Array.isArray(entries), 'Invalid audit response')
  }
  const before = findings(base, reports)
  const after = findings(head, reports)
  const changes = regressions(before, after)
  const summary = [
    '### Dependency audit for ' + path,
    `${changes.length} new or worsened findings out of ${after.size} against ${sha}.`,
    ...changes.map(([key, item]) => `- ${key} (${item.severity}, ${item.runtime ? 'runtime' : 'development'})`),
    '',
  ].join('\n')
  console.log(summary)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary)
  if (changes.length) process.exitCode = 1
}

if (import.meta.main) await audit(...process.argv.slice(2))
