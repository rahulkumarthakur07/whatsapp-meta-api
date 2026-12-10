/**
 * Local Piper TTS (project-bundled binary under server/bin/piper).
 * English voice works reliably; Hindi onnx may crash on some Piper builds.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { convertWavToOggOpus } from './groqTts.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PIPER_DIR = path.join(__dirname, 'bin', 'piper')
const PIPER_BIN = path.join(PIPER_DIR, 'piper')
const VOICES_DIR = path.join(PIPER_DIR, 'voices')
const TMP_DIR = path.join(__dirname, 'data', 'tmp-audio')

const DEFAULT_EN_MODEL = path.join(VOICES_DIR, 'en_US-lessac-medium.onnx')
const DEFAULT_HI_MODEL = path.join(VOICES_DIR, 'hi_IN-rohan-medium.onnx')

function hasDevanagari(text) {
  return /[\u0900-\u097F]/.test(String(text || ''))
}

export function piperAvailable() {
  return (
    fs.existsSync(PIPER_BIN) &&
    (fs.existsSync(DEFAULT_EN_MODEL) || fs.existsSync(DEFAULT_HI_MODEL))
  )
}

function pickModel(text) {
  // Hindi onnx currently crashes on this Piper build with Devanagari; prefer EN for Latin.
  // Keep HI path for future/compatible builds via PIPER_FORCE_HI=1.
  if (process.env.PIPER_FORCE_HI === '1' && hasDevanagari(text) && fs.existsSync(DEFAULT_HI_MODEL)) {
    return { model: DEFAULT_HI_MODEL, voice: 'hi_IN-rohan-medium' }
  }
  if (fs.existsSync(DEFAULT_EN_MODEL)) {
    return { model: DEFAULT_EN_MODEL, voice: 'en_US-lessac-medium' }
  }
  if (fs.existsSync(DEFAULT_HI_MODEL)) {
    return { model: DEFAULT_HI_MODEL, voice: 'hi_IN-rohan-medium' }
  }
  return null
}

/**
 * @param {string} text
 * @returns {Promise<{ ok: true, buffer: Buffer, mimeType: string, filename: string, provider: string, voice: string } | { ok: false, error: string }>}
 */
export async function synthesizeSpeechWithPiper(text) {
  const input = String(text || '').replace(/\s+/g, ' ').trim()
  if (!input) return { ok: false, error: 'Empty text for Piper TTS' }
  if (!fs.existsSync(PIPER_BIN)) {
    return { ok: false, error: 'Piper binary not found under server/bin/piper' }
  }
  const picked = pickModel(input)
  if (!picked) return { ok: false, error: 'No Piper voice model found under server/bin/piper/voices' }

  // Devanagari + English Piper sounds bad; skip so caller can use gTTS.
  if (hasDevanagari(input) && picked.voice.startsWith('en_')) {
    return {
      ok: false,
      error: 'Piper English voice skipped for Devanagari text (use gTTS)',
      code: 'SKIP_DEVANAGARI',
    }
  }

  if (!fs.existsSync(TMP_DIR)) fs.mkdirSync(TMP_DIR, { recursive: true })
  const id = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
  const wavPath = path.join(TMP_DIR, `piper_${id}.wav`)

  try {
    await new Promise((resolve, reject) => {
      const child = spawn(
        PIPER_BIN,
        ['--model', picked.model, '--output_file', wavPath],
        {
          cwd: PIPER_DIR,
          env: { ...process.env, LD_LIBRARY_PATH: `${PIPER_DIR}:${process.env.LD_LIBRARY_PATH || ''}` },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      )
      let stderr = ''
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error('Piper timed out'))
      }, 60_000)
      child.stderr.on('data', (c) => {
        stderr += String(c)
      })
      child.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (code === 0 && fs.existsSync(wavPath)) resolve(true)
        else reject(new Error(stderr.slice(-400) || `Piper exit ${code}`))
      })
      child.stdin.write(input.slice(0, 1200))
      child.stdin.end()
    })

    const wav = fs.readFileSync(wavPath)
    const ogg = await convertWavToOggOpus(wav)
    if (!ogg.ok) {
      // WhatsApp accepts wav poorly; still try returning wav as last resort as mpeg path won't work
      return { ok: false, error: ogg.error || 'Piper WAV→OGG failed' }
    }
    return {
      ok: true,
      buffer: ogg.buffer,
      mimeType: ogg.mimeType || 'audio/ogg',
      filename: 'reply.ogg',
      provider: 'piper',
      voice: picked.voice,
    }
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    try {
      if (fs.existsSync(wavPath)) fs.unlinkSync(wavPath)
    } catch {
      // ignore
    }
  }
}
