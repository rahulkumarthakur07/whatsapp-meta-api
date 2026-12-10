/**
 * Short-lived in-memory audio clips for Chat UI playback.
 * Not permanent storage — oldest clips are evicted by count and TTL.
 */

const MAX_CLIPS = 40
const TTL_MS = 2 * 60 * 60 * 1000

/**
 * @typedef {{ buffer: Buffer, mimeType: string, createdAt: number, label?: string }} AudioClip
 */

/** @type {Map<string, AudioClip>} */
const clips = new Map()

function makeClipId() {
  return `aud_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
}

function evictExpired() {
  const now = Date.now()
  for (const [id, clip] of clips) {
    if (now - clip.createdAt > TTL_MS) clips.delete(id)
  }
  while (clips.size > MAX_CLIPS) {
    const oldest = clips.keys().next().value
    if (!oldest) break
    clips.delete(oldest)
  }
}

/**
 * @param {Buffer} buffer
 * @param {string} mimeType
 * @param {string} [label]
 * @returns {string | null} clip id
 */
export function storeChatAudioClip(buffer, mimeType, label) {
  if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) return null
  evictExpired()
  const id = makeClipId()
  clips.set(id, {
    buffer: Buffer.from(buffer),
    mimeType: String(mimeType || 'audio/ogg').split(';')[0].trim() || 'audio/ogg',
    createdAt: Date.now(),
    label: label || undefined,
  })
  return id
}

/**
 * @param {string} clipId
 * @returns {AudioClip | null}
 */
export function getChatAudioClip(clipId) {
  evictExpired()
  const id = String(clipId || '').trim()
  if (!id) return null
  return clips.get(id) || null
}

export function chatAudioClipStats() {
  evictExpired()
  return { count: clips.size, max: MAX_CLIPS, ttlMs: TTL_MS }
}
