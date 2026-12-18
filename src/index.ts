export { InsvKitError, type InsvKitErrorCode, type InsvKitErrorDetails } from './errors.js'
export {
  inspect,
  inspectPair,
  parseName,
  planTrim,
  readRecord,
  type Inspection,
  type Pair,
  type RecordInfo,
  type TrimAlignment,
} from './inspect.js'
export {
  discoverRecordings,
  type DiscoveredRecording,
  type RecordingIssue,
} from './recordings.js'
export { trimPair, type AutoTrimRequest, type TrimRequest } from './writer.js'
export {
  inspectRecording, trim, trimRecording, type Recording, type RecordingSegment,
  type RecordingTrimRequest, type RecordingTrimResult, type TimelineIssue,
} from './segments.js'
export type { VideoTrack } from './movie.js'
export type { ProgressCallback, ProgressEvent } from './progress.js'
export {
  verifyTrim,
  type VerificationLevel,
  type VerificationReport,
  type VerifyRequest,
} from './verify.js'
export type TrimResult = Awaited<ReturnType<typeof import('./writer.js').trimPair>>
