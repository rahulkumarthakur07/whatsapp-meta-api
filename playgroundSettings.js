/**
 * Playground settings for the WhatsApp/Instagram Meta lab.
 * UI is the source of truth. Env vars are optional first-boot seeds only.
 */

import fs from 'node:fs'
import path from 'node:path'

const DEFAULT_IG_SCOPES = [
  'instagram_business_basic',
  'instagram_business_manage_messages',
  'instagram_business_manage_comments',
  'instagram_business_content_publish',
].join(',')

/**
 * @typedef {object} PlaygroundSettings
 * @property {string} metaAppId
 * @property {string} metaAppSecret
 * @property {string} facebookLoginConfigId
 * @property {string} instagramOauthScopes
 * @property {string} publicBaseUrl
 * @property {string} notes
 * @property {Record<string, string>} custom
 * @property {string | null} updatedAt
 */

/**
 * @param {string} dataDir
 */
export function createPlaygroundSettingsStore(dataDir) {
  const filePath = path.join(dataDir, 'playground-settings.json')

  /** @returns {PlaygroundSettings} */
  function emptyFromEnv() {
    return {
      metaAppId: process.env.META_APP_ID || process.env.INSTAGRAM_APP_ID || '',
      metaAppSecret: process.env.META_APP_SECRET || process.env.INSTAGRAM_APP_SECRET || '',
      facebookLoginConfigId:
        process.env.META_LOGIN_CONFIG_ID || process.env.FACEBOOK_LOGIN_CONFIG_ID || '',
      instagramOauthScopes: (process.env.INSTAGRAM_OAUTH_SCOPES || DEFAULT_IG_SCOPES).trim(),
      publicBaseUrl: (process.env.PUBLIC_BASE_URL || '').replace(/\/$/, ''),
      notes: '',
      custom: {},
      updatedAt: null,
    }
  }

  /** @returns {PlaygroundSettings} */
  function load() {
    const base = emptyFromEnv()
    try {
      if (!fs.existsSync(filePath)) return base
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'))
      const custom =
        raw && typeof raw.custom === 'object' && raw.custom && !Array.isArray(raw.custom)
          ? Object.fromEntries(
              Object.entries(raw.custom)
                .filter(([k, v]) => typeof k === 'string' && typeof v === 'string')
                .map(([k, v]) => [k.trim(), v]),
            )
          : {}
      return {
        metaAppId: typeof raw.metaAppId === 'string' ? raw.metaAppId : base.metaAppId,
        metaAppSecret:
          typeof raw.metaAppSecret === 'string' && raw.metaAppSecret
            ? raw.metaAppSecret
            : base.metaAppSecret,
        facebookLoginConfigId:
          typeof raw.facebookLoginConfigId === 'string'
            ? raw.facebookLoginConfigId.trim()
            : base.facebookLoginConfigId,
        instagramOauthScopes:
          typeof raw.instagramOauthScopes === 'string' && raw.instagramOauthScopes.trim()
            ? raw.instagramOauthScopes.trim()
            : base.instagramOauthScopes,
        publicBaseUrl:
          typeof raw.publicBaseUrl === 'string' && raw.publicBaseUrl.trim()
            ? raw.publicBaseUrl.trim().replace(/\/$/, '')
            : base.publicBaseUrl,
        notes: typeof raw.notes === 'string' ? raw.notes : '',
        custom,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
      }
    } catch (err) {
      console.warn(
        '[playground-settings] load failed, using env/defaults',
        err instanceof Error ? err.message : err,
      )
      return base
    }
  }

  /** @type {PlaygroundSettings} */
  let settings = load()

  function ensureDir() {
    fs.mkdirSync(dataDir, { recursive: true })
  }

  function persist() {
    ensureDir()
    settings.updatedAt = new Date().toISOString()
    fs.writeFileSync(filePath, JSON.stringify(settings, null, 2), 'utf8')
  }

  function maskSecret(token) {
    if (!token) return null
    if (token.length <= 10) return '••••••••'
    return `${token.slice(0, 4)}…${token.slice(-4)}`
  }

  function get() {
    return { ...settings, custom: { ...settings.custom } }
  }

  function safe() {
    return {
      metaAppId: settings.metaAppId || null,
      hasMetaAppSecret: Boolean(settings.metaAppSecret),
      metaAppSecretMasked: maskSecret(settings.metaAppSecret),
      facebookLoginConfigId: settings.facebookLoginConfigId || null,
      instagramOauthScopes: settings.instagramOauthScopes || DEFAULT_IG_SCOPES,
      publicBaseUrl: settings.publicBaseUrl || null,
      notes: settings.notes || '',
      custom: { ...settings.custom },
      customEntries: Object.entries(settings.custom).map(([key, value]) => ({ key, value })),
      updatedAt: settings.updatedAt,
      file: 'server/data/playground-settings.json',
      source: 'playground_ui',
    }
  }

  /**
   * @param {Record<string, unknown>} body
   */
  function update(body = {}) {
    if (typeof body.metaAppId === 'string') {
      settings.metaAppId = body.metaAppId.trim()
    }
    if (typeof body.metaAppSecret === 'string') {
      const next = body.metaAppSecret.trim()
      if (next && !next.includes('•')) {
        settings.metaAppSecret = next
      }
    }
    if (typeof body.facebookLoginConfigId === 'string') {
      settings.facebookLoginConfigId = body.facebookLoginConfigId.trim()
    }
    if (typeof body.instagramOauthScopes === 'string' && body.instagramOauthScopes.trim()) {
      settings.instagramOauthScopes = body.instagramOauthScopes
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .join(',')
    }
    if (typeof body.publicBaseUrl === 'string') {
      const next = body.publicBaseUrl.trim().replace(/\/$/, '')
      settings.publicBaseUrl = next
    }
    if (typeof body.notes === 'string') {
      settings.notes = body.notes
    }
    if (body.custom && typeof body.custom === 'object' && !Array.isArray(body.custom)) {
      /** @type {Record<string, string>} */
      const next = {}
      for (const [k, v] of Object.entries(body.custom)) {
        const key = String(k || '').trim()
        if (!key) continue
        next[key] = String(v ?? '')
      }
      settings.custom = next
    }
    if (Array.isArray(body.customEntries)) {
      /** @type {Record<string, string>} */
      const next = {}
      for (const row of body.customEntries) {
        if (!row || typeof row !== 'object') continue
        const key = String(/** @type {{ key?: unknown }} */ (row).key || '').trim()
        if (!key) continue
        next[key] = String(/** @type {{ value?: unknown }} */ (row).value ?? '')
      }
      settings.custom = next
    }
    persist()
    return get()
  }

  function getMetaApp() {
    return {
      appId: settings.metaAppId || '',
      appSecret: settings.metaAppSecret || '',
      scopes: settings.instagramOauthScopes || DEFAULT_IG_SCOPES,
      configId: settings.facebookLoginConfigId || '',
    }
  }

  /**
   * Keep Instagram in-memory fields aligned after UI save.
   * @param {{ appId?: string, appSecret?: string, scopes?: string, configId?: string }} patch
   */
  function applyMetaAppPatch(patch = {}) {
    if (typeof patch.appId === 'string') settings.metaAppId = patch.appId.trim()
    if (typeof patch.appSecret === 'string') {
      const next = patch.appSecret.trim()
      if (next && !next.includes('•')) settings.metaAppSecret = next
    }
    if (typeof patch.configId === 'string') {
      settings.facebookLoginConfigId = patch.configId.trim()
    }
    if (typeof patch.scopes === 'string' && patch.scopes.trim()) {
      settings.instagramOauthScopes = patch.scopes
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .join(',')
    }
    persist()
    return getMetaApp()
  }

  // Ensure file exists so operators can see the store on disk
  try {
    if (!fs.existsSync(filePath)) persist()
  } catch {
    /* ignore first write failures */
  }

  return {
    filePath,
    get,
    safe,
    update,
    getMetaApp,
    applyMetaAppPatch,
    DEFAULT_IG_SCOPES,
  }
}
