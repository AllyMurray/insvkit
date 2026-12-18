import { spawn } from 'node:child_process'
import { checkVerification as check, InsvKitError } from './errors.js'
import { frameAt } from './timing.js'
import type { Pair } from './inspect.js'
import type { Progress } from './progress.js'

// FFmpeg emits checksums on stdout. The Node verifier separately hashes the
// original compressed packets with SHA-256.
async function decode(
  path: string,
  ffmpeg: string,
  signal: AbortSignal | undefined,
  consume: (text: string) => void | Promise<void>,
  seek?: { track: number; ms: number }
) {
  signal?.throwIfAborted()
  const args = [
    '-nostdin',
    '-v',
    'error',
    '-xerror',
    '-err_detect',
    'explode',
    '-protocol_whitelist',
    'file,pipe',
    '-f',
    'mov',
    ...(seek ? ['-threads', '2', '-ss', String(seek.ms / 1000)] : []),
    '-i',
    path,
    ...(seek ? ['-map', '0:v:' + seek.track, '-frames:v', '1'] : ['-map', '0:v', '-map', '0:a']),
    '-fps_mode',
    'passthrough',
    '-c:v',
    'rawvideo',
    '-c:a',
    'pcm_s16le',
    '-f',
    'framecrc',
    'pipe:1',
  ]
  const env = { ...process.env }
  delete env.FFREPORT
  const child = spawn(ffmpeg, args, {
    env, signal, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'],
  })
  let failure: NodeJS.ErrnoException | undefined
  const closed = new Promise<number | null>((resolve) => {
    child.on('error', (error) => { failure = error })
    child.once('close', resolve)
  })
  // Keep diagnostics bounded and process complete checksum lines as they arrive.
  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => {
    if (stderr.length < 500) stderr += chunk.toString().trim().slice(0, 500 - stderr.length)
  })
  try {
    let pending = ''
    let bytes = 0
    for await (const chunk of child.stdout) {
      signal?.throwIfAborted()
      bytes += chunk.length
      check(bytes <= 64 * 1024 * 1024, 'FFmpeg checksum output exceeds 64 MiB')
      pending += chunk.toString('ascii')
      const end = pending.lastIndexOf('\n') + 1
      if (end) {
        await consume(pending.slice(0, end))
        pending = pending.slice(end)
      }
    }
    const code = await closed
    signal?.throwIfAborted()
    if (failure) throw failure
    check(code === 0 && !stderr, 'FFmpeg verification failed for ' + path + ' (' + (stderr || code) + ')')
    if (pending) await consume(pending)
  } catch (error) {
    signal?.throwIfAborted()
    // A failed spawn can also close stdout prematurely on Bun.
    if (failure?.code === 'ENOENT')
      throw new InsvKitError('FFMPEG_NOT_FOUND',
        'Full verification requires FFmpeg on PATH or an explicit ffmpegPath', {}, { cause: failure })
    throw error
  } finally {
    if (child.exitCode === null && child.signalCode === null && child.pid) child.kill('SIGKILL')
    await closed
  }
}

function* frames(text: string) {
  for (const [line] of text.matchAll(/^[^#\r\n][^\r\n]*/gm)) {
    const [stream, dts, pts, duration, size, crc] = line.split(',').map((v) => v.trim())
    check(+dts === +pts && +size > 0 && /^0x[0-9a-f]{8}$/i.test(crc), 'Invalid FFmpeg frame checksum')
    yield { stream: +stream, pts: +pts, duration: +duration, crc }
  }
}

export async function decodeAndSeek(
  pair: Pair,
  ffmpeg = 'ffmpeg',
  signal?: AbortSignal,
  progress?: Progress
) {
  const roles = ['original', 'preview'] as const
  const tracks = roles.flatMap((role) => pair[role].videoTracks)
  const decoded = progress?.counter('decoding', tracks.reduce((n, v) => n + v.frames, 0))
  const checks: { role: (typeof roles)[number]; track: number; ms: number; crc: string }[] = []
  let audioSamples = 0,
    videoFrames = 0,
    seeks = 0
  for (const role of roles) {
    const file = pair[role]
    const video = file.videoTracks.map((v) => ({
      count: 0,
      frames: v.frames,
      keys: new Map(v.keysMs.map((ms) => [frameAt(v, ms), ms])),
    }))
    let samples = 0
    await decoded?.(role, 0)
    await decode(file.path, ffmpeg, signal, async (text) => {
      const before = videoFrames
      for (const { stream, pts, duration, crc } of frames(text)) {
        if (stream === video.length) {
          check(pts === samples && duration > 0, 'Discontinuous decoded audio')
          samples += duration
          continue
        }
        const track = video[stream]
        check(track && pts === track.count && duration === 1, 'Discontinuous decoded video')
        check(track.count < track.frames, 'Unexpected extra video frame')
        const ms = track.keys.get(pts)
        if (ms !== undefined) {
          checks.push({ role, track: stream, ms, crc })
          track.keys.delete(pts)
        }
        track.count++
        videoFrames++
      }
      if (videoFrames > before) await decoded?.(role, videoFrames - before)
    })
    check(file.audioPackets !== null && samples === file.audioPackets * 1024, 'Incomplete decoded audio')
    audioSamples += samples
    for (const track of video) {
      check(track.count === track.frames && track.keys.size === 0, 'Incomplete decoded video')
    }
  }

  const sought = progress?.counter('seeking', checks.length)
  for (const [index, seek] of checks.entries()) {
    const { role, track, ms, crc } = seek
    if (checks[index - 1]?.role !== role) await sought?.(role, 0)
    let matched = 0
    const compare = (text: string) => {
      for (const frame of frames(text)) {
        check(
          frame.stream === 0 && frame.crc === crc,
          'Seek mismatch at ' + ms + ' ms on video track ' + track
        )
        matched++
      }
    }
    await decode(pair[role].path, ffmpeg, signal, compare, seek)
    check(matched === 1, 'Expected exactly one frame per seek')
    seeks++
    await sought?.(role, 1)
  }
  return { videoFrames, audioSamples, seeks }
}
