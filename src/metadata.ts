import { inspect, readRecord } from './inspect.js'
import { stamps } from './plan.js'
import { check } from './reader.js'
import { timeAt } from './timing.js'

// A bounded reader for the subset of ExtraInfo used here. Skip unknown fields
// without recursively expanding them or exposing device or location identifiers.
function fields(data: Buffer, wanted: number[]) {
  const values = new Map<number, number | Buffer>()
  let pos = 0
  function take(size: number) {
    check(Number.isSafeInteger(size) && size >= 0 && size <= data.length - pos, 'Truncated camera metadata')
    const start = pos
    pos += size
    return data.subarray(start, pos)
  }
  function integer() {
    let n = 0
    for (let i = 0; i < 10; i++) {
      check(pos < data.length, 'Truncated camera metadata integer')
      const byte = data[pos++]
      check(i < 9 || byte <= 1, 'Invalid camera metadata integer')
      n += (byte & 127) * 2 ** (7 * i)
      if (byte < 128) return n
    }
    return NaN
  }
  while (pos < data.length) {
    const key = integer()
    check(key >= 8 && key <= 0xffffffff, 'Invalid camera metadata field')
    const tag = key >>> 3
    const wire = key & 7
    check(wire === 0 || wire === 1 || wire === 2 || wire === 5, 'Unsupported camera metadata wire type')
    const value = wire === 0 ? integer() : wire === 2 ? take(integer())
      : wire === 1 ? take(8).readDoubleLE() : take(4).readFloatLE()
    if (!wanted.includes(tag)) continue
    check(!values.has(tag), 'Duplicate camera metadata field')
    values.set(tag, value)
  }
  function number(tag: number) {
    const value = values.get(tag)
    if (value === undefined) return null
    check(typeof value === 'number' && Number.isFinite(value), 'Invalid camera metadata number')
    return value
  }
  function uint(tag: number) {
    const n = number(tag)
    check(n === null || (Number.isSafeInteger(n) && n >= 0), 'Invalid camera metadata count')
    return n
  }
  function bytes(tag: number) {
    const value = values.get(tag)
    if (value === undefined) return null
    check(Buffer.isBuffer(value), 'Invalid camera metadata payload')
    return value
  }
  function text(tag: number) {
    const buf = bytes(tag)
    if (!buf) return null
    check(buf.length <= 256, 'Oversized camera metadata string')
    return buf.toString('utf8')
  }
  return { number, uint, bytes, text }
}

export async function cameraInfo(path: string) {
  const before = await stamps(path)
  const file = await inspect(path)
  const record = file.records.find(r => r.id === 1)
  check(record && record.length > 0 && record.length <= 1024 * 1024, 'Invalid camera metadata size')
  const data = await readRecord(path, 1)
  check(data, 'Missing camera metadata')
  const camera = fields(data, [2, 3, 20, 22, 24, 25, 28, 29, 62, 65, 98])
  const ranges = fields(camera.bytes(65) ?? Buffer.alloc(0), [1, 2])
  const anchors = fields(camera.bytes(98) ?? Buffer.alloc(0), [1, 3])
  const deviceStartUs = camera.uint(24) ?? anchors.uint(1)
  const firstUtc = anchors.uint(3)
  const firstFrameUtcMs = firstUtc && (!anchors.uint(1) || anchors.uint(1) === deviceStartUs)
    && Math.abs(firstUtc - file.segmentUtcMs) <= 1000
    ? firstUtc : null
  const track = file.videoTracks[0]
  const has = (id: number) => file.records.some(r => r.id === id && r.length > 0)
  const offsetMs = file.startUtcMs === null ? null : file.range?.startMs ?? 0
  const metadata = {
    cameraModel: camera.text(2),
    firmwareVersion: camera.text(3),
    colorProfile: camera.text(22),
    rollingShutterMs: camera.number(25),
    nominalFps: camera.uint(20),
    fps: file.fps,
    width: track.width,
    height: track.height,
    durationMs: timeAt(track, track.frames),
    startUtcMs: file.startUtcMs,
    hasGyro: has(3),
    hasExposure: has(4),
    hasGps: has(7),
  }
  async function unchanged() {
    check(await stamps(path) === before, 'Input changed while reading metadata', 'INPUT_CHANGED')
  }
  await unchanged()
  return {
    metadata, offsetMs, deviceStartUs, firstFrameUtcMs, unchanged,
    raw: camera.uint(62),
    gyroOffsetMs: camera.uint(29) === 1 ? camera.number(28) : 0,
    accelerationRange: ranges.uint(1),
    gyroRange: ranges.uint(2),
  }
}

/** Camera settings and stream availability. Excludes serial numbers and coordinates. */
export async function readMetadata(path: string) {
  return (await cameraInfo(path)).metadata
}
export type CameraMetadata = Awaited<ReturnType<typeof readMetadata>>
