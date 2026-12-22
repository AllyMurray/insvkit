import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { checkBunVersion } from '../scripts/check-bun-version.mjs'
import { lockGraph } from '../scripts/lockfile.mjs'
import { findings, regressions } from '../scripts/audit-dependencies.mjs'

test('library and docs use the pinned Bun release and minimum release age', () => {
  checkBunVersion()
  for (const path of ['bunfig.toml', 'docs-site/bunfig.toml']) {
    const contents = readFileSync(path, 'utf8')
    assert.match(contents, /^minimumReleaseAge = 86400$/m)
    assert.match(contents, /^scanner = ".*\/release-age-scanner.mjs"$/m)
  }
})

const lock = {
  workspaces: { '': { dependencies: { '@org/lib': '1' }, devDependencies: { helper: '2' } } },
  packages: {
    '@org/lib': ['@org/lib@1.0.0', '', { dependencies: { helper: '1' } }],
    '@org/lib/helper': ['helper@1.0.0', '', { optionalDependencies: { '@org/lib': '1' } }],
    helper: ['helper@2.0.0', '', {}],
  },
}

test('nested versions and optional cycles preserve the runtime dependency graph', () => {
  const graph = lockGraph(lock)
  assert.deepEqual(graph.root, ['@org/lib', 'helper'])
  assert.deepEqual([...graph.runtime], ['@org/lib', '@org/lib/helper'])
  assert.throws(() => lockGraph({ ...lock, packages: {} }), /Missing locked dependency/)
})

test('PR audits detect new versions, severity increases and runtime exposure', () => {
  const graph = lockGraph(lock)
  const advisory = {
    url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc',
    vulnerable_versions: '2.0.0',
    severity: 'high',
  }
  const affected = (changes = {}) => findings(graph, { helper: [{ ...advisory, ...changes }] },
    (version, range) => version === range)
  const base = affected()
  assert.equal(regressions(base, base).length, 0)
  assert.equal(regressions(new Map(), base).length, 1)
  assert.equal(regressions(base, affected({ vulnerable_versions: '1.0.0' })).length, 1)
  assert.equal(regressions(base, affected({ severity: 'critical' })).length, 1)
  assert.equal(regressions(base, affected({ severity: 'low' })).length, 0)
  graph.runtime.add('helper')
  assert.equal(regressions(base, affected()).length, 1)
  assert.equal(regressions(affected(), base).length, 0)
  assert.throws(() => affected({ url: '' }), /Invalid advisory/)
})
