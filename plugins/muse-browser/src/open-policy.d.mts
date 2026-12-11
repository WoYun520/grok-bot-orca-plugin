export const SAFE_OPEN_EXTENSIONS: ReadonlySet<string>
export type OpenDecision = { action: 'open' } | { action: 'reveal'; reason: string } | { action: 'refuse'; reason: string }
export function decideOpenAction(
  path: string,
  stat: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink?(): boolean } | null | undefined
): OpenDecision
