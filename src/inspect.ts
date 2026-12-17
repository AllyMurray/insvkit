import { basename, dirname, resolve } from 'node:path'
import { check, directory, timeMap, withFile } from './reader.js'
import { movie } from './movie.js'
export type { RecordInfo } from './reader.js'

export function parseName(path: string) {
  const m = /^(VID|LRV)_(\d{8}_\d{6})_(00|01)_(\d+)(-trim|\.cut)?\.(insv|lrv)$/i.exec(basename(path))
  check(m, 'Unsupported X5 filename')
  const preview = m[1].toUpperCase() === 'LRV'
  check(
    preview === (m[3] === '01') && preview === (m[6].toLowerCase() === 'lrv'),
    'Invalid X5 file role'
  )
  return { preview, recording: m[2], segment: m[4], suffix: m[5]?.toLowerCase() ?? '' }
}

export async function inspect(path: string) {
  const name = parseName(path)
  return withFile(path, async (read, size) => {
    const { base, records } = await directory(read, size)
    const media = await movie(read, base)
    const v = media.videos[0]
    check(media.videos.length === (name.preview ? 1 : 2), 'Unexpected video track count')
    const map = records.find((r) => r.id === 128)
    const range = map ? await timeMap(read, map, v.frames, v.stepMs) : null
    const clockMismatch = media.containerUtcMs !== media.segmentUtcMs
    // No offset can be recovered from a track timestamp alone on a cut.
    const offsetMs =
      range?.startMs ?? (clockMismatch || name.suffix || records.some((r) => r.id === 61) ? null : 0)
    const startUtcMs = offsetMs === null ? null : media.segmentUtcMs + offsetMs
    return { path, name, size, records, ...media, clockMismatch, range, startUtcMs }
  })
}
export type Inspection = Awaited<ReturnType<typeof inspect>>

/** Read a single indexed metadata payload. Never interpret arbitrary record IDs as file offsets. */
export async function readRecord(path: string, id: number) {
  check(Number.isInteger(id) && id > 0 && id <= 255, 'Invalid record ID')
  return withFile(path, async (read, size) => {
    const record = (await directory(read, size)).records.find((r) => r.id === id)
    return record ? read(record.offset, record.length) : null
  })
}

// A mapped cut keeps the complete AAC packets overlapping both endpoints.
// Their combined padding can extend the movie past the last picture by more
// than a video frame. Require an exact explanation from both audio clocks.
function matchesMappedAudio(original: Inspection, preview: Inspection) {
  if (!original.range) return false
  const { startMs, endMs } = original.range
  const packets = Math.ceil((endMs * 48) / 1024) - Math.floor((startMs * 48) / 1024)
  const audioMs = (packets * 1024) / 48
  return [original, preview].every(
    (file) =>
      file.audioPackets === packets &&
      Math.abs(file.durationMs - Math.max(audioMs, file.videos[0].frames * file.videos[0].stepMs)) <=
        0.001
  )
}

export async function inspectPair(originalPath: string, previewPath: string) {
  const a = parseName(originalPath),
    b = parseName(previewPath)
  check(
    !a.preview &&
      b.preview &&
      dirname(resolve(originalPath)) === dirname(resolve(previewPath)) &&
      a.recording === b.recording &&
      a.segment === b.segment &&
      a.suffix === b.suffix,
    'Original and preview names do not match'
  )
  const [original, preview] = await Promise.all([inspect(originalPath), inspect(previewPath)])
  check(
    original.segmentUtcMs === preview.segmentUtcMs &&
      original.startUtcMs === preview.startUtcMs &&
      original.range?.endMs === preview.range?.endMs &&
      original.range?.startMs === preview.range?.startMs &&
      Math.abs(original.durationMs - preview.durationMs) <= preview.videos[0].stepMs + 0.01,
    'Original and preview timing does not match'
  )
  const [first, ...others] = [...original.videos, ...preview.videos]
  const sets = others.map((v) => new Set(v.keysMs))
  const sharedKeysMs = first.keysMs.filter((t) => sets.every((s) => s.has(t)))
  const durationMs = first.frames * first.stepMs
  const aligned = Math.abs(original.durationMs - durationMs) <= first.stepMs + 0.01
  check(
    sharedKeysMs.length && (aligned || matchesMappedAudio(original, preview)),
    'No usable shared timeline'
  )
  return { original, preview, sharedKeysMs, durationMs, startUtcMs: original.startUtcMs }
}
export type Pair = Awaited<ReturnType<typeof inspectPair>>

/** A conservative video-only plan in local milliseconds. The end is exclusive. No files are written. */
export function planTrim(pair: Pair, startMs: number, endMs: number) {
  check(
    Number.isFinite(startMs) &&
      Number.isFinite(endMs) &&
      startMs >= 0 &&
      startMs < endMs &&
      endMs <= pair.durationMs,
    'Range outside video'
  )
  const fromMs = pair.sharedKeysMs.findLast((t) => t <= startMs)
  check(fromMs !== undefined, 'No shared keyframe at or before start')
  const toMs = pair.sharedKeysMs.find((t) => t >= endMs) ?? pair.durationMs
  return {
    requested: { startMs, endMs },
    fromMs,
    toMs,
    utcStartMs: pair.startUtcMs === null ? null : pair.startUtcMs + fromMs,
  }
}
