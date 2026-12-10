/**
 * Transcribe WhatsApp voice audio with Groq Whisper Large v3.
 * Temporary files are written only for multipart upload and deleted afterward.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const TMP_DIR = path.join(__dirname, 'data', 'tmp-audio')

const GROQ_TRANSCRIPTIONS_URL = 'https://api.groq.com/openai/v1/audio/transcriptions'
const DEFAULT_MODEL = 'whisper-large-v3'
const DEFAULT_TIMEOUT_MS = 60_000
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024

const ALLOWED_MIME_TYPES = new Set([
  'audio/ogg',
  'audio/opus',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/m4a',
  'audio/x-m4a',
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/webm',
  'audio/flac',
  'audio/aac',
  'application/ogg',
])

/**
 * @param {string} mimeType
 */
function extensionForMime(mimeType) {
  const mime = String(mimeType || '').toLowerCase()
  if (mime.includes('ogg') || mime.includes('opus')) return 'ogg'
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3'
  if (mime.includes('mp4') || mime.includes('m4a')) return 'm4a'
  if (mime.includes('wav')) return 'wav'
  if (mime.includes('webm')) return 'webm'
  if (mime.includes('flac')) return 'flac'
  if (mime.includes('aac')) return 'aac'
  return 'ogg'
}

/**
 * @param {string} mimeType
 */
export function isSupportedAudioMimeType(mimeType) {
  const base = String(mimeType || '')
    .split(';')[0]
    .trim()
    .toLowerCase()
  if (!base) return false
  if (ALLOWED_MIME_TYPES.has(base)) return true
  return base.startsWith('audio/')
}

/**
 * @param {object} opts
 * @param {Buffer} opts.buffer
 * @param {string} [opts.mimeType]
 * @param {string} [opts.filename]
 * @param {string} opts.groqApiKey
 * @param {string} [opts.model]
 * @param {string} [opts.language]
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.maxBytes]
 * @returns {Promise<{ ok: true, text: string, model: string, durationMs: number } | { ok: false, error: string, code?: string, status?: number, rateLimited?: boolean }>}
 */
export async function transcribeAudioWithGroq(opts) {
  const groqApiKey = String(opts.groqApiKey || '').trim()
  const model = String(opts.model || process.env.GROQ_WHISPER_MODEL || DEFAULT_MODEL).trim() || DEFAULT_MODEL
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : DEFAULT_MAX_BYTES
  const buffer = opts.buffer
  const mimeType = String(opts.mimeType || 'audio/ogg').split(';')[0].trim() || 'audio/ogg'

  if (!groqApiKey) {
    return {
      ok: false,
      error: 'GROQ_API_KEY is not configured for voice transcription',
      code: 'GROQ_NOT_CONFIGURED',
    }
  }
  if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) {
    return { ok: false, error: 'Audio buffer is empty', code: 'EMPTY_AUDIO' }
  }
  if (buffer.byteLength > maxBytes) {
    return {
      ok: false,
      error: `Audio file too large (${buffer.byteLength} bytes; max ${maxBytes})`,
      code: 'MEDIA_TOO_LARGE',
    }
  }
  if (!isSupportedAudioMimeType(mimeType)) {
    return {
      ok: false,
      error: `Unsupported audio format: ${mimeType}`,
      code: 'UNSUPPORTED_FORMAT',
    }
  }

  const filename =
    String(opts.filename || '').trim() ||
    `whatsapp-voice.${extensionForMime(mimeType)}`

  if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true })
  const tmpPath = path.join(
    TMP_DIR,
    `voice_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${extensionForMime(mimeType)}`,
  )

  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    fs.writeFileSync(tmpPath, buffer)

    const form = new FormData()
    const blob = new Blob([new Uint8Array(buffer)], { type: mimeType })
    form.append('file', blob, filename)
    form.append('model', model)
    form.append('response_format', 'json')
    if (opts.language) form.append('language', String(opts.language))

    const response = await fetch(GROQ_TRANSCRIPTIONS_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${groqApiKey}`,
      },
      body: form,
      signal: controller.signal,
    })

    const raw = await response.text()
    let body = null
    try {
      body = raw ? JSON.parse(raw) : null
    } catch {
      body = { raw }
    }

    if (!response.ok) {
      const message =
        body?.error?.message ||
        body?.message ||
        `Groq transcription failed (${response.status})`
      return {
        ok: false,
        error: message,
        code: response.status === 429 ? 'RATE_LIMITED' : 'GROQ_TRANSCRIBE_FAILED',
        status: response.status,
        rateLimited: response.status === 429,
      }
    }

    const text = String(body?.text || '').trim()
    if (!text) {
      return { ok: false, error: 'Transcription returned empty text', code: 'EMPTY_TRANSCRIPTION' }
    }

    return {
      ok: true,
      text,
      model,
      durationMs: Date.now() - started,
    }
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { ok: false, error: 'Groq transcription timed out', code: 'TIMEOUT' }
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      code: 'GROQ_TRANSCRIBE_ERROR',
    }
  } finally {
    clearTimeout(timer)
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
    } catch {
      // ignore cleanup errors
    }
  }
}

export const VOICE_FALLBACK_REPLY =
  "Sorry, I couldn't understand your voice message. Could you please try again or send your message as text?"

export { DEFAULT_MODEL as GROQ_WHISPER_DEFAULT_MODEL }
