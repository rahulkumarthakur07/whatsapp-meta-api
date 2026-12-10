/**
 * Groq Orpheus Text-to-Speech.
 * Model max input is 200 characters; long replies are chunked and WAV parts merged.
 * Output is WAV only from Groq; WhatsApp needs OGG/Opus (converted separately).
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const TMP_DIR = path.join(__dirname, 'data', 'tmp-audio')

const GROQ_SPEECH_URL = 'https://api.groq.com/openai/v1/audio/speech'
export const GROQ_TTS_DEFAULT_MODEL = 'canopylabs/orpheus-v1-english'
export const GROQ_TTS_DEFAULT_VOICE = 'hannah'
export const GROQ_TTS_MAX_CHARS = 200
export const GROQ_TTS_VOICES = ['autumn', 'diana', 'hannah', 'austin', 'daniel', 'troy']

const DEFAULT_TIMEOUT_MS = 45_000
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024

/**
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string[]}
 */
export function splitTextForTts(text, maxChars = GROQ_TTS_MAX_CHARS) {
  const cleaned = String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return []
  if (cleaned.length <= maxChars) return [cleaned]

  /** @type {string[]} */
  const chunks = []
  let remaining = cleaned
  while (remaining.length > 0) {
    if (remaining.length <= maxChars) {
      chunks.push(remaining)
      break
    }
    let cut = remaining.lastIndexOf(' ', maxChars)
    if (cut < Math.floor(maxChars * 0.4)) cut = maxChars
    const piece = remaining.slice(0, cut).trim()
    if (!piece) {
      chunks.push(remaining.slice(0, maxChars))
      remaining = remaining.slice(maxChars).trim()
      continue
    }
    chunks.push(piece)
    remaining = remaining.slice(cut).trim()
  }
  return chunks
}

/**
 * Concatenate standard PCM WAV buffers (same format assumed from Orpheus).
 * @param {Buffer[]} parts
 * @returns {Buffer}
 */
export function mergeWavBuffers(parts) {
  const valid = (parts || []).filter((b) => Buffer.isBuffer(b) && b.byteLength > 44)
  if (valid.length === 0) throw new Error('No WAV parts to merge')
  if (valid.length === 1) return valid[0]

  const header = Buffer.from(valid[0].subarray(0, 44))
  /** @type {Buffer[]} */
  const dataParts = []
  let dataSize = 0
  for (const part of valid) {
    const data = part.subarray(44)
    dataParts.push(data)
    dataSize += data.byteLength
  }

  header.writeUInt32LE(36 + dataSize, 4)
  header.writeUInt32LE(dataSize, 40)
  return Buffer.concat([header, ...dataParts])
}

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {number} timeoutMs
 */
