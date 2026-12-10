import cors from 'cors'
import dotenv from 'dotenv'
import express from 'express'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { clearAiActivity, listAiActivity, recordAiActivity } from './aiActivityLog.js'
import { createActivityPipeline } from './aiPipeline.js'
import { prepareTextForSpeech, VOICE_REPLY_STYLE_RULES } from './speechStyle.js'
import {
  claimsBookingConfirmed,
  geminiReplyWithTools,
  groqReplyWithTools,
  isBookingIntent,
  isRateLimitError,
  looksLikeEmailAndName,
  looksLikeOtpCode,
  ollamaModelLacksTools,
  ollamaReplyWithTools,
  usedBookingApis,
  verifyOtpSucceeded,
} from './aiReplyEngine.js'
import { DEFAULT_SLOTANI_KNOWLEDGE } from './slotaniKnowledge.js'
import { getWizard, publicWizardView, runWithBookingPhone, wizardIsActive } from './guestBookingWizard.js'
import {
  BOOKING_FLOW_GUIDE,
  BOOKING_FLOW_GUIDE_COMPACT,
  bookingStatePromptBlock,
} from './bookingFlowGuide.js'
import { getSlotaniApiConfig, listSlotaniToolNames } from './slotaniPublicApi.js'
import { downloadWhatsAppMedia, uploadWhatsAppMedia } from './whatsappMedia.js'
import {
  GROQ_WHISPER_DEFAULT_MODEL,
  VOICE_FALLBACK_REPLY,
  transcribeAudioWithGroq,
} from './voiceTranscription.js'
import {
  GROQ_TTS_DEFAULT_MODEL,
  GROQ_TTS_DEFAULT_VOICE,
  GROQ_TTS_VOICES,
  convertWavToOggOpus,
  synthesizeSpeechWithGroq,
} from './groqTts.js'
import { synthesizeSpeechFallback } from './ttsFallback.js'
import { piperAvailable, synthesizeSpeechWithPiper } from './piperTts.js'
import { getChatAudioClip, storeChatAudioClip } from './chatAudioStore.js'
import { registerInstagramRoutes } from './instagram.js'
import { createPlaygroundSettingsStore } from './playgroundSettings.js'
import {
  detectPublicBaseFromRequest,
  getRequestPublicBaseUrl,
  isLocalOrigin,
  normalizeOrigin,
  pickBestPublicBase,
  publicBaseContext,
  shouldAdoptPublicBase,
} from './publicBase.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
dotenv.config({ path: path.join(__dirname, '.env') })
const DATA_DIR = path.join(__dirname, 'data')
const MEMORY_FILE = path.join(DATA_DIR, 'chat-memory.json')
const KNOWLEDGE_FILE = path.join(DATA_DIR, 'knowledge-document.txt')
const AUTO_REPLY_SETTINGS_FILE = path.join(DATA_DIR, 'auto-reply-settings.json')
const playgroundSettings = createPlaygroundSettingsStore(DATA_DIR)

const app = express()
const PORT = Number(process.env.PORT || 3001)

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** @typedef {'incoming_message' | 'outgoing_message' | 'status_sent' | 'status_delivered' | 'status_read' | 'status_failed' | 'webhook_verification' | 'raw_webhook' | 'api_error'} EventType */

/**
 * @typedef {object} StoredEvent
 * @property {string} id
 * @property {EventType} type
 * @property {string} timestamp
 * @property {string | null} sender
 * @property {string | null} recipient
 * @property {string | null} messageId
 * @property {string | null} status
 * @property {string | null} messageText
 * @property {string | null} messageType
 * @property {'incoming' | 'outgoing' | null} direction
 * @property {'processing' | 'completed' | 'failed' | null} [transcriptionStatus]
 * @property {string | null} [audioClipId]
 * @property {unknown} payload
 */

/**
 * @typedef {object} AppConfig
 * @property {string} accessToken
 * @property {string} phoneNumberId
 * @property {string} businessAccountId
 * @property {string} verifyToken
 * @property {string} apiVersion
 * @property {string} testRecipient
 * @property {string} publicBaseUrl
 */

/** @type {AppConfig} */
const config = {
  accessToken: process.env.WHATSAPP_ACCESS_TOKEN || '',
  phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || '',
  businessAccountId: process.env.WHATSAPP_BUSINESS_ACCOUNT_ID || '',
  verifyToken: process.env.WHATSAPP_VERIFY_TOKEN || 'mero_whatsapp_webhook_secret_2026',
  apiVersion: process.env.WHATSAPP_API_VERSION || 'v21.0',
  testRecipient: process.env.WHATSAPP_TEST_RECIPIENT || '',
  publicBaseUrl:
    pickBestPublicBase(
      playgroundSettings.get().publicBaseUrl,
      process.env.PUBLIC_BASE_URL,
      `http://localhost:${PORT}`,
    ) || `http://localhost:${PORT}`,
}

/**
 * Persist a known public host so webhook/OAuth URLs stay correct after restart
 * even when reverse proxies strip Origin / custom headers.
 * @param {string} origin
 */
function rememberPublicBase(origin) {
  const next = normalizeOrigin(origin)
  if (!next || isLocalOrigin(next)) return false
  let changed = false
  if (shouldAdoptPublicBase(config.publicBaseUrl, next)) {
    config.publicBaseUrl = next
    changed = true
  }
  const saved = playgroundSettings.get().publicBaseUrl || ''
  if (shouldAdoptPublicBase(saved, next)) {
    playgroundSettings.update({ publicBaseUrl: next })
    changed = true
  }
  return changed
}

/** @type {StoredEvent[]} */
const events = []
const MAX_EVENTS = 500

/** @type {Set<import('express').Response>} */
const sseClients = new Set()

let webhookVerifiedAt = null
let messagesSent = 0
let messagesReceived = 0
/** @type {string | null} */
let connectedAt = null
/** @type {Record<string, unknown> | null} */
let connectedPhone = null
/** @type {boolean | null} */
let wabaSubscribed = null
/** @type {string | null} */
let wabaSubscribedAt = null
/** @type {string | null} */
let wabaSubscribeError = null
let webhookPostsReceived = 0

/** @type {string} */
let groqApiKey = process.env.GROQ_API_KEY || ''
/** @type {string} */
let groqModel = process.env.GROQ_MODEL || 'openai/gpt-oss-20b'
/** @type {string} */
let geminiApiKey = process.env.GEMINI_API_KEY || ''
/** @type {string} */
let geminiModel = process.env.GEMINI_MODEL || 'gemini-3.8-flash'
/** @type {'groq' | 'gemini' | 'ollama'} */
let aiProvider =
  process.env.AI_PROVIDER === 'gemini'
    ? 'gemini'
    : process.env.AI_PROVIDER === 'ollama'
      ? 'ollama'
      : 'groq'
/** @type {string} */
let ollamaBaseUrl = String(process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(
  /\/$/,
  '',
)
/** @type {string} */
let ollamaModel =
  String(process.env.OLLAMA_MODEL || 'qwen3:4b').trim() || 'qwen3:4b'
/** Knowledge document used as auto-reply context */
let knowledgeDocument = ''
let autoReplyEnabled = String(process.env.AUTO_REPLY_ENABLED || 'false').toLowerCase() === 'true'
/** @type {'text' | 'voice' | 'both'} */
let responseMode = normalizeResponseMode(process.env.AUTO_REPLY_RESPONSE_MODE || 'text')
/** @type {string} */
let ttsVoice = normalizeTtsVoice(process.env.GROQ_TTS_VOICE || GROQ_TTS_DEFAULT_VOICE)
/** @type {string} */
let ttsModel = String(process.env.GROQ_TTS_MODEL || GROQ_TTS_DEFAULT_MODEL).trim() || GROQ_TTS_DEFAULT_MODEL
/**
 * Which engine to use for WhatsApp voice replies.
 * - local: Piper (gTTS only if Piper skips Devanagari / fails)
 * - groq: Groq Orpheus (gTTS fallback)
 * - auto: Piper → Orpheus → gTTS
 * @type {'auto' | 'local' | 'groq'}
 */
let ttsProvider = normalizeTtsProvider(process.env.TTS_PROVIDER || 'auto')
/** @type {string | null} */
let lastTtsError = null
/** @type {string | null} */
let lastTtsErrorAt = null

function normalizeResponseMode(value) {
  const mode = String(value || 'text').trim().toLowerCase()
  if (mode === 'voice' || mode === 'both') return mode
  return 'text'
}

function normalizeTtsVoice(value) {
  const voice = String(value || GROQ_TTS_DEFAULT_VOICE).trim().toLowerCase()
  return GROQ_TTS_VOICES.includes(voice) ? voice : GROQ_TTS_DEFAULT_VOICE
}

function normalizeTtsProvider(value) {
  const raw = String(value || 'auto').trim().toLowerCase()
  if (raw === 'local' || raw === 'piper') return 'local'
  if (raw === 'groq' || raw === 'orpheus') return 'groq'
  return 'auto'
}

function loadKnowledgeDocument() {
  try {
    if (fs.existsSync(KNOWLEDGE_FILE)) {
      const fromDisk = fs.readFileSync(KNOWLEDGE_FILE, 'utf8').trim()
      if (fromDisk) return fromDisk
    }
  } catch {
    // ignore
  }
  const fromEnv = String(process.env.KNOWLEDGE_DOCUMENT || '').trim()
  if (fromEnv) return fromEnv
  return DEFAULT_SLOTANI_KNOWLEDGE
}

function persistKnowledgeDocument(text) {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.writeFileSync(KNOWLEDGE_FILE, String(text || ''), 'utf8')
  } catch (err) {
    console.warn('[knowledge] save failed', err instanceof Error ? err.message : err)
  }
}

function loadAutoReplySettings() {
  try {
    if (!fs.existsSync(AUTO_REPLY_SETTINGS_FILE)) return null
    const raw = JSON.parse(fs.readFileSync(AUTO_REPLY_SETTINGS_FILE, 'utf8'))
    return raw && typeof raw === 'object' ? raw : null
  } catch {
    return null
  }
}

function persistAutoReplySettings() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.writeFileSync(
      AUTO_REPLY_SETTINGS_FILE,
      JSON.stringify(
        {
          aiProvider,
          autoReplyEnabled,
          groqModel,
          geminiModel,
          ollamaBaseUrl,
          ollamaModel,
          responseMode,
          ttsProvider,
          ttsVoice,
          ttsModel,
        },
        null,
        2,
      ),
      'utf8',
    )
  } catch (err) {
    console.warn('[auto-reply] settings save failed', err instanceof Error ? err.message : err)
  }
}

knowledgeDocument = loadKnowledgeDocument()
if (!fs.existsSync(KNOWLEDGE_FILE)) {
  persistKnowledgeDocument(knowledgeDocument)
}

{
  const saved = loadAutoReplySettings()
  if (saved) {
    if (saved.aiProvider === 'groq' || saved.aiProvider === 'gemini' || saved.aiProvider === 'ollama') {
      aiProvider = saved.aiProvider
    }
    if (typeof saved.ollamaBaseUrl === 'string' && saved.ollamaBaseUrl.trim()) {
      ollamaBaseUrl = saved.ollamaBaseUrl.trim().replace(/\/$/, '')
    }
    if (typeof saved.ollamaModel === 'string' && saved.ollamaModel.trim()) {
      ollamaModel = saved.ollamaModel.trim()
    }
    if (typeof saved.autoReplyEnabled === 'boolean') {
      autoReplyEnabled = saved.autoReplyEnabled
    }
    if (typeof saved.groqModel === 'string' && saved.groqModel.trim()) {
      groqModel = saved.groqModel.trim()
    }
    if (typeof saved.geminiModel === 'string' && saved.geminiModel.trim()) {
      geminiModel = saved.geminiModel.trim()
    }
    if (typeof saved.responseMode === 'string') {
      responseMode = normalizeResponseMode(saved.responseMode)
    }
    if (typeof saved.ttsProvider === 'string') {
      ttsProvider = normalizeTtsProvider(saved.ttsProvider)
    }
    if (typeof saved.ttsVoice === 'string') {
      ttsVoice = normalizeTtsVoice(saved.ttsVoice)
    }
    if (typeof saved.ttsModel === 'string' && saved.ttsModel.trim()) {
      ttsModel = saved.ttsModel.trim()
    }
  }
}
/** @type {Set<string>} */
const autoRepliedMessageIds = new Set()
const MAX_AUTO_REPLY_IDS = 1000
/** @type {Map<string, Array<{ role: 'user' | 'assistant', content: string, timestamp: string }>>} */
const chatHistories = new Map()
const MAX_HISTORY_MESSAGES = 60
let memorySaveTimer = null

