import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { fixture } from './fixture.mjs'
import { inspectPair, readRecord, trimPair, verifyTrim } from './subject.mjs'

const faultWorker = fileURLToPath(new URL('./write-fault.mjs', import.meta.url))
const snapshot = ({ original, preview }) => Promise.all([readFile(original), readFile(preview)])

for (const fault of ['no-space', 'disk-full', 'abort', 'interrupt']) {
  test('failed writes stay private and allow a safe retry: ' + fault, async (t) => {
    const source = await fixture(t)
    const before = await snapshot(source)
    const { outputParent } = source
    const child = spawnSync(
      process.execPath,
      [faultWorker, '--simulate-write-fault', fault, JSON.stringify(source)],
      {
        encoding: 'utf8',
        timeout: 10000,
      }
    )
    assert.ifError(child.error)
    if (fault === 'interrupt') assert.equal(child.signal, 'SIGKILL', child.stderr)
    else assert.equal(child.status, 0, child.stderr)

    const entries = await readdir(outputParent)
    let partial
    let size
    if (fault === 'no-space') {
      assert.deepEqual(entries, [])
    } else {
      assert.equal(entries.length, 1)
      assert.match(entries[0], /^\.writing-/)
      const dir = join(outputParent, entries[0])
      const files = await readdir(dir)
      assert.equal(files.length, 2)
      partial = join(
        dir,
        files.find((file) => file.endsWith('.lrv'))
      )
      size = (await stat(partial)).size
      assert.ok(size > 0)
    }
    const retry = await trimPair(source)
    assert.equal(retry.verification.status, 'passed')
    if (partial) {
      assert.ok((await stat(retry.preview)).size > size)
      assert.equal((await stat(partial)).size, size)
    }
    assert.deepEqual(await snapshot(source), before)
  })
}

test('missing, mismatched and corrupt previews fail before staging even without verification', async (t) => {
  const source = await fixture(t)
  const before = await snapshot(source)
  const reject = async (override, error) => {
    await assert.rejects(trimPair({ ...source, ...override, verification: 'none' }), error)
    assert.deepEqual(await readdir(source.outputParent), [])
  }
  const dir = join(dirname(source.original), 'mixed')
  await mkdir(dir)
  const mixed = {
    original: join(dir, basename(source.original)),
    preview: join(dir, basename(source.preview)),
  }
  await copyFile(source.original, mixed.original)
  await reject(mixed, e => e.code === 'MISSING_PREVIEW' && e.cause.code === 'ENOENT')
  const preview = source.preview.replace('_002.lrv', '_003.lrv')
  await copyFile(source.preview, preview)
  await reject({ preview }, /names do not match/)
  // Valid camera names alone do not guarantee matching durations.
  const other = await fixture(t, 4)
  await writeFile(mixed.preview, await readFile(other.preview))
  await reject(mixed, /timing does not match/)
  await writeFile(mixed.preview, before[1].subarray(0, -1))
  await reject(mixed, /metadata/)
  assert.deepEqual(await snapshot(source), before)
})

test('concurrent trims sharing a source and destination cannot replace each other', async (t) => {
  const source = await fixture(t, 6)
  const before = await snapshot(source)
  const requests = [0, 1, 2, 0, 1, 2].map((start) => ({
    ...source,
    firstKeyframeMs: start * 1001,
    lastKeyframeMs: (start + 2) * 1001,
  }))
  const clips = await Promise.all(requests.map(trimPair))
  assert.equal(new Set(clips.map((c) => c.directory)).size, requests.length)
  assert.equal((await readdir(source.outputParent)).length, clips.length)
  for (const [i, clip] of clips.entries()) {
    assert.equal(clip.firstKeyframeMs, requests[i].firstKeyframeMs)
    assert.equal(clip.lastKeyframeMs, requests[i].lastKeyframeMs)
    assert.equal((await verifyTrim({ source, output: clip })).status, 'passed')
    assert.deepEqual(await snapshot(clip), await snapshot(clips[i % 3]))
  }
  assert.deepEqual(await snapshot(source), before)
})

test('five re-trims match direct cuts and preserve opaque gyro and GPS payloads', async (t) => {
  // Only record framing matters here. These bytes are not sensor measurements.
  const records = [
    [3, Buffer.alloc(100, 0xa5)],
    [7, Buffer.alloc(53, 0x5a)],
  ]
  const source = await fixture(t, 14, records)
  const before = await snapshot(source)
  const { outputParent } = source
  let parent = await trimPair({ ...source, lastKeyframeMs: 13013 })
  for (let n = 1; n <= 5; n++) {
    const next = await trimPair({
      original: parent.original,
      preview: parent.preview,
      outputParent,
      firstKeyframeMs: 1001,
      lastKeyframeMs: (14 - n * 2) * 1001,
    })
    const direct = await trimPair({
      ...source,
      firstKeyframeMs: n * 1001,
      lastKeyframeMs: (13 - n) * 1001,
    })
    assert.deepEqual(await snapshot(next), await snapshot(direct))
    const pair = await inspectPair(next.original, next.preview)
    assert.equal(pair.startUtcMs, Date.UTC(2000, 0, 1) + n * 1001)
    for (const file of [next.original, next.preview]) {
      for (const [id, payload] of records) assert.deepEqual(await readRecord(file, id), payload)
    }
    parent = next
  }
  assert.deepEqual(await snapshot(source), before)
})