function runCommand(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${cmd} timed out`))
    }, timeoutMs)
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk)
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve({ ok: true })
      else reject(new Error(`${cmd} failed (${code}): ${stderr.slice(-400)}`))
    })
  })
}

/**
 * Convert WAV buffer to mono OGG/Opus for WhatsApp voice notes.
 * @param {Buffer} wavBuffer
 * @param {{ timeoutMs?: number }} [opts]
 */
export async function convertWavToOggOpus(wavBuffer, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS
  if (!Buffer.isBuffer(wavBuffer) || wavBuffer.byteLength < 44) {
    return { ok: false, error: 'Invalid WAV buffer', code: 'INVALID_WAV' }
  }

  if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true })
  const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  const wavPath = path.join(TMP_DIR, `tts_${id}.wav`)
  const oggPath = path.join(TMP_DIR, `tts_${id}.ogg`)

  try {
    fs.writeFileSync(wavPath, wavBuffer)
    await runCommand(
      'ffmpeg',
      [
        '-y',
        '-i',
        wavPath,
        '-ac',
        '1',
        '-c:a',
        'libopus',
        '-b:a',
        '32k',
        '-application',
        'voip',
        oggPath,
      ],
      timeoutMs,
    )
    const buffer = fs.readFileSync(oggPath)
    if (!buffer.byteLength) {
      return { ok: false, error: 'ffmpeg produced empty OGG', code: 'CONVERT_EMPTY' }
    }
    return {
      ok: true,
      buffer,
      mimeType: 'audio/ogg',
      filename: 'reply.ogg',
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      code: 'CONVERT_FAILED',
    }
  } finally {
    for (const p of [wavPath, oggPath]) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p)
      } catch {
        // ignore
      }
    }
  }
}

/**
 * @param {object} opts
 * @param {string} opts.text
 * @param {string} opts.groqApiKey
 * @param {string} [opts.model]
 * @param {string} [opts.voice]
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.maxBytes]
 * @returns {Promise<{ ok: true, buffer: Buffer, mimeType: string, model: string, voice: string, chunks: number, durationMs: number } | { ok: false, error: string, code?: string, status?: number, rateLimited?: boolean }>}
 */
export async function synthesizeSpeechWithGroq(opts) {
  const groqApiKey = String(opts.groqApiKey || '').trim()
  const model =
    String(opts.model || process.env.GROQ_TTS_MODEL || GROQ_TTS_DEFAULT_MODEL).trim() ||
    GROQ_TTS_DEFAULT_MODEL
  const voiceRaw = String(opts.voice || process.env.GROQ_TTS_VOICE || GROQ_TTS_DEFAULT_VOICE)
    .trim()
    .toLowerCase()
  const voice = GROQ_TTS_VOICES.includes(voiceRaw) ? voiceRaw : GROQ_TTS_DEFAULT_VOICE
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : DEFAULT_MAX_BYTES
  const text = String(opts.text || '').trim()

  if (!groqApiKey) {
    return { ok: false, error: 'GROQ_API_KEY is not configured for TTS', code: 'GROQ_NOT_CONFIGURED' }
  }
  if (!text) {
    return { ok: false, error: 'Empty text for TTS', code: 'EMPTY_TEXT' }
  }

  const chunks = splitTextForTts(text, GROQ_TTS_MAX_CHARS)
  if (chunks.length === 0) {
    return { ok: false, error: 'Empty text for TTS', code: 'EMPTY_TEXT' }
  }

  const started = Date.now()
  /** @type {Buffer[]} */
  const wavParts = []

  try {
    for (const chunk of chunks) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await fetch(GROQ_SPEECH_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${groqApiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            input: chunk,
            voice,
            response_format: 'wav',
          }),
          signal: controller.signal,
        })

        if (!response.ok) {
          const raw = await response.text()
          let message = `Groq TTS failed (${response.status})`
          try {
            const parsed = JSON.parse(raw)
            message = parsed?.error?.message || parsed?.message || message
          } catch {
            if (raw) message = raw.slice(0, 240)
          }
          return {
            ok: false,
            error: message,
            code: response.status === 429 ? 'RATE_LIMITED' : 'GROQ_TTS_FAILED',
            status: response.status,
            rateLimited: response.status === 429,
          }
        }

        const arrayBuffer = await response.arrayBuffer()
        const part = Buffer.from(arrayBuffer)
        if (part.byteLength < 44) {
          return { ok: false, error: 'Groq TTS returned empty/invalid WAV', code: 'EMPTY_AUDIO' }
        }
        wavParts.push(part)
      } finally {
        clearTimeout(timer)
      }
    }

    const merged = mergeWavBuffers(wavParts)
    if (merged.byteLength > maxBytes) {
      return {
        ok: false,
        error: `TTS audio too large (${merged.byteLength} bytes)`,
        code: 'AUDIO_TOO_LARGE',
      }
    }

    return {
      ok: true,
      buffer: merged,
      mimeType: 'audio/wav',
      model,
      voice,
      chunks: wavParts.length,
      durationMs: Date.now() - started,
    }
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { ok: false, error: 'Groq TTS timed out', code: 'TIMEOUT' }
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      code: 'GROQ_TTS_ERROR',
    }
  }
}