function normalizePhone(value) {
  return String(value || '').replace(/\D/g, '')
}

function loadChatHistoriesFromDisk() {
  try {
    if (!fs.existsSync(MEMORY_FILE)) return
    const raw = fs.readFileSync(MEMORY_FILE, 'utf8')
    const parsed = JSON.parse(raw)
    const entries = parsed?.conversations && typeof parsed.conversations === 'object'
      ? parsed.conversations
      : parsed
    if (!entries || typeof entries !== 'object') return
    for (const [phone, messages] of Object.entries(entries)) {
      const key = normalizePhone(phone)
      if (!key || !Array.isArray(messages)) continue
      const cleaned = messages
        .filter(
          (item) =>
            item &&
            (item.role === 'user' || item.role === 'assistant') &&
            typeof item.content === 'string' &&
            item.content.trim(),
        )
        .map((item) => ({
          role: item.role,
          content: String(item.content).slice(0, 4000),
          timestamp: typeof item.timestamp === 'string' ? item.timestamp : new Date().toISOString(),
        }))
        .slice(-MAX_HISTORY_MESSAGES)
      if (cleaned.length) chatHistories.set(key, cleaned)
    }
    console.log(`[memory] loaded ${chatHistories.size} conversation(s) from disk`)
  } catch (err) {
    console.warn('[memory] failed to load', err instanceof Error ? err.message : err)
  }
}

function saveChatHistoriesToDisk() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })
    /** @type {Record<string, Array<{ role: string, content: string, timestamp: string }>>} */
    const conversations = {}
    for (const [phone, messages] of chatHistories.entries()) {
      conversations[phone] = messages
    }
    fs.writeFileSync(
      MEMORY_FILE,
      JSON.stringify(
        {
          updatedAt: new Date().toISOString(),
          conversations,
        },
        null,
        2,
      ),
      'utf8',
    )
  } catch (err) {
    console.warn('[memory] failed to save', err instanceof Error ? err.message : err)
  }
}

function scheduleMemorySave() {
  if (memorySaveTimer) clearTimeout(memorySaveTimer)
  memorySaveTimer = setTimeout(() => {
    memorySaveTimer = null
    saveChatHistoriesToDisk()
  }, 250)
}

function appendChatHistory(phone, role, content) {
  const key = normalizePhone(phone)
  const text = String(content || '').trim()
  if (!key || !text) return
  const list = chatHistories.get(key) || []
  const last = list[list.length - 1]
  // Avoid exact consecutive duplicates (webhook retries / double sends)
  if (last && last.role === role && last.content === text.slice(0, 4000)) {
    return
  }
  list.push({ role, content: text.slice(0, 4000), timestamp: nowIso() })
  while (list.length > MAX_HISTORY_MESSAGES) list.shift()
  chatHistories.set(key, list)
  scheduleMemorySave()
}

function getChatHistory(phone) {
  return [...(chatHistories.get(normalizePhone(phone)) || [])]
}

function clearChatHistory(phone) {
  const key = normalizePhone(phone)
  if (!key) return false
  const existed = chatHistories.delete(key)
  scheduleMemorySave()
  return existed
}

function providerHasKey() {
  if (aiProvider === 'gemini') return Boolean(geminiApiKey)
  if (aiProvider === 'ollama') return Boolean(ollamaModel && ollamaBaseUrl)
  return Boolean(groqApiKey)
}

function buildSystemPrompt(phone = '', { bookingOnly = false } = {}) {
  const api = getSlotaniApiConfig()
  const bookingActive = phone ? wizardIsActive(phone) : false
  const wizardView = phone ? publicWizardView(getWizard(phone)) : null
  const voiceMode = responseMode === 'voice' || responseMode === 'both'
  if (bookingOnly) {
    // Ultra-slim prompt for local Ollama booking (4B CPU cannot chew the full guide).
    return [
      'You are the Slotani WhatsApp booking assistant.',
      'Call live tools. Never invent outlets, times, or confirmation. Short spoken replies.',
      BOOKING_FLOW_GUIDE_COMPACT,
      bookingStatePromptBlock(wizardView),
      bookingActive
        ? 'Wizard ACTIVE - continue from nextHint.'
        : 'Start with search_outlets.',
    ].join('\n')
  }
  return [
    'You are the Slotani WhatsApp assistant.',
    'You MUST use this customer\'s previous chat messages as memory.',
    'Remember names, preferences, earlier questions, and decisions from this same chat.',
    'Do not mix this customer with any other phone number.',
    'Answer using the knowledge document, this customer chat history, and live Slotani API tools when needed.',
    '',
    VOICE_REPLY_STYLE_RULES,
    voiceMode
      ? 'Current delivery mode is VOICE. Your full reply will be spoken aloud. Be especially short and clear.'
      : 'Current delivery mode may be text, but still follow the spoken reply style so voice conversion stays clear.',
    '',
    BOOKING_FLOW_GUIDE,
    '',
    bookingStatePromptBlock(wizardView),
    bookingActive
      ? 'IMPORTANT: A guest booking wizard is ACTIVE. Continue from nextHint. Do not treat short replies as a new greeting. Call guest_booking_get_state if unsure.'
      : 'For short greetings only (hi/hello/bruh/hlo) with no booking intent, reply casually without tools.',
    '',
    'For browse-only questions (offers, plans, queue health), use the non-booking tools.',
    'Only use the provided tools. Never invent private owner APIs.',
    `Live API base: ${api.base}`,
    `Available tools: ${listSlotaniToolNames().join(', ')}`,
    '',
    '--- KNOWLEDGE DOCUMENT ---',
    knowledgeDocument.trim(),
    '--- END ---',
  ].join('\n')
}

loadChatHistoriesFromDisk()

app.set('trust proxy', true)
app.use(
  cors({
    origin: true,
    allowedHeaders: ['Content-Type', 'X-Lab-Public-Origin'],
  }),
)
app.use(
  express.json({
    limit: '2mb',
    verify: (req, _res, buf) => {
      // Needed for Meta X-Hub-Signature-256 verification on Instagram/WhatsApp webhooks
      req.rawBody = Buffer.from(buf)
    },
  }),
)
app.use(express.urlencoded({ extended: true }))

/** Auto-detect hosted origin (browser / tunnel) for callback + OAuth URLs. */
app.use((req, res, next) => {
  const detected = detectPublicBaseFromRequest(req)
  if (detected) rememberPublicBase(detected)
  const publicBaseUrl =
    pickBestPublicBase(
      detected,
      playgroundSettings.get().publicBaseUrl,
      config.publicBaseUrl,
    ) || config.publicBaseUrl.replace(/\/$/, '')
  req.publicBaseUrl = publicBaseUrl
  publicBaseContext.run({ publicBaseUrl }, next)
})

function nowIso() {
  return new Date().toISOString()
}

function makeId(prefix) {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
}

function maskToken(token) {
  if (!token) return null
  if (token.length <= 8) return '••••••••'
  return `${'•'.repeat(Math.min(24, token.length - 4))}${token.slice(-4)}`
}

function pushEvent(partial) {
  /** @type {StoredEvent} */
  const event = {
    id: makeId('evt'),
    type: partial.type,
    timestamp: partial.timestamp || nowIso(),
    sender: partial.sender ?? null,
    recipient: partial.recipient ?? null,
    messageId: partial.messageId ?? null,
    status: partial.status ?? null,
    messageText: partial.messageText ?? null,
    messageType: partial.messageType ?? null,
    direction: partial.direction ?? null,
    transcriptionStatus: partial.transcriptionStatus ?? null,
    audioClipId: partial.audioClipId ?? null,
    payload: partial.payload ?? null,
  }
  events.unshift(event)
  if (events.length > MAX_EVENTS) events.length = MAX_EVENTS
  broadcastSse({ kind: 'event', event })
  return event
}

/**
 * Patch an existing in-memory event and notify SSE clients.
 * @param {string} eventId
 * @param {Partial<StoredEvent>} patch
 */
function updateEvent(eventId, patch) {
  const idx = events.findIndex((e) => e.id === eventId)
  if (idx < 0) return null
  const next = {
    ...events[idx],
    ...patch,
    id: events[idx].id,
    payload:
      patch.payload && typeof patch.payload === 'object' && !Array.isArray(patch.payload)
        ? { ...(events[idx].payload && typeof events[idx].payload === 'object' ? events[idx].payload : {}), ...patch.payload }
        : patch.payload !== undefined
          ? patch.payload
          : events[idx].payload,
  }
  events[idx] = next
  broadcastSse({ kind: 'event_update', event: next })
  return next
}

function markProcessedMessageId(messageId) {
  if (!messageId) return false
  if (autoRepliedMessageIds.has(messageId)) return true
  autoRepliedMessageIds.add(messageId)
  if (autoRepliedMessageIds.size > MAX_AUTO_REPLY_IDS) {
    const first = autoRepliedMessageIds.values().next().value
    autoRepliedMessageIds.delete(first)
  }
  return false
}

function broadcastSse(data) {
  const payload = `data: ${JSON.stringify(data)}\n\n`
  for (const client of sseClients) {
    try {
      client.write(payload)
    } catch {
      sseClients.delete(client)
    }
  }
}

function resolveLabPublicBase() {
  return (
    pickBestPublicBase(
      getRequestPublicBaseUrl(''),
      playgroundSettings.get().publicBaseUrl,
      config.publicBaseUrl,
    ) || config.publicBaseUrl.replace(/\/$/, '')
  )
}

const instagramApi = registerInstagramRoutes(app, {
  pushEvent,
  broadcastSse,
  getPublicBaseUrl: () => resolveLabPublicBase(),
  getMetaApp: () => playgroundSettings.getMetaApp(),
  saveMetaApp: (patch) => playgroundSettings.applyMetaAppPatch(patch),
  dataDir: DATA_DIR,
})

app.get('/api/playground/settings', (_req, res) => {
  res.json({ ok: true, settings: playgroundSettings.safe() })
})

app.post('/api/playground/settings', (req, res) => {
  playgroundSettings.update(req.body || {})
  const savedBase = playgroundSettings.get().publicBaseUrl
  if (savedBase) rememberPublicBase(savedBase)
  // Keep Instagram login URLs in sync with saved Meta App fields
  const meta = playgroundSettings.getMetaApp()
  instagramApi.safeConfig()
  pushEvent({
    type: 'raw_webhook',
    messageText: 'Playground settings updated',
    payload: {
      source: 'playground_settings',
      metaAppId: meta.appId || null,
      hasMetaAppSecret: Boolean(meta.appSecret),
      publicBaseUrl: playgroundSettings.get().publicBaseUrl || null,
      customKeys: Object.keys(playgroundSettings.get().custom),
    },
  })
  res.json({
    ok: true,
    settings: playgroundSettings.safe(),
    config: safeConfig(),
    instagram: instagramApi.safeConfig(),
  })
})

/** Browser tells the server its real public site domain (fixes localhost behind reverse proxies). */
app.post('/api/lab/public-base', (req, res) => {
  const body = req.body || {}
  const fromBody = normalizeOrigin(typeof body.publicBaseUrl === 'string' ? body.publicBaseUrl : '')
  const fromHeader = detectPublicBaseFromRequest(req)
  const next = pickBestPublicBase(fromBody, fromHeader)
  if (!next) {
    return res.status(400).json({
      ok: false,
      error: 'Provide a valid publicBaseUrl (https://your-domain.com)',
    })
  }
  if (isLocalOrigin(next) && !body.allowLocal) {
    return res.status(400).json({
      ok: false,
      error: 'Refusing to lock URLs to localhost. Open the lab on your public HTTPS domain first.',
      publicBaseUrl: resolveLabPublicBase(),
    })
  }
  rememberPublicBase(next)
  if (!isLocalOrigin(next)) {
    playgroundSettings.update({ publicBaseUrl: next })
    config.publicBaseUrl = next
  } else if (body.allowLocal) {
    config.publicBaseUrl = next
    playgroundSettings.update({ publicBaseUrl: next })
  }
  res.json({
    ok: true,
    publicBaseUrl: resolveLabPublicBase(),
    config: safeConfig(),
    settings: playgroundSettings.safe(),
  })
})

