import { lstat } from 'node:fs/promises'
import { basename } from 'node:path'
import { check, withFile } from './reader.js'
import type { Inspection, Pair } from './inspect.js'
import { remux } from './remux.js'
import { cameraTrailer, trailerSuffix } from './trailer.js'

async function stamp(path: string) {
  const st = await lstat(path, { bigint: true })
  check(st.isFile(), 'Expected a regular input file')
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('/')
}

async function prepare(file: Inspection, firstMs: number, lastMs: number) {
  const scale = file.name.preview ? 30000 : 60000
  const frame = (ms: number) => Math.round((ms * scale) / 1001000)
  const mapped = file.range !== null
  const origin = frame(file.range?.startMs ?? 0)
  const frames = file.videos[0].frames
  check(
    (mapped ? file.name.suffix === '-trim' : !file.name.suffix) &&
      !file.clockMismatch &&
      file.startUtcMs !== null &&
      file.videos.every((v) => Math.abs(v.stepMs - 1001000 / scale) < 1e-8),
    'Expected an X5 59.94 fps original and 29.97 fps preview or a supported trim'
  )
  const first = frame(firstMs)
  const last = frame(lastMs)
  const startMs = ((origin + first) * 1001000) / scale
  const endMs = ((origin + last) * 1001000) / scale
  return withFile(file.path, async (read, size) => {
    const footer = await read(size - 72, 72)
    const base = size - footer.readUInt32LE(32)
    check(base >= 8 && size - base < 512 * 1024 * 1024, 'Invalid trailer length')
    const track = await remux(read, size, base, file.name.preview, {
      mapped,
      origin,
      frames,
      scale,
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
          scale,
          track.studio
        )
      : { copied: size - base - 72, records: file.records }
    check(copied > 0, 'Empty camera metadata')
    const suffix = trailerSuffix(records, base, copied, footer, origin + first, track.frames, scale)
    return {
      ...track,
      base,
      copied,
      suffix,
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

export async function planPair(pair: Pair, from: number, to: number) {
  check(
    from < to && pair.sharedKeysMs.includes(from) && pair.sharedKeysMs.includes(to),
    'Both endpoints must be distinct shared keyframes in ascending order'
  )
  const main = await prepare(pair.original, from, to)
  const proxy = await prepare(pair.preview, from, to)
  check(
    main.audioPackets === proxy.audioPackets &&
      main.frames === (proxy.frames - 1) * 2 + 1 &&
      main.startMs === proxy.startMs &&
      main.endMs === proxy.endMs &&
      main.studio === proxy.studio,
    'Mismatched sample counts or trim timelines'
  )
  return { main, proxy, startUtcMs: pair.original.segmentUtcMs + main.startMs }
}
