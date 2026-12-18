import test from 'node:test'
import assert from 'node:assert/strict'
import { timeMap, buildMap, trailerSuffix } from './subject.mjs'

test('lens and preview maps include the same first and last sync frames', async () => {
  for (const [first, frames, scale] of [
    [120, 241, 60000],
    [60, 121, 30000],
  ]) {
    const map = buildMap(first, frames, { timescale: scale, frameDuration: 1001 })
    const range = await timeMap(
      async () => map,
      { offset: 0, length: map.length },
      frames,
      1001000 / scale
    )
    assert.deepEqual(range, { startMs: 2002, endMs: 6006 })
    assert.equal(map.readDoubleLE(map.length - 8), range.endMs)
    assert.equal(map.readDoubleLE(56), 0)
  }
})

test('invalid frame counts, clocks and duplicate edit records are rejected', () => {
  assert.equal(buildMap(0, 2, { timescale: 25, frameDuration: 1 }).readDoubleLE(48), 40)
  for (const [first, frames, timescale, frameDuration] of [
    [0, 1, 60000, 1001],
    [-1, 2, 60000, 1001],
    [0, 2, 0, 1],
    [0, 2, 25, 0],
    [0, 2, 25.5, 1],
    [0, 2, 2 ** 32, 1],
    [0, 200001, 30000, 1001],
  ])
    assert.throws(() => buildMap(first, frames, { timescale, frameDuration }), /Unsupported/)
  for (const id of [61, 128])
    assert.throws(
      () => trailerSuffix([{ id }], 0, 1, Buffer.alloc(72), 0, 121, { timescale: 25, frameDuration: 1 }),
      /without edits/
    )
})
