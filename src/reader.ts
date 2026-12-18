import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { InsvKitError, type InsvKitErrorCode } from './errors.js'

export function check(
  ok: unknown,
  message: string,
  code: InsvKitErrorCode = 'UNSUPPORTED_FORMAT'
): asserts ok {
  if (!ok) throw new InsvKitError(code, message)
}
export type Read = (offset: number, length: number) => Promise<Buffer>

// Use one handle throughout. Never follow a symlink at the final path component.
export async function withFile<T>(
  path: string,
  run: (read: Read, size: number) => Promise<T>,
  budgetBytes = 16 * 1024 * 1024
) {
  const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await f.stat()
    check(before.isFile() && Number.isSafeInteger(before.size), 'Expected a regular file')
    let remaining = budgetBytes
    const read: Read = async (offset, length) => {
      check(
        Number.isSafeInteger(offset) &&
          Number.isSafeInteger(length) &&
          offset >= 0 &&
          length >= 0 &&
          offset + length <= before.size,
        'Read outside file'
      )
      remaining -= length
      check(remaining >= 0, 'Metadata read budget exceeded')
      const bytes = Buffer.alloc(length)
      for (let i = 0; i < length;) {
        const { bytesRead } = await f.read(bytes, i, length - i, offset + i)
        check(bytesRead > 0, 'Truncated input')
        i += bytesRead
      }
      return bytes
    }
    const result = await run(read, before.size).catch((cause) => {
      if (cause instanceof RangeError)
        throw new InsvKitError('UNSUPPORTED_FORMAT', cause.message, {}, { cause })
      throw cause
    })
    const after = await f.stat()
    check(
      before.size === after.size && before.ctimeMs === after.ctimeMs,
      'File changed during inspection',
      'INPUT_CHANGED'
    )
    return result
  } finally {
    await f.close()
  }
}

export interface RecordInfo {
  id: number
  format: number
  offset: number
  length: number
}

export async function directory(read: Read, size: number) {
  check(size >= 78, 'Missing Insta360 footer')
  const tail = await read(size - 72, 72)
  check(
    tail.toString('latin1', 40) === '8db42d694ccc418790edff439fe026bf' &&
      tail.readUInt32LE(36) === 3,
    'Expected indexed Insta360 v3 metadata'
  )
  const base = size - tail.readUInt32LE(32)
  return { base, records: await readIndex(read, base, size - 72) }
}

// Each edit appends a new index. The camera's original index is still present.
export async function readIndex(read: Read, base: number, end: number) {
  const tag = await read(end - 6, 6)
  check(tag.readUInt16LE(0) === 0, 'Missing metadata directory')
  const bytes = tag.readUInt32LE(2)
  const start = end - 6 - bytes
  check(
    base >= 8 && bytes > 0 && bytes <= 2560 && bytes % 10 === 0 && start >= base,
    'Invalid Insta360 directory bounds'
  )
  const index = await read(start, bytes)
  const records: RecordInfo[] = []
  const ids = new Set<number>()
  for (let p = 0; p < bytes; p += 10) {
    const id = index[p],
      format = index[p + 1]
    if (!id && index.subarray(p, p + 10).every((n) => !n)) continue
    const length = index.readUInt32LE(p + 2)
    const offset = base + index.readUInt32LE(p + 6)
    check(id && !ids.has(id) && offset + length + 6 <= start, 'Invalid Insta360 record')
    const footer = await read(offset + length, 6)
    check(
      footer[0] === format && footer[1] === id && footer.readUInt32LE(2) === length,
      'Inconsistent Insta360 record footer'
    )
    ids.add(id)
    records.push({ id, format, offset, length })
  }
  check(ids.has(1), 'Missing camera information')
  records.sort((a, b) => a.offset - b.offset)
  for (let i = 1; i < records.length; i++) {
    const prev = records[i - 1]
    check(prev.offset + prev.length + 6 <= records[i].offset, 'Overlapping metadata records')
  }
  return records
}

// Only accept the single, linear Studio time map seen in the X5 sample.
// A non-linear map must never be approximated by adding its first offset.
export async function timeMap(read: Read, rec: RecordInfo, frames: number, stepMs: number) {
  check(
    rec.length === 56 + 16 * frames && rec.length <= 4 * 1024 * 1024,
    'Unsupported time map size'
  )
  const b = await read(rec.offset, rec.length)
  const count = b.readUInt32LE(12)
  const span = b.readDoubleLE(32),
    startMs = b.readDoubleLE(40),
    endMs = b.readDoubleLE(48)
  check(
    b.readUInt32LE(0) === 32 &&
      b.readUInt32LE(4) === 1 &&
      count === frames &&
      b.readUInt32LE(8) === 16 * count &&
      startMs >= 0 &&
      endMs > startMs &&
      Number.isFinite(endMs) &&
      Math.abs(endMs - startMs - span) < 0.01,
    'Invalid Studio time map'
  )
  for (let i = 0; i < count; i++) {
    const local = b.readDoubleLE(56 + i * 16),
      source = b.readDoubleLE(64 + i * 16)
    check(
      Math.abs(local - i * stepMs) < 0.01 && Math.abs(source - local - startMs) < 0.01,
      'Unsupported non-linear time map'
    )
  }
  check(Math.abs(span - (count - 1) * stepMs) < 0.01, 'Time map duration mismatch')
  return { startMs, endMs }
}
