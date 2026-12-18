import { lstat } from 'node:fs/promises'
import { basename } from 'node:path'
import { check, withFile } from './reader.js'
import { checkKeyframes, type Inspection, type Pair } from './inspect.js'
import { remux } from './remux.js'
import { cameraTrailer, trailerSuffix } from './trailer.js'
import { frameAt, sameInstant, timeAt } from './timing.js'

async function stamp(path: string) {
  const st = await lstat(path, { bigint: true })
  check(st.isFile(), 'Expected a regular input file')
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('/')
}

async function prepare(file: Inspection, firstMs: number, lastMs: number, throughEnd: boolean) {
  const video = file.videoTracks[0]
  const mapped = file.range !== null
  const origin = frameAt(video, file.range?.startMs ?? 0)
  const frames = video.frames
  check(
    (mapped ? file.name.suffix === '-trim' : !file.name.suffix) &&
      !file.clockMismatch &&
      file.startUtcMs !== null &&
      origin + frames <= 500_000,
    'Expected an X5 camera file or a supported trim'
  )
  const first = frameAt(video, firstMs)
  const last = throughEnd ? frames - 1 : frameAt(video, lastMs)
  const startFrame = origin + first
  const startMs = timeAt(video, startFrame)
  const endMs = timeAt(video, origin + last)
  return withFile(file.path, async (read, size) => {
    const footer = await read(size - 72, 72)
    const base = size - footer.readUInt32LE(32)
    check(base >= 8 && size - base < 512 * 1024 * 1024, 'Invalid trailer length')
    const track = await remux(read, size, base, file.name.preview, {
      throughEnd,
      mapped,
      origin,
      frames,
      video,
      first,
      last,
    })
    const { copied, records } = mapped
      ? await cameraTrailer(
          read,
          size,
          file.records,
          base,
          footer,
          origin,
          frames,
          video,
          track.studio
        )
      : { copied: size - base - 72, records: file.records }
    check(copied > 0, 'Empty camera metadata')
    const suffix = trailerSuffix(records, base, copied, footer, startFrame, track.frames, video)
    return {
      ...track,
      base,
      copied,
      suffix,
      startFrame,
      startMs,
      endMs,
      size: track.movieSize + copied + suffix.length,
      source: file.path,
      name: basename(file.path).replace(/(?:-trim)?\.(insv|lrv)$/i, '-trim.$1'),
    }
  })
}

export async function stamps(...paths: string[]) {
  return (await Promise.all(paths.map(stamp))).join('|')
}

export type FilePlan = Awaited<ReturnType<typeof prepare>>

export async function planPair(pair: Pair, from: number, to: number, throughEnd = false) {
  if (throughEnd) {
    check(!pair.original.range && !pair.preview.range && pair.sharedKeysMs.includes(from) &&
      from < to && to === pair.durationMs, 'Expected a camera segment ending at EOF', 'INVALID_RANGE')
  } else checkKeyframes(pair, from, to)
  const main = await prepare(pair.original, from, to, throughEnd)
  const proxy = await prepare(pair.preview, from, to, throughEnd)
  const lens = pair.original.videoTracks[0]
  const preview = pair.preview.videoTracks[0]
  check(
    sameInstant(lens, main.startFrame, preview, proxy.startFrame) &&
      (throughEnd
        ? sameInstant(lens, main.frames, preview, proxy.frames)
        : main.audioPackets === proxy.audioPackets &&
          sameInstant(lens, main.frames - 1, preview, proxy.frames - 1) &&
          main.endMs === proxy.endMs) &&
      main.startMs === proxy.startMs &&
      main.studio === proxy.studio,
    'Mismatched sample counts or trim timelines',
    'PAIR_MISMATCH'
  )
  return { main, proxy, startUtcMs: pair.original.segmentUtcMs + main.startMs }
}
