import { boxes, clock, one, payload, type Box } from './movie.js'
import { check, type Read } from './reader.js'
import { audioPacket, sameInstant, type VideoClock } from './timing.js'

// Output is always one sample per chunk, even for a Studio preview.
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

interface Cut {
  throughEnd: boolean
  mapped: boolean
  origin: number
  frames: number
  video: VideoClock
  first: number
  last: number
}

const singleSample = integers(0, 1, 1, 1, 1)

// Studio can group AAC packets in a single chunk. Validate the entire mapping
// before converting selected packets to individual output chunks.
function selectSamples(
  sizes: Buffer,
  offsets: Buffer,
  wide: boolean,
  stsc: Buffer,
  count: number,
  first: number,
  stop: number
) {
  const chunks = offsets.readUInt32BE(4)
  const entries = stsc.readUInt32BE(4)
  check(
    sizes.readUInt32BE(4) === 0 &&
      sizes.readUInt32BE(8) === count &&
      sizes.length === 12 + count * 4 &&
      chunks > 0 &&
      chunks <= count &&
      offsets.length === 8 + chunks * (wide ? 8 : 4) &&
      entries > 0 &&
      entries <= chunks &&
      stsc.length === 8 + entries * 12 &&
      stsc.readUInt32BE(0) === 0 &&
      stsc.readUInt32BE(8) === 1,
    'Invalid sample tables'
  )
  const samples: Sample[] = []
  let index = 0
  let priorEnd = 0
  for (let e = 0; e < entries; e++) {
    const p = 8 + e * 12
    const start = stsc.readUInt32BE(p) - 1
    const end = e + 1 === entries ? chunks : stsc.readUInt32BE(p + 12) - 1
    const perChunk = stsc.readUInt32BE(p + 4)
    check(
      start < end &&
        end <= chunks &&
        perChunk > 0 &&
        stsc.readUInt32BE(p + 8) === 1 &&
        index + (end - start) * perChunk <= count,
      'Invalid sample-to-chunk table'
    )
    for (let i = start; i < end; i++) {
      let offset = wide
        ? Number(offsets.readBigUInt64BE(8 + 8 * i))
        : offsets.readUInt32BE(8 + 4 * i)
      check(offset >= priorEnd, 'Overlapping track chunks')
      for (let k = 0; k < perChunk; k++, index++) {
        const length = sizes.readUInt32BE(12 + index * 4)
        check(length > 0 && Number.isSafeInteger(offset + length), 'Invalid chunk address')
        if (index >= first && index < stop) samples.push({ offset, length, output: 0 })
        offset += length
      }
      priorEnd = offset
    }
  }
  check(index === count && samples.length === stop - first, 'Incomplete sample table')
  return samples
}