function safeConfig() {
  const configured = Boolean(config.accessToken && config.phoneNumberId)
  const base = resolveLabPublicBase()
  const requestBase = getRequestPublicBaseUrl('')
  const savedBase = playgroundSettings.get().publicBaseUrl || ''
  const source = !isLocalOrigin(base)
    ? !isLocalOrigin(requestBase)
      ? 'hosted_origin'
      : savedBase && !isLocalOrigin(savedBase)
        ? 'playground_saved'
        : 'hosted_origin'
    : 'local_fallback'
  return {
    apiVersion: config.apiVersion,
    phoneNumberId: config.phoneNumberId || null,
    businessAccountId: config.businessAccountId || null,
    testRecipient: config.testRecipient || null,
    verifyToken: config.verifyToken,
    publicBaseUrl: base,
    publicBaseUrlSource: source,
    callbackUrl: `${base}/webhooks/whatsapp`,
    instagramCallbackUrl: `${base}/webhooks/instagram`,
    instagram: instagramApi.safeConfig(),
    hasAccessToken: Boolean(config.accessToken),
    accessTokenMasked: maskToken(config.accessToken),
    webhookVerifiedAt,
    messagesSent,
    messagesReceived,
    configured,
    connected: configured,
    connectedAt,
    displayPhoneNumber:
      typeof connectedPhone?.display_phone_number === 'string'
        ? connectedPhone.display_phone_number
        : null,
    verifiedName:
      typeof connectedPhone?.verified_name === 'string' ? connectedPhone.verified_name : null,
    wabaSubscribed,
    wabaSubscribedAt,
    wabaSubscribeError,
    webhookPostsReceived,
    hasGroqApiKey: Boolean(groqApiKey),
    groqApiKeyMasked: maskToken(groqApiKey),
    groqModel,
    groqWhisperModel: process.env.GROQ_WHISPER_MODEL || GROQ_WHISPER_DEFAULT_MODEL,
    voiceTranscriptionReady: Boolean(groqApiKey),
    ttsModel,
    ttsProvider,
    ttsVoice,
    ttsVoices: GROQ_TTS_VOICES,
    responseMode,
    voiceReplyReady:
      ttsProvider === 'local'
        ? piperAvailable()
        : ttsProvider === 'groq'
          ? Boolean(groqApiKey)
          : Boolean(groqApiKey || piperAvailable()),
    piperReady: piperAvailable(),
    lastTtsError,
    lastTtsErrorAt,
    ttsNeedsTermsAcceptance: Boolean(
      lastTtsError && /terms acceptance/i.test(lastTtsError),
    ),
    orpheusTermsUrl:
      'https://console.groq.com/playground?model=canopylabs%2Forpheus-v1-english',
    hasGeminiApiKey: Boolean(geminiApiKey),
    geminiApiKeyMasked: maskToken(geminiApiKey),
    geminiModel,
    aiProvider,
    ollamaBaseUrl,
    ollamaModel,
    autoReplyEnabled,
    knowledgeDocument,
    knowledgeDocumentChars: knowledgeDocument.length,
    autoReplyReady: Boolean(providerHasKey() && knowledgeDocument.trim() && autoReplyEnabled),
    conversationCount: chatHistories.size,
    memoryMessagesTotal: [...chatHistories.values()].reduce((sum, list) => sum + list.length, 0),
    memoryPersisted: true,
    memoryMaxMessagesPerChat: MAX_HISTORY_MESSAGES,
    slotaniApiBase: getSlotaniApiConfig().base,
    slotaniCfAccessConfigured: Boolean(
      getSlotaniApiConfig().cfClientId && getSlotaniApiConfig().cfClientSecret,
    ),
    slotaniToolsEnabled: true,
  }
}

async function subscribeWaba() {
  if (!config.accessToken) {
    return { ok: false, error: 'Access token is required' }
  }
  if (!config.businessAccountId) {
    return {
      ok: false,
      error: 'WhatsApp Business Account ID (WABA ID) is required to enable incoming webhooks',
    }
  }

  try {
    const result = await metaFetch(`/${config.businessAccountId}/subscribed_apps`, {
      method: 'POST',
      body: '{}',
    })

    if (!result.ok) {
      wabaSubscribed = false
      wabaSubscribeError = result.body?.error?.message || `HTTP ${result.status}`
      return { ok: false, error: wabaSubscribeError, meta: result.body }
    }

    wabaSubscribed = true
    wabaSubscribedAt = nowIso()
    wabaSubscribeError = null

    pushEvent({
      type: 'raw_webhook',
      messageText: 'App subscribed to WABA for incoming webhooks',
      payload: {
        source: 'waba_subscribed_apps',
        businessAccountId: config.businessAccountId,
        response: result.body,
      },
    })

    return { ok: true, meta: result.body }
  } catch (err) {
    wabaSubscribed = false
    wabaSubscribeError = err instanceof Error ? err.message : 'Subscribe failed'
    return { ok: false, error: wabaSubscribeError }
  }
}

async function checkWabaSubscription() {
  if (!config.accessToken || !config.businessAccountId) {
    return { ok: false, subscribed: false, error: 'Missing access token or WABA ID' }
  }

  try {
    const result = await metaFetch(`/${config.businessAccountId}/subscribed_apps`)
    if (!result.ok) {
      wabaSubscribeError = result.body?.error?.message || `HTTP ${result.status}`
      return { ok: false, subscribed: false, error: wabaSubscribeError, meta: result.body }
    }

    const data = Array.isArray(result.body?.data) ? result.body.data : []
    const subscribed = data.length > 0
    wabaSubscribed = subscribed
    if (subscribed && !wabaSubscribedAt) wabaSubscribedAt = nowIso()
    if (subscribed) wabaSubscribeError = null

    return { ok: true, subscribed, apps: data, meta: result.body }
  } catch (err) {
    wabaSubscribeError = err instanceof Error ? err.message : 'Check failed'
    return { ok: false, subscribed: false, error: wabaSubscribeError }
  }
}

function graphUrl(pathname) {
  const version = config.apiVersion.replace(/^\/+|\/+$/g, '')
  return `https://graph.facebook.com/${version}${pathname}`
}

