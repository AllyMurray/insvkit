import test from 'node:test'
import assert from 'node:assert/strict'
import { open, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inspect, inspectPair, planTrim, trimPair, verifyTrim } from './subject.mjs'
import { fixture } from './fixture.mjs'

async function flip(path, position) {
  const handle = await open(path, 'r+')
  try {
    const byte = Buffer.alloc(1)
    assert.equal((await handle.read(byte, 0, 1, position)).bytesRead, 1)
    byte[0] ^= 1
    await handle.write(byte, 0, 1, position)
  } finally {
    await handle.close()
  }
}

test('mapped AAC padding must be supported by both tracks and the actual movie clock', async (t) => {
  const source = await fixture(t, 12)
  const output = await trimPair({ ...source, firstKeyframeMs: 2002, lastKeyframeMs: 10010 })
  assert.equal(output.verification.packetsVerified, 1957)
  const read = () => inspectPair(output.original, output.preview)
  const pair = await read()
  assert.equal(pair.original.audioPackets, 377)
  assert.equal(pair.preview.audioPackets, 377)
  assert.ok(Math.abs(pair.original.durationMs - 8042.667) < 0.001)
  assert.ok(Math.abs(pair.durationMs - 8024.683) < 0.001)
  const mvhd = (await readFile(output.original)).indexOf('mvhd')
  assert.ok(mvhd > 0)
  await flip(output.original, mvhd + 22)
  await assert.rejects(read(), /No usable shared timeline/)
  await flip(output.original, mvhd + 22)
  for (const path of [output.original, output.preview]) {
    const stts = (await readFile(path)).lastIndexOf('stts')
    assert.ok(stts > 0)
    await flip(path, stts + 15)
    await assert.rejects(read(), /No usable shared timeline/)
    await flip(path, stts + 15)
  }
  await read()
})

test('verification is explicit and invalid levels fail before staging', async (t) => {
  const source = await fixture(t)
  for (const verification of ['invalid', '', null, false, 1]) {
    await assert.rejects(trimPair({ ...source, verification }), /Invalid verification level/)
  }
  await assert.rejects(
    trimPair({ ...source, outputParent: join(source.outputParent, '..'), verification: 'none' }),
    /separate/
  )
  assert.deepEqual(await readdir(source.outputParent), [])
  for (const verification of ['none', 'quick', undefined, 'standard']) {
    const output = await trimPair({ ...source, verification, ffmpegPath: '/missing' })
    const report = output.verification
    assert.equal(report.level, verification ?? 'standard')
    assert.equal(report.status, verification === 'none' ? 'unverified' : 'passed')
    assert.equal(report.metadataVerified, verification !== 'none')
    assert.equal(report.packetsVerified, report.level === 'standard' ? 247 : 0)
    assert.equal(report.videoFramesDecoded, 0)
    assert.ok(report.elapsedMs >= 0)
    const checked = await verifyTrim({
      source,
      output: { original: output.original, preview: output.preview },
    })
    assert.equal(checked.packetsVerified, 247)
  }
})

test('standard catches corruption of lens, preview and audio packets that quick skips', async (t) => {
  const source = await fixture(t)
  const output = await trimPair(source)
  // 16-byte ftyp + 8-byte mdat header. Tracks are contiguous in this fixture.
  for (const [path, offset] of [
    [output.original, 24],
    [output.original, 24 + 61 * 4],
    [output.original, 24 + 122 * 4],
    [output.preview, 24],
    [output.preview, 24 + 31 * 4],
  ]) {
    await flip(path, offset)
    assert.equal((await verifyTrim({ source, output, mode: 'quick' })).status, 'passed')
    await assert.rejects(verifyTrim({ source, output }), /SHA-256 mismatch/)
    await flip(path, offset)
  }
  assert.equal((await verifyTrim({ source, output })).status, 'passed')
})

test('quick rejects wrong cuts, camera metadata, edit records and sample table changes', async (t) => {
  const source = await fixture(t)
  const output = await trimPair(source)
  const check = () => verifyTrim({ source, output, mode: 'quick' })
  await assert.rejects(
    verifyTrim({ source, output: { ...output, firstKeyframeMs: 1001 } }),
    /trim range/
  )
  const { records } = await inspect(output.preview)
  for (const id of [1, 61]) {
    const { offset } = records.find((r) => r.id === id)
    await flip(output.preview, offset)
    await assert.rejects(check(), /metadata/)
    await flip(output.preview, offset)
  }
  const handle = await open(output.original)
  const stco = (await handle.readFile()).indexOf('stco')
  await handle.close()
  assert.ok(stco > 0)
  await flip(output.original, stco + 15)
  await assert.rejects(check(), /track tables/)
})

