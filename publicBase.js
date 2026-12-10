/**
 * Resolve the public origin this lab is hosted on.
 * Prefer the browser Origin (X-Lab-Public-Origin), then proxy headers, then Host.
 * Never let localhost win when a real public domain is known.
 */

import { AsyncLocalStorage } from 'node:async_hooks'

/** @type {AsyncLocalStorage<{ publicBaseUrl: string }>} */
export const publicBaseContext = new AsyncLocalStorage()

/**
 * @param {string | undefined | null} value
 */
export function normalizeOrigin(value) {
  if (!value || typeof value !== 'string') return ''
  try {
    const u = new URL(value.trim())
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.origin.replace(/\/$/, '')
  } catch {
    return ''
  }
}

/**
 * @param {string | undefined | null} value
 */
export function isLocalOrigin(value) {
  const origin = normalizeOrigin(value) || String(value || '').replace(/\/$/, '')
  if (!origin) return true
  try {
    const host = new URL(origin).hostname
    return host === 'localhost' || host === '127.0.0.1' || host === '::1'
  } catch {
    return /^(localhost|127\.0\.0\.1|::1)(:\d+)?$/i.test(origin)
  }
}

/**
 * Pick the best public base from candidates (first non-local wins, else first non-empty).
 * @param {...(string | undefined | null)} candidates
 */
export function pickBestPublicBase(...candidates) {
  /** @type {string[]} */
  const normalized = []
  for (const c of candidates) {
    const n = normalizeOrigin(c)
    if (n) normalized.push(n)
  }
  const publicOne = normalized.find((o) => !isLocalOrigin(o))
  if (publicOne) return publicOne
  return normalized[0] || ''
}

/**
 * @param {import('express').Request} req
 */
export function detectPublicBaseFromRequest(req) {
  const fromLab = normalizeOrigin(req.get('x-lab-public-origin'))
  if (fromLab) return fromLab

  const fromOrigin = normalizeOrigin(req.get('origin'))
  if (fromOrigin) return fromOrigin

  const referer = req.get('referer')
  if (referer) {
    const fromReferer = normalizeOrigin(referer)
    if (fromReferer) return fromReferer
  }

  const forwardedHost = String(req.get('x-forwarded-host') || '')
    .split(',')[0]
    .trim()
  const host = forwardedHost || String(req.get('host') || '').trim()
  if (!host) return ''

  // If Host is only the internal Node bind (localhost:3001) behind a reverse proxy
  // without X-Forwarded-Host, do not treat that as the public site domain.
  if (/^(localhost|127\.0\.0\.1|::1)(:\d+)?$/i.test(host) && !forwardedHost) {
    return ''
  }

  const forwardedProto = String(req.get('x-forwarded-proto') || '')
    .split(',')[0]
    .trim()
    .toLowerCase()
  const proto =
    forwardedProto === 'http' || forwardedProto === 'https'
      ? forwardedProto
      : req.secure
        ? 'https'
        : 'http'

  return normalizeOrigin(`${proto}://${host}`)
}

/**
 * @param {string} fallback
 */
export function getRequestPublicBaseUrl(fallback) {
  const fromCtx = publicBaseContext.getStore()?.publicBaseUrl
  if (fromCtx) return fromCtx.replace(/\/$/, '')
  return String(fallback || '').replace(/\/$/, '')
}

/**
 * Prefer HTTPS public hosts over localhost when adopting a detected origin.
 * @param {string} current
 * @param {string} detected
 */
export function shouldAdoptPublicBase(current, detected) {
  const next = normalizeOrigin(detected)
  if (!next) return false
  const cur = normalizeOrigin(current) || current
  if (next === cur) return false

  const nextLocal = isLocalOrigin(next)
  const curLocal = !cur || isLocalOrigin(cur)

  // Always adopt a real public host.
  if (!nextLocal) return true
  // Allow local port changes only when current is also local.
  if (curLocal) return true
  // Do not overwrite a saved public tunnel/domain with localhost.
  return false
}
