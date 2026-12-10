/**
 * Download WhatsApp Cloud API media by media ID.
 * Meta returns a short-lived URL that still requires the access token.
 */

const DEFAULT_MAX_BYTES = 16 * 1024 * 1024
const DEFAULT_TIMEOUT_MS = 30_000

/**
 * @param {object} opts
 * @param {string} opts.mediaId
 * @param {string} opts.accessToken
 * @param {string} [opts.apiVersion]
 * @param {number} [opts.maxBytes]
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{ ok: true, buffer: Buffer, mimeType: string, fileSize: number, mediaUrlHost: string } | { ok: false, error: string, code?: string, status?: number }>}
 */
export async function downloadWhatsAppMedia(opts) {
  const mediaId = String(opts.mediaId || '').trim()
  const accessToken = String(opts.accessToken || '').trim()
  const apiVersion = String(opts.apiVersion || 'v21.0').replace(/^\/+|\/+$/g, '')
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : DEFAULT_MAX_BYTES
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS

  if (!mediaId) return { ok: false, error: 'mediaId is required', code: 'INVALID_MEDIA_ID' }
  if (!accessToken) {
    return { ok: false, error: 'WhatsApp access token is not configured', code: 'NOT_CONFIGURED' }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const metaRes = await fetch(`https://graph.facebook.com/${apiVersion}/${encodeURIComponent(mediaId)}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    })
    const metaText = await metaRes.text()
    let metaBody = null
    try {
      metaBody = metaText ? JSON.parse(metaText) : null
    } catch {
      metaBody = null
    }

    if (!metaRes.ok) {
      const message =
        metaBody?.error?.message ||
        `Failed to resolve WhatsApp media (${metaRes.status})`
      return {
        ok: false,
        error: message,
        code: metaRes.status === 404 ? 'MEDIA_EXPIRED' : 'MEDIA_LOOKUP_FAILED',
        status: metaRes.status,
      }
    }

    const mediaUrl = String(metaBody?.url || '').trim()
    if (!mediaUrl) {
      return { ok: false, error: 'WhatsApp media URL missing from Graph response', code: 'MEDIA_URL_MISSING' }
    }

    let mediaUrlHost = ''
    try {
      mediaUrlHost = new URL(mediaUrl).host
    } catch {
      mediaUrlHost = 'unknown'
    }

    const fileRes = await fetch(mediaUrl, {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: controller.signal,
    })

    if (!fileRes.ok) {
      return {
        ok: false,
        error: `WhatsApp media download failed (${fileRes.status})`,
        code: fileRes.status === 403 || fileRes.status === 404 ? 'MEDIA_EXPIRED' : 'MEDIA_DOWNLOAD_FAILED',
        status: fileRes.status,
      }
    }

    const contentLength = Number(fileRes.headers.get('content-length') || 0)
    if (contentLength > maxBytes) {
      return {
        ok: false,
        error: `Audio file too large (${contentLength} bytes; max ${maxBytes})`,
        code: 'MEDIA_TOO_LARGE',
        status: 413,
      }
    }

    const arrayBuffer = await fileRes.arrayBuffer()
    const buffer = Buffer.from(arrayBuffer)
    if (buffer.byteLength === 0) {
      return { ok: false, error: 'Downloaded audio was empty', code: 'MEDIA_EMPTY' }
    }
    if (buffer.byteLength > maxBytes) {
      return {
        ok: false,
        error: `Audio file too large (${buffer.byteLength} bytes; max ${maxBytes})`,
        code: 'MEDIA_TOO_LARGE',
        status: 413,
      }
    }

    const mimeType =
      String(metaBody?.mime_type || fileRes.headers.get('content-type') || 'application/octet-stream')
        .split(';')[0]
        .trim() || 'application/octet-stream'

    return {
      ok: true,
      buffer,
      mimeType,
      fileSize: buffer.byteLength,
      mediaUrlHost,
    }
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { ok: false, error: 'WhatsApp media download timed out', code: 'TIMEOUT' }
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      code: 'MEDIA_DOWNLOAD_ERROR',
    }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Upload binary media to WhatsApp Cloud API.
 * Returns a media ID (not a URL) for use in message sends.
 *
 * @param {object} opts
 * @param {Buffer} opts.buffer
 * @param {string} opts.mimeType
 * @param {string} [opts.filename]
 * @param {string} opts.accessToken
 * @param {string} opts.phoneNumberId
 * @param {string} [opts.apiVersion]
 * @param {number} [opts.timeoutMs]
 * @returns {Promise<{ ok: true, mediaId: string } | { ok: false, error: string, code?: string, status?: number, meta?: unknown }>}
 */
export async function uploadWhatsAppMedia(opts) {
  const accessToken = String(opts.accessToken || '').trim()
  const phoneNumberId = String(opts.phoneNumberId || '').trim()
  const apiVersion = String(opts.apiVersion || 'v21.0').replace(/^\/+|\/+$/g, '')
  const mimeType = String(opts.mimeType || 'audio/ogg').split(';')[0].trim() || 'audio/ogg'
  const filename = String(opts.filename || 'audio.ogg').trim() || 'audio.ogg'
  const buffer = opts.buffer
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS

  if (!accessToken) {
    return { ok: false, error: 'WhatsApp access token is not configured', code: 'NOT_CONFIGURED' }
  }
  if (!phoneNumberId) {
    return { ok: false, error: 'WhatsApp phone number ID is not configured', code: 'NOT_CONFIGURED' }
  }
  if (!Buffer.isBuffer(buffer) || buffer.byteLength === 0) {
    return { ok: false, error: 'Media buffer is empty', code: 'EMPTY_MEDIA' }
  }
  if (buffer.byteLength > DEFAULT_MAX_BYTES) {
    return {
      ok: false,
      error: `Media too large (${buffer.byteLength} bytes)`,
      code: 'MEDIA_TOO_LARGE',
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const form = new FormData()
    form.append('messaging_product', 'whatsapp')
    form.append('type', mimeType)
    form.append('file', new Blob([new Uint8Array(buffer)], { type: mimeType }), filename)

    const response = await fetch(
      `https://graph.facebook.com/${apiVersion}/${encodeURIComponent(phoneNumberId)}/media`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
        body: form,
        signal: controller.signal,
      },
    )

    const text = await response.text()
    let body = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = { raw: text }
    }

    if (!response.ok) {
      return {
        ok: false,
        error: body?.error?.message || `WhatsApp media upload failed (${response.status})`,
        code: 'MEDIA_UPLOAD_FAILED',
        status: response.status,
        meta: body,
      }
    }

    const mediaId = String(body?.id || '').trim()
    if (!mediaId) {
      return {
        ok: false,
        error: 'WhatsApp media upload returned no media ID',
        code: 'MEDIA_ID_MISSING',
        meta: body,
      }
    }

    return { ok: true, mediaId }
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { ok: false, error: 'WhatsApp media upload timed out', code: 'TIMEOUT' }
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      code: 'MEDIA_UPLOAD_ERROR',
    }
  } finally {
    clearTimeout(timer)
  }
}
