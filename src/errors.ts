export type InsvKitErrorCode =
  | 'INVALID_ARGUMENT'
  | 'INVALID_FILENAME'
  | 'INVALID_RANGE'
  | 'MISSING_ORIGINAL'
  | 'MISSING_PREVIEW'
  | 'DUPLICATE_RECORDING'
  | 'PAIR_MISMATCH'
  | 'MISSING_SEGMENT'
  | 'TIMELINE_DISCONTINUITY'
  | 'UNSUPPORTED_FORMAT'
  | 'INPUT_CHANGED'
  | 'UNSAFE_OUTPUT'
  | 'INSUFFICIENT_SPACE'
  | 'WRITE_FAILED'
  | 'VERIFICATION_FAILED'
  | 'FFMPEG_NOT_FOUND'
  | 'IO_ERROR'

export interface InsvKitErrorDetails {
  requiredBytes?: number
  availableBytes?: number
  originals?: string[]
  previews?: string[]
}

/** Use code for control flow. Messages can change between releases. */
export class InsvKitError extends Error {
  constructor(
    readonly code: InsvKitErrorCode,
    message: string,
    readonly details: InsvKitErrorDetails = {},
    options?: ErrorOptions
  ) {
    super(message, options)
    this.name = 'InsvKitError'
  }
}

export function checkVerification(ok: unknown, message: string): asserts ok {
  if (!ok) throw new InsvKitError('VERIFICATION_FAILED', message)
}

// Translate only filesystem calls. Preserve callback failures and abort reasons.
export function writeFailure(cause: NodeJS.ErrnoException): never {
  const full = cause.code === 'ENOSPC' || cause.code === 'EDQUOT'
  throw new InsvKitError(full ? 'INSUFFICIENT_SPACE' : 'WRITE_FAILED', cause.message, {}, { cause })
}

export function previewFailure(cause: unknown): never {
  if ((cause as NodeJS.ErrnoException)?.code === 'ENOENT') {
    throw new InsvKitError('MISSING_PREVIEW', 'Missing LRV preview', {}, { cause })
  }
  throw cause
}
