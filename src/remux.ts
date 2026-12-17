import { boxes, clock, one, payload, type Box } from './movie.js'
import { check, type Read } from './reader.js'

// The camera layout supported here stores one sample per chunk. Rebuild only
// the tables we understand, and fail before writing for any other layout.
export interface Sample {
  offset: number
  length: number
  output: number
}
const movieScale = 1_000_000
function integers(...values: number[]) {
  const b = Buffer.alloc(4 * values.length)
  values.forEach((v, i) => b.writeUInt32BE(v, 4 * i))
  return b
}
function atom(type: string, ...parts: Buffer[]) {
  return Buffer.concat([
    integers(8 + parts.reduce((n, p) => n + p.length, 0)),
    Buffer.from(type),
    ...parts,
  ])
}
function entries(type: string, values: number[], sizes = false) {
  const data = Buffer.alloc(values.length * 4)
  values.forEach((v, i) => data.writeUInt32BE(v, 4 * i))
  return atom(type, sizes ? integers(0, 0, values.length) : integers(0, values.length), data)
}

async function selectTrack(read: Read, tr: Box, firstMs: number, lastMs: number) {
  const children = await boxes(read, tr)
  const tkhd = await payload(read, one(children, 'tkhd'))
  const media = await boxes(read, one(children, 'mdia'))
  const mdhd = await payload(read, one(media, 'mdhd'))
  const hdlr = await payload(read, one(media, 'hdlr'))
  const kind = hdlr.toString('latin1', 8, 12)
  check(kind === 'vide' || kind === 'soun', 'Unexpected track type')
  const video = kind === 'vide'
  check(mdhd[0] === 0 && tkhd[0] === 0, 'Expected version 0 camera clocks')
  const { ticks, scale } = await clock(read, one(media, 'mdhd'))
  const minf = await boxes(read, one(media, 'minf'))
  const mediaType = video ? 'vmhd' : 'smhd'
  const header = await payload(read, one(minf, mediaType))
  const dinf = await payload(read, one(minf, 'dinf'))
  const table = await boxes(read, one(minf, 'stbl'))
  check(
    table.every((b) =>
      ['stsd', 'stts', 'ctts', 'stsc', 'stsz', 'stco', 'co64', 'stss'].includes(b.type)
    ),
    'Unsupported sample table'
  )
  const get = (type: string) => payload(read, one(table, type))
  const stsd = await get('stsd')
  const codec = stsd.toString('latin1', 12, 16)
  check(
    stsd.readUInt32BE(4) === 1 && (video ? ['hvc1', 'avc1'].includes(codec) : codec === 'mp4a'),
    'Unsupported codec or description count'
  )
  const stsc = await get('stsc')
  check(stsc.equals(integers(0, 1, 1, 1, 1)), 'Expected one sample per chunk')
  const timing = await get('stts')
  const count = timing.readUInt32BE(8),
    delta = timing.readUInt32BE(12)
  check(
    timing.readUInt32BE(4) === 1 && count * delta === ticks && count <= 500_000,
    'Unsupported sample timing'
  )
  check(
    video || (scale === 48000 && delta === 1024 && !children.some((b) => b.type === 'edts')),
    'Unsupported audio timeline'
  )
  if (table.some((b) => b.type === 'ctts')) {
    check((await get('ctts')).equals(integers(0, 1, count, 0)), 'Unexpected composition offsets')
  }
  const start = (firstMs * scale) / (delta * 1000)
  const end = (lastMs * scale) / (delta * 1000)
  const first = video ? Math.round(start) : Math.floor(start)
  const stop = video ? Math.round(end) + 1 : Math.ceil(end)
  check(first >= 0 && stop > first && stop <= count, 'Incomplete track coverage')
  const kept = stop - first
  const sync: number[] = []
  if (video) {
    check(Math.abs(first - start) < 0.0001 && Math.abs(stop - 1 - end) < 0.0001, 'Non-frame boundary')
    const keys = await get('stss')
    for (let i = 8; i < keys.length; i += 4) {
      const sample = keys.readUInt32BE(i) - 1
      if (sample >= first && sample < stop) sync.push(sample - first + 1)
    }
    check(sync[0] === 1 && sync.at(-1) === kept, 'Expected shared sync frames')
  }
  const sizes = await get('stsz')
  const wide = table.some((b) => b.type === 'co64')
  check(wide !== table.some((b) => b.type === 'stco'), 'Ambiguous offsets')
  const offsets = await get(wide ? 'co64' : 'stco')
  check(
    sizes.readUInt32BE(4) === 0 &&
      sizes.readUInt32BE(8) === count &&
      sizes.length === 12 + count * 4 &&
      offsets.readUInt32BE(4) === count &&
      offsets.length === 8 + count * (wide ? 8 : 4),
    'Invalid camera sample tables'
  )
  const samples: Sample[] = []
  for (let i = first; i < stop; i++) {
    const offset = wide ? Number(offsets.readBigUInt64BE(8 + 8 * i)) : offsets.readUInt32BE(8 + 4 * i)
    const length = sizes.readUInt32BE(12 + 4 * i)
    check(
      Number.isSafeInteger(offset) && length && (!samples.length || offset > samples.at(-1)!.offset),
      'Invalid chunk address'
    )
    samples.push({ offset, length, output: 0 })
  }
  const duration = Math.round(((kept * delta) / scale) * movieScale)
  tkhd.writeUInt32BE(duration, 20)
  mdhd.writeUInt32BE(kept * delta, 16)
  function encode() {
    const stbl = atom(
      'stbl',
      atom('stsd', stsd),
      atom('stts', integers(0, 1, kept, delta)),
      ...(video ? [entries('stss', sync)] : []),
      atom('stsc', stsc),
      entries(
        'stsz',
        samples.map((s) => s.length),
        true
      ),
      entries(
        'stco',
        samples.map((s) => s.output)
      )
    )
    const info = atom('minf', atom(mediaType, header), atom('dinf', dinf), stbl)
    const edits = atom('edts', atom('elst', integers(0, 1, duration, 0, 65536)))
    return atom(
      'trak',
      atom('tkhd', tkhd),
      edits,
      atom('mdia', atom('mdhd', mdhd), atom('hdlr', hdlr), info)
    )
  }
  return { video, codec, samples, duration, encode }
}

