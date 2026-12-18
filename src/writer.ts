import { constants } from 'node:fs'
import { mkdtemp, open, realpath, rename, statfs, type FileHandle } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { inspectPair, planTrim, type TrimAlignment } from './inspect.js'
import { check } from './reader.js'
import { planPair, stamps, type FilePlan } from './plan.js'
import { createProgress, type Counter, type ProgressCallback } from './progress.js'
import { verifyOutput, verificationLevel, type VerificationLevel } from './verify.js'

interface TrimOptions {
  original: string
  preview: string
  outputParent: string
  /** Defaults to standard. The full check also needs FFmpeg. */
  verification?: VerificationLevel
  ffmpegPath?: string
  signal?: AbortSignal
  /** Receive phase changes and throttled progress across both files. */
  onProgress?: ProgressCallback
}

interface TimeRange {
  /** Requested start in milliseconds from the start of this input. */
  startMs: number
  /** Requested end in milliseconds from the start of this input. */
  endMs: number
  /** Defaults to expand, which covers both requested times or rejects. */
  alignment?: TrimAlignment
  firstKeyframeMs?: never
  lastKeyframeMs?: never
}

interface KeyframeRange {
  /** Input-local time of the first included sync frame in milliseconds. */
  firstKeyframeMs: number
  /** Input-local time of the last included sync frame in milliseconds. */
  lastKeyframeMs: number
  startMs?: never
  endMs?: never
  alignment?: never
}

export type TrimRequest = TrimOptions & (TimeRange | KeyframeRange)

// Check JavaScript callers too, before inspecting or writing files.
function trimRange({ startMs, endMs, alignment, firstKeyframeMs, lastKeyframeMs }: TrimRequest) {
  const message =
    'Supply either startMs and endMs or firstKeyframeMs and lastKeyframeMs. Only times accept alignment'
  if (firstKeyframeMs !== undefined || lastKeyframeMs !== undefined) {
    check(
      firstKeyframeMs !== undefined &&
        lastKeyframeMs !== undefined &&
        startMs === undefined &&
        endMs === undefined &&
        alignment === undefined,
      message
    )
    return { startMs: firstKeyframeMs, endMs: lastKeyframeMs, alignment: 'exact' as const }
  }
  check(startMs !== undefined && endMs !== undefined, message)
  return { startMs, endMs, alignment }
}

async function writeAll(out: FileHandle, data: Buffer) {
  let p = 0
  while (p < data.length) {
    const { bytesWritten } = await out.write(data, p, data.length - p)
    check(bytesWritten, 'Short write')
    p += bytesWritten
  }
}

async function emitFile(
  plan: FilePlan,
  dir: string,
  role: 'original' | 'preview',
  signal?: AbortSignal,
  written?: Counter
) {
  signal?.throwIfAborted()
  await written?.(role, 0)
  const path = join(dir, plan.name)
  const source = await open(plan.source, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const out = await open(path, 'wx', 0o600)
    try {
      const buf = Buffer.allocUnsafe(2 * 1024 * 1024)
      async function write(data: Buffer) {
        await writeAll(out, data)
        if (written) await written(role, data.length)
      }
      async function copy(offset: number, length: number) {
        while (length > 0) {
          signal?.throwIfAborted()
          const { bytesRead } = await source.read(buf, 0, Math.min(length, buf.length), offset)
          check(bytesRead, 'Unexpected end of input')
          await write(buf.subarray(0, bytesRead))
          length -= bytesRead
          offset += bytesRead
        }
      }
      await write(plan.prefix)
      for (const run of plan.runs) await copy(run.offset, run.length)
      await write(plan.moov)
      await copy(plan.base, plan.copied)
      await writeAll(out, plan.suffix)
      await out.sync()
      check((await out.stat()).size === plan.size, 'Output byte count mismatch')
      await written?.(role, plan.suffix.length)
    } finally {
      await out.close()
    }
  } finally {
    await source.close()
  }
  return path
}

/** Create a new local pair in a new private directory. Never replaces or removes inputs. */
export async function trimPair(request: TrimRequest) {
  const { signal, ffmpegPath, outputParent } = request
  const src = resolve(request.original),
    lrv = resolve(request.preview)
  const mode = verificationLevel(request.verification)
  signal?.throwIfAborted()
  const { startMs, endMs, alignment } = trimRange(request)
  const progress = createProgress(request.onProgress, signal)
  await progress?.step('inspecting')
  const [parent, sourcePath, previewPath] = await Promise.all(
    [outputParent, src, lrv].map((p) => realpath(p))
  )
  check(
    parent !== dirname(sourcePath) && parent !== dirname(previewPath),
    'Use a separate local output folder'
  )
  const before = await stamps(src, lrv)
  const pair = await inspectPair(src, lrv)
  await progress?.step('planning')
  const { fromMs: from, toMs: to, requested } = planTrim(pair, startMs, endMs, alignment)
  const { main, proxy, startUtcMs } = await planPair(pair, from, to)
  const space = await statfs(parent)
  check(
    space.bavail * space.bsize >= main.size + proxy.size + 8 * 1024 * 1024,
    'Insufficient free space'
  )
  check((await stamps(src, lrv)) === before, 'Changed input')
  signal?.throwIfAborted()
  // Retain incomplete jobs under a hidden prefix, never publish a partial pair.
  const dir = await mkdtemp(join(parent, '.writing-'))
  const written = progress?.counter('writing', main.size + proxy.size)
  const original = await emitFile(main, dir, 'original', signal, written)
  const preview = await emitFile(proxy, dir, 'preview', signal, written)
  const staged = await stamps(original, preview)
  const verification = await verifyOutput({
    source: { original: src, preview: lrv },
    output: { original, preview, firstKeyframeMs: from, lastKeyframeMs: to },
    mode,
    signal,
    ffmpegPath,
  }, progress)
  await progress?.step('finalizing')
  check((await stamps(src, lrv)) === before, 'Source changed during export')
  signal?.throwIfAborted()
  const result = await mkdtemp(join(parent, 'x5-'))
  const published = join(result, 'clip')
  check((await stamps(original, preview)) === staged, 'Staged files changed before publication')
  signal?.throwIfAborted()
  await rename(dir, published)
  return {
    directory: published,
    original: join(published, main.name),
    preview: join(published, proxy.name),
    requested,
    firstKeyframeMs: from,
    lastKeyframeMs: to,
    startUtcMs,
    verification,
    lensFrames: main.frames,
    previewFrames: proxy.frames,
    audioPackets: main.audioPackets,
    totalBytes: main.size + proxy.size,
  }
}
