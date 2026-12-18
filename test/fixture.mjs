import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// Small, deterministic sample tables and opaque four-byte packets.
function camera(preview, periods, extraRecords, rate, cameraInfo) {
  const [timescale, frameDuration, keyInterval] = rate
  const durationMs = (periods * keyInterval * frameDuration * 1000) / timescale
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
    const count = video ? keyInterval * periods : Math.ceil((durationMs * 48) / 1024)
    const keys = Array.from({ length: periods }, (_, i) => 1 + keyInterval * i)
    const scale = video ? timescale : 48000
    const delta = video ? frameDuration : 1024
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
  const records = [[1, cameraInfo ?? Buffer.from([42, 17])], ...extraRecords]
  const index = Buffer.alloc(records.length * 10 + 6)
  index.writeUInt32LE(records.length * 10, index.length - 4)
  const chunks = []
  let offset = 0
  for (const [i, [id, data]] of records.entries()) {
    const tag = Buffer.alloc(6)
    tag[1] = index[10 * i] = id
    tag.writeUInt32LE(data.length, 2)
    index.writeUInt32LE(data.length, i * 10 + 2)
    index.writeUInt32LE(offset, i * 10 + 6)
    chunks.push(data, tag)
    offset += data.length + tag.length
  }
  const record = Buffer.concat(chunks)
  const footer = Buffer.alloc(72)
  footer.writeUInt32LE(72 + record.length + index.length, 32)
  footer.writeUInt32LE(3, 36)
  footer.write('8db42d694ccc418790edff439fe026bf', 40)
  return Buffer.concat([
    ftyp,
    box('mdat', ...packets),
    box('moov', box('mvhd', clock(1000, Math.round(durationMs))), ...tracks),
    box('inst', record, index, footer),
  ])
}

export async function fixture(t, periods = 2, extraRecords = [], rates = {}) {
  const originalRate = rates.original ?? [60000, 1001, 60]
  const previewRate = rates.preview ?? [30000, 1001, 30]
  const root = await mkdtemp(join(tmpdir(), 'verify-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const outputParent = join(root, 'outputs')
  await mkdir(outputParent)
  const original = join(root, 'VID_20000101_000000_00_002.insv')
  const preview = join(root, 'LRV_20000101_000000_01_002.lrv')
  await writeFile(original, camera(false, periods, extraRecords, originalRate, rates.cameraInfo), { mode: 0o400 })
  await writeFile(preview, camera(true, periods, extraRecords, previewRate, rates.cameraInfo), { mode: 0o400 })
  const [scale, delta, interval] = originalRate
  const lastKeyframeMs = Math.round((interval * delta * 1e6) / scale) / 1000
  return { original, preview, outputParent, firstKeyframeMs: 0, lastKeyframeMs }
}
