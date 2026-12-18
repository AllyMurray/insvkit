import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { fixture } from './fixture.mjs'
import {
  discoverRecordings, groupFiles, inspectPair, inspectRecording, pairingIssue, trim, trimPair,
} from './subject.mjs'

function request(source) {
  return { input: source.original, outputParent: source.outputParent, startMs: 10, endMs: 900 }
}

async function directory(t) {
  const source = await fixture(t, 5)
  const dir = join(dirname(source.original), 'media')
  await mkdir(dir)
  const paths = (segment) => ({
    original: join(dir, basename(source.original).replace('002.insv', segment + '.insv')),
    preview: join(dir, basename(source.preview).replace('002.lrv', segment + '.lrv')),
    outputParent: source.outputParent,
  })
  return { dir, source, paths }
}

test('automatic inspection returns the same pair, preserving actual filename case', async (t) => {
  const { dir, source, paths } = await directory(t)
  const { original, preview } = paths('017')
  const mixed = join(dir, basename(preview).toLowerCase().replace('.lrv', '.LRV'))
  await copyFile(source.original, original)
  await copyFile(source.preview, mixed)
  const pair = await inspectPair(original, mixed)
  assert.deepEqual(await inspectRecording(relative(process.cwd(), original)), pair)
  assert.deepEqual(await discoverRecordings(dir), [{ status: 'paired', ...pair }])
  await assert.rejects(inspectRecording(mixed), /INSV original/)
  await assert.rejects(inspectRecording(paths('018').original), { code: 'ENOENT' })
})

test('one malformed or incomplete recording cannot hide later pairs', async (t) => {
  const { dir, source, paths } = await directory(t)
  const mismatch = await fixture(t, 2)
  await copyFile(source.original, paths('001').original)
  await copyFile(source.preview, paths('002').preview)
  await copyFile(source.original, paths('003').original)
  await writeFile(paths('003').preview, 'incomplete')
  await copyFile(source.original, paths('004').original)
  await copyFile(mismatch.preview, paths('004').preview)
  await copyFile(source.original, paths('005').original)
  await copyFile(source.preview, paths('005').preview)
  await writeFile(join(dir, 'unknown.insv'), 'unrecognized')
  const before = await readdir(dir)
  const entries = await discoverRecordings(dir)
  assert.deepEqual(entries.map((e) => e.status), [
    'missing-preview', 'orphan-preview', 'invalid', 'invalid', 'paired', 'invalid',
  ])
  assert.deepEqual(entries[0].originals, [paths('001').original])
  assert.deepEqual(entries[1].previews, [paths('002').preview])
  assert.match(entries[2].message, /footer/)
  assert.match(entries[3].message, /timing/)
  assert.equal(entries[4].original.path, paths('005').original)
  assert.equal(entries[4].fps, 60000 / 1001)
  assert.equal(entries[5].originals[0], join(dir, 'unknown.insv'))
  assert.deepEqual(await readdir(dir), before)
  for (const segment of ['001', '003', '004']) {
    await assert.rejects(trim({ ...request(paths(segment)), verification: 'none' }))
  }
  assert.deepEqual(await readdir(source.outputParent), [])
})

test('pairing keeps the timestamp, original, -trim and .cut groups separate', async (t) => {
  const { dir, source, paths } = await directory(t)
  const original = paths('003')
  await copyFile(source.original, original.original)
  await copyFile(source.preview, original.preview.replace('000000_', '000001_'))
  await copyFile(source.preview, paths('003-trim').preview)
  await copyFile(source.preview, paths('003.cut').preview)
  await assert.rejects(inspectRecording(original.original), /Missing LRV/)
  await assert.rejects(trim(request(original)), /Missing LRV/)
  const entries = await discoverRecordings(dir)
  assert.equal(entries.filter((x) => x.status === 'orphan-preview').length, 3)
  assert.equal(entries.filter((x) => x.status === 'missing-preview').length, 1)
  assert.deepEqual(await readdir(source.outputParent), [])
})

test('ambiguous roles are rejected even on platforms with case-insensitive filesystems', () => {
  const original = 'VID_20000101_000000_00_002.insv'
  const preview = 'LRV_20000101_000000_01_002.lrv'
  for (const duplicate of [original.toLowerCase(), preview.toUpperCase()]) {
    const { groups } = groupFiles([original, preview, duplicate])
    assert.equal(groups.size, 1)
    const issue = pairingIssue([...groups.values()][0])
    assert.equal(issue.status, 'duplicate')
    assert.deepEqual([...issue.originals, ...issue.previews].sort(), [original, preview, duplicate].sort())
  }
})

