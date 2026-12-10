export interface WeixinCredentials {
  botToken: string
  accountId: string
  baseUrl: string
  userId?: string
  cdnBaseUrl?: string
}

export interface WeixinAttachment {
  id: string
  kind: 'image' | 'video' | 'file'
  name: string
  encryptQueryParam?: string
  aesKeyBase64?: string
  fullUrl?: string
  localPath?: string
  size?: number
}

export interface WeixinChatMessage {
  id: string
  direction: 'in' | 'out'
  peerId: string
  text: string
  attachments: WeixinAttachment[]
  createdAt: number
  contextToken?: string
  autoDispatchedTo?: string
}

export interface WeixinPeer {
  peerId: string
  label: string
  lastText: string
  lastAt: number
  unread: number
  contextToken?: string
}

export interface WeixinAutoRouteConfig {
  enabled: boolean
  targetBot: string
}

export interface WeixinBootstrapResult {
  connected: boolean
  accountId: string | null
  userId: string | null
  peers: WeixinPeer[]
  activePeerId: string | null
  messages: WeixinChatMessage[]
  notifyOnMessage: boolean
  autoRoute: WeixinAutoRouteConfig
  orcaBots: { name: string; purpose: string }[]
  workspaces: { id: string; name: string; path: string }[]
  error?: string
}
