/**
 * Local/demo TTS fallback when Groq Orpheus is unavailable (e.g. terms not accepted).
 * Uses Google Translate TTS (unofficial) → MP3, then ffmpeg → OGG/Opus for WhatsApp voice notes.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const TMP_DIR = path.join(__dirname, 'data', 'tmp-audio')
const MAX_CHUNK = 180
const TIMEOUT_MS = 45_000

function runCommand(cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${cmd} timed out`))
    }, timeoutMs)
    child.stderr.on('data', (c) => {
      stderr += String(c)
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve(true)
      else reject(new Error(`${cmd} failed (${code}): ${stderr.slice(-300)}`))
    })
  })
}

function detectLang(text) {
  return /[\u0900-\u097F]/.test(String(text || '')) ? 'ne' : 'en'
}

function splitChunks(text, maxChars = MAX_CHUNK) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim()
  if (!cleaned) return []
  if (cleaned.length <= maxChars) return [cleaned]
  /** @type {string[]} */
  const out = []
  let rest = cleaned
  while (rest.length) {
    if (rest.length <= maxChars) {
      out.push(rest)
      break
    }
    let cut = rest.lastIndexOf(' ', maxChars)
    if (cut < maxChars * 0.4) cut = maxChars
    out.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  return out.filter(Boolean)
}

async function fetchGttsMp3(chunk, lang) {
  const url = new URL('https://translate.google.com/translate_tts')
  url.searchParams.set('ie', 'UTF-8')
  url.searchParams.set('client', 'tw-ob')
  url.searchParams.set('tl', lang)
  url.searchParams.set('q', chunk)

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        Accept: 'audio/mpeg,*/*',
      },
      signal: controller.signal,
    })
    if (!res.ok) {
      return { ok: false, error: `Fallback TTS HTTP ${res.status}` }
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.byteLength < 100) {
      return { ok: false, error: 'Fallback TTS returned empty audio' }
    }
    return { ok: true, buffer: buf }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    clearTimeout(timer)
  }
}

async function mp3ToOggOpus(mp3Buffer) {
  if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true })
  const id = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
  const mp3Path = path.join(TMP_DIR, `fb_${id}.mp3`)
  const oggPath = path.join(TMP_DIR, `fb_${id}.ogg`)
  try {
    fs.writeFileSync(mp3Path, mp3Buffer)
    await runCommand(
      'ffmpeg',
      ['-y', '-i', mp3Path, '-ac', '1', '-c:a', 'libopus', '-b:a', '32k', '-application', 'voip', oggPath],
      TIMEOUT_MS,
    )
    const buffer = fs.readFileSync(oggPath)
    if (!buffer.byteLength) return { ok: false, error: 'ffmpeg empty OGG' }
    return { ok: true, buffer, mimeType: 'audio/ogg', filename: 'reply.ogg' }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    for (const p of [mp3Path, oggPath]) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p)
      } catch {
        // ignore
      }
    }
  }
}

/**
 * @param {string} text
 * @returns {Promise<{ ok: true, buffer: Buffer, mimeType: string, filename: string, provider: string, lang: string, chunks: number } | { ok: false, error: string }>}
 */
export async function synthesizeSpeechFallback(text) {
  const chunks = splitChunks(text)
  if (!chunks.length) return { ok: false, error: 'Empty text for fallback TTS' }

  const lang = detectLang(text)
  /** @type {Buffer[]} */
  const mp3Parts = []
  for (const chunk of chunks) {
    const part = await fetchGttsMp3(chunk, lang)
    if (!part.ok) return part
    mp3Parts.push(part.buffer)
  }

  const mergedMp3 = Buffer.concat(mp3Parts)
  const ogg = await mp3ToOggOpus(mergedMp3)
  if (!ogg.ok) {
    // WhatsApp also accepts MP3 if opus convert fails
    return {
      ok: true,
      buffer: mergedMp3,
      mimeType: 'audio/mpeg',
      filename: 'reply.mp3',
      provider: 'gtts_fallback',
      lang,
      chunks: chunks.length,
    }
  }

  return {
    ok: true,
    buffer: ogg.buffer,
    mimeType: ogg.mimeType,
    filename: ogg.filename || 'reply.ogg',
    provider: 'gtts_fallback',
    lang,
    chunks: chunks.length,
  }
}