test('a duplicate preview never wins by directory order on case-sensitive filesystems', async (t) => {
  const { dir, source, paths } = await directory(t)
  const pair = paths('006')
  await copyFile(source.original, pair.original)
  await copyFile(source.preview, pair.preview)
  const alternate = join(dir, basename(pair.preview).toLowerCase())
  try {
    await writeFile(alternate, 'duplicate', { flag: 'wx' })
  } catch (error) {
    if (error.code === 'EEXIST') return t.skip('Case-insensitive filesystem')
    throw error
  }
  const [issue] = await discoverRecordings(dir)
  assert.equal(issue.status, 'duplicate')
  assert.equal(issue.previews.length, 2)
  await assert.rejects(inspectRecording(pair.original), /Multiple files/)
  await assert.rejects(trim(request(pair)), /Multiple files/)
  assert.deepEqual(await readdir(source.outputParent), [])
})

test('scans stay in one directory and ignore symlinks, hidden files and unrelated files', async (t) => {
  const { dir, source, paths } = await directory(t)
  const pair = paths('005')
  await mkdir(paths('007').original)
  await copyFile(source.original, join(paths('007').original, basename(source.original)))
  await writeFile(join(dir, '._' + basename(source.preview)), 'sidecar')
  await writeFile(join(dir, 'other.mp4'), 'other')
  await symlink(source.preview, pair.preview)
  await symlink(source.original, paths('010').original)
  assert.deepEqual(await discoverRecordings(dir), [])
  await assert.rejects(inspectRecording(paths('010').original), /regular input/)
  await copyFile(source.original, pair.original)
  assert.equal((await discoverRecordings(dir))[0].status, 'missing-preview')
  await assert.rejects(trim(request(pair)), /Missing LRV/)
  await assert.rejects(discoverRecordings(join(dir, 'absent')), { code: 'ENOENT' })
  assert.deepEqual(await readdir(source.outputParent), [])
})

test('automatic trims and repeat trims preserve ranges, verification, progress and source bytes', async (t) => {
  const source = await fixture(t, 6)
  const snapshot = (p) => Promise.all([readFile(p.original), readFile(p.preview)])
  const before = await snapshot(source)
  const phases = new Set()
  const output = await trim({
    ...request(source), startMs: 1200, endMs: 3900, alignment: 'expand',
    onProgress: (event) => phases.add(event.phase),
  })
  assert.deepEqual([...phases], ['inspecting', 'planning', 'writing', 'verifying', 'finalizing'])
  assert.equal(output.verification.level, 'standard')
  assert.equal(output.verification.status, 'passed')
  const explicit = await trimPair({ ...source, firstKeyframeMs: 1001, lastKeyframeMs: 4004 })
  assert.deepEqual(await snapshot(output), await snapshot(explicit))
  const [entry] = await discoverRecordings(output.directory)
  assert.equal(entry.status, 'paired')
  assert.equal(entry.original.name.suffix, '-trim')
  const child = await trim({
    input: output.original, outputParent: source.outputParent,
    firstKeyframeMs: 1001, lastKeyframeMs: 2002, verification: 'quick',
  })
  assert.equal(child.verification.level, 'quick')
  assert.equal(child.startUtcMs, output.startUtcMs + 1001)
  assert.deepEqual(await snapshot(source), before)
})

test('cancellation and conflicting automatic trim options fail before creating output', async (t) => {
  const source = await fixture(t)
  const controller = new AbortController()
  const signal = controller.signal
  const req = request(source)
  await assert.rejects(trim({ ...req, preview: source.preview }), /trimPair/)
  await assert.rejects(trim({ ...req, original: source.original }), /trimPair/)
  await assert.rejects(trim({ ...req, alignment: 'exact' }), /shared keyframes/)
  await assert.rejects(trim({ ...req, lastKeyframeMs: 1001 }), /one|either/i)
  await assert.rejects(trim({ ...req, signal, onProgress: () => controller.abort() }), /abort/i)
  await assert.rejects(discoverRecordings(dirname(source.original), { signal }), /abort/i)
  const another = new AbortController()
  const scan = discoverRecordings(dirname(source.original), { signal: another.signal })
  another.abort()
  await assert.rejects(scan, /abort/i)
  assert.deepEqual(await readdir(source.outputParent), [])
})
