import assert from 'node:assert/strict'
import test from 'node:test'
import { basename, dirname, join } from 'node:path'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { fixture } from './fixture.mjs'
import { inspectRecording, inspectPair, trim, trimRecording, verifyTrim } from './subject.mjs'

async function series(t, segments = [[3, 8], [1, 0], [2, 4]]) {
  const rates = { original: [50, 1, 50], preview: [25, 1, 25] }
  const source = await fixture(t, 4, [], rates)
  const dir = join(dirname(source.original), 'camera')
  await mkdir(dir)
  async function add(index, offset, onlyOriginal = false) {
    for (const role of onlyOriginal ? ['original'] : ['original', 'preview']) {
      const file = source[role]
      const data = await readFile(file)
      for (const type of ['mvhd', 'mdhd']) {
        for (let p = data.indexOf(type); p >= 0; p = data.indexOf(type, p + 4)) {
          data.writeUInt32BE(3029529600 + offset, p + 8)
        }
      }
      const name = basename(file).replace('_002.', '_' + String(index).padStart(3, '0') + '.')
      await writeFile(join(dir, name), data, { mode: 0o400 })
    }
  }
  for (const row of segments) await add(...row)
  const input = join(dir, basename(source.original).replace('_002.', '_001.'))
  return { input, outputParent: source.outputParent, add, dir }
}

const all = { segments: 'all' }

test('inspect a recording from any segment, preserving UTC and local times', async (t) => {
  const { input } = await series(t)
  const middle = input.replace('_001.', '_002.')
  const single = await inspectRecording(middle)
  const recording = await inspectRecording(middle, all)
  assert.equal(single.durationMs, 4000)
  assert.equal(recording.durationMs, 12000)
  assert.deepEqual(recording.segments.map(s => s.index), [1, 2, 3])
  assert.deepEqual(recording.segments.map(s => s.offsetMs), [0, 4000, 8000])
  assert.equal(recording.segments[1].startUtcMs, Date.UTC(2000, 0, 1) + 4000)
  assert.deepEqual(recording.issues, [])
})

test('a spanning trim retains all tail frames and verifies all returned paths', async t => {
  const { input, outputParent, dir } = await series(t)
  const snapshot = async () => Promise.all((await readdir(dir)).sort().map(f => readFile(join(dir, f))))
  const before = await snapshot()
  const recording = await inspectRecording(input, all)
  const out = await trim({ input: recording, startMs: 3100, endMs: 9500, outputParent })
  assert.deepEqual(out.segments.map(p => p.requested), [
    { startMs: 3100, endMs: 4000 }, { startMs: 0, endMs: 4000 }, { startMs: 0, endMs: 1500 },
  ])
  assert.deepEqual(out.segments.map(p => p.throughEnd), [true, true, false])
  assert.deepEqual(out.segments.map(p => p.lensFrames), [50, 200, 101])
  assert.deepEqual(out.segments.map(p => p.previewFrames), [25, 100, 51])
  assert.deepEqual(out.segments.map(p => p.lastKeyframeMs), [undefined, undefined, 2000])
  for (const [i, output] of out.segments.entries()) {
    assert.equal(output.verification.status, 'passed')
    assert(output.original.startsWith(out.directory))
    const pair = await inspectPair(output.original, output.preview)
    assert.equal(pair.startUtcMs, recording.startUtcMs + output.offsetMs + output.firstKeyframeMs)
    const report = await verifyTrim({ source: recording.segments[i].pair, output })
    assert.equal(report.status, 'passed')
  }
  assert.deepEqual(await snapshot(), before)
})

test('an exact segment boundary never includes an extra adjacent segment', async t => {
  const { input, outputParent } = await series(t)
  const out = await trimRecording({ input, outputParent, startMs: 4000, endMs: 8000 })
  assert.deepEqual(out.segments.map(p => p.index), [2])
  assert.equal(out.segments[0].lensFrames, 200)
})

test('missing sequence numbers are never silently bridged', async t => {
  const { input, outputParent } = await series(t, [[1, 0], [3, 8]])
  const recording = await inspectRecording(input, all)
  assert.deepEqual(recording.issues.map(i => i.kind), ['missing-segment', 'gap'])
  await assert.rejects(trimRecording({ input, outputParent, startMs: 3000, endMs: 9000,
    allowDiscontinuities: true }), { code: 'MISSING_SEGMENT' })
  assert.deepEqual(await readdir(outputParent), [])
})

for (const [offset, kind] of [[5, 'gap'], [3, 'overlap']]) {
  test('a clock ' + kind + ' requires explicit consent and keeps both UTC offsets', async t => {
    const { input, outputParent } = await series(t, [[1, 0], [2, offset]])
    const recording = await inspectRecording(input, all)
    assert.equal(recording.issues[0].kind, kind)
    const req = { input: recording, outputParent, startMs: 1000, endMs: 6900 }
    await assert.rejects(trim(req), { code: 'TIMELINE_DISCONTINUITY' })
    assert.deepEqual(await readdir(outputParent), [])
    const out = await trim({ ...req, allowDiscontinuities: true })
    assert.equal(out.segments[1].offsetMs, offset * 1000)
    assert.equal(out.segments[1].startUtcMs, recording.startUtcMs + offset * 1000)
  })
}

test('changed membership, missing previews, cancellation and invalid ranges fail safely', async t => {
  const { input, outputParent, add } = await series(t, [[1, 0]])
  const recording = await inspectRecording(input, all)
  const request = { input, outputParent, startMs: 0, endMs: 2000 }
  await assert.rejects(trimRecording({ ...request, endMs: 5000 }), { code: 'INVALID_RANGE' })
  await assert.rejects(trimRecording({ ...request, signal: AbortSignal.abort() }), /abort/i)
  await add(2, 4)
  await assert.rejects(trim({ ...request, input: recording }), { code: 'INPUT_CHANGED' })
  await add(3, 8, true)
  await assert.rejects(trimRecording(request), { code: 'MISSING_PREVIEW' })
  assert.deepEqual(await readdir(outputParent), [])
})

test('a later segment failure keeps earlier outputs private', async t => {
  const { input, outputParent } = await series(t)
  let inspected = 0
  await assert.rejects(trimRecording({
    input, outputParent, startMs: 3100, endMs: 9000,
    onProgress(e) {
      if (e.phase === 'inspecting' && ++inspected === 2) throw new Error('stop after first')
    },
  }), /stop after first/)
  const entries = await readdir(outputParent)
  assert.equal(entries.length, 1)
  assert(entries[0].startsWith('.writing-'))
})
