import { lstat } from 'node:fs/promises'
import { basename } from 'node:path'
import { check, withFile } from './reader.js'
import { inspectPair, type Inspection } from './inspect.js'
import { remux } from './remux.js'
import { trailerSuffix } from './trailer.js'

async function stamp(path: string) {
  const st = await lstat(path, { bigint: true })
  check(st.isFile(), 'Expected a regular input file')
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('/')
}

async function prepare(file: Inspection, firstMs: number, lastMs: number) {
  const scale = file.name.preview ? 30000 : 60000
  const first = Math.round((firstMs * scale) / 1001000)
  check(
    !file.name.suffix &&
      !file.range &&
      !file.clockMismatch &&
      file.startUtcMs !== null &&
      file.videos.every((v) => Math.abs(v.stepMs - 1001000 / scale) < 1e-8),
    'Expected an unedited X5 59.94 fps original and 29.97 fps preview'
  )
  return withFile(file.path, async (read, size) => {
    const track = await remux(read, size, file.name.preview, firstMs, lastMs)
    const copied = size - track.base - 72
    check(copied > 0 && copied < 512 * 1024 * 1024, 'Invalid trailer length')
    const suffix = trailerSuffix(
      file.records,
      track.base,
      copied,
      await read(size - 72, 72),
      first,
      track.frames,
      scale
    )
    return {
      ...track,
      copied,
      suffix,
      size: track.movieSize + copied + suffix.length,
      source: file.path,
      name: basename(file.path).replace(/\.(insv|lrv)$/i, '-trim.$1'),
    }
  })
}

export async function stamps(...paths: string[]) {
  return (await Promise.all(paths.map(stamp))).join('|')
}

export type FilePlan = Awaited<ReturnType<typeof prepare>>

export async function planPair(src: string, lrv: string, from: number, to: number) {
  const pair = await inspectPair(src, lrv)
  check(
    from < to && pair.sharedKeysMs.includes(from) && pair.sharedKeysMs.includes(to),
    'Both endpoints must be distinct shared keyframes in ascending order'
  )
  const main = await prepare(pair.original, from, to)
  const proxy = await prepare(pair.preview, from, to)
  check(
    main.audioPackets === proxy.audioPackets && main.frames === (proxy.frames - 1) * 2 + 1,
    'Mismatched sample counts'
  )
  return { main, proxy, startUtcMs: pair.original.segmentUtcMs + from }
}
