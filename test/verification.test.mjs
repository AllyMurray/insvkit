import { tmpdir } from 'node:os'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { inspect, inspectPair, trimPair, verifyTrim } from './subject.mjs'

// Small, deterministic sample tables and opaque four-byte packets.
function camera(preview, periods) {
  function words(...nums) {
    const bytes = Buffer.alloc(4 * nums.length)
    nums.forEach((n, i) => bytes.writeUInt32BE(n, i * 4))
    return bytes
  }
  const ascii = (s) => Buffer.from(s, 'ascii')
  const box = (name, ...data) =>
    Buffer.concat([words(8 + data.reduce((n, b) => n + b.length, 0)), ascii(name), ...data])
  const clock = (scale, ticks) => words(0, 3029529600, 3029529600, scale, ticks)
  const ftyp = box('ftyp', ascii('isom'), words(0))
  let pos = ftyp.length + 8
  const packets = []
  function track(codec) {
    const video = codec !== 'mp4a'
    const count = video ? (preview ? 30 : 60) * periods : Math.ceil((1001 * periods * 48) / 1024)
    const keys = Array.from({ length: periods }, (_, i) => 1 + (preview ? 30 : 60) * i)
    const scale = video ? (preview ? 30000 : 60000) : 48000
    const delta = video ? 1001 : 1024
    const offsets = []
    for (let i = 0; i < count; i++) {
      offsets.push(pos)
      packets.push(words(pos))
      pos += 4
    }
    const stbl = box(
      'stbl',
      box('stsd', words(0, 1, 36), ascii(codec), Buffer.alloc(24), words(0x00400040)),
      box('stts', words(0, 1, count, delta)),
      box('stsc', words(0, 1, 1, 1, 1)),
      box('stsz', words(0, 0, count, ...Array(count).fill(4))),
      box('stco', words(0, count, ...offsets)),
      ...(video ? [box('stss', words(0, keys.length, ...keys))] : [])
    )
    const minf = box('minf', box(video ? 'vmhd' : 'smhd'), box('dinf'), stbl)
    return box(
      'trak',
      box('tkhd', Buffer.alloc(24)),
      box(
        'mdia',
        box('mdhd', clock(scale, count * delta)),
        box('hdlr', words(0, 0), ascii(video ? 'vide' : 'soun')),
        minf
      )
    )
  }
  const tracks = (preview ? ['avc1', 'mp4a'] : ['hvc1', 'hvc1', 'mp4a']).map(track)
  const record = Buffer.from([42, 17, 0, 1, 2, 0, 0, 0])
  const index = Buffer.from([1, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 10, 0, 0, 0])
  const footer = Buffer.alloc(72)
  footer.writeUInt32LE(72 + record.length + index.length, 32)
  footer.writeUInt32LE(3, 36)
  footer.write('8db42d694ccc418790edff439fe026bf', 40)
  return Buffer.concat([
    ftyp,
    box('mdat', ...packets),
    box('moov', box('mvhd', clock(1000, periods * 1001)), ...tracks),
    box('inst', record, index, footer),
  ])
}

async function fixture(t, periods = 2) {
  const root = await mkdtemp(join(tmpdir(), 'verify-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const outputParent = join(root, 'outputs')
  await mkdir(outputParent)
  const original = join(root, 'VID_20000101_000000_00_002.insv')
  const preview = join(root, 'LRV_20000101_000000_01_002.lrv')
  await writeFile(original, camera(false, periods), { mode: 0o400 })
  await writeFile(preview, camera(true, periods), { mode: 0o400 })
  return { original, preview, outputParent, firstKeyframeMs: 0, lastKeyframeMs: 1001 }
}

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
  await assert.rejects(trimPair({ ...source, original: a.original, preview: a.preview }), /unedited/)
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
