import type { IncomingMessage, ServerResponse, Agent } from 'node:http'
import type { SdkClientLike } from './sdk-adapter'

export const BRIDGE_PROTOCOL: number
export const BRIDGE_HANDLE_NAME: string
export const DEFAULT_BRIDGE_HANDLE_DIR: string
export const BRIDGE_METHODS: readonly string[]

export function isLoopbackAddress(address: unknown): boolean

export interface BridgeHandlerOptions {
  token: string
  getClient: () => Promise<SdkClientLike | null> | SdkClientLike | null
  log?: (message: string) => void
}
export function createBridgeRequestHandler(
  options: BridgeHandlerOptions
): (req: IncomingMessage, res: ServerResponse) => Promise<void>

export interface SdkBridgeServer {
  port: number
  token: string
  handlePath: string
  close(): Promise<void>
}
export function startSdkBridge(options: {
  handleDir?: string
  getClient: () => Promise<SdkClientLike | null> | SdkClientLike | null
  log?: (message: string) => void
}): Promise<SdkBridgeServer>

export interface BridgeHandle {
  port: number
  token: string
  pid?: number
  mtimeMs: number
}
export function readBridgeHandle(handleDir?: string): Promise<BridgeHandle | null>

export interface SdkBridgeClient extends SdkClientLike {
  bridge: true
  status(): Promise<{ protocol: number; loggedIn: boolean }>
  listAgentFiles(options: { botId: string; pageToken?: string }): Promise<Record<string, unknown>>
  listAgentSkills(botId: string): Promise<{ skills: unknown[] }>
  close(): void
}
export function createSdkBridgeClient(handle: BridgeHandle, options?: { agent?: Agent }): SdkBridgeClient
