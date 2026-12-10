/** AI activity traces for the WhatsApp lab UI (memory + disk). */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = path.join(__dirname, 'data')
const ACTIVITY_FILE = path.join(DATA_DIR, 'ai-activity.json')
const MAX_ENTRIES = 80

/** @type {Array<Record<string, unknown>>} */
const entries = []

function makeId() {
  return `ai_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
}

function loadFromDisk() {
  try {
    if (!fs.existsSync(ACTIVITY_FILE)) return
    const raw = JSON.parse(fs.readFileSync(ACTIVITY_FILE, 'utf8'))
    if (!Array.isArray(raw)) return
    entries.length = 0
    for (const item of raw.slice(0, MAX_ENTRIES)) {
      if (item && typeof item === 'object') entries.push(item)
    }
  } catch {
    // ignore
  }
}

let saveTimer = null
function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })
      fs.writeFileSync(ACTIVITY_FILE, JSON.stringify(entries, null, 2), 'utf8')
    } catch (err) {
      console.warn('[ai-activity] save failed', err instanceof Error ? err.message : err)
    }
  }, 200)
}

loadFromDisk()

/**
 * @param {object} partial
 */
export function recordAiActivity(partial) {
  const existingIdx = entries.findIndex((e) => e.id === partial.id)
  const prev = existingIdx >= 0 ? entries[existingIdx] : null

  const entry = {
    id: partial.id || makeId(),
    timestamp: partial.timestamp || prev?.timestamp || new Date().toISOString(),
    phone: partial.phone !== undefined ? partial.phone : prev?.phone ?? null,
    source: partial.source || prev?.source || 'unknown',
    provider: partial.provider !== undefined ? partial.provider : prev?.provider ?? null,
    question: partial.question !== undefined ? partial.question : prev?.question ?? null,
    reply: partial.reply !== undefined ? partial.reply : prev?.reply ?? null,
    ok: partial.ok !== undefined ? Boolean(partial.ok) : Boolean(prev?.ok),
    error: partial.error !== undefined ? partial.error : prev?.error ?? null,
    toolCalls: Array.isArray(partial.toolCalls)
      ? partial.toolCalls
      : Array.isArray(prev?.toolCalls)
        ? prev.toolCalls
        : [],
    durationMs:
      typeof partial.durationMs === 'number'
        ? partial.durationMs
        : typeof prev?.durationMs === 'number'
          ? prev.durationMs
          : null,
    fallbackFrom:
      partial.fallbackFrom !== undefined ? partial.fallbackFrom : prev?.fallbackFrom ?? null,
    rateLimited:
      partial.rateLimited !== undefined ? Boolean(partial.rateLimited) : Boolean(prev?.rateLimited),
    pending: partial.pending !== undefined ? Boolean(partial.pending) : Boolean(prev?.pending),
    steps: Array.isArray(partial.steps) ? partial.steps : Array.isArray(prev?.steps) ? prev.steps : [],
    progressPercent:
      typeof partial.progressPercent === 'number'
        ? partial.progressPercent
        : typeof prev?.progressPercent === 'number'
          ? prev.progressPercent
          : 0,
    currentStep:
      partial.currentStep !== undefined ? partial.currentStep : prev?.currentStep ?? null,
    currentStepLabel:
      partial.currentStepLabel !== undefined
        ? partial.currentStepLabel
        : prev?.currentStepLabel ?? null,
    responseMode:
      partial.responseMode !== undefined ? partial.responseMode : prev?.responseMode ?? null,
    delivery: partial.delivery !== undefined ? partial.delivery : prev?.delivery ?? null,
    streaming:
      partial.streaming !== undefined ? Boolean(partial.streaming) : Boolean(prev?.streaming),
  }
  if (existingIdx >= 0) {
    entries[existingIdx] = entry
  } else {
    entries.unshift(entry)
  }
  if (entries.length > MAX_ENTRIES) entries.length = MAX_ENTRIES
  scheduleSave()
  return entry
}

export function listAiActivity(limit = 40) {
  const n = Math.min(Math.max(Number(limit) || 40, 1), MAX_ENTRIES)
  return entries.slice(0, n)
}

export function clearAiActivity() {
  entries.length = 0
  scheduleSave()
}
