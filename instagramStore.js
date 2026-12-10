/**
 * Persist Instagram connection + webhook dedupe for the Meta lab.
 * Access tokens are encrypted at rest (AES-256-GCM). Never log plaintext tokens.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const OFFICIAL_WEBHOOK_FIELDS = [
  'messages',
  'messaging_seen',
  'messaging_postbacks',
  'messaging_referral',
  'messaging_optins',
  'message_reactions',
  'message_edit',
  'messaging_handover',
  'messaging_policy_enforcement',
  'comments',
  'live_comments',
  'mentions',
  'story_insights',
]

/**
 * @param {string} dataDir
 */
export function createInstagramStore(dataDir) {
  const connectionFile = path.join(dataDir, 'instagram-connection.json')
  const eventsFile = path.join(dataDir, 'instagram-webhook-events.json')
  const keyFile = path.join(dataDir, 'instagram-token.key')

  function ensureDir() {
    fs.mkdirSync(dataDir, { recursive: true })
  }

  function loadOrCreateKey() {
    ensureDir()
    const fromEnv = process.env.PLAYGROUND_TOKEN_KEY || process.env.INSTAGRAM_TOKEN_ENCRYPTION_KEY
    if (fromEnv && /^[0-9a-fA-F]{64}$/.test(fromEnv.trim())) {
      return Buffer.from(fromEnv.trim(), 'hex')
    }
    try {
      if (fs.existsSync(keyFile)) {
        const hex = fs.readFileSync(keyFile, 'utf8').trim()
        if (/^[0-9a-fA-F]{64}$/.test(hex)) return Buffer.from(hex, 'hex')
      }
    } catch {
      /* ignore */
    }
    const key = crypto.randomBytes(32)
    fs.writeFileSync(keyFile, key.toString('hex'), { mode: 0o600 })
    return key
  }

  const key = loadOrCreateKey()

  function encrypt(plain) {
    if (!plain) return null
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
    const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return {
      v: 1,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: enc.toString('base64'),
    }
  }

  function decrypt(blob) {
    if (!blob || typeof blob !== 'object') return ''
    try {
      const iv = Buffer.from(blob.iv, 'base64')
      const tag = Buffer.from(blob.tag, 'base64')
      const data = Buffer.from(blob.data, 'base64')
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
    } catch {
      return ''
    }
  }

  /** @type {{
   *  accessTokenEncrypted: object | null,
   *  igUserId: string,
   *  pageId: string,
   *  username: string | null,
   *  name: string | null,
   *  accountType: string | null,
   *  profilePictureUrl: string | null,
   *  connectedAt: string | null,
   *  tokenExpiresAt: string | null,
   *  tokenType: 'short' | 'long' | null,
   *  verifyToken: string,
   *  oauthRedirectUri: string,
   *  apiVersion: string,
   *  testRecipientIgsid: string,
   *  selectedWebhookFields: string[],
   *  webhookSubscribed: boolean | null,
   *  webhookSubscribedAt: string | null,
   *  webhookSubscribeError: string | null,
   *  webhookSubscribedFields: string[],
   *  webhookVerifiedAt: string | null,
   *  seenMessageIds: string[],
   * }} */
  let connection = {
    accessTokenEncrypted: null,
    igUserId: '',
    pageId: '',
    username: null,
    name: null,
    accountType: null,
    profilePictureUrl: null,
    connectedAt: null,
    tokenExpiresAt: null,
    tokenType: null,
    verifyToken:
      process.env.INSTAGRAM_VERIFY_TOKEN ||
      process.env.WHATSAPP_VERIFY_TOKEN ||
      `ig_verify_${crypto.randomBytes(8).toString('hex')}`,
    oauthRedirectUri: '',
    apiVersion: process.env.INSTAGRAM_API_VERSION || process.env.WHATSAPP_API_VERSION || 'v21.0',
    testRecipientIgsid: process.env.INSTAGRAM_TEST_RECIPIENT_IGSID || '',
    selectedWebhookFields: ['messages', 'messaging_seen'],
    webhookSubscribed: null,
    webhookSubscribedAt: null,
    webhookSubscribeError: null,
    webhookSubscribedFields: [],
    webhookVerifiedAt: null,
    seenMessageIds: [],
  }

  /** @type {Array<Record<string, unknown>>} */
  let webhookEvents = []

  function loadConnection() {
    try {
      if (!fs.existsSync(connectionFile)) return
      const raw = JSON.parse(fs.readFileSync(connectionFile, 'utf8'))
      connection = {
        ...connection,
        ...raw,
        selectedWebhookFields: Array.isArray(raw.selectedWebhookFields)
          ? raw.selectedWebhookFields.filter((f) => OFFICIAL_WEBHOOK_FIELDS.includes(f))
          : connection.selectedWebhookFields,
        seenMessageIds: Array.isArray(raw.seenMessageIds)
          ? raw.seenMessageIds.slice(0, 2000)
          : [],
      }
    } catch (err) {
      console.warn(
        '[instagram-store] connection load failed',
        err instanceof Error ? err.message : err,
      )
    }
  }

  function loadEvents() {
    try {
      if (!fs.existsSync(eventsFile)) return
      const raw = JSON.parse(fs.readFileSync(eventsFile, 'utf8'))
      webhookEvents = Array.isArray(raw) ? raw.slice(0, 300) : []
    } catch {
      webhookEvents = []
    }
  }

  function persistConnection() {
    ensureDir()
    const { seenMessageIds, ...rest } = connection
    fs.writeFileSync(
      connectionFile,
      JSON.stringify({ ...rest, seenMessageIds: seenMessageIds.slice(0, 2000) }, null, 2),
      'utf8',
    )
  }

  function persistEvents() {
    ensureDir()
    fs.writeFileSync(eventsFile, JSON.stringify(webhookEvents.slice(0, 300), null, 2), 'utf8')
  }

  loadConnection()
  loadEvents()

  // Seed from env once if disk empty
  if (!connection.accessTokenEncrypted && process.env.INSTAGRAM_ACCESS_TOKEN) {
    connection.accessTokenEncrypted = encrypt(process.env.INSTAGRAM_ACCESS_TOKEN)
    connection.igUserId = process.env.INSTAGRAM_IG_USER_ID || connection.igUserId
    connection.pageId = process.env.INSTAGRAM_PAGE_ID || connection.pageId
    connection.connectedAt = new Date().toISOString()
    persistConnection()
  }

  return {
    OFFICIAL_WEBHOOK_FIELDS,

    getConnection() {
      return { ...connection, seenMessageIds: [...connection.seenMessageIds] }
    },

    getAccessToken() {
      return decrypt(connection.accessTokenEncrypted)
    },

    /**
     * @param {Partial<typeof connection> & { accessToken?: string }} patch
     */
    updateConnection(patch = {}) {
      if (typeof patch.accessToken === 'string') {
        const next = patch.accessToken.trim()
        if (next && !next.includes('•')) {
          connection.accessTokenEncrypted = encrypt(next)
        }
      }
      const assignable = [
        'igUserId',
        'pageId',
        'username',
        'name',
        'accountType',
        'profilePictureUrl',
        'connectedAt',
        'tokenExpiresAt',
        'tokenType',
        'verifyToken',
        'oauthRedirectUri',
        'apiVersion',
        'testRecipientIgsid',
        'webhookSubscribed',
        'webhookSubscribedAt',
        'webhookSubscribeError',
        'webhookVerifiedAt',
      ]
      for (const keyName of assignable) {
        if (patch[keyName] !== undefined) {
          connection[keyName] = patch[keyName]
        }
      }
      if (Array.isArray(patch.selectedWebhookFields)) {
        connection.selectedWebhookFields = patch.selectedWebhookFields.filter((f) =>
          OFFICIAL_WEBHOOK_FIELDS.includes(f),
        )
      }
      if (Array.isArray(patch.webhookSubscribedFields)) {
        connection.webhookSubscribedFields = patch.webhookSubscribedFields
      }
      if (patch.clearAccessToken) {
        connection.accessTokenEncrypted = null
      }
      persistConnection()
      return this.getConnection()
    },

    clearConnection() {
      connection.accessTokenEncrypted = null
      connection.igUserId = ''
      connection.pageId = ''
      connection.username = null
      connection.name = null
      connection.accountType = null
      connection.profilePictureUrl = null
      connection.connectedAt = null
      connection.tokenExpiresAt = null
      connection.tokenType = null
      connection.webhookSubscribed = null
      connection.webhookSubscribedAt = null
      connection.webhookSubscribeError = null
      connection.webhookSubscribedFields = []
      persistConnection()
    },

    /**
     * @param {string} messageId
     * @returns {boolean} true if newly seen, false if duplicate
     */
    markMessageSeen(messageId) {
      if (!messageId) return true
      if (connection.seenMessageIds.includes(messageId)) return false
      connection.seenMessageIds.unshift(messageId)
      if (connection.seenMessageIds.length > 2000) {
        connection.seenMessageIds.length = 2000
      }
      persistConnection()
      return true
    },

    /**
     * @param {Record<string, unknown>} event
     */
    pushWebhookEvent(event) {
      webhookEvents.unshift({ at: new Date().toISOString(), ...event })
      if (webhookEvents.length > 300) webhookEvents.length = 300
      persistEvents()
    },

    listWebhookEvents(limit = 40) {
      return webhookEvents.slice(0, limit)
    },

    regenerateVerifyToken() {
      connection.verifyToken = `ig_verify_${crypto.randomBytes(12).toString('hex')}`
      persistConnection()
      return connection.verifyToken
    },
  }
}
