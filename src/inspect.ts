import { basename, dirname, resolve } from 'node:path'
import { check, directory, timeMap, withFile } from './reader.js'
import { movie } from './movie.js'
import { InsvKitError, previewFailure } from './errors.js'
import { audioPacket, frameAt, sameInstant, timeAt } from './timing.js'
export type { RecordInfo } from './reader.js'

export function parseName(path: string) {
  const m = /^(VID|LRV)_(\d{8}_\d{6})_(00|01)_(\d+)(-trim|\.cut)?\.(insv|lrv)$/i.exec(basename(path))
  check(m, 'Unsupported X5 filename', 'INVALID_FILENAME')
  const preview = m[1].toUpperCase() === 'LRV'
  check(
    preview === (m[3] === '01') && preview === (m[6].toLowerCase() === 'lrv'),
    'Invalid X5 file role',
    'INVALID_FILENAME'
  )
  return { preview, recording: m[2], segment: m[4], suffix: m[5]?.toLowerCase() ?? '' }
}

export async function inspect(path: string) {
  const name = parseName(path)
  return withFile(path, async (read, size) => {
    const { base, records } = await directory(read, size)
    const media = await movie(read, base)
    const v = media.videoTracks[0]
    check(media.videoTracks.length === (name.preview ? 1 : 2), 'Unexpected video track count')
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
  check(Number.isInteger(id) && id > 0 && id <= 255, 'Invalid record ID', 'INVALID_ARGUMENT')
  return withFile(path, async (read, size) => {
    const record = (await directory(read, size)).records.find((r) => r.id === id)
    return record ? read(record.offset, record.length) : null
  })
}

// A mapped cut keeps the complete AAC packets overlapping both endpoints.
// Their combined padding can extend the movie past the last picture by more
// than a video frame. Require an exact explanation from both audio clocks.
function matchesMappedAudio(original: Inspection, preview: Inspection, throughEnd = false) {
  if (!original.range) return false
  const v = original.videoTracks[0]
  const start = frameAt(v, original.range.startMs)
  const boundary = start + v.frames - (throughEnd ? 0 : 1)
  const packets = audioPacket(v, boundary, 'end') - audioPacket(v, start, 'start')
  return [original, preview].every((file) => {
    const track = file.videoTracks[0]
    if (file.audioPackets === null || file.audioPackets > packets) return false
    const audioMs = (file.audioPackets * 1024) / 48
    const duration = Math.max(audioMs, timeAt(track, track.frames))
    return (throughEnd || file.audioPackets === packets) && Math.abs(file.durationMs - duration) <= 0.001
  })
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
    'Original and preview names do not match',
    'PAIR_MISMATCH'
  )
  // Close both file handles before a directory scan moves on from a corrupt pair.
  const [main, proxy] = await Promise.allSettled([inspect(originalPath), inspect(previewPath)])
  if (main.status === 'rejected') throw main.reason
  if (proxy.status === 'rejected') previewFailure(proxy.reason)
  const original = main.value
  const preview = proxy.value
  const [first, ...others] = [...original.videoTracks, ...preview.videoTracks]
  const proxyTrack = preview.videoTracks[0]
  const tolerance = Math.max(first.stepMs, proxyTrack.stepMs) + 0.01
  // At the camera's EOF, the final pictures can start at different instants
  // even though both tracks finish together. Check both complete time maps.
  const sameEnd = original.range && preview.range &&
    sameInstant(first, first.frames, proxyTrack, proxyTrack.frames) &&
    Math.abs(original.range.endMs + first.stepMs - preview.range.endMs - proxyTrack.stepMs) < 0.001
  check(
    original.segmentUtcMs === preview.segmentUtcMs &&
      original.startUtcMs === preview.startUtcMs &&
      (original.range?.endMs === preview.range?.endMs || sameEnd) &&
      original.range?.startMs === preview.range?.startMs &&
      Math.abs(original.durationMs - preview.durationMs) <= tolerance,
    'Original and preview timing does not match',
    'PAIR_MISMATCH'
  )
  const sets = others.map((v) => new Set(v.keysMs))
  const sharedKeysMs = first.keysMs.filter((t) =>
    others.every((v, i) => sets[i].has(t) && sameInstant(first, frameAt(first, t), v, frameAt(v, t)))
  )
  const durationMs = timeAt(first, first.frames)
  const aligned = Math.abs(original.durationMs - durationMs) <= first.stepMs + 0.01
  check(
    sharedKeysMs.length && (aligned || matchesMappedAudio(original, preview) ||
      (sameEnd && matchesMappedAudio(original, preview, true))),
    'No usable shared timeline',
    'PAIR_MISMATCH'
  )
  return {
    original,
    preview,
    fps: original.fps,
    sharedKeysMs,
    durationMs,
    startUtcMs: original.startUtcMs,
  }
}
export type Pair = Awaited<ReturnType<typeof inspectPair>>

export type TrimAlignment = 'expand' | 'contract' | 'nearest' | 'exact'

export function checkKeyframes(pair: Pair, from: number, to: number) {
  check(
    from < to && pair.sharedKeysMs.includes(from) && pair.sharedKeysMs.includes(to),
    'Both endpoints must be distinct shared keyframes in ascending order',
    'INVALID_RANGE'
  )
}

/** Preview the first and last included shared keyframes in input-local milliseconds. */
export function planTrim(
  pair: Pair,
  startMs: number,
  endMs: number,
  alignment: TrimAlignment = 'expand'
) {
  if (alignment === 'exact') checkKeyframes(pair, startMs, endMs)
  check(
    Number.isFinite(startMs) &&
      Number.isFinite(endMs) &&
      startMs >= 0 &&
      startMs < endMs &&
      endMs <= pair.durationMs,
    'Range outside video',
    'INVALID_RANGE'
  )
  function boundary(ms: number, edge: 'start' | 'end') {
    if (alignment === 'exact') return ms
    const before = pair.sharedKeysMs.findLast((t) => t <= ms)
    const after = pair.sharedKeysMs.find((t) => t >= ms)
    const outward = edge === 'start' ? before : after
    const inward = edge === 'start' ? after : before
    switch (alignment) {
      case 'expand':
        return outward
      case 'contract':
        return inward
      case 'nearest': {
        if (before === undefined || after === undefined) return before ?? after
        // Keyframes are indexed to the microsecond. Sum integer ticks so
        // subtracting fractional millisecond timestamps cannot break a tie.
        const midpoint = (Math.round(before * 1000) + Math.round(after * 1000)) / 2000
        if (ms === midpoint) return outward
        return ms < midpoint ? before : after
      }
      default:
        throw new InsvKitError('INVALID_ARGUMENT', 'Invalid alignment. Choose expand, contract, nearest or exact')
    }
  }
  const fromMs = boundary(startMs, 'start')
  const toMs = boundary(endMs, 'end')
  check(fromMs !== undefined, 'No shared keyframe for the requested start', 'INVALID_RANGE')
  check(toMs !== undefined, 'No shared keyframe for the requested end', 'INVALID_RANGE')
  check(fromMs < toMs, 'Trim requires two distinct shared keyframes in ascending order', 'INVALID_RANGE')
  return {
    requested: { startMs, endMs },
    fromMs,
    toMs,
    utcStartMs: pair.startUtcMs === null ? null : pair.startUtcMs + fromMs,
  }
}