test('missing full decoder and cancellation cannot publish a clip', async (t) => {
  const source = await fixture(t)
  await assert.rejects(
    trimPair({
      ...source,
      verification: 'full',
      ffmpegPath: join(source.outputParent, 'missing-ffmpeg'),
    }),
    /requires FFmpeg/
  )
  await assert.rejects(trimPair({ ...source, signal: AbortSignal.abort() }), { name: 'AbortError' })
  const folders = await readdir(source.outputParent)
  assert.ok(folders.every((name) => name.startsWith('.writing-')))
})

test(
  'a decoder reporting success without frames cannot pass full verification',
  {
    skip: process.platform === 'win32',
  },
  async (t) => {
    const source = await fixture(t)
    const ffmpegPath = join(source.outputParent, '..', 'empty decoder')
    await writeFile(ffmpegPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    await assert.rejects(
      trimPair({ ...source, verification: 'full', ffmpegPath }),
      /Incomplete decoded audio/
    )
    assert.ok((await readdir(source.outputParent)).every((name) => name.startsWith('.writing-')))
  }
)

test('repeat trims retain segment UTC and never overwrite a prior pair', async (t) => {
  const source = await fixture(t, 6)
  const input = await readFile(source.original)
  const proxy = await readFile(source.preview)
  const request = { ...source, firstKeyframeMs: 1001, lastKeyframeMs: 3003 }
  const a = await trimPair(request)
  const b = await trimPair(request)
  assert.notEqual(a.directory, b.directory)
  assert.equal(a.startUtcMs, Date.UTC(2000, 0, 1) + 1001)
  assert.equal(a.lensFrames, 121)
  assert.equal(a.previewFrames, 61)
  assert.deepEqual(await readFile(a.original), await readFile(b.original))
  assert.deepEqual(await readFile(a.preview), await readFile(b.preview))
  assert.deepEqual(await readFile(source.original), input)
  assert.deepEqual(await readFile(source.preview), proxy)
  const pair = await inspectPair(a.original, a.preview)
  assert.equal(pair.startUtcMs, a.startUtcMs)
  assert.deepEqual(pair.original.range, { startMs: 1001, endMs: 3003 })
  const nested = await trimPair({ ...source, original: a.original, preview: a.preview })
  await identical(nested, await trimPair({ ...request, lastKeyframeMs: 2002 }))
})

test('invalid endpoints reject even when readback is disabled', async (t) => {
  const source = await fixture(t)
  for (const lastKeyframeMs of [0, -1, 1000, Infinity, NaN]) {
    await assert.rejects(
      trimPair({ ...source, lastKeyframeMs, verification: 'none' }),
      /shared keyframes/
    )
  }
  assert.deepEqual(await readdir(source.outputParent), [])
})

function cut(parent, outputParent, first, last, verification = 'standard') {
  return trimPair({
    original: parent.original,
    preview: parent.preview,
    outputParent,
    firstKeyframeMs: first * 1001,
    lastKeyframeMs: last * 1001,
    verification,
  })
}

async function identical(a, b) {
  assert.equal(a.startUtcMs, b.startUtcMs)
  for (const key of ['original', 'preview']) {
    assert.notEqual(a[key], b[key])
    assert.ok((await readFile(a[key])).equals(await readFile(b[key])), key + ' bytes differ')
    assert.doesNotMatch(a[key], /-trim-trim/)
  }
}

test('time trims match the preview and the explicit keyframe output byte for byte', async (t) => {
  const { original, preview, outputParent } = await fixture(t, 6)
  const source = { original, preview, outputParent }
  const before = [await readFile(original), await readFile(preview)]
  const pair = await inspectPair(original, preview)
  for (const [alignment, startMs, endMs, first, last] of [
    [undefined, 1500, 3400, 1, 4],
    ['expand', 1001.001, 1001.002, 1, 2],
    ['contract', 1500, 3400, 2, 3],
    ['nearest', 1500, 3400, 1, 3],
    ['exact', 0, 5005, 0, 5],
  ]) {
    const plan = planTrim(pair, startMs, endMs, alignment)
    const clip = await trimPair({ ...source, startMs, endMs, alignment })
    assert.deepEqual(clip.requested, { startMs, endMs })
    assert.equal(clip.firstKeyframeMs, plan.fromMs)
    assert.equal(clip.lastKeyframeMs, plan.toMs)
    assert.equal(clip.startUtcMs, plan.utcStartMs)
    assert.equal(clip.verification.level, 'standard')
    assert.equal(clip.verification.status, 'passed')
    const explicit = await cut(source, outputParent, first, last)
    assert.deepEqual(explicit.requested, { startMs: first * 1001, endMs: last * 1001 })
    await identical(clip, explicit)
    assert.equal((await verifyTrim({ source, output: clip })).status, 'passed')
  }
  assert.deepEqual([await readFile(original), await readFile(preview)], before)
})

test('time ranges refer to the current trim and preserve the recording clock', async (t) => {
  const source = await fixture(t, 12)
  const { outputParent } = source
  const { original, preview } = await cut(source, outputParent, 2, 10)
  const child = await trimPair({
    original, preview, outputParent, startMs: 1010, endMs: 4100, verification: 'quick',
  })
  assert.equal(child.verification.level, 'quick')
  assert.equal(child.firstKeyframeMs, 1001)
  assert.equal(child.lastKeyframeMs, 5005)
  assert.deepEqual((await inspect(child.original)).range, { startMs: 3003, endMs: 7007 })
  await identical(child, await cut(source, outputParent, 3, 7))
})

test('ambiguous, incomplete and unrepresentable ranges never stage files', async (t) => {
  const { original, preview, outputParent } = await fixture(t, 4)
  const source = { original, preview, outputParent, verification: 'none' }
  const times = { startMs: 0, endMs: 1001 }
  const keys = { firstKeyframeMs: 0, lastKeyframeMs: 1001 }
  for (const range of [
    {}, { startMs: 0 }, { endMs: 1001 }, { firstKeyframeMs: 0 }, { lastKeyframeMs: 1001 },
    { ...times, ...keys }, { ...times, firstKeyframeMs: 0 }, { ...keys, endMs: 1001 },
    { startMs: 0, lastKeyframeMs: 1001 }, { ...keys, alignment: 'expand' },
  ]) {
    await assert.rejects(trimPair({ ...source, ...range }), /either startMs/)
  }
  for (const alignment of ['unknown', false, null]) {
    await assert.rejects(trimPair({ ...source, ...times, alignment }), /Invalid alignment/)
  }
  for (const [startMs, endMs, alignment] of [
    [-1, 1001], [0, 0], [100, 50], [0, 5000], [NaN, 1001], [0, Infinity], ['0', 1001],
    [0, 3003.001], [0, 4004], [1, 900, 'contract'], [1, 100, 'nearest'], [0, 999, 'exact'],
  ]) {
    await assert.rejects(
      trimPair({ ...source, startMs, endMs, alignment }),
      /outside video|shared keyframe/
    )
  }
  assert.deepEqual(await readdir(outputParent), [])
})

test('nested cuts equal direct cuts even across fractional AAC boundaries', async (t) => {
  const src = await fixture(t, 14)
  const { outputParent } = src
  const parent = await cut(src, outputParent, 1, 12)
  const snapshots = await Promise.all([readFile(parent.original), readFile(parent.preview)])
  // The second interval starts 47 AAC packets into the parent, not 46.
  const child = await cut(parent, outputParent, 1, 9)
  const direct = await cut(src, outputParent, 2, 10)
  await identical(child, direct)
  assert.equal(child.audioPackets, 377)
  assert.equal(child.firstKeyframeMs, 1001)
  assert.equal(child.lastKeyframeMs, 9009)
  assert.equal(child.startUtcMs, Date.UTC(2000, 0, 1) + 2002)
  const pair = await inspectPair(child.original, child.preview)
  for (const file of [pair.original, pair.preview]) {
    assert.deepEqual(file.range, { startMs: 2002, endMs: 10010 })
    assert.deepEqual(
      file.records.map((r) => r.id),
      [1, 128, 61]
    )
  }
  assert.equal((await verifyTrim({ source: parent, output: child })).status, 'passed')
  assert.equal(
    (
      await verifyTrim({
        source: src,
        output: {
          original: child.original,
          preview: child.preview,
        },
      })
    ).status,
    'passed'
  )
  await assert.rejects(
    verifyTrim({ source: parent, output: { ...child, firstKeyframeMs: 2002 } }),
    /trim range/
  )
  const third = await cut(child, outputParent, 2, 8, 'quick')
  await identical(third, await cut(src, outputParent, 4, 10))
  await identical(await cut(third, outputParent, 0, 6), third)
  await identical(await cut(await cut(src, outputParent, 0, 12), outputParent, 2, 10), direct)
  assert.deepEqual([await readFile(parent.original), await readFile(parent.preview)], snapshots)
})

test('re-trims validate the complete parent edit before creating files even with verification off', async (t) => {
  const src = await fixture(t, 9)
  const parent = await cut(src, src.outputParent, 1, 7)
  const path = parent.preview
  const { records } = await inspect(path)
  const map = records.find((r) => r.id === 128)
  const edit = records.find((r) => r.id === 61)
  const data = await readFile(path)
  const audioEdit = data.lastIndexOf('elst')
  assert.ok(audioEdit > 0)
  const before = await readdir(src.outputParent)
  for (const position of [
    data.indexOf('mvhd') + 23, // inconsistent movie duration
    map.offset - 6, // camera index terminator
    map.offset + 16, // unknown fields must be zero in InsvKit files
    map.offset + 64, // a single bit below the reader's tolerance
    edit.offset - 6, // obsolete intermediate index
    edit.offset + 8, // inconsistent original frame
    audioEdit + 19, // the AAC edit cannot introduce a delay
  ]) {
    await flip(path, position)
    await assert.rejects(
      cut(parent, src.outputParent, 1, 4, 'none'),
      /metadata|directory|edit list|trim duration/
    )
    await flip(path, position)
  }
  assert.deepEqual(await readdir(src.outputParent), before)
  await assert.rejects(cut(parent, src.outputParent, 1, 7), /shared keyframes/)
  await cut(parent, src.outputParent, 1, 4)
})

// Repack only our synthetic fixture's tables. The first four AAC packets
// share a chunk. One roll group covers all the audio, as in the X5 export.
async function groupStudioAudio(path) {
  const input = await readFile(path)
  const { records } = await inspect(path)
  input[records.find((r) => r.id === 128).offset + 16] = 1
  const word = (n) => {
    const b = Buffer.alloc(4)
    b.writeUInt32BE(n)
    return b
  }
  const moov = input.indexOf('moov')
  const sc = input.lastIndexOf('stsc')
  const co = input.lastIndexOf('stco')
  const n = input.readUInt32BE(co + 8)
  const groups = Buffer.concat([
    word(26),
    Buffer.from('sgpd'),
    word(1 << 24),
    Buffer.from('roll'),
    word(2),
    word(1),
    Buffer.from([255, 255]),
    word(28),
    Buffer.from('sbgp'),
    word(0),
    Buffer.from('roll'),
    word(1),
    word(n),
    word(1),
  ])
  for (const type of ['moov', 'trak', 'mdia', 'minf', 'stbl']) {
    const pos = input.lastIndexOf(type) - 4
    input.writeUInt32BE(input.readUInt32BE(pos) + groups.length, pos)
  }
  // Insert a free box before the media and adjust all absolute offsets.
  for (let pos = input.indexOf('stco'); pos !== -1; pos = input.indexOf('stco', pos + 4)) {
    for (let j = 0; j < input.readUInt32BE(pos + 8); j++) {
      const p = pos + 12 + 4 * j
      input.writeUInt32BE(input.readUInt32BE(p) + 8, p)
    }
  }
  const audioEnd = co + 12 + n * 4
  assert.equal(audioEnd, moov - 4 + input.readUInt32BE(moov - 4) - groups.length)
  await writeFile(
    path,
    Buffer.concat([
      input.subarray(0, 16),
      word(8),
      Buffer.from('free'),
      input.subarray(16, sc - 4),
      word(40),
      Buffer.from('stsc'),
      word(0),
      word(2),
      word(1),
      word(4),
      word(1),
      word(2),
      word(1),
      word(1),
      input.subarray(sc + 24, co - 4),
      word(16 + 4 * (n - 3)),
      Buffer.from('stco'),
      word(0),
      word(n - 3),
      input.subarray(co + 12, co + 16),
      input.subarray(co + 28, audioEnd),
      groups,
      input.subarray(audioEnd),
    ])
  )
}

test('Studio-style AAC chunks can be cut repeatedly and invalid groups are rejected', async (t) => {
  const src = await fixture(t, 10)
  const parent = await cut(src, src.outputParent, 1, 8)
  for (const path of [parent.original, parent.preview]) await groupStudioAudio(path)
  const child = await cut(parent, src.outputParent, 1, 6)
  const grandchild = await cut(child, src.outputParent, 1, 4)
  await identical(grandchild, await cut(parent, src.outputParent, 2, 5))
  const camera = await cut(src, src.outputParent, 3, 6)
  for (const key of ['original', 'preview']) {
    const packets = async (path) => {
      const b = await readFile(path)
      return b.subarray(b.indexOf('mdat') + 4, b.indexOf('moov') - 4)
    }
    assert.deepEqual(await packets(grandchild[key]), await packets(camera[key]))
  }
  const b = await readFile(parent.preview)
  for (const position of [b.lastIndexOf('sbgp') + 15, b.lastIndexOf('stsc') + 19]) {
    await flip(parent.preview, position)
    await assert.rejects(cut(parent, src.outputParent, 1, 6), /roll group|sample-to-chunk/)
    await flip(parent.preview, position)
  }
})