async function selectTrack(read: Read, tr: Box, cut: Cut, studio: boolean) {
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
    table.every(
      (b) =>
        ['stsd', 'stts', 'ctts', 'stsc', 'stsz', 'stco', 'co64', 'stss'].includes(b.type) ||
        (cut.mapped && !video && ['sgpd', 'sbgp'].includes(b.type))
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
  check(stsc.equals(singleSample) || (studio && !video), 'Expected one sample per chunk')
  const timing = await get('stts')
  const count = timing.readUInt32BE(8),
    delta = timing.readUInt32BE(12)
  check(
    timing.readUInt32BE(4) === 1 && count * delta === ticks && count <= 500_000,
    'Unsupported sample timing'
  )
  const firstPacket = audioPacket(cut.video, cut.origin, 'start')
  const inputDuration = tkhd.readUInt32BE(20)
  if (video) {
    const rate = { timescale: scale, frameDuration: delta }
    check(sameInstant(rate, 1, cut.video, 1) && count === cut.frames, 'Unexpected video clock')
  } else {
    check(scale === 48000 && delta === 1024, 'Unsupported audio timeline')
    if (cut.mapped) {
      const stop = audioPacket(cut.video, cut.origin + cut.frames - 1, 'end')
      check(count === stop - firstPacket, 'Inconsistent trim audio boundaries')
    } else {
      check(!children.some((b) => b.type === 'edts'), 'Unsupported audio timeline')
    }
  }
  if (cut.mapped) {
    const list = await boxes(read, one(children, 'edts'))
    const edit = await payload(read, one(list, 'elst'))
    const exact = (ticks * movieScale) / scale
    check(
      list.length === 1 &&
        edit.equals(integers(0, 1, inputDuration, 0, 65536)) &&
        (inputDuration === Math.round(exact) || (studio && inputDuration === Math.ceil(exact))),
      'Unsupported trim edit list'
    )
  }
  if (table.some((b) => b.type === 'ctts')) {
    check((await get('ctts')).equals(integers(0, 1, count, 0)), 'Unexpected composition offsets')
  }
  const first = video
    ? cut.first
    : audioPacket(cut.video, cut.origin + cut.first, 'start') - firstPacket
  // The two camera files may contain different numbers of final AAC packets.
  // A segment boundary retains every remaining sample on its own track.
  const stop = cut.throughEnd ? count : video
    ? cut.last + 1
    : audioPacket(cut.video, cut.origin + cut.last, 'end') - firstPacket
  check(first >= 0 && stop > first && stop <= count, 'Incomplete track coverage')
  const kept = stop - first
  const sync: number[] = []
  if (video) {
    const keys = await get('stss')
    if (cut.mapped) {
      check(
        keys.readUInt32BE(8) === 1 && keys.readUInt32BE(keys.length - 4) === count,
        'Expected keyframes at both trim boundaries'
      )
    }
    for (let i = 8; i < keys.length; i += 4) {
      const sample = keys.readUInt32BE(i) - 1
      if (sample >= first && sample < stop) sync.push(sample - first + 1)
    }
    check(sync[0] === 1 && (cut.throughEnd || sync.at(-1) === kept), 'Expected shared sync frames')
  }
  const sizes = await get('stsz')
  const wide = table.some((b) => b.type === 'co64')
  check(wide !== table.some((b) => b.type === 'stco'), 'Ambiguous offsets')
  const offsets = await get(wide ? 'co64' : 'stco')
  const samples = selectSamples(sizes, offsets, wide, stsc, count, first, stop)
  const groups: Buffer[] = []
  if (table.some((b) => b.type === 'sgpd' || b.type === 'sbgp')) {
    // Only support a single AAC roll group covering every sample.
    const description = await get('sgpd')
    const roll = (n: number) => Buffer.concat([integers(0), Buffer.from('roll'), integers(1, n, 1)])
    check(
      description.equals(Buffer.from('01000000726f6c6c0000000200000001ffff', 'hex')) &&
        (await get('sbgp')).equals(roll(count)),
      'Unsupported AAC roll group'
    )
    groups.push(atom('sgpd', description), atom('sbgp', roll(kept)))
  }
  const duration = Math.round(((kept * delta) / scale) * movieScale)
  check(duration > 0 && duration < 2 ** 32, 'Track duration must fit in 32 bits')
  tkhd.writeUInt32BE(duration, 20)
  mdhd.writeUInt32BE(kept * delta, 16)
  function encode() {
    const stbl = atom(
      'stbl',
      atom('stsd', stsd),
      atom('stts', integers(0, 1, kept, delta)),
      ...(video ? [entries('stss', sync)] : []),
      atom('stsc', singleSample),
      entries(
        'stsz',
        samples.map((s) => s.length),
        true
      ),
      entries(
        'stco',
        samples.map((s) => s.output)
      ),
      ...groups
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
  return { video, codec, samples, duration, inputDuration, encode }
}

export async function remux(read: Read, size: number, base: number, preview: boolean, cut: Cut) {
  const top = await boxes(read, { type: 'root', start: 0, end: cut.mapped ? base : size })
  const media = one(top, 'mdat')
  const movie = await boxes(read, one(top, 'moov'))
  const mvhd = await payload(read, one(movie, 'mvhd'))
  check(mvhd[0] === 0, 'Unsupported movie clock')
  const layout = top.map((b) => b.type).join()
  const studio = cut.mapped && layout === 'ftyp,free,mdat,moov'
  if (cut.mapped) {
    check(
      (studio || layout === 'ftyp,mdat,moov') && mvhd.readUInt32BE(12) === movieScale,
      'Unsupported trim container'
    )
  } else {
    const trailer = one(top, 'inst')
    check(trailer.start === base && trailer.end === size, 'Expected an original camera file')
  }
  const tracks = []
  for (const box of movie.filter((b) => b.type === 'trak'))
    tracks.push(await selectTrack(read, box, cut, studio))
  check(
    tracks.map((t) => t.codec).join() === (preview ? 'avc1,mp4a' : 'hvc1,hvc1,mp4a'),
    'Expected X5 camera track order'
  )
  if (cut.mapped) {
    check(
      mvhd.readUInt32BE(16) === Math.max(...tracks.map((t) => t.inputDuration)),
      'Inconsistent trim duration'
    )
  }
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
    studio,
    frames: tracks[0].samples.length,
    audioPackets: tracks.at(-1)!.samples.length,
    movieSize: position + moov.length,
  }
}
