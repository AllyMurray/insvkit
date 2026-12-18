import { check, type Read } from './reader.js'
import { frameAt, keyTime, sameInstant, timeAt } from './timing.js'

export interface Box {
  type: string
  start: number
  end: number
}
export async function boxes(read: Read, parent: Box) {
  const out: Box[] = []
  for (let p = parent.start; p < parent.end;) {
    check(parent.end - p >= 8 && out.length < 512, 'Invalid MP4 box table')
    const h = await read(p, 8)
    const type = h.toString('latin1', 4)
    let length = h.readUInt32BE(),
      start = p + 8
    if (length === 1) {
      check(start + 8 <= parent.end, 'Missing extended length')
      length = Number((await read(start, 8)).readBigUInt64BE())
      start += 8
    }
    const end = length ? p + length : parent.end
    check(Number.isSafeInteger(end) && end >= start && end <= parent.end, 'Invalid MP4 box size')
    out.push({ type, start, end })
    p = end
  }
  return out
}
export function one(list: Box[], name: string) {
  const hits = list.filter((b) => b.type === name)
  check(hits.length === 1, 'Missing or duplicate ' + name)
  return hits[0]
}
export function payload(read: Read, b: Box, length = b.end - b.start) {
  check(b.start + length <= b.end, 'Truncated ' + b.type)
  return read(b.start, length)
}
export async function clock(read: Read, box: Box) {
  const data = await payload(read, box, Math.min(32, box.end - box.start))
  check(data.length >= 20 && (data[0] === 0 || data.length === 32), 'Truncated clock')
  check(data[0] <= 1, 'Unsupported clock version')
  const long = data[0] === 1
  const created = long ? Number(data.readBigUInt64BE(4)) : data.readUInt32BE(4)
  const scale = data.readUInt32BE(long ? 20 : 12)
  const ticks = long ? Number(data.readBigUInt64BE(24)) : data.readUInt32BE(16)
  const utcMs = (created - 2082844800) * 1000
  check(
    created > 0 &&
      Number.isFinite(new Date(utcMs).valueOf()) &&
      scale &&
      ticks &&
      Number.isSafeInteger(ticks),
    'Invalid media clock'
  )
  return { utcMs, scale, ticks }
}

async function aacPacketCount(read: Read, media: Box[]) {
  const { scale, ticks } = await clock(read, one(media, 'mdhd'))
  const info = await boxes(read, one(media, 'minf'))
  const table = await boxes(read, one(info, 'stbl'))
  const desc = await payload(read, one(table, 'stsd'), 16)
  const timing = await payload(read, one(table, 'stts'), 16)
  const count = timing.readUInt32BE(8)
  const supported =
    scale === 48000 &&
    desc.readUInt32BE(4) === 1 &&
    desc.toString('latin1', 12, 16) === 'mp4a' &&
    timing.readUInt32BE(4) === 1 &&
    timing.readUInt32BE(12) === 1024 &&
    count * 1024 === ticks
  return supported ? count : null
}

async function video(read: Read, t: Box[], media: Box[]) {
  if (t.some((b) => b.type === 'edts')) {
    const edit = await boxes(read, one(t, 'edts'))
    const list = await payload(read, one(edit, 'elst'), 20)
    check(
      list[0] === 0 &&
        list.readUInt32BE(4) === 1 &&
        list.readInt32BE(12) === 0 &&
        list.readUInt32BE(16) === 65536,
      'Unsupported edit list'
    )
  }
  const { utcMs, scale, ticks } = await clock(read, one(media, 'mdhd'))
  const info = await boxes(read, one(media, 'minf'))
  const samples = await boxes(read, one(info, 'stbl'))
  const codec = await payload(read, one(samples, 'stsd'), 44)
  const timing = await payload(read, one(samples, 'stts'), 16)
  const frames = timing.readUInt32BE(8),
    delta = timing.readUInt32BE(12)
  check(
    codec.readUInt32BE(4) === 1 && timing.readUInt32BE(4) === 1 && frames * delta === ticks,
    'Expected one constant-rate video track description'
  )
  if (samples.some((b) => b.type === 'ctts')) {
    const offsets = await payload(read, one(samples, 'ctts'), 16)
    check(
      offsets.readUInt32BE(4) === 1 &&
        offsets.readUInt32BE(8) === frames &&
        offsets.readUInt32BE(12) === 0,
      'Unsupported frame reordering'
    )
  }
  const sync = await payload(read, one(samples, 'stss'))
  const count = sync.readUInt32BE(4)
  check(count > 0 && count <= 100000 && sync.length === 8 + 4 * count, 'Invalid sync samples')
  const keysMs: number[] = []
  const rate = { timescale: scale, frameDuration: delta }
  let previous = 0
  for (let i = 0; i < count; i++) {
    const frame = sync.readUInt32BE(8 + i * 4)
    check(frame > previous && frame <= frames, 'Invalid keyframe index')
    const ms = keyTime(rate, frame - 1)
    check(frameAt(rate, ms) === frame - 1, 'Ambiguous keyframe timestamp')
    keysMs.push(ms)
    previous = frame
  }
  return {
    utcMs,
    frames,
    ...rate,
    fps: scale / delta,
    stepMs: timeAt(rate, 1),
    keysMs,
    codec: codec.toString('latin1', 12, 16),
    width: codec.readUInt16BE(40),
    height: codec.readUInt16BE(42),
  }
}

export type VideoTrack = Awaited<ReturnType<typeof video>>

export async function movie(read: Read, base: number) {
  // Camera files wrap the trailing data in an inst box. Studio can append it directly.
  const wrapped = (await read(base - 4, 4)).toString('latin1') === 'inst'
  const top = await boxes(read, { type: 'root', start: 0, end: wrapped ? base - 8 : base })
  one(top, 'ftyp')
  one(top, 'mdat')
  const moov = await boxes(read, one(top, 'moov'))
  const { utcMs, ticks, scale } = await clock(read, one(moov, 'mvhd'))
  const videoTracks: VideoTrack[] = []
  const audio: (number | null)[] = []
  for (const track of moov.filter((b) => b.type === 'trak')) {
    const children = await boxes(read, track)
    const media = await boxes(read, one(children, 'mdia'))
    const kind = (await payload(read, one(media, 'hdlr'), 12)).toString('latin1', 8, 12)
    if (kind === 'vide') videoTracks.push(await video(read, children, media))
    if (kind === 'soun') audio.push(await aacPacketCount(read, media))
  }
  const first = videoTracks[0]
  check(
    first && videoTracks.every(
      (v) => v.utcMs === first.utcMs && v.frames === first.frames && sameInstant(v, 1, first, 1)
    ),
    'Inconsistent lens clocks'
  )
  return {
    containerUtcMs: utcMs,
    segmentUtcMs: first.utcMs,
    fps: first.fps,
    durationMs: (ticks / scale) * 1000,
    videoTracks,
    audioPackets: audio.length === 1 ? audio[0] : null,
  }
}
