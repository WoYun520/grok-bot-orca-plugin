import type { SdkClientLike } from './sdk-adapter'

export const TOOLS: readonly { name: string; description: string; inputSchema: Record<string, unknown> }[]
export function isCliAvailable(): boolean
export function defaultCliRunner(args: string[], timeoutMs?: number): Promise<{ ok: boolean; data?: any; code?: string; unavailable?: boolean }>
export function defaultSdkLoader(options?: { handleDir?: string; recheckMs?: number }): Promise<SdkClientLike | null>
export function sdkUnavailableReason(): string
export function createMcpHandler(
  runner?: (args: string[], timeoutMs?: number) => Promise<{ ok: boolean; data?: any; code?: string }>,
  timing?: { pollMs: number; fastWindowMs?: number; maxPollMs?: number },
  sdkLoader?: () => Promise<SdkClientLike | null>,
  options?: { rosterTtlMs?: number; statusTtlMs?: number; cliAvailable?: () => boolean }
): (msg: unknown) => Promise<any>
export function startStdioServer(): void
