import { constants } from 'node:fs'
import { mkdtemp, open, realpath, rename, statfs, type FileHandle } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { inspectPair, planTrim, type TrimAlignment } from './inspect.js'
import { findPreview } from './recordings.js'
import { InsvKitError, previewFailure, writeFailure } from './errors.js'
import { check } from './reader.js'
import { planPair, stamps, type FilePlan } from './plan.js'
import { createProgress, type Counter, type ProgressCallback } from './progress.js'
import { verifyOutput, verificationLevel, type VerificationLevel } from './verify.js'

interface TrimOptions {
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

type Cut = TrimOptions & (TimeRange | KeyframeRange)
export type TrimRequest = Cut & { original: string; preview: string }
export type AutoTrimRequest = Cut & { input: string; original?: never; preview?: never }

// Check JavaScript callers too, before inspecting or writing files.
function trimRange({ startMs, endMs, alignment, firstKeyframeMs, lastKeyframeMs }: Cut) {
  const message =
    'Supply either startMs and endMs or firstKeyframeMs and lastKeyframeMs. Only times accept alignment'
  if (firstKeyframeMs !== undefined || lastKeyframeMs !== undefined) {
    check(
      firstKeyframeMs !== undefined &&
        lastKeyframeMs !== undefined &&
        startMs === undefined &&
        endMs === undefined &&
        alignment === undefined,
      message,
      'INVALID_ARGUMENT'
    )
    return { startMs: firstKeyframeMs, endMs: lastKeyframeMs, alignment: 'exact' as const }
  }
  check(startMs !== undefined && endMs !== undefined, message, 'INVALID_ARGUMENT')
  return { startMs, endMs, alignment }
}

async function writeAll(out: FileHandle, data: Buffer) {
  let p = 0
  while (p < data.length) {
    const { bytesWritten } = await out.write(data, p, data.length - p).catch(writeFailure)
    check(bytesWritten, 'Short write', 'WRITE_FAILED')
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
    const out = await open(path, 'wx', 0o600).catch(writeFailure)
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
          check(bytesRead, 'Unexpected end of input', 'INPUT_CHANGED')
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
      await out.sync().catch(writeFailure)
      check((await out.stat()).size === plan.size, 'Output byte count mismatch', 'WRITE_FAILED')
      await written?.(role, plan.suffix.length)
    } finally {
      await out.close().catch(writeFailure)
    }
  } finally {
    await source.close()
  }
  return path
}

/** Create a new local pair in a new private directory. Never replaces or removes inputs. */
export async function trimPair(request: TrimRequest) {
  return writeTrim(request, resolve(request.original), resolve(request.preview))
}

/** Find the sibling preview for an INSV and use the same writer as trimPair. */
export async function trim(request: AutoTrimRequest) {
  check(
    request.original === undefined && request.preview === undefined,
    'Use trimPair to specify original and preview paths',
    'INVALID_ARGUMENT'
  )
  return writeTrim(request, resolve(request.input))
}

export async function writeTrim(request: Cut, src: string, previewPathOverride?: string, throughEnd = false) {
  const { signal, ffmpegPath, outputParent } = request
  const mode = verificationLevel(request.verification)
  signal?.throwIfAborted()
  const { startMs, endMs, alignment } = trimRange(request)
  const progress = createProgress(request.onProgress, signal)
  await progress?.step('inspecting')
  const lrv = previewPathOverride ?? (await findPreview(src))
  signal?.throwIfAborted()
  const [parent, sourcePath, previewPath] = await Promise.all(
    [realpath(outputParent), realpath(src), realpath(lrv).catch(previewFailure)]
  )
  check(
    parent !== dirname(sourcePath) && parent !== dirname(previewPath),
    'Use a separate local output folder',
    'UNSAFE_OUTPUT'
  )
  const before = await stamps(src, lrv)
  const pair = await inspectPair(src, lrv)
  await progress?.step('planning')
  const { fromMs: from, toMs: to, requested } = throughEnd
    ? { fromMs: startMs, toMs: endMs, requested: { startMs, endMs } }
    : planTrim(pair, startMs, endMs, alignment)
  const { main, proxy, startUtcMs } = await planPair(pair, from, to, throughEnd)
  const space = await statfs(parent)
  const availableBytes = space.bavail * space.bsize
  const requiredBytes = main.size + proxy.size + 8 * 1024 * 1024
  if (!Number.isFinite(availableBytes) || availableBytes < requiredBytes)
    throw new InsvKitError('INSUFFICIENT_SPACE', 'Insufficient free space', { availableBytes, requiredBytes })
  check((await stamps(src, lrv)) === before, 'Changed input', 'INPUT_CHANGED')
  signal?.throwIfAborted()
  // Retain incomplete jobs under a hidden prefix, never publish a partial pair.
  const dir = await mkdtemp(join(parent, '.writing-')).catch(writeFailure)
  const written = progress?.counter('writing', main.size + proxy.size)
  const original = await emitFile(main, dir, 'original', signal, written)
  const preview = await emitFile(proxy, dir, 'preview', signal, written)
  const staged = await stamps(original, preview)
  const verification = await verifyOutput({
    source: { original: src, preview: lrv },
    output: { original, preview, firstKeyframeMs: from, lastKeyframeMs: throughEnd ? undefined : to, throughEnd },
    mode,
    signal,
    ffmpegPath,
  }, progress)
  await progress?.step('finalizing')
  check((await stamps(src, lrv)) === before, 'Source changed during export', 'INPUT_CHANGED')
  signal?.throwIfAborted()
  const result = await mkdtemp(join(parent, 'x5-')).catch(writeFailure)
  const published = join(result, 'clip')
  check((await stamps(original, preview)) === staged, 'Staged files changed before publication', 'VERIFICATION_FAILED')
  signal?.throwIfAborted()
  await rename(dir, published).catch(writeFailure)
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
    previewAudioPackets: proxy.audioPackets,
    totalBytes: main.size + proxy.size,
  }
}
