import { check, readIndex, type Read, type RecordInfo } from './reader.js'
import { timeAt, type VideoClock } from './timing.js'

// The end of the source interval is the timestamp of the last included frame.
// Studio stores a rounded clip time and an original time for each video frame.
export function buildMap(first: number, frames: number, video: VideoClock) {
  const { timescale, frameDuration } = video
  check(
    Number.isInteger(first) &&
      first >= 0 &&
      first + frames <= 500_000 &&
      Number.isInteger(frames) &&
      frames > 1 &&
      frames <= 200000 &&
      Number.isInteger(timescale) && timescale > 0 && timescale < 2 ** 32 &&
      Number.isInteger(frameDuration) && frameDuration > 0 && frameDuration < 2 ** 32 &&
      Number.isSafeInteger((first + frames) * frameDuration * 1000),
    'Unsupported time map'
  )
  const data = Buffer.alloc(56 + 16 * frames)
  // Leave the two undocumented fields at offsets 16 and 24 zero-filled.
  const fields = [32, 1, 16 * frames, frames]
  fields.forEach((n, i) => data.writeUInt32LE(n, i * 4))
  const ms = (frame: number) => timeAt(video, frame)
  data.writeDoubleLE(ms(frames - 1), 32)
  data.writeDoubleLE(ms(first), 40)
  data.writeDoubleLE(ms(first + frames - 1), 48)
  for (let i = 0; i < frames; i++) {
    data.writeDoubleLE(Math.round(ms(i) * 1e6) / 1e6, 56 + i * 16)
    data.writeDoubleLE(ms(first + i), 64 + i * 16)
  }
  return data
}

function record(id: number, data: Buffer) {
  const footer = Buffer.alloc(6)
  footer[1] = id
  footer.writeUInt32LE(data.length, 2)
  return Buffer.concat([data, footer])
}

// Append the edit records to the original indexed payload. Original camera
// metadata and its offsets stay intact, including records unknown to us.
export function trailerSuffix(
  records: RecordInfo[],
  base: number,
  copied: number,
  rawFooter: Buffer,
  first: number,
  frames: number,
  video: VideoClock
) {
  const entries = records.slice().sort((a, b) => a.id - b.id)
  check(!entries.some((r) => r.id === 61 || r.id === 128), 'Expected camera metadata without edits')
  const parts: Buffer[] = []
  let cursor = copied
  function append(id: number, data: Buffer) {
    entries.unshift({ id, format: 0, offset: base + cursor, length: data.length })
    const rec = record(id, data)
    const index = Buffer.alloc(entries.length * 10)
    for (const [i, entry] of entries.entries()) {
      const p = i * 10
      index[p] = entry.id
      index[p + 1] = entry.format
      index.writeUInt32LE(entry.length, p + 2)
      index.writeUInt32LE(entry.offset - base, p + 6)
    }
    const directory = record(0, index)
    parts.push(rec, directory)
    cursor += rec.length + directory.length
  }
  append(128, buildMap(first, frames, video))
  const edit = Buffer.alloc(28)
  edit.write('TEO1')
  edit.writeUInt16LE(1, 4)
  edit.writeUInt16LE(1, 6)
  edit.writeUInt32LE(first, 8)
  append(61, edit)
  const footer = Buffer.from(rawFooter)
  footer.writeUInt32LE(cursor + footer.length, 32)
  return Buffer.concat([...parts, footer])
}

// Validate the entire previous edit, including both appended directories. Only
// the original camera payload and its index are carried over to the next cut.
export async function cameraTrailer(
  read: Read,
  size: number,
  records: RecordInfo[],
  base: number,
  footer: Buffer,
  origin: number,
  frames: number,
  video: VideoClock,
  studio: boolean
) {
  const map = records.find((r) => r.id === 128)
  const edit = records.find((r) => r.id === 61)
  check(map && edit && map.offset >= base + 6, 'Missing trim records')
  const copied = map.offset - base
  const camera = await readIndex(read, base, map.offset)
  const expected = trailerSuffix(camera, base, copied, footer, origin, frames, video)
  check(size - map.offset === expected.length, 'Unexpected trim metadata length')
  const prior = await read(map.offset, expected.length)
  // Studio writes an opaque value in this slot. The new map always clears it.
  if (studio) prior.fill(0, 16, 24)
  check(prior.equals(expected), 'Inconsistent trim metadata')
  return { records: camera, copied }
}
