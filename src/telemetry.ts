import { setImmediate } from 'node:timers/promises'
import { cameraInfo } from './metadata.js'
import { check, directory, withFile } from './reader.js'

export type TelemetryStream = 'imu' | 'exposure' | 'gps'
export interface TelemetryOptions {
  /** Defaults to IMU and exposure. Location always requires an explicit request. */
  streams?: readonly TelemetryStream[]
  startMs?: number
  endMs?: number
  signal?: AbortSignal
}

type Vector = { x: number; y: number; z: number }
export interface ImuSample {
  timeMs: number
  accelerationG: Vector
  angularVelocityRadPerSec: Vector
}
export interface ExposureSample {
  timeMs: number
  shutterSeconds: number
}
export interface GpsSample {
  timeMs: number
  utcMs: number
  valid: boolean
  latitude: number | null
  longitude: number | null
  speedMps: number | null
  headingDegrees: number | null
  altitudeM: number | null
}
export interface Telemetry {
  imu: ImuSample[] | null
  exposure: ExposureSample[] | null
  gps: GpsSample[] | null
}

function timestamp(b: Buffer, p: number) {
  const t = Number(b.readBigUInt64LE(p))
  check(Number.isSafeInteger(t), 'Invalid telemetry timestamp')
  return t
}

function finite(n: number) {
  check(Number.isFinite(n), 'Invalid telemetry value')
  return n
}

function gpsSample(b: Buffer, p: number, utcMs: number, timeMs: number): GpsSample {
  const status = b.toString('latin1', p + 10, p + 11)
  if (status === 'V') return {
    timeMs, utcMs, valid: false, latitude: null, longitude: null,
    speedMps: null, headingDegrees: null, altitudeM: null,
  }
  const ns = b.toString('latin1', p + 19, p + 20)
  const ew = b.toString('latin1', p + 28, p + 29)
  const lat = b.readDoubleLE(p + 11)
  const lon = b.readDoubleLE(p + 20)
  check(status === 'A' && (ns === 'N' || ns === 'S') && (ew === 'E' || ew === 'W' || ew === 'O')
    && lat >= 0 && lat <= 90 && lon >= 0 && lon <= 180, 'Invalid GPS fix')
  return {
    timeMs, utcMs, valid: true, latitude: ns === 'S' ? -lat : lat,
    longitude: ew === 'E' ? lon : -lon, speedMps: finite(b.readDoubleLE(p + 29)),
    headingDegrees: finite(b.readDoubleLE(p + 37)), altitudeM: finite(b.readDoubleLE(p + 45)),
  }
}

/** Return only samples within the requested half-open interval of this input.
 * Missing records and unanchored streams are unknown. Never use external telemetry. */
export async function readTelemetry(path: string, options: TelemetryOptions = {}): Promise<Telemetry> {
  const { streams = ['imu', 'exposure'], startMs = 0, signal } = options
  signal?.throwIfAborted()
  check(Array.isArray(streams) && streams.every(k => ['imu', 'exposure', 'gps'].includes(k)),
    'Unknown telemetry stream', 'INVALID_ARGUMENT')
  const info = await cameraInfo(path)
  const { offsetMs, firstFrameUtcMs, deviceStartUs, metadata } = info
  // MP4 and frame clocks can report the same endpoint one ULP apart.
  const requestedEnd = options.endMs ?? metadata.durationMs
  const endMs = requestedEnd > metadata.durationMs &&
    requestedEnd - metadata.durationMs <= Number.EPSILON * metadata.durationMs
    ? metadata.durationMs : requestedEnd
  check(Number.isFinite(startMs) && Number.isFinite(endMs) &&
    startMs >= 0 && startMs < endMs && endMs <= metadata.durationMs,
    'Telemetry range outside video', 'INVALID_RANGE')
  const result: Telemetry = { imu: null, exposure: null, gps: null }
  if (offsetMs === null) return result
  const inside = (ms: number) => ms >= startMs && ms < endMs

  // X5 IMU data can exceed 36 MB per half hour. Leave readRecord at
  // its normal limit. Cap the sample count and read complete batches.
  async function samples(id: number, width: number, visit: (b: Buffer, p: number) => void) {
    signal?.throwIfAborted()
    const maxSamples = 2_000_000
    const batchBytes = width * 16_384
    await withFile(path, async (read, size) => {
      const record = (await directory(read, size)).records.find(r => r.id === id)
      check(record && record.length > 0 && record.length % width === 0,
        'Invalid telemetry record length')
      check(record.length / width <= maxSamples, 'Telemetry sample budget exceeded')
      for (let pos = 0; pos < record.length; pos += batchBytes) {
        await setImmediate()
        signal?.throwIfAborted()
        const b = await read(record.offset + pos, Math.min(batchBytes, record.length - pos))
        signal?.throwIfAborted()
        for (let p = 0; p < b.length; p += width) visit(b, p)
      }
    }, 16 * 1024 * 1024 + width * maxSamples)
  }

  if (streams.includes('imu') && metadata.hasGyro && deviceStartUs !== null &&
      info.gyroOffsetMs !== null && (info.raw === 0 || info.raw === 1)) {
    const { raw, accelerationRange, gyroRange, gyroOffsetMs } = info
    if (!raw || (accelerationRange && gyroRange)) {
      const imu: ImuSample[] = []
      await samples(3, raw ? 20 : 56, (b, p) => {
        const timeMs = (timestamp(b, p) - deviceStartUs - gyroOffsetMs * 1000) / 1000 - offsetMs
        if (!inside(timeMs)) return
        const axis = (i: number) => {
          if (!raw) return finite(b.readDoubleLE(p + 8 + i * 8))
          const count = b.readUInt16LE(p + 8 + i * 2) - 32768
          const scale = i < 3 ? accelerationRange! : gyroRange! * Math.PI / 180
          return count * scale / 32768
        }
        imu.push({
          timeMs,
          accelerationG: { x: axis(0), y: axis(1), z: axis(2) },
          angularVelocityRadPerSec: { x: axis(3), y: axis(4), z: axis(5) },
        })
      })
      result.imu = imu
    }
  }
  if (streams.includes('exposure') && metadata.hasExposure && deviceStartUs !== null) {
    const exposure: ExposureSample[] = []
    await samples(4, 16, (b, p) => {
      const timeMs = (timestamp(b, p) - deviceStartUs) / 1000 - offsetMs
      if (inside(timeMs)) {
        const shutterSeconds = finite(b.readDoubleLE(p + 8))
        check(shutterSeconds >= 0, 'Invalid exposure time')
        exposure.push({ timeMs, shutterSeconds })
      }
    })
    result.exposure = exposure
  }
  if (streams.includes('gps') && metadata.hasGps && firstFrameUtcMs !== null) {
    const gps: GpsSample[] = []
    await samples(7, 53, (b, p) => {
      const millis = b.readUInt16LE(p + 8)
      const utcMs = timestamp(b, p) * 1000 + millis
      check(millis < 1000 && Number.isSafeInteger(utcMs), 'Invalid GPS timestamp')
      const timeMs = utcMs - firstFrameUtcMs - offsetMs
      if (inside(timeMs)) gps.push(gpsSample(b, p, utcMs, timeMs))
    })
    result.gps = gps
  }
  await info.unchanged()
  signal?.throwIfAborted()
  return result
}