export async function remux(
  read: Read,
  size: number,
  preview: boolean,
  firstMs: number,
  lastMs: number
) {
  const top = await boxes(read, { type: 'root', start: 0, end: size })
  const media = one(top, 'mdat')
  const trailer = one(top, 'inst')
  const movie = await boxes(read, one(top, 'moov'))
  const mvhd = await payload(read, one(movie, 'mvhd'))
  check(mvhd[0] === 0 && trailer.end === size, 'Expected an original camera file')
  const tracks = []
  for (const box of movie.filter((b) => b.type === 'trak'))
    tracks.push(await selectTrack(read, box, firstMs, lastMs))
  check(
    tracks.map((t) => t.codec).join() === (preview ? 'avc1,mp4a' : 'hvc1,hvc1,mp4a'),
    'Expected X5 camera track order'
  )
  const chunks = tracks.flatMap((t) => t.samples).sort((a, b) => a.offset - b.offset)
  const ftyp = atom('ftyp', await payload(read, one(top, 'ftyp')))
  const runs: { offset: number; length: number }[] = []
  let position = ftyp.length + 8
  for (const s of chunks) {
    const prior = runs.at(-1)
    check(
      s.offset >= media.start &&
        s.offset + s.length <= media.end &&
        (!prior || s.offset >= prior.offset + prior.length),
      'Out-of-bounds or overlapping samples'
    )
    if (prior && s.offset === prior.offset + prior.length) prior.length += s.length
    else runs.push({ offset: s.offset, length: s.length })
    s.output = position
    position += s.length
  }
  check(position < 2 ** 32, 'Media offsets must fit in 32 bits')
  const prefix = Buffer.concat([ftyp, integers(position - ftyp.length), Buffer.from('mdat')])
  mvhd.writeUInt32BE(movieScale, 12)
  mvhd.writeUInt32BE(Math.max(...tracks.map((t) => t.duration)), 16)
  const moov = atom('moov', atom('mvhd', mvhd), ...tracks.map((t) => t.encode()))
  return {
    prefix,
    runs,
    samples: chunks,
    moov,
    base: trailer.start,
    frames: tracks[0].samples.length,
    audioPackets: tracks.at(-1)!.samples.length,
    movieSize: position + moov.length,
  }
}
