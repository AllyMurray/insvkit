// Bun runs the TypeScript source directly. Node tests the public compiled entry.
const bun = Boolean(process.versions.bun)
export const { inspect, inspectPair, parseName, planTrim, readRecord, trimPair, verifyTrim } =
  await import(bun ? '../src/index.ts' : 'insvkit')
export const { timeMap } = await import(bun ? '../src/reader.ts' : '../dist/reader.js')
export const { createProgress } = await import(bun ? '../src/progress.ts' : '../dist/progress.js')
export const { buildMap, trailerSuffix } = await import(bun ? '../src/trailer.ts' : '../dist/trailer.js')