async function metaFetch(pathname, options = {}) {
  if (!config.accessToken) {
    const error = new Error('WHATSAPP_ACCESS_TOKEN is not configured')
    error.code = 'NOT_CONFIGURED'
    throw error
  }

  const response = await fetch(graphUrl(pathname), {
    ...options,
    headers: {
      Authorization: `Bearer ${config.accessToken}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  })

  const text = await response.text()
  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = { raw: text }
  }

  return { ok: response.ok, status: response.status, body }
}

function extractMessageText(message) {
  if (!message || typeof message !== 'object') return null
  if (message.type === 'text') return message.text?.body || null
  if (message.type === 'button') return message.button?.text || null
  if (message.type === 'interactive') {
    return (
      message.interactive?.button_reply?.title ||
      message.interactive?.list_reply?.title ||
      null
    )
  }
  if (message.type === 'image') return message.image?.caption || '[image]'
  if (message.type === 'audio') return null
  if (message.type === 'video') return message.video?.caption || '[video]'
  if (message.type === 'document') return message.document?.filename || '[document]'
  if (message.type === 'sticker') return '[sticker]'
  if (message.type === 'location') return '[location]'
  if (message.type === 'contacts') return '[contacts]'
  if (message.type === 'reaction') return `reaction: ${message.reaction?.emoji || ''}`
  return `[${message.type || 'unknown'}]`
}

function isTextLikeMessage(message) {
  const type = message?.type
  return type === 'text' || type === 'button' || type === 'interactive'
}

function isAudioMessage(message) {
  return message?.type === 'audio' && Boolean(message?.audio?.id)
}

/**
 * @param {string} phone
 * @param {{ onPartial?: (text: string) => void }} [opts]
 */
async function generateAiReply(phone, opts = {}) {
  return runWithBookingPhone(phone, async () => {
    const history = getChatHistory(phone)
    const bookingActive = wizardIsActive(phone)
    const lastUser = [...history].reverse().find((m) => m.role === 'user')?.content || ''
    const bookingTurn =
      bookingActive ||
      isBookingIntent(lastUser) ||
      looksLikeOtpCode(lastUser) ||
      (looksLikeEmailAndName(lastUser) && bookingActive)
    // Ollama booking uses a slim prompt; cloud models keep the full knowledge prompt.
    const systemPrompt = buildSystemPrompt(phone, {
      bookingOnly: bookingTurn && aiProvider === 'ollama',
    })
    const bookingRounds = bookingTurn ? 10 : undefined

    function guardFakeBooking(result, fallbackFrom = null) {
      if (!result?.ok) return result
      const tools = result.toolCalls || []
      if (
        bookingTurn &&
        claimsBookingConfirmed(result.reply) &&
        !verifyOtpSucceeded(tools)
      ) {
        return {
          ...result,
          reply:
            'I still need to finish booking with live Slotani APIs. Please share the outlet, service, and time again - or send your name and email if we already held a slot, then the OTP from email.',
          note: 'Blocked hallucinated confirmation (no guest_booking_verify_otp success)',
          fallbackFrom: fallbackFrom || result.fallbackFrom || null,
        }
      }
      return result
    }

    async function replyWithGroq() {
      return groqReplyWithTools({
        history,
        systemPrompt,
        groqApiKey,
        groqModel,
        bookingActive: bookingTurn || bookingActive,
        maxToolRounds: bookingRounds,
      })
    }

    async function replyWithGemini() {
      return geminiReplyWithTools({
        history,
        systemPrompt,
        geminiApiKey,
        geminiModel,
        bookingActive: bookingTurn || bookingActive,
        maxToolRounds: bookingRounds,
      })
    }

    async function replyWithToolCapableAi(reason) {
      const why = String(reason || '')
      // Prefer Groq first for booking (Gemini free-tier daily quota often exhausted).
      // Fall back to Gemini only when Groq fails.
      const preferGeminiFirst = false

      async function tryGemini(fallbackFrom, note) {
        console.warn('[auto-reply] booking uses Gemini for tool/API calls', { reason: why })
        const geminiResult = await replyWithGemini()
        if (!geminiResult.ok) return geminiResult
        return guardFakeBooking({
          ...geminiResult,
          provider: 'gemini',
          fallbackFrom,
          note:
            note ||
            geminiResult.note ||
            (aiProvider !== 'gemini' ? `Booking APIs via Gemini AI tools (${why})` : undefined),
        })
      }

      async function tryGroq(fallbackFrom, note) {
        console.warn('[auto-reply] booking uses Groq for tool/API calls', { reason: why })
        const groqResult = await replyWithGroq()
        if (!groqResult.ok) return groqResult
        return guardFakeBooking({
          ...groqResult,
          provider: 'groq',
          fallbackFrom,
          note:
            note ||
            groqResult.note ||
            (aiProvider !== 'groq' ? `Booking APIs via Groq AI tools (${why})` : undefined),
        })
      }

      function recoverFromTools(primary, secondary = null) {
        const tools = [...(primary?.toolCalls || []), ...(secondary?.toolCalls || [])]
        if (!usedBookingApis(tools)) return null
        const search = tools.find((t) => t.name === 'search_outlets' && t.ok)
        const outlets = search?.response?.outlets
        let reply =
          'I looked that up on Slotani. Tell me which outlet you want, or share city and service.'
        if (Array.isArray(outlets) && outlets.length) {
          const names = outlets
            .slice(0, 3)
            .map((o) => o.name || o.businessName)
            .filter(Boolean)
          if (names.length) {
            reply = `I found: ${names.join(', ')}. Which one should I book?`
          }
        } else if (search && Array.isArray(outlets) && outlets.length === 0) {
          reply =
            'I could not find that outlet. Tell me the city or a shorter business name and I will search again.'
        }
        return {
          ok: true,
          reply,
          provider: secondary?.provider || primary?.provider || 'groq',
          fallbackFrom: secondary ? primary?.provider || 'groq' : aiProvider === 'ollama' ? 'ollama' : null,
          note: 'Recovered booking reply from tool results after AI quota/rate limit',
          toolCalls: tools,
        }
      }

      if (preferGeminiFirst) {
        const geminiResult = await tryGemini(
          aiProvider === 'gemini' ? null : aiProvider,
          `Booking APIs via Gemini AI tools (${why})`,
        )
        if (geminiResult.ok) return geminiResult
        if (groqApiKey) {
          console.warn('[auto-reply] Gemini booking failed; trying Groq', geminiResult.error)
          const groqResult = await tryGroq(
            'gemini',
            `Booking APIs via Groq after Gemini issue: ${geminiResult.error || 'failed'}`,
          )
          if (groqResult.ok) {
            return {
              ...groqResult,
              toolCalls: [...(geminiResult.toolCalls || []), ...(groqResult.toolCalls || [])],
            }
          }
          return (
            recoverFromTools(geminiResult, groqResult) || {
              ...groqResult,
              toolCalls: [...(geminiResult.toolCalls || []), ...(groqResult.toolCalls || [])],
              fallbackFrom: 'gemini',
            }
          )
        }
        return recoverFromTools(geminiResult) || geminiResult
      }

      if (groqApiKey) {
        const groqResult = await tryGroq(aiProvider === 'groq' ? null : aiProvider)
        if (groqResult.ok) return groqResult
        if (geminiApiKey) {
          console.warn('[auto-reply] Groq booking failed; trying Gemini', groqResult.error)
          const geminiResult = await tryGemini(
            'groq',
            `Booking APIs via Gemini after Groq issue: ${groqResult.error || 'failed'}`,
          )
          if (geminiResult.ok) {
            return {
              ...geminiResult,
              toolCalls: [...(groqResult.toolCalls || []), ...(geminiResult.toolCalls || [])],
            }
          }
          return (
            recoverFromTools(groqResult, geminiResult) || {
              ...geminiResult,
              toolCalls: [...(groqResult.toolCalls || []), ...(geminiResult.toolCalls || [])],
              fallbackFrom: 'groq',
            }
          )
        }
        return recoverFromTools(groqResult) || groqResult
      }

      if (geminiApiKey) {
        const geminiResult = await tryGemini(aiProvider === 'gemini' ? null : aiProvider)
        if (geminiResult.ok) return geminiResult
        return recoverFromTools(geminiResult) || geminiResult
      }

      return {
        ok: false,
        error:
          'Booking needs an AI that can call Slotani tools. Set GROQ_API_KEY or GEMINI_API_KEY, or use an Ollama model that supports tools (e.g. qwen3:4b).',
        toolCalls: [],
      }
    }

    // Booking / OTP / active wizard: AI must call live Slotani tools.
    if (bookingTurn) {
      if (aiProvider === 'ollama' && ollamaModelLacksTools(ollamaModel)) {
        return replyWithToolCapableAi(`ollama-model-no-tools:${ollamaModel}`)
      }
      if (aiProvider === 'gemini') {
        const geminiResult = await replyWithGemini()
        if (geminiResult.ok) return guardFakeBooking(geminiResult)
        if (groqApiKey) return replyWithToolCapableAi('gemini-failed-booking')
        return geminiResult
      }
      if (aiProvider === 'groq') {
        const groqResult = await replyWithGroq()
        if (groqResult.ok) return guardFakeBooking(groqResult)
        if (geminiApiKey) return replyWithToolCapableAi('groq-failed-booking')
        return groqResult
      }
      // ollama with tool-capable model (qwen3:4b): run local tools first.
      // If local fails / skips APIs, fall back to Groq/Gemini when quota remains.
    }

    if (aiProvider === 'ollama') {
      const ollamaResult = await ollamaReplyWithTools({
        history,
        systemPrompt,
        ollamaBaseUrl,
        ollamaModel,
        bookingActive: bookingTurn || bookingActive,
        onPartial: bookingTurn ? undefined : opts.onPartial,
        maxToolRounds: bookingRounds,
      })

      if (
        bookingTurn &&
        (ollamaResult.needsToolCapableProvider ||
          ollamaResult.toolsUnsupported ||
          ollamaResult.timedOut ||
          !usedBookingApis(ollamaResult.toolCalls))
      ) {
        const cloud = await replyWithToolCapableAi(
          ollamaResult.timedOut
            ? 'ollama-booking-timeout'
            : ollamaResult.needsToolCapableProvider || ollamaResult.toolsUnsupported
              ? 'ollama-tools-unsupported'
              : 'ollama-skipped-booking-apis',
        )
        if (cloud.ok) return cloud
        if (usedBookingApis(ollamaResult.toolCalls)) {
          return guardFakeBooking({
            ...ollamaResult,
            ok: true,
            reply:
              ollamaResult.reply ||
              'I looked that up. Tell me which outlet to book, or share city and service.',
            note: 'Ollama tools ran; cloud AI unavailable for final wording',
          })
        }
        return cloud
      }

      return guardFakeBooking(ollamaResult)
    }

    if (aiProvider === 'gemini') {
      const geminiResult = await replyWithGemini()
      return guardFakeBooking(geminiResult)
    }

    const groqResult = await replyWithGroq()
    if (groqResult.ok) return guardFakeBooking(groqResult)

    const shouldFallback =
      Boolean(geminiApiKey) &&
      (groqResult.rateLimited || isRateLimitError(0, groqResult.error || ''))
    if (!shouldFallback) return groqResult

    console.warn('[auto-reply] Groq rate-limited; falling back to Gemini')
    const geminiResult = await replyWithGemini()
    if (!geminiResult.ok) {
      return {
        ...geminiResult,
        error: `Groq rate-limited (${groqResult.error}). Gemini fallback also failed: ${geminiResult.error}`,
        toolCalls: [...(groqResult.toolCalls || []), ...(geminiResult.toolCalls || [])],
        rateLimited: true,
        fallbackFrom: 'groq',
      }
    }
    return guardFakeBooking({
      ...geminiResult,
      provider: 'gemini',
      fallbackFrom: 'groq',
      note: 'Answered with Gemini because Groq was rate-limited',
      toolCalls: [...(groqResult.toolCalls || []), ...(geminiResult.toolCalls || [])],
    })
  })
}

function publishAiActivity(partial) {
  const entry = recordAiActivity(partial)
  broadcastSse({ kind: 'ai_activity', activity: entry })
  return entry
}

/**
 * @param {string} to
 * @param {string} text
 * @param {string} [source]
 * @param {{ skipHistory?: boolean }} [options]
 */
async function sendWhatsAppText(to, text, source = 'api', options = {}) {
  if (!config.accessToken || !config.phoneNumberId) {
    return { ok: false, error: 'WhatsApp is not configured' }
  }

  const recipient = String(to || '').replace(/\D/g, '')
  const body = String(text || '').trim()
  if (!recipient) return { ok: false, error: 'Recipient required' }
  if (!body) return { ok: false, error: 'Message text required' }

  const payload = {
    messaging_product: 'whatsapp',
    to: recipient,
    type: 'text',
    text: { preview_url: false, body },
  }

  const result = await metaFetch(`/${config.phoneNumberId}/messages`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })

  if (!result.ok) {
    pushEvent({
      type: 'api_error',
      recipient,
      direction: 'outgoing',
      messageText: body,
      payload: { request: payload, response: result.body, source },
    })
    return {
      ok: false,
      error: result.body?.error?.message || 'Send failed',
      meta: result.body,
    }
  }

  const messageId = result.body?.messages?.[0]?.id || null
  messagesSent += 1
  if (!options.skipHistory) {
    appendChatHistory(recipient, 'assistant', body)
  }
  pushEvent({
    type: 'outgoing_message',
    sender: config.phoneNumberId,
    recipient,
    messageId,
    messageText: body,
    messageType: 'text',
    direction: 'outgoing',
    status: 'accepted',
    payload: { request: payload, response: result.body, source },
  })

  return { ok: true, messageId, meta: result.body }
}

/**
 * Upload OGG/Opus and send as a WhatsApp voice note.
 * @param {string} to
 * @param {Buffer} audioBuffer
 * @param {string} mimeType
 * @param {string} [source]
 * @param {{ textForDisplay?: string, ttsMeta?: Record<string, unknown>, skipHistory?: boolean }} [options]
 */
async function sendWhatsAppAudio(to, audioBuffer, mimeType, source = 'api', options = {}) {
  if (!config.accessToken || !config.phoneNumberId) {
    return { ok: false, error: 'WhatsApp is not configured', code: 'NOT_CONFIGURED' }
  }

  const recipient = String(to || '').replace(/\D/g, '')
  if (!recipient) return { ok: false, error: 'Recipient required', code: 'INVALID_RECIPIENT' }
  if (!Buffer.isBuffer(audioBuffer) || audioBuffer.byteLength === 0) {
    return { ok: false, error: 'Audio buffer empty', code: 'EMPTY_AUDIO' }
  }

  const upload = await uploadWhatsAppMedia({
    buffer: audioBuffer,
    mimeType: mimeType || 'audio/ogg',
    filename: 'reply.ogg',
    accessToken: config.accessToken,
    phoneNumberId: config.phoneNumberId,
    apiVersion: config.apiVersion,
  })
  if (!upload.ok) {
    pushEvent({
      type: 'api_error',
      recipient,
      direction: 'outgoing',
      messageText: options.textForDisplay || '[voice reply upload failed]',
      payload: { source, error: upload.error, code: upload.code, meta: upload.meta || null },
    })
    return upload
  }

  const payload = {
    messaging_product: 'whatsapp',
    to: recipient,
    type: 'audio',
    audio: {
      id: upload.mediaId,
      voice: true,
    },
  }

  const result = await metaFetch(`/${config.phoneNumberId}/messages`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })

  if (!result.ok) {
    pushEvent({
      type: 'api_error',
      recipient,
      direction: 'outgoing',
      messageText: options.textForDisplay || '[voice reply send failed]',
      payload: { request: payload, response: result.body, source },
    })
    return {
      ok: false,
      error: result.body?.error?.message || 'Audio send failed',
      code: 'AUDIO_SEND_FAILED',
      meta: result.body,
      mediaId: upload.mediaId,
    }
  }

  const messageId = result.body?.messages?.[0]?.id || null
  messagesSent += 1
  const displayText = String(options.textForDisplay || '').trim() || '[voice reply]'
  if (!options.skipHistory && displayText && displayText !== '[voice reply]') {
    appendChatHistory(recipient, 'assistant', displayText)
  }
  const audioClipId = storeChatAudioClip(
    audioBuffer,
    mimeType || 'audio/ogg',
    'outgoing_tts',
  )
  pushEvent({
    type: 'outgoing_message',
    sender: config.phoneNumberId,
    recipient,
    messageId,
    messageText: displayText,
    messageType: 'audio',
    direction: 'outgoing',
    status: 'accepted',
    transcriptionStatus: null,
    audioClipId,
    payload: {
      request: payload,
      response: result.body,
      source,
      mediaId: upload.mediaId,
      responseMode,
      tts: options.ttsMeta || null,
      audioClipId,
    },
  })

  return {
    ok: true,
    messageId,
    mediaId: upload.mediaId,
    audioClipId,
    meta: result.body,
  }
}

/**
 * Build OGG/MP3 for WhatsApp from AI text.
 * Engine order depends on `ttsProvider`: local | groq | auto.
 * @param {string} text
 * @param {{ provider?: 'auto' | 'local' | 'groq' }} [opts]
 */
async function synthesizeReplyAudio(text, opts = {}) {
  const spoken = prepareTextForSpeech(text)
  if (!spoken) {
    return { ok: false, error: 'Empty text after speech cleanup' }
  }
  const preferred = normalizeTtsProvider(opts.provider || ttsProvider)
  const tryLocal = preferred === 'local' || preferred === 'auto'
  const tryGroq = preferred === 'groq' || preferred === 'auto'
  /** @type {string[]} */
  const errors = []

  async function tryPiper() {
    if (!piperAvailable()) {
      errors.push('piper: not installed')
      return null
    }
    const piper = await synthesizeSpeechWithPiper(spoken)
    if (piper.ok) {
      return {
        ok: true,
        buffer: piper.buffer,
        mimeType: piper.mimeType,
        filename: piper.filename || 'reply.ogg',
        provider: 'piper',
        ttsMeta: {
          status: 'completed',
          provider: 'piper',
          voice: piper.voice,
          requestedProvider: preferred,
        },
      }
    }
    errors.push(`piper: ${piper.error}`)
    if (piper.code !== 'SKIP_DEVANAGARI') {
      console.warn('[auto-reply] Piper TTS failed', piper.error)
    }
    return null
  }

  async function tryOrpheus() {
    if (!groqApiKey) {
      errors.push('orpheus: GROQ_API_KEY missing')
      return null
    }
    try {
      const speech = await synthesizeSpeechWithGroq({
        text: spoken,
        groqApiKey,
        model: ttsModel,
        voice: ttsVoice,
      })
      if (speech.ok) {
        const converted = await convertWavToOggOpus(speech.buffer)
        speech.buffer = Buffer.alloc(0)
        if (converted.ok) {
          return {
            ok: true,
            buffer: converted.buffer,
            mimeType: converted.mimeType,
            filename: 'reply.ogg',
            provider: 'groq_orpheus',
            ttsMeta: {
              status: 'completed',
              model: speech.model,
              voice: speech.voice,
              chunks: speech.chunks,
              durationMs: speech.durationMs,
              provider: 'groq_orpheus',
              requestedProvider: preferred,
            },
          }
        }
        errors.push(`orpheus-convert: ${converted.error || 'failed'}`)
      } else {
        errors.push(`orpheus: ${speech.error || 'failed'}`)
      }
    } catch (err) {
      errors.push(`orpheus: ${err instanceof Error ? err.message : String(err)}`)
    }
    return null
  }

  if (preferred === 'local') {
    const local = await tryPiper()
    if (local) return local
  } else if (preferred === 'groq') {
    const remote = await tryOrpheus()
    if (remote) return remote
  } else {
    if (tryLocal) {
      const local = await tryPiper()
      if (local) return local
    }
    if (tryGroq) {
      const remote = await tryOrpheus()
      if (remote) return remote
    }
  }

  // gTTS fallback (Devanagari / last resort) for all modes
  console.warn('[auto-reply] trying gTTS audio fallback', { preferred, errors: errors.join(' | ') })
  const fallback = await synthesizeSpeechFallback(spoken)
  if (!fallback.ok) {
    return {
      ok: false,
      error: `${errors.join(' | ')} | gtts: ${fallback.error}`,
      primaryError: errors[0] || null,
      requestedProvider: preferred,
    }
  }

  return {
    ok: true,
    buffer: fallback.buffer,
    mimeType: fallback.mimeType,
    filename: fallback.filename || 'reply.ogg',
    provider: fallback.provider || 'gtts_fallback',
    ttsMeta: {
      status: 'completed',
      provider: fallback.provider || 'gtts_fallback',
      lang: fallback.lang,
      chunks: fallback.chunks,
      priorErrors: errors,
      requestedProvider: preferred,
    },
  }
}

/**
 * Deliver an AI text reply according to responseMode (text / voice / both).
 * Always stores the original text in chat history once.
 * Voice-only: must send audio (Orpheus or fallback TTS). Does not send the AI answer as text.
 * @param {string} to
 * @param {string} text
 * @param {string} [source]
 */
async function deliverAiReply(to, text, source = 'api') {
  const raw = String(text || '').trim()
  const mode = responseMode
  // Voice delivery: clean for TTS; keep history readable but prefer spoken form.
  const body =
    mode === 'voice' || mode === 'both' ? prepareTextForSpeech(raw) || raw : raw
  const recipient = String(to || '').replace(/\D/g, '')
  if (!recipient || !body) {
    return { ok: false, error: 'Recipient and text required' }
  }

  appendChatHistory(recipient, 'assistant', body)

  /** @type {{ textSent: boolean, audioSent: boolean, textMessageId: string | null, audioMessageId: string | null, mediaId: string | null, ttsStatus: string, ttsError: string | null, fallbackUsed: boolean, ttsProvider: string | null }} */
  const outcome = {
    textSent: false,
    audioSent: false,
    textMessageId: null,
    audioMessageId: null,
    mediaId: null,
    ttsStatus: 'skipped',
    ttsError: null,
    fallbackUsed: false,
    ttsProvider: null,
  }

  const wantText = mode === 'text' || mode === 'both'
  const wantVoice = mode === 'voice' || mode === 'both'

  if (wantText) {
    const sent = await sendWhatsAppText(recipient, body, source, { skipHistory: true })
    if (sent.ok) {
      outcome.textSent = true
      outcome.textMessageId = sent.messageId || null
    } else if (mode === 'text') {
      return { ok: false, error: sent.error || 'Text send failed', ...outcome }
    } else {
      console.warn('[auto-reply] text send failed in both mode', sent.error)
    }
  }

  if (wantVoice) {
    try {
      const audio = await synthesizeReplyAudio(body)
      if (!audio.ok) {
        outcome.ttsStatus = 'failed'
        outcome.ttsError = audio.error || 'TTS failed'
        lastTtsError = outcome.ttsError
        lastTtsErrorAt = nowIso()
      } else {
        const audioSent = await sendWhatsAppAudio(
          recipient,
          audio.buffer,
          audio.mimeType,
          `${source}_tts`,
          {
            textForDisplay: body,
            skipHistory: true,
            ttsMeta: audio.ttsMeta || null,
          },
        )
        audio.buffer = Buffer.alloc(0)
        if (audioSent.ok) {
          outcome.audioSent = true
          outcome.audioMessageId = audioSent.messageId || null
          outcome.mediaId = audioSent.mediaId || null
          outcome.ttsStatus = 'completed'
          outcome.ttsProvider = audio.provider || null
          outcome.fallbackUsed = audio.provider !== 'groq_orpheus'
          lastTtsError =
            audio.provider === 'groq_orpheus'
              ? null
              : audio.ttsMeta?.orpheusError || 'Used TTS fallback (Orpheus unavailable)'
          lastTtsErrorAt = audio.provider === 'groq_orpheus' ? null : nowIso()
        } else {
          outcome.ttsStatus = 'failed'
          outcome.ttsError = audioSent.error || 'Audio send failed'
          lastTtsError = outcome.ttsError
          lastTtsErrorAt = nowIso()
        }
      }
    } catch (err) {
      outcome.ttsStatus = 'failed'
      outcome.ttsError = err instanceof Error ? err.message : String(err)
      lastTtsError = outcome.ttsError
      lastTtsErrorAt = nowIso()
    }

    if (!outcome.audioSent && mode === 'voice') {
      // Voice-only: do NOT send the AI answer as text. Tell the customer audio failed.
      console.warn('[auto-reply] voice-only: audio failed; not sending AI text', outcome.ttsError)
      const termsHint = /terms acceptance/i.test(String(outcome.ttsError || ''))
        ? ' Groq Orpheus terms may need acceptance.'
        : ''
      const notice =
        `Sorry, I could not send a voice reply right now.${termsHint} Please try again, or switch reply mode to Text.`
      pushEvent({
        type: 'api_error',
        recipient,
        direction: 'outgoing',
        messageText: `Voice-only TTS failed (no text answer sent). ${outcome.ttsError || ''}`.slice(
          0,
          500,
        ),
        payload: {
          source: `${source}_voice_only_failed`,
          ttsError: outcome.ttsError,
          needsTermsAcceptance: /terms acceptance/i.test(String(outcome.ttsError || '')),
          orpheusTermsUrl:
            'https://console.groq.com/playground?model=canopylabs%2Forpheus-v1-english',
        },
      })
      const noticeSent = await sendWhatsAppText(recipient, notice, `${source}_voice_failed_notice`, {
        skipHistory: true,
      })
      return {
        ok: false,
        error: outcome.ttsError || 'Voice-only requires audio and TTS failed',
        ...outcome,
        noticeSent: Boolean(noticeSent.ok),
      }
    }

    // both mode: if audio failed but text already sent, still ok
    if (!outcome.audioSent && mode === 'both') {
      console.warn('[auto-reply] both mode: audio failed; text already sent', outcome.ttsError)
    }
  }

  const ok =
    mode === 'voice' ? outcome.audioSent : outcome.textSent || outcome.audioSent
  return {
    ok,
    reply: body,
    messageId: outcome.audioMessageId || outcome.textMessageId,
    responseMode: mode,
    ...outcome,
  }
}

/**
 * Shared AI pipeline for text and transcribed voice.
 * Caller must already append the user message to chat history.
 * @param {{ phone: string, messageText: string, messageId?: string | null, source?: string, pipeline?: ReturnType<typeof createActivityPipeline> | null, activityId?: string | null }} input
 */
async function processIncomingMessage(input) {
  const from = String(input.phone || '').trim()
  const text = String(input.messageText || '').trim()
  const messageId = input.messageId || null
  const source = input.source || 'whatsapp_auto_reply'
  const existingPipeline = input.pipeline || null

  if (!from || !text) return { ok: false, error: 'phone and messageText required' }
  if (!autoReplyEnabled) return { ok: false, error: 'auto-reply disabled', skipped: true }
  if (!providerHasKey() || !knowledgeDocument.trim()) {
    return { ok: false, error: 'AI provider or knowledge not ready', skipped: true }
  }

  const started = Date.now()
  const pipeline =
    existingPipeline ||
    createActivityPipeline(
      publishAiActivity,
      {
        id: input.activityId || undefined,
        phone: from,
        source,
        provider: aiProvider,
        question: text,
        reply: null,
        ok: false,
        error: null,
        toolCalls: [],
        responseMode,
      },
      'text',
    )

  if (!existingPipeline) {
    pipeline.start(`From ${from}`)
    pipeline.set('received', 'done', text.slice(0, 160))
  }

  try {
    console.log('[auto-reply] generating', { from, messageId, provider: aiProvider, source })
    pipeline.set('llm', 'running', `Provider: ${aiProvider}`)

    const activityId = pipeline.getId?.() || input.activityId || null
    let lastStreamPublish = 0
    const publishPartialReply = (partial) => {
      if (!activityId) return
      const now = Date.now()
      // Extra throttle on top of Ollama engine (~90ms) for SSE + disk
      if (partial && now - lastStreamPublish < 120) return
      lastStreamPublish = now
      const chars = String(partial || '').length
      publishAiActivity({
        id: activityId,
        reply: partial || '',
        streaming: true,
        pending: true,
        provider: aiProvider,
        currentStep: 'llm',
        currentStepLabel: 'AI generating reply',
        steps: pipeline.getSteps?.()?.map((step) =>
          step.id === 'llm'
            ? {
                ...step,
                status: 'running',
                detail: chars
                  ? `Streaming… ${chars} chars`
                  : `Provider: ${aiProvider} (streaming)`,
                at: new Date().toISOString(),
              }
            : step,
        ),
      })
    }

    const ai = await generateAiReply(from, {
      onPartial: aiProvider === 'ollama' ? publishPartialReply : undefined,
    })
    if (activityId) {
      publishAiActivity({
        id: activityId,
        streaming: false,
        pending: true,
        reply: ai.ok ? ai.reply : null,
      })
    }
    const toolCount = Array.isArray(ai.toolCalls) ? ai.toolCalls.length : 0
    pipeline.set(
      'llm',
      ai.ok ? 'done' : 'failed',
      ai.ok ? `Reply ready (${String(ai.reply || '').length} chars)` : ai.error || 'AI failed',
    )
    if (toolCount > 0) {
      pipeline.set(
        'tools',
        ai.ok ? 'done' : 'failed',
        `${toolCount} tool call(s)${ai.ok ? '' : ' (AI failed)'}`,
      )
    } else {
      pipeline.set('tools', 'skipped', 'No tools used')
    }

    if (!ai.ok) {
      pipeline.finish({
        ok: false,
        error: ai.error || 'AI failed',
        provider: ai.provider || aiProvider,
        question: text,
        toolCalls: ai.toolCalls || [],
        durationMs: Date.now() - started,
        fallbackFrom: ai.fallbackFrom || null,
        rateLimited: Boolean(ai.rateLimited),
      })
      pushEvent({
        type: 'api_error',
        sender: from,
        messageId,
        direction: 'outgoing',
        messageText: `${aiProvider} auto-reply failed`,
        payload: { source: `${aiProvider}_auto_reply`, error: ai.error, meta: ai.meta || null },
      })
      return { ok: false, error: ai.error || 'AI failed' }
    }

    pipeline.set(
      'tts',
      responseMode === 'text' ? 'skipped' : 'running',
      responseMode === 'text' ? 'Text-only mode' : `Mode: ${responseMode}`,
    )
    pipeline.set('send', 'running', 'Preparing WhatsApp send')

    const sent = await deliverAiReply(from, ai.reply, `${aiProvider}_auto_reply`)
    if (responseMode === 'text') {
      pipeline.set('tts', 'skipped', 'Text-only mode')
    } else if (sent.audioSent) {
      pipeline.set('tts', 'done', `Audio via ${sent.ttsProvider || 'tts'}`)
    } else if (sent.ttsStatus === 'failed') {
      pipeline.set('tts', 'failed', sent.ttsError || 'TTS failed')
    } else {
      pipeline.set('tts', 'skipped', 'No audio generated')
    }

    if (sent.ok) {
      pipeline.set(
        'send',
        'done',
        sent.audioSent && sent.textSent
          ? 'Sent text + audio'
          : sent.audioSent
            ? 'Sent voice note'
            : 'Sent text',
      )
      pipeline.finish({
        ok: true,
        reply: ai.reply,
        provider: ai.provider || aiProvider,
        question: text,
        toolCalls: ai.toolCalls || [],
        durationMs: Date.now() - started,
        fallbackFrom: ai.fallbackFrom || null,
        rateLimited: Boolean(ai.rateLimited),
        delivery: {
          responseMode: sent.responseMode,
          textSent: sent.textSent,
          audioSent: sent.audioSent,
          ttsProvider: sent.ttsProvider || null,
        },
      })
      return {
        ok: true,
        reply: ai.reply,
        messageId: sent.messageId,
        responseMode: sent.responseMode,
        delivery: sent,
      }
    }

    pipeline.set('send', 'failed', sent.error || 'WhatsApp send failed')
    pipeline.finish({
      ok: false,
      error: sent.error || 'WhatsApp send failed',
      reply: ai.reply,
      provider: ai.provider || aiProvider,
      question: text,
      toolCalls: ai.toolCalls || [],
      durationMs: Date.now() - started,
      delivery: sent,
    })
    console.warn('[auto-reply] whatsapp send failed', sent.error)
    return { ok: false, error: sent.error || 'WhatsApp send failed', delivery: sent }
  } catch (err) {
    const errMessage = err instanceof Error ? err.message : String(err)
    console.error('[auto-reply] error', errMessage)
    pipeline.finish({
      ok: false,
      error: errMessage,
      provider: aiProvider,
      question: text,
      toolCalls: [],
      durationMs: Date.now() - started,
    })
    pushEvent({
      type: 'api_error',
      sender: from,
      messageId,
      direction: 'outgoing',
      messageText: `${aiProvider} auto-reply exception`,
      payload: {
        source: `${aiProvider}_auto_reply`,
        error: errMessage,
      },
    })
    return { ok: false, error: errMessage }
  }
}

async function maybeAutoReply(message) {
  if (!isTextLikeMessage(message)) return
  const from = message?.from || null
  const text = extractMessageText(message)
  if (!from || !text) return

  const messageId = message?.id || null
  if (markProcessedMessageId(messageId)) return

  await processIncomingMessage({
    phone: from,
    messageText: text,
    messageId,
    source: 'whatsapp_auto_reply',
  })
}

/**
 * Download + transcribe a WhatsApp voice note, then reuse processIncomingMessage.
 * @param {object} message
 * @param {{ eventId?: string | null, businessPhone?: string | null }} [ctx]
 */
async function handleIncomingVoiceMessage(message, ctx = {}) {
  const from = message?.from || null
  const messageId = message?.id || null
  const mediaId = message?.audio?.id || null
  const mimeType = message?.audio?.mime_type || 'audio/ogg'
  const isVoice = Boolean(message?.audio?.voice)
  const eventId = ctx.eventId || null

  if (!from || !mediaId) return

  if (markProcessedMessageId(messageId)) {
    console.log('[voice] skip duplicate', { messageId })
    return
  }

  const pipeline = createActivityPipeline(
    publishAiActivity,
    {
      phone: from,
      source: 'whatsapp_voice_auto_reply',
      provider: aiProvider,
      question: '[voice note]',
      reply: null,
      ok: false,
      error: null,
      toolCalls: [],
      responseMode,
    },
    'voice_in',
  )
  pipeline.start(`Voice from ${from}`)

  const failTranscription = async (error, code = 'TRANSCRIBE_FAILED') => {
    console.warn('[voice] transcription failed', { from, messageId, code, error })
    pipeline.set('download', code.includes('MEDIA') ? 'failed' : 'done', null)
    pipeline.set('transcribe', 'failed', error)
    pipeline.finish({
      ok: false,
      error,
      question: '[voice note]',
      provider: aiProvider,
    })
    if (eventId) {
      updateEvent(eventId, {
        messageText: '[voice — transcription failed]',
        transcriptionStatus: 'failed',
        payload: {
          transcription: {
            status: 'failed',
            error,
            code,
            mediaId,
            mimeType,
            voice: isVoice,
            at: nowIso(),
          },
        },
      })
    }
    await sendWhatsAppText(from, VOICE_FALLBACK_REPLY, 'voice_transcription_fallback')
  }

  if (!groqApiKey) {
    await failTranscription(
      'GROQ_API_KEY is not configured for voice transcription',
      'GROQ_NOT_CONFIGURED',
    )
    return
  }

  if (eventId) {
    updateEvent(eventId, {
      messageText: '[voice — transcribing…]',
      transcriptionStatus: 'processing',
      payload: {
        transcription: {
          status: 'processing',
          mediaId,
          mimeType,
          voice: isVoice,
          at: nowIso(),
        },
      },
    })
  }

  try {
    console.log('[voice] downloading media', { from, messageId, mediaId, mimeType })
    pipeline.set('received', 'done', `mediaId ${mediaId}`)
    pipeline.set('download', 'running', 'Fetching WhatsApp media')
    const downloaded = await downloadWhatsAppMedia({
      mediaId,
      accessToken: config.accessToken,
      apiVersion: config.apiVersion,
      maxBytes: Number(process.env.WHATSAPP_MEDIA_MAX_BYTES) || undefined,
    })
    if (!downloaded.ok) {
      await failTranscription(downloaded.error, downloaded.code || 'MEDIA_DOWNLOAD_FAILED')
      return
    }
    pipeline.set(
      'download',
      'done',
      `${downloaded.fileSize || downloaded.buffer?.length || 0} bytes`,
    )

    const playMime = downloaded.mimeType || mimeType
    const audioClipId = storeChatAudioClip(downloaded.buffer, playMime, 'incoming_voice')

    pipeline.set('transcribe', 'running', 'Whisper STT')
    const transcribed = await transcribeAudioWithGroq({
      buffer: downloaded.buffer,
      mimeType: playMime,
      filename: `whatsapp-voice.${String(playMime).includes('ogg') ? 'ogg' : 'audio'}`,
      groqApiKey,
      model: process.env.GROQ_WHISPER_MODEL || GROQ_WHISPER_DEFAULT_MODEL,
    })
    // Drop download buffer after clip store + transcription (clip keeps its own copy)
    downloaded.buffer = Buffer.alloc(0)

    if (!transcribed.ok) {
      if (eventId && audioClipId) {
        updateEvent(eventId, { audioClipId })
      }
      await failTranscription(transcribed.error, transcribed.code || 'TRANSCRIBE_FAILED')
      return
    }

    const text = transcribed.text.trim()
    console.log('[voice] transcribed', {
      from,
      messageId,
      chars: text.length,
      durationMs: transcribed.durationMs,
    })
    pipeline.set(
      'transcribe',
      'done',
      `${text.length} chars · ${transcribed.durationMs || 0}ms`,
    )
    publishAiActivity({
      id: pipeline.getId(),
      question: text,
      pending: true,
    })

    if (eventId) {
      updateEvent(eventId, {
        messageText: text,
        transcriptionStatus: 'completed',
        audioClipId,
        payload: {
          transcription: {
            status: 'completed',
            text,
            mediaId,
            mimeType: playMime,
            voice: isVoice,
            model: transcribed.model,
            durationMs: transcribed.durationMs,
            fileSize: downloaded.fileSize,
            at: nowIso(),
          },
          audioClipId,
        },
      })
    }

    appendChatHistory(from, 'user', text)
    await processIncomingMessage({
      phone: from,
      messageText: text,
      messageId,
      source: 'whatsapp_voice_auto_reply',
      pipeline,
      activityId: pipeline.getId(),
    })
  } catch (err) {
    const errMessage = err instanceof Error ? err.message : String(err)
    await failTranscription(errMessage, 'VOICE_HANDLER_ERROR')
  }
}

function parseWebhookPayload(body) {
  const entries = Array.isArray(body?.entry) ? body.entry : []
  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : []
    for (const change of changes) {
      const value = change?.value || {}
      const metadata = value.metadata || {}
      const businessPhone = metadata.display_phone_number || metadata.phone_number_id || null

      if (Array.isArray(value.messages)) {
        for (const message of value.messages) {
          messagesReceived += 1
          const audio = isAudioMessage(message)
          const messageText = audio
            ? '[voice — processing…]'
            : extractMessageText(message)
          if (!audio && message.from && messageText) {
            appendChatHistory(message.from, 'user', messageText)
          }
          const stored = pushEvent({
            type: 'incoming_message',
            sender: message.from || null,
            recipient: businessPhone,
            messageId: message.id || null,
            messageText,
            messageType: message.type || 'unknown',
            direction: 'incoming',
            transcriptionStatus: audio ? 'processing' : null,
            payload: {
              message,
              contacts: value.contacts || [],
              metadata,
              ...(audio
                ? {
                    transcription: {
                      status: 'processing',
                      mediaId: message.audio?.id || null,
                      mimeType: message.audio?.mime_type || null,
                      voice: Boolean(message.audio?.voice),
                      at: nowIso(),
                    },
                  }
                : {}),
            },
          })
          // Fire-and-forget so webhook still returns 200 quickly
          if (audio) {
            void handleIncomingVoiceMessage(message, {
              eventId: stored.id,
              businessPhone,
            })
          } else {
            void maybeAutoReply(message)
          }
        }
      }

      if (Array.isArray(value.statuses)) {
        for (const statusItem of value.statuses) {
          const status = String(statusItem.status || '').toLowerCase()
          /** @type {EventType} */
          let type = 'raw_webhook'
          if (status === 'sent') type = 'status_sent'
          else if (status === 'delivered') type = 'status_delivered'
          else if (status === 'read') type = 'status_read'
          else if (status === 'failed') type = 'status_failed'

          pushEvent({
            type,
            sender: businessPhone,
            recipient: statusItem.recipient_id || null,
            messageId: statusItem.id || null,
            status,
            direction: 'outgoing',
            payload: statusItem,
          })
        }
      }
    }
  }
}

app.get('/api/whatsapp/health', async (_req, res) => {
  const base = safeConfig()
  let apiReachable = false
  let apiError = null

  if (base.configured) {
    try {
      const result = await metaFetch(`/${config.phoneNumberId}?fields=id,display_phone_number,verified_name`)
      apiReachable = result.ok
      if (!result.ok) {
        apiError = result.body?.error?.message || `HTTP ${result.status}`
      }
    } catch (err) {
      apiError = err instanceof Error ? err.message : 'Health check failed'
    }
  }

  res.json({
    ok: true,
    backend: 'up',
    timestamp: nowIso(),
    whatsappConfigured: base.configured,
    apiReachable,
    apiError,
    webhookVerifiedAt,
    messagesSent,
    messagesReceived,
  })
})

app.get('/api/whatsapp/config', (_req, res) => {
  res.json(safeConfig())
})

function applyConfigBody(body) {
  if (typeof body.apiVersion === 'string' && body.apiVersion.trim()) {
    config.apiVersion = body.apiVersion.trim()
  }
  if (typeof body.phoneNumberId === 'string') {
    config.phoneNumberId = body.phoneNumberId.trim()
  }
  if (typeof body.businessAccountId === 'string') {
    config.businessAccountId = body.businessAccountId.trim()
  }
  if (typeof body.verifyToken === 'string' && body.verifyToken.trim()) {
    config.verifyToken = body.verifyToken.trim()
  }
  if (typeof body.testRecipient === 'string') {
    config.testRecipient = body.testRecipient.trim()
  }
  if (typeof body.publicBaseUrl === 'string' && body.publicBaseUrl.trim()) {
    // Manual override still allowed for advanced cases; normal UI uses hosted origin.
    const next = normalizeOrigin(body.publicBaseUrl.trim())
    if (next) config.publicBaseUrl = next
  }
  if (typeof body.accessToken === 'string') {
    const next = body.accessToken.trim()
    if (next && !next.includes('•')) {
      config.accessToken = next
    }
  }
}

app.post('/api/whatsapp/config', (req, res) => {
  const body = req.body || {}
  applyConfigBody(body)

  pushEvent({
    type: 'raw_webhook',
    messageText: 'Configuration updated (token never logged)',
    payload: {
      source: 'local_config_update',
      phoneNumberId: config.phoneNumberId || null,
      apiVersion: config.apiVersion,
      hasAccessToken: Boolean(config.accessToken),
    },
  })

  res.json({ ok: true, config: safeConfig() })
})

app.post('/api/whatsapp/connect', async (req, res) => {
  const body = req.body || {}
  applyConfigBody(body)

  if (!config.accessToken || !config.phoneNumberId) {
    return res.status(400).json({
      ok: false,
      error: 'Access token and Phone Number ID are required to connect.',
      config: safeConfig(),
    })
  }

  try {
    const result = await metaFetch(
      `/${config.phoneNumberId}?fields=id,display_phone_number,verified_name,quality_rating`,
    )

    if (!result.ok) {
      return res.status(result.status).json({
        ok: false,
        error: result.body?.error?.message || 'Meta rejected these credentials',
        meta: result.body,
        config: safeConfig(),
      })
    }

    connectedAt = nowIso()
    connectedPhone = result.body || null

    const subscribe = await subscribeWaba()

    pushEvent({
      type: 'raw_webhook',
      messageText: 'WhatsApp integration connected',
      payload: {
        source: 'integration_connect',
        phoneNumberId: config.phoneNumberId,
        displayPhoneNumber: result.body?.display_phone_number || null,
        verifiedName: result.body?.verified_name || null,
        wabaSubscribeOk: subscribe.ok,
        wabaSubscribeError: subscribe.ok ? null : subscribe.error || null,
      },
    })

    broadcastSse({ kind: 'connection', connected: true, connectedAt })

    return res.json({
      ok: true,
      connected: true,
      phone: result.body,
      wabaSubscribe: subscribe,
      config: safeConfig(),
      note: 'Live Meta Graph API response',
    })
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Connect failed',
      config: safeConfig(),
    })
  }
})

app.post('/api/whatsapp/disconnect', (_req, res) => {
  config.accessToken = ''
  config.phoneNumberId = ''
  config.businessAccountId = ''
  connectedAt = null
  connectedPhone = null
  wabaSubscribed = null
  wabaSubscribedAt = null
  wabaSubscribeError = null

  pushEvent({
    type: 'raw_webhook',
    messageText: 'WhatsApp integration disconnected',
    payload: { source: 'integration_disconnect' },
  })

  broadcastSse({ kind: 'connection', connected: false, connectedAt: null })

  res.json({ ok: true, connected: false, config: safeConfig() })
})

app.get('/api/whatsapp/subscribe-webhooks', async (_req, res) => {
  const result = await checkWabaSubscription()
  res.status(result.ok ? 200 : 400).json({
    ...result,
    config: safeConfig(),
  })
})

app.post('/api/whatsapp/subscribe-webhooks', async (_req, res) => {
  const result = await subscribeWaba()
  if (!result.ok) {
    return res.status(400).json({ ...result, config: safeConfig() })
  }
  const check = await checkWabaSubscription()
  return res.json({
    ok: true,
    subscribe: result,
    check,
    config: safeConfig(),
    note: 'Also confirm the messages field is toggled on in Meta App → WhatsApp → Configuration → Webhook fields.',
  })
})

app.post('/api/whatsapp/test-connection', async (_req, res) => {
  if (!config.accessToken || !config.phoneNumberId) {
    return res.status(400).json({
      ok: false,
      error: 'Configure access token and phone number ID first.',
    })
  }

  try {
    const result = await metaFetch(
      `/${config.phoneNumberId}?fields=id,display_phone_number,verified_name,quality_rating`,
    )

    if (!result.ok) {
      return res.status(result.status).json({
        ok: false,
        error: result.body?.error?.message || 'Meta API request failed',
        meta: result.body,
      })
    }

    connectedAt = nowIso()
    connectedPhone = result.body || null

    return res.json({
      ok: true,
      phone: result.body,
      config: safeConfig(),
      note: 'Live Meta Graph API response',
    })
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Connection test failed',
    })
  }
})

app.post('/api/whatsapp/send', async (req, res) => {
  const { to, text, type = 'text' } = req.body || {}

  if (!config.accessToken || !config.phoneNumberId) {
    return res.status(400).json({
      ok: false,
      error: 'Configure access token and phone number ID first.',
    })
  }

  const recipient = String(to || config.testRecipient || '').replace(/\D/g, '')
  if (!recipient) {
    return res.status(400).json({
      ok: false,
      error: 'Recipient phone number is required (digits with country code, no +).',
    })
  }

  /** @type {Record<string, unknown>} */
  let payload
  if (type === 'template') {
    payload = {
      messaging_product: 'whatsapp',
      to: recipient,
      type: 'template',
      template: {
        name: 'hello_world',
        language: { code: 'en_US' },
      },
    }
  } else {
    const body = String(text || '').trim()
    if (!body) {
      return res.status(400).json({
        ok: false,
        error: 'Message text is required for text messages.',
      })
    }
    payload = {
      messaging_product: 'whatsapp',
      to: recipient,
      type: 'text',
      text: { preview_url: false, body },
    }
  }

  try {
    const result = await metaFetch(`/${config.phoneNumberId}/messages`, {
      method: 'POST',
      body: JSON.stringify(payload),
    })

    if (!result.ok) {
      pushEvent({
        type: 'api_error',
        recipient,
        direction: 'outgoing',
        messageText: type === 'template' ? '[hello_world template]' : String(text || ''),
        payload: { request: { ...payload, /* token never included */ }, response: result.body },
      })
      return res.status(result.status).json({
        ok: false,
        error: result.body?.error?.message || 'Send failed',
        meta: result.body,
        source: 'meta_api',
      })
    }

    const messageId = result.body?.messages?.[0]?.id || null
    messagesSent += 1
    const messageText = type === 'template' ? '[hello_world template]' : String(text || '')
    if (type !== 'template') {
      appendChatHistory(recipient, 'assistant', messageText)
    }

    pushEvent({
      type: 'outgoing_message',
      sender: config.phoneNumberId,
      recipient,
      messageId,
      messageText,
      messageType: type === 'template' ? 'template' : 'text',
      direction: 'outgoing',
      status: 'accepted',
      payload: { request: payload, response: result.body, source: 'meta_api' },
    })

    return res.json({
      ok: true,
      messageId,
      meta: result.body,
      source: 'meta_api',
    })
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Send failed',
    })
  }
})

app.get('/api/auto-reply', (_req, res) => {
  res.json({ ok: true, config: safeConfig() })
})

app.post('/api/auto-reply', (req, res) => {
  const body = req.body || {}

  if (typeof body.knowledgeDocument === 'string') {
    knowledgeDocument = body.knowledgeDocument
    persistKnowledgeDocument(knowledgeDocument)
  }
  if (typeof body.autoReplyEnabled === 'boolean') {
    autoReplyEnabled = body.autoReplyEnabled
  }
  if (body.aiProvider === 'groq' || body.aiProvider === 'gemini' || body.aiProvider === 'ollama') {
    aiProvider = body.aiProvider
  }
  if (typeof body.ollamaBaseUrl === 'string' && body.ollamaBaseUrl.trim()) {
    ollamaBaseUrl = body.ollamaBaseUrl.trim().replace(/\/$/, '')
  }
  if (typeof body.ollamaModel === 'string' && body.ollamaModel.trim()) {
    ollamaModel = body.ollamaModel.trim()
  }
  if (typeof body.groqModel === 'string' && body.groqModel.trim()) {
    groqModel = body.groqModel.trim()
  }
  if (typeof body.geminiModel === 'string' && body.geminiModel.trim()) {
    geminiModel = body.geminiModel.trim()
  }
  if (typeof body.groqApiKey === 'string') {
    const next = body.groqApiKey.trim()
    if (next && !next.includes('•')) {
      groqApiKey = next
    }
  }
  if (typeof body.geminiApiKey === 'string') {
    const next = body.geminiApiKey.trim()
    if (next && !next.includes('•')) {
      geminiApiKey = next
    }
  }
  if (typeof body.responseMode === 'string') {
    responseMode = normalizeResponseMode(body.responseMode)
  }
  if (typeof body.ttsProvider === 'string') {
    ttsProvider = normalizeTtsProvider(body.ttsProvider)
  }
  if (typeof body.ttsVoice === 'string') {
    ttsVoice = normalizeTtsVoice(body.ttsVoice)
  }
  if (typeof body.ttsModel === 'string' && body.ttsModel.trim()) {
    ttsModel = body.ttsModel.trim()
  }

  persistAutoReplySettings()

  pushEvent({
    type: 'raw_webhook',
    messageText: `Auto-reply settings updated (provider=${aiProvider}, mode=${responseMode}, enabled=${autoReplyEnabled}, chars=${knowledgeDocument.length})`,
    payload: {
      source: 'auto_reply_config',
      aiProvider,
      responseMode,
      ttsVoice,
      autoReplyEnabled,
      knowledgeDocumentChars: knowledgeDocument.length,
      hasGroqApiKey: Boolean(groqApiKey),
      hasGeminiApiKey: Boolean(geminiApiKey),
      groqModel,
      geminiModel,
      slotaniApiBase: getSlotaniApiConfig().base,
    },
  })

  try {
    return res.json({ ok: true, config: safeConfig() })
  } catch (err) {
    console.error(
      '[auto-reply] safeConfig failed after save',
      err instanceof Error ? err.message : err,
    )
    return res.status(500).json({
      ok: false,
      error: err instanceof Error ? err.message : 'Failed to build config after save',
    })
  }
})

app.post('/api/auto-reply/test', async (req, res) => {
  const question = String(req.body?.question || '').trim()
  const phone = normalizePhone(req.body?.phone || 'test_local')
  if (!question) {
    return res.status(400).json({ ok: false, error: 'question is required' })
  }

  const started = Date.now()
  const pipeline = createActivityPipeline(
    publishAiActivity,
    {
      phone,
      source: 'local_test',
      provider: aiProvider,
      question,
      reply: null,
      ok: false,
      error: null,
      toolCalls: [],
      responseMode: 'text',
    },
    'text',
  )
  pipeline.start(`Local test · ${phone}`)
  pipeline.set('received', 'done', question.slice(0, 160))

  try {
    appendChatHistory(phone, 'user', question)
    pipeline.set('llm', 'running', `Provider: ${aiProvider}`)
    const activityId = pipeline.getId()
    let lastStreamPublish = 0
    const publishPartialReply = (partial) => {
      const now = Date.now()
      if (partial && now - lastStreamPublish < 120) return
      lastStreamPublish = now
      const chars = String(partial || '').length
      publishAiActivity({
        id: activityId,
        reply: partial || '',
        streaming: true,
        pending: true,
        provider: aiProvider,
        currentStep: 'llm',
        currentStepLabel: 'AI generating reply',
        steps: pipeline.getSteps().map((step) =>
          step.id === 'llm'
            ? {
                ...step,
                status: 'running',
                detail: chars
                  ? `Streaming… ${chars} chars`
                  : `Provider: ${aiProvider} (streaming)`,
                at: new Date().toISOString(),
              }
            : step,
        ),
      })
    }
    const ai = await generateAiReply(phone, {
      onPartial: aiProvider === 'ollama' ? publishPartialReply : undefined,
    })
    publishAiActivity({
      id: activityId,
      streaming: false,
      pending: true,
      reply: ai.ok ? ai.reply : null,
    })
    const toolCount = Array.isArray(ai.toolCalls) ? ai.toolCalls.length : 0
    pipeline.set(
      'llm',
      ai.ok ? 'done' : 'failed',
      ai.ok ? `Reply ready (${String(ai.reply || '').length} chars)` : ai.error || 'AI failed',
    )
    if (toolCount > 0) {
      pipeline.set('tools', ai.ok ? 'done' : 'failed', `${toolCount} tool call(s)`)
    } else {
      pipeline.set('tools', 'skipped', 'No tools used')
    }
    pipeline.set('tts', 'skipped', 'Local test - no WhatsApp send')
    pipeline.set('send', 'skipped', 'Local test - no WhatsApp send')

    const activity = pipeline.finish({
      ok: Boolean(ai.ok),
      reply: ai.ok ? ai.reply : null,
      error: ai.ok ? null : ai.error || 'AI failed',
      provider: ai.provider || aiProvider,
      question,
      toolCalls: ai.toolCalls || [],
      durationMs: Date.now() - started,
      fallbackFrom: ai.fallbackFrom || null,
      rateLimited: Boolean(ai.rateLimited),
    })

    if (!ai.ok) {
      return res.status(400).json({
        ok: false,
        error: ai.error,
        meta: ai.meta,
        toolCalls: ai.toolCalls || [],
        activityId: activity.id,
        rateLimited: Boolean(ai.rateLimited),
      })
    }
    appendChatHistory(phone, 'assistant', ai.reply)
    return res.json({
      ok: true,
      reply: ai.reply,
      provider: ai.provider || aiProvider,
      phone,
      toolCalls: ai.toolCalls || [],
      activityId: activity.id,
      fallbackFrom: ai.fallbackFrom || null,
      note:
        ai.note ||
        `Local ${ai.provider || aiProvider} test only - no WhatsApp message was sent`,
    })
  } catch (err) {
    const errMessage = err instanceof Error ? err.message : 'AI test failed'
    pipeline.finish({
      ok: false,
      error: errMessage,
      question,
      durationMs: Date.now() - started,
    })
    return res.status(500).json({
      ok: false,
      error: errMessage,
    })
  }
})

app.post('/api/auto-reply/test-tts', async (req, res) => {
  const text = String(req.body?.text || 'Hello from Slotani. This is a voice reply test.').trim()
  const voice = normalizeTtsVoice(req.body?.voice || ttsVoice)
  const provider = normalizeTtsProvider(req.body?.provider || ttsProvider)
  const termsUrl = 'https://console.groq.com/playground?model=canopylabs%2Forpheus-v1-english'
  const prevVoice = ttsVoice
  ttsVoice = voice

  try {
    const speech = await synthesizeReplyAudio(text, { provider })
    if (!speech.ok) {
      lastTtsError = speech.error || 'TTS failed'
      lastTtsErrorAt = nowIso()
      const needsTerms = /terms acceptance/i.test(String(lastTtsError || ''))
      return res.status(400).json({
        ok: false,
        error: speech.error,
        needsTermsAcceptance: needsTerms,
        orpheusTermsUrl: termsUrl,
        provider,
        config: safeConfig(),
      })
    }

    const audioClipId = storeChatAudioClip(speech.buffer, speech.mimeType, 'tts_test')
    speech.buffer = Buffer.alloc(0)
    lastTtsError = null
    lastTtsErrorAt = null

    pushEvent({
      type: 'outgoing_message',
      sender: config.phoneNumberId || 'local',
      recipient: 'tts_test',
      messageId: null,
      messageText: text,
      messageType: 'audio',
      direction: 'outgoing',
      status: 'local_tts_test',
      audioClipId,
      payload: {
        source: 'local_tts_test',
        tts: speech.ttsMeta || { status: 'completed', provider: speech.provider },
        audioClipId,
      },
    })

    return res.json({
      ok: true,
      audioClipId,
      provider: speech.provider,
      model: speech.ttsMeta?.model || null,
      voice: speech.ttsMeta?.voice || voice,
      chunks: speech.ttsMeta?.chunks || 1,
      durationMs: speech.ttsMeta?.durationMs || null,
      note: `TTS test via ${speech.provider} - nothing was sent to WhatsApp`,
      config: safeConfig(),
    })
  } catch (err) {
    lastTtsError = err instanceof Error ? err.message : String(err)
    lastTtsErrorAt = nowIso()
    return res.status(500).json({
      ok: false,
      error: lastTtsError,
      config: safeConfig(),
    })
  } finally {
    ttsVoice = prevVoice
  }
})

app.get('/api/ai-activity', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 40, 80)
  res.json({
    ok: true,
    activities: listAiActivity(limit),
    tools: listSlotaniToolNames(),
  })
})

app.delete('/api/ai-activity', (_req, res) => {
  clearAiActivity()
  broadcastSse({ kind: 'ai_activity_cleared' })
  res.json({ ok: true, activities: [] })
})

app.get('/api/whatsapp/conversations', (_req, res) => {
  /** @type {Map<string, { phone: string, lastText: string | null, lastAt: string | null, count: number, memoryCount: number }>} */
  const map = new Map()

  for (const event of events) {
    if (event.type !== 'incoming_message' && event.type !== 'outgoing_message') continue
    const phone =
      event.type === 'incoming_message'
        ? normalizePhone(event.sender)
        : normalizePhone(event.recipient)
    if (!phone) continue
    const current = map.get(phone) || {
      phone,
      lastText: null,
      lastAt: null,
      count: 0,
      memoryCount: getChatHistory(phone).length,
    }
    current.count += 1
    if (!current.lastAt || event.timestamp >= current.lastAt) {
      current.lastAt = event.timestamp
      current.lastText = event.messageText
    }
    current.memoryCount = getChatHistory(phone).length
    map.set(phone, current)
  }

  // Include phones that only exist in AI memory
  for (const phone of chatHistories.keys()) {
    const hist = chatHistories.get(phone) || []
    const last = hist[hist.length - 1]
    if (!map.has(phone)) {
      map.set(phone, {
        phone,
        lastText: last?.content || null,
        lastAt: last?.timestamp || null,
        count: hist.length,
        memoryCount: hist.length,
      })
    } else {
      const current = map.get(phone)
      current.memoryCount = hist.length
      map.set(phone, current)
    }
  }

  const conversations = [...map.values()].sort((a, b) =>
    String(b.lastAt || '').localeCompare(String(a.lastAt || '')),
  )

  res.json({ conversations, source: 'memory', persisted: true })
})

app.get('/api/whatsapp/memory/:phone', (req, res) => {
  const phone = normalizePhone(req.params.phone)
  if (!phone) {
    return res.status(400).json({ ok: false, error: 'phone is required' })
  }
  const messages = getChatHistory(phone)
  res.json({
    ok: true,
    phone,
    count: messages.length,
    max: MAX_HISTORY_MESSAGES,
    persisted: true,
    messages,
  })
})

app.delete('/api/whatsapp/memory/:phone', (req, res) => {
  const phone = normalizePhone(req.params.phone)
  if (!phone) {
    return res.status(400).json({ ok: false, error: 'phone is required' })
  }
  const cleared = clearChatHistory(phone)
  pushEvent({
    type: 'raw_webhook',
    messageText: `Chat memory cleared for ${phone}`,
    payload: { source: 'memory_clear', phone, cleared },
  })
  res.json({ ok: true, phone, cleared, config: safeConfig() })
})

app.get('/api/whatsapp/audio/:clipId', (req, res) => {
  const clipId = String(req.params.clipId || '').trim()
  const clip = getChatAudioClip(clipId)
  if (!clip) {
    return res.status(404).json({
      ok: false,
      error: 'Audio clip not found or expired (kept in memory for a few hours only)',
    })
  }
  res.setHeader('Content-Type', clip.mimeType || 'audio/ogg')
  res.setHeader('Cache-Control', 'private, max-age=300')
  res.setHeader('Content-Length', String(clip.buffer.byteLength))
  return res.send(clip.buffer)
})

app.get('/api/whatsapp/events', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, MAX_EVENTS)
  const since = typeof req.query.since === 'string' ? req.query.since : null
  let list = events
  if (since) {
    list = events.filter((event) => event.timestamp > since)
  }
  res.json({
    events: list.slice(0, limit),
    messagesSent,
    messagesReceived,
    webhookVerifiedAt,
    source: 'memory',
  })
})

app.get('/api/whatsapp/events/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders?.()

  res.write(`data: ${JSON.stringify({ kind: 'hello', timestamp: nowIso() })}\n\n`)
  sseClients.add(res)

  const heartbeat = setInterval(() => {
    try {
      res.write(`: ping ${Date.now()}\n\n`)
    } catch {
      clearInterval(heartbeat)
      sseClients.delete(res)
    }
  }, 25000)

  req.on('close', () => {
    clearInterval(heartbeat)
    sseClients.delete(res)
  })
})

app.get('/webhooks/whatsapp', (req, res) => {
  const mode = String(req.query['hub.mode'] || '')
  const token = String(req.query['hub.verify_token'] || '')
  const challenge = String(req.query['hub.challenge'] || '')

  if (mode === 'subscribe' && token && token === config.verifyToken) {
    webhookVerifiedAt = nowIso()
    pushEvent({
      type: 'webhook_verification',
      messageText: 'Webhook verified by Meta',
      payload: { mode, challengeReturned: true },
    })
    broadcastSse({ kind: 'health', webhookVerifiedAt })
    return res.status(200).send(challenge)
  }

  console.warn('[webhook] verification failed', { mode, tokenMatched: token === config.verifyToken })
  return res.sendStatus(403)
})

app.post('/webhooks/whatsapp', (req, res) => {
  res.sendStatus(200)
  webhookPostsReceived += 1

  try {
    const body = req.body
    const entryCount = Array.isArray(body?.entry) ? body.entry.length : 0
    const fieldHints = []
    if (Array.isArray(body?.entry)) {
      for (const entry of body.entry) {
        for (const change of entry?.changes || []) {
          if (change?.field) fieldHints.push(change.field)
          if (Array.isArray(change?.value?.messages)) {
            fieldHints.push(`messages:${change.value.messages.length}`)
          }
          if (Array.isArray(change?.value?.statuses)) {
            fieldHints.push(`statuses:${change.value.statuses.length}`)
          }
        }
      }
    }

    console.log('[webhook] POST received', {
      object: body?.object || null,
      entryCount,
      fieldHints,
      totalPosts: webhookPostsReceived,
    })

    pushEvent({
      type: 'raw_webhook',
      payload: body,
      messageText: `Webhook POST received (${fieldHints.join(', ') || 'empty/unknown'})`,
    })
    parseWebhookPayload(body)
  } catch (err) {
    console.error('[webhook] parse error', err instanceof Error ? err.message : err)
  }
})

app.get('/api', (_req, res) => {
  res.json({
    service: 'whatsapp-meta-api',
    health: '/api/whatsapp/health',
    instagramHealth: '/api/instagram/health',
    webhook: '/webhooks/whatsapp',
    instagramWebhook: '/webhooks/instagram',
    publicBase: '/api/lab/public-base',
  })
})

app.get('/', (_req, res) => {
  res.json({
    service: 'whatsapp-meta-api',
    note: 'API-only. Point the web app VITE_API_BASE at this host. Meta webhooks use this host.',
    health: '/api/whatsapp/health',
    instagramHealth: '/api/instagram/health',
    webhook: '/webhooks/whatsapp',
    instagramWebhook: '/webhooks/instagram',
  })
})

app.listen(PORT, () => {
  console.log(`WhatsApp / Instagram API listening on http://localhost:${PORT}`)
  console.log(`WhatsApp webhook: http://localhost:${PORT}/webhooks/whatsapp`)
  console.log(`Instagram webhook: http://localhost:${PORT}/webhooks/instagram`)
  console.log(`WhatsApp configured: ${Boolean(config.accessToken && config.phoneNumberId)}`)
  console.log(
    `Instagram configured: ${Boolean(instagramApi.safeConfig().hasAccessToken && instagramApi.safeConfig().igUserId)}`,
  )
})
