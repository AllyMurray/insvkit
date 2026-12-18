import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { fixture } from './fixture.mjs'
import { inspect, inspectPair, trimPair } from './subject.mjs'

test('inspection exposes the recording rate and the clocks of each video track', async (t) => {
  const { original, preview } = await fixture(t)
  const recording = await inspect(original)
  assert.equal('videos' in recording, false)
  assert.equal(recording.fps, 60000 / 1001)
  assert.equal(recording.videoTracks.length, 2)
  for (const track of recording.videoTracks) {
    assert.equal(track.fps, recording.fps)
    assert.equal(track.timescale, 60000)
    assert.equal(track.frameDuration, 1001)
    assert.equal(track.stepMs, 1001000 / 60000)
    assert.equal(track.codec, 'hvc1')
    assert.equal(track.width, 64)
    assert.equal(track.height, 64)
  }
  const pair = await inspectPair(original, preview)
  assert.equal(pair.fps, recording.fps)
  assert.equal(pair.preview.videoTracks.length, 1)
  assert.equal(pair.preview.fps, 30000 / 1001)
  assert.deepEqual(pair.sharedKeysMs, [0, 1001])
})

// Clocks are [ticks per second, ticks per frame, frames between keyframes].
for (const [original, preview, periodMs] of [
  [[24, 1, 24], [24000, 1000, 24], 1000],
  [[25, 1, 25], [25, 1, 25], 1000],
  [[90000, 3000, 30], [30, 1, 30], 1000],
  [[48, 1, 48], [24, 1, 24], 1000],
  [[50, 1, 50], [25, 1, 25], 1000],
  [[60, 1, 60], [40, 1, 40], 1000],
  [[100, 1, 100], [25, 1, 25], 1000],
  [[120, 1, 120], [30, 1, 30], 1000],
  [[24000, 1001, 24], [24000, 1001, 24], 1001],
  [[30000, 1001, 30], [90000, 3003, 30], 1001],
  [[48000, 1001, 48], [24000, 1001, 24], 1001],
  [[60000, 1001, 60], [30000, 1001, 30], 1001],
  [[120000, 1001, 120], [30000, 1001, 30], 1001],
  [[25, 1, 8], [50, 1, 16], 320],
  [[24, 1, 16], [30, 1, 20], 2000 / 3],
]) {
  test('direct and repeated trims agree for clocks ' + original + ' and ' + preview, async (t) => {
    const source = await fixture(t, 6, [], { original, preview })
    const at = (key) => Math.round(key * periodMs * 1000) / 1000
    function cut(paths, start, end) {
      return trimPair({
        original: paths.original,
        preview: paths.preview,
        outputParent: source.outputParent,
        startMs: at(start),
        endMs: at(end),
        alignment: 'exact',
      })
    }
    const parent = await cut(source, 1, 5)
    const child = await cut(parent, 1, 3)
    const direct = await cut(source, 2, 4)
    assert.equal(child.lensFrames, 2 * original[2] + 1)
    assert.equal(child.previewFrames, 2 * preview[2] + 1)
    assert.equal(child.startUtcMs, Date.UTC(2000, 0, 1) + 2 * periodMs)
    assert.equal(
      child.audioPackets,
      Math.ceil((4 * periodMs * 48) / 1024) - Math.floor((2 * periodMs * 48) / 1024)
    )
    const pair = await inspectPair(child.original, child.preview)
    assert.equal(pair.fps, original[0] / original[1])
    assert.equal(pair.preview.fps, preview[0] / preview[1])
    assert.deepEqual(pair.sharedKeysMs, [0, at(1), at(2)])
    for (const file of ['original', 'preview']) {
      assert.deepEqual(await readFile(child[file]), await readFile(direct[file]))
    }
  })
}

test('rounded timestamps alone cannot authorize a cut', async (t) => {
  const source = await fixture(t, 2, [], {
    original: [25, 1, 25],
    preview: [25000010, 1000000, 25],
  })
  const pair = await inspectPair(source.original, source.preview)
  assert.deepEqual(pair.original.videoTracks[0].keysMs, pair.preview.videoTracks[0].keysMs)
  assert.deepEqual(pair.sharedKeysMs, [0])
  await assert.rejects(trimPair({ ...source, verification: 'none' }), /distinct shared keyframes/)
  assert.deepEqual(await readdir(source.outputParent), [])
})

test('keyframe spacing comes from each sync table independently of fps', async (t) => {
  const source = await fixture(t, 6, [], { original: [25, 1, 25], preview: [25, 1, 25] })
  const { preview } = await fixture(t, 3, [], { preview: [25, 1, 50] })
  const paths = await modifiedPair(source, { preview: await readFile(preview) })
  const pair = await inspectPair(paths.original, paths.preview)
  assert.deepEqual(pair.sharedKeysMs, [0, 2000, 4000])
  const clip = await trimPair({ ...paths, startMs: 1000, endMs: 3000 })
  assert.equal(clip.firstKeyframeMs, 0)
  assert.equal(clip.lastKeyframeMs, 4000)
})

async function modifiedPair(source, replacements) {
  const dir = join(dirname(source.original), 'modified')
  await mkdir(dir)
  const paths = { outputParent: source.outputParent }
  for (const role of ['original', 'preview']) {
    paths[role] = join(dir, basename(source[role]))
    await writeFile(paths[role], replacements[role] ?? await readFile(source[role]), { mode: 0o400 })
  }
  return paths
}

for (const [box, offset, value, error] of [
  ['mdhd', 16, 30000, /Inconsistent lens clocks/],
  ['mdhd', 16, 0, /Invalid media clock/],
  ['stts', 8, 2, /constant-rate/],
  ['stts', 16, 0, /constant-rate/],
]) {
  test('rejects an invalid lens clock at ' + box + '+' + offset + ' = ' + value, async (t) => {
    const source = await fixture(t, 6)
    const original = await readFile(source.original)
    const pos = original.indexOf(box)
    assert.ok(pos > 0)
    original.writeUInt32BE(value, pos + offset)
    const paths = await modifiedPair(source, { original })
    await assert.rejects(
      trimPair({ ...paths, startMs: 0, endMs: 1000, verification: 'none' }),
      error
    )
    assert.deepEqual(await readdir(paths.outputParent), [])
  })
}
