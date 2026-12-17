import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { check } from './reader.js'
import type { Inspection } from './inspect.js'

const execute = promisify(execFile)

// FFmpeg emits checksums on stdout. The Node verifier separately hashes the
// original compressed packets with SHA-256.
async function decode(
  path: string,
  ffmpeg: string,
  signal?: AbortSignal,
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
  try {
    const env = { ...process.env }
    delete env.FFREPORT
    const { stdout, stderr } = await execute(ffmpeg, args, {
      env,
      signal,
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024 * 1024,
      encoding: 'utf8',
    })
    check(!stderr.trim(), stderr.slice(0, 500))
    return stdout
  } catch (error) {
    signal?.throwIfAborted()
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error('Full verification requires FFmpeg on PATH or an explicit ffmpegPath', {
        cause: error,
      })
    throw new Error(
      'FFmpeg verification failed for ' + path + ' (' + String(error).slice(0, 600) + ')',
      { cause: error }
    )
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
  file: Inspection,
  audioPackets: number,
  ffmpeg = 'ffmpeg',
  signal?: AbortSignal
) {
  const video = file.videos.map((v) => ({
    count: 0,
    keys: new Map(v.keysMs.map((ms) => [Math.round(ms / v.stepMs), ms])),
    checks: [] as { ms: number; crc: string }[],
  }))
  let audioSamples = 0,
    videoFrames = 0,
    seeks = 0
  const text = await decode(file.path, ffmpeg, signal)
  for (const { stream, pts, duration, crc } of frames(text)) {
    if (stream === video.length) {
      check(pts === audioSamples && duration > 0, 'Discontinuous decoded audio')
      audioSamples += duration
    } else {
      const track = video[stream]
      check(track && pts === track.count && duration === 1, 'Discontinuous decoded video')
      const ms = track.keys.get(pts)
      if (ms !== undefined) track.checks.push({ ms, crc })
      track.count++
      videoFrames++
    }
  }
  check(audioSamples === audioPackets * 1024, 'Incomplete decoded audio')
  for (const [index, track] of video.entries()) {
    check(
      track.count === file.videos[index].frames &&
        track.checks.length === file.videos[index].keysMs.length,
      'Incomplete decoded video'
    )
    for (const { ms, crc } of track.checks) {
      const result = [...frames(await decode(file.path, ffmpeg, signal, { track: index, ms }))]
      check(
        result.length === 1 && result[0].stream === 0 && result[0].crc === crc,
        'Seek mismatch at ' + ms + ' ms on video track ' + index
      )
      seeks++
    }
  }
  return { videoFrames, audioSamples, seeks }
}
