/**
 * Instagram Messaging API + Instagram Login (OAuth) playground.
 * Real Meta Graph/Instagram OAuth, webhooks (signature + dedupe), and subscribed_apps.
 */

import crypto from 'node:crypto'
import { createInstagramStore } from './instagramStore.js'

function nowIso() {
  return new Date().toISOString()
}

function maskToken(token) {
  if (!token) return null
  if (token.length <= 10) return '••••••••'
  return `${token.slice(0, 4)}…${token.slice(-4)}`
}

function maskVerifyToken(token) {
  if (!token) return null
  if (token.length <= 8) return '••••••••'
  return `${token.slice(0, 4)}…${token.slice(-4)}`
}

const DEFAULT_IG_SCOPES = [
  'instagram_business_basic',
  'instagram_business_manage_messages',
  'instagram_business_manage_comments',
  'instagram_business_content_publish',
].join(',')

/**
 * Parse Meta signed_request (deauthorize / data deletion).
 * @param {string} signedRequest
 * @param {string} appSecret
 */
function parseSignedRequest(signedRequest, appSecret) {
  if (!signedRequest || typeof signedRequest !== 'string') {
    return { ok: false, error: 'Missing signed_request' }
  }
  const parts = signedRequest.split('.', 2)
  if (parts.length !== 2) {
    return { ok: false, error: 'Invalid signed_request format' }
  }
  const [encodedSig, payload] = parts
  const dataJson = Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString(
    'utf8',
  )
  let data
  try {
    data = JSON.parse(dataJson)
  } catch {
    return { ok: false, error: 'Invalid signed_request JSON' }
  }

  if (appSecret) {
    const expected = crypto
      .createHmac('sha256', appSecret)
      .update(payload)
      .digest('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    const given = encodedSig.replace(/=+$/, '')
    if (expected !== given) {
      return { ok: false, error: 'signed_request signature mismatch', data }
    }
  }

  return { ok: true, data, signatureVerified: Boolean(appSecret) }
}

/**
 * @param {import('express').Request} req
 * @param {string} appSecret
 */
function verifyHubSignature(req, appSecret) {
  if (!appSecret) {
    return { ok: false, reason: 'missing_app_secret' }
  }
  const header = String(req.get('X-Hub-Signature-256') || '')
  if (!header.startsWith('sha256=')) {
    return { ok: false, reason: 'missing_signature_header' }
  }
  const raw =
    req.rawBody instanceof Buffer
      ? req.rawBody
      : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}))
  const expected =
    'sha256=' + crypto.createHmac('sha256', appSecret).update(raw).digest('hex')
  const a = Buffer.from(header)
  const b = Buffer.from(expected)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'signature_mismatch' }
  }
  return { ok: true }
}

/**
 * @param {object} deps
 * @param {(event: object) => void} deps.pushEvent
 * @param {(data: object) => void} deps.broadcastSse
 * @param {() => string} deps.getPublicBaseUrl
 * @param {() => { appId: string, appSecret: string, scopes: string, configId?: string }} [deps.getMetaApp]
 * @param {(patch: { appId?: string, appSecret?: string, scopes?: string, configId?: string }) => { appId: string, appSecret: string, scopes: string, configId?: string }} [deps.saveMetaApp]
 * @param {string} [deps.dataDir]
 */
export function registerInstagramRoutes(app, deps) {
  const { pushEvent, broadcastSse, getPublicBaseUrl, getMetaApp, saveMetaApp, dataDir } = deps
  const store = createInstagramStore(dataDir || new URL('./data', import.meta.url).pathname)

  const seededMeta = typeof getMetaApp === 'function' ? getMetaApp() : null
  const saved = store.getConnection()

  const ig = {
    accessToken: store.getAccessToken() || process.env.INSTAGRAM_ACCESS_TOKEN || '',
    igUserId: saved.igUserId || process.env.INSTAGRAM_IG_USER_ID || '',
    pageId: saved.pageId || process.env.INSTAGRAM_PAGE_ID || '',
    verifyToken: saved.verifyToken,
    apiVersion: saved.apiVersion || process.env.INSTAGRAM_API_VERSION || 'v21.0',
    testRecipientIgsid: saved.testRecipientIgsid || '',
    appId: seededMeta?.appId || process.env.META_APP_ID || process.env.INSTAGRAM_APP_ID || '',
    appSecret:
      seededMeta?.appSecret ||
      process.env.META_APP_SECRET ||
      process.env.INSTAGRAM_APP_SECRET ||
      '',
    scopes: (seededMeta?.scopes || process.env.INSTAGRAM_OAUTH_SCOPES || DEFAULT_IG_SCOPES).trim(),
    configId:
      seededMeta?.configId ||
      process.env.META_LOGIN_CONFIG_ID ||
      process.env.FACEBOOK_LOGIN_CONFIG_ID ||
      '',
    oauthRedirectOverride: saved.oauthRedirectUri || '',
  }

  /** @type {Map<string, { expires: number, redirectUri: string, mode: string }>} */
  const pendingOauthStates = new Map()
  const OAUTH_STATE_TTL_MS = 10 * 60 * 1000

  /** @type {string | null} */
  let connectedAt = saved.connectedAt || null
  /** @type {Record<string, unknown> | null} */
  let connectedAccount = saved.username
    ? {
        id: saved.igUserId,
        username: saved.username,
        name: saved.name,
        account_type: saved.accountType,
        profile_picture_url: saved.profilePictureUrl,
      }
    : null
  /** @type {string | null} */
  let webhookVerifiedAt = saved.webhookVerifiedAt || null
  let webhookPostsReceived = 0
  let webhookPostsRejected = 0
  /** @type {string | null} */
  let lastWebhookRejectReason = null
  /** @type {string | null} */
  let lastWebhookRejectAt = null
  let messagesSent = 0
  let messagesReceived = 0
  /** @type {string | null} */
  let tokenExpiresAt = saved.tokenExpiresAt || null
  /** @type {'short' | 'long' | null} */
  let tokenType = saved.tokenType || null
  /** @type {boolean | null} */
  let webhookSubscribed = saved.webhookSubscribed
  /** @type {string | null} */
  let webhookSubscribedAt = saved.webhookSubscribedAt
  /** @type {string | null} */
  let webhookSubscribeError = saved.webhookSubscribeError
  /** @type {string[]} */
  let webhookSubscribedFields = saved.webhookSubscribedFields || []
  /** @type {string[]} */
  let selectedWebhookFields = saved.selectedWebhookFields || ['messages', 'messaging_seen']

  /** @type {Array<Record<string, unknown>>} */
  const oauthEvents = []
  /** @type {Array<Record<string, unknown>>} */
  const privacyEvents = []

  function pushOauthEvent(entry) {
    oauthEvents.unshift({ at: nowIso(), ...entry })
    if (oauthEvents.length > 40) oauthEvents.length = 40
  }

  function pushPrivacyEvent(entry) {
    privacyEvents.unshift({ at: nowIso(), ...entry })
    if (privacyEvents.length > 40) privacyEvents.length = 40
  }

  function syncMetaFromStore() {
    if (typeof getMetaApp !== 'function') return
    const meta = getMetaApp()
    ig.appId = meta.appId || ''
    ig.appSecret = meta.appSecret || ''
    ig.scopes = meta.scopes || DEFAULT_IG_SCOPES
    ig.configId = meta.configId || ''
  }

  function persistMetaApp() {
    if (typeof saveMetaApp !== 'function') return
    saveMetaApp({
      appId: ig.appId,
      appSecret: ig.appSecret,
      scopes: ig.scopes,
      configId: ig.configId,
    })
  }

  function persistConnection(extra = {}) {
    store.updateConnection({
      accessToken: ig.accessToken || undefined,
      clearAccessToken: !ig.accessToken ? true : undefined,
      igUserId: ig.igUserId,
      pageId: ig.pageId,
      username:
        typeof connectedAccount?.username === 'string' ? connectedAccount.username : null,
      name: typeof connectedAccount?.name === 'string' ? connectedAccount.name : null,
      accountType:
        typeof connectedAccount?.account_type === 'string'
          ? connectedAccount.account_type
          : null,
      profilePictureUrl:
        typeof connectedAccount?.profile_picture_url === 'string'
          ? connectedAccount.profile_picture_url
          : null,
      connectedAt,
      tokenExpiresAt,
      tokenType,
      verifyToken: ig.verifyToken,
      oauthRedirectUri: ig.oauthRedirectOverride,
      apiVersion: ig.apiVersion,
      testRecipientIgsid: ig.testRecipientIgsid,
      selectedWebhookFields,
      webhookSubscribed,
      webhookSubscribedAt,
      webhookSubscribeError,
      webhookSubscribedFields,
      webhookVerifiedAt,
      ...extra,
    })
  }

  function graphUrl(pathname) {
    const version = ig.apiVersion.replace(/^\/+|\/+$/g, '')
    return `https://graph.facebook.com/${version}${pathname}`
  }

  function graphInstagramUrl(pathname) {
    const version = ig.apiVersion.replace(/^\/+|\/+$/g, '')
    return `https://graph.instagram.com/${version}${pathname}`
  }

  /**
   * @param {{ redirectUri?: string, mode?: string }} [meta]
   */
  function mintOauthState(meta = {}) {
    const state = crypto.randomBytes(24).toString('hex')
    const expires = Date.now() + OAUTH_STATE_TTL_MS
    pendingOauthStates.set(state, {
      expires,
      redirectUri: String(meta.redirectUri || '').trim(),
      mode: String(meta.mode || loginMode()),
    })
    for (const [k, entry] of pendingOauthStates) {
      if (!entry || entry.expires < Date.now()) pendingOauthStates.delete(k)
    }
    return state
  }

  /**
   * @param {string} state
   * @returns {false | { redirectUri: string, mode: string }}
   */
  function consumeOauthState(state) {
    if (!state) return false
    const entry = pendingOauthStates.get(state)
    pendingOauthStates.delete(state)
    if (!entry) return false
    // Backward-compat if an old numeric expiry was ever stored
    if (typeof entry === 'number') {
      return entry >= Date.now() ? { redirectUri: '', mode: loginMode() } : false
    }
    if (entry.expires < Date.now()) return false
    return {
      redirectUri: entry.redirectUri || '',
      mode: entry.mode || loginMode(),
    }
  }

  function resolveOauthRedirectUri() {
    const base = getPublicBaseUrl().replace(/\/$/, '')
    const override = (ig.oauthRedirectOverride || '').trim()
    // Unified Login (config_id) always uses the Facebook callback.
    if (ig.configId) return override || `${base}/auth/facebook/callback`
    return override || `${base}/auth/instagram/callback`
  }

  function loginMode() {
    syncMetaFromStore()
    return ig.configId ? 'unified' : 'instagram_login'
  }

  /** Classic Instagram Login (older Meta apps only). */
  function buildInstagramLoginUrl(state) {
    syncMetaFromStore()
    if (!ig.appId) return null
    const params = new URLSearchParams({
      client_id: ig.appId,
      redirect_uri: `${getPublicBaseUrl().replace(/\/$/, '')}/auth/instagram/callback`,
      scope: ig.scopes || DEFAULT_IG_SCOPES,
      response_type: 'code',
      state,
    })
    return `https://www.instagram.com/oauth/authorize?${params.toString()}`
  }

  /**
   * Facebook Login for Business / Unified Login (required for newer Meta apps).
   * Uses config_id instead of scope list.
   */
  function buildUnifiedLoginUrl(state) {
    syncMetaFromStore()
    if (!ig.appId || !ig.configId) return null
    const base = getPublicBaseUrl().replace(/\/$/, '')
    const redirectUri =
      (ig.oauthRedirectOverride || '').trim() || `${base}/auth/facebook/callback`
    const version = ig.apiVersion.replace(/^\/+|\/+$/g, '') || 'v21.0'
    const params = new URLSearchParams({
      client_id: ig.appId,
      config_id: ig.configId,
      redirect_uri: redirectUri,
      response_type: 'code',
      override_default_response_type: 'true',
      state,
      display: 'popup',
    })
    return `https://www.facebook.com/${version}/dialog/oauth?${params.toString()}`
  }

  function buildLoginUrl(state) {
    syncMetaFromStore()
    if (ig.configId) return buildUnifiedLoginUrl(state)
    return buildInstagramLoginUrl(state)
  }

  function publicUrls(stateForLogin = null) {
    syncMetaFromStore()
    const base = getPublicBaseUrl().replace(/\/$/, '')
    const webhookCallbackUrl = `${base}/webhooks/instagram`
    const facebookLoginRedirectUri = `${base}/auth/facebook/callback`
    const oauthRedirectUri = resolveOauthRedirectUri()
    const deauthorizeCallbackUrl = `${base}/auth/instagram/deauthorize`
    const dataDeletionRequestUrl = `${base}/auth/instagram/data-deletion`
    const loginStartUrl = `${base}/auth/instagram/login`
    const scopes = ig.scopes || DEFAULT_IG_SCOPES
    const mode = loginMode()
    const state =
      stateForLogin ||
      mintOauthState({ redirectUri: oauthRedirectUri, mode })
    const unifiedLoginUrl = buildUnifiedLoginUrl(state)
    const instagramLoginUrl = buildInstagramLoginUrl(state)
    const primaryLoginUrl = mode === 'unified' ? unifiedLoginUrl : instagramLoginUrl

    let facebookLoginDialogUrl = unifiedLoginUrl
    if (!facebookLoginDialogUrl && ig.appId) {
      const params = new URLSearchParams({
        client_id: ig.appId,
        redirect_uri: facebookLoginRedirectUri,
        state,
        scope:
          'pages_show_list,pages_messaging,instagram_basic,instagram_manage_messages,pages_manage_metadata,business_management',
        response_type: 'code',
      })
      facebookLoginDialogUrl = `https://www.facebook.com/${ig.apiVersion.replace(/^\/+|\/+$/g, '')}/dialog/oauth?${params.toString()}`
    }

    return {
      publicBaseUrl: base,
      webhookCallbackUrl,
      callbackUrl: webhookCallbackUrl,
      oauthRedirectUri,
      facebookLoginRedirectUri,
      deauthorizeCallbackUrl,
      dataDeletionRequestUrl,
      loginStartUrl,
      loginMode: mode,
      configId: ig.configId || null,
      instagramLoginUrl,
      facebookLoginDialogUrl,
      unifiedLoginUrl,
      primaryLoginUrl,
      scopes,
      oauthState: state,
    }
  }

  /**
   * Unified Login / Facebook Login tokens (EAA…) belong on graph.facebook.com.
   * Instagram Login tokens belong on graph.instagram.com.
   * Mixing them causes Meta error 190: "Cannot parse access token".
   */
  function shouldUseInstagramGraphHost() {
    syncMetaFromStore()
    if (ig.configId) return false
    if (ig.pageId) return false
    const token = String(ig.accessToken || '')
    if (/^EAA/i.test(token)) return false
    return true
  }

  async function igGraphFetch(pathname, options = {}, useInstagramHost = false) {
    if (!ig.accessToken) {
      const error = new Error('Instagram access token is not configured')
      error.code = 'NOT_CONFIGURED'
      throw error
    }
    const base = useInstagramHost ? graphInstagramUrl(pathname) : graphUrl(pathname)
    const response = await fetch(base, {
      ...options,
      headers: {
        Authorization: `Bearer ${ig.accessToken}`,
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

  function tokenStatus() {
    if (!ig.accessToken) return 'disconnected'
    if (!tokenExpiresAt) return 'connected'
    const ms = new Date(tokenExpiresAt).getTime() - Date.now()
    if (Number.isNaN(ms)) return 'connected'
    if (ms <= 0) return 'expired'
    if (ms < 7 * 24 * 60 * 60 * 1000) return 'expiring_soon'
    return 'connected'
  }

  function safeConfig() {
    syncMetaFromStore()
    const configured = Boolean(ig.accessToken && ig.igUserId)
    // Reuse last minted state for display-only; generate fresh for actions via login-url endpoint
    const urls = publicUrls()
    return {
      apiVersion: ig.apiVersion,
      igUserId: ig.igUserId || null,
      pageId: ig.pageId || null,
      testRecipientIgsid: ig.testRecipientIgsid || null,
      verifyToken: ig.verifyToken,
      verifyTokenMasked: maskVerifyToken(ig.verifyToken),
      publicBaseUrl: urls.publicBaseUrl,
      callbackUrl: urls.webhookCallbackUrl,
      webhookCallbackUrl: urls.webhookCallbackUrl,
      oauthRedirectUri: urls.oauthRedirectUri,
      oauthRedirectOverride: ig.oauthRedirectOverride || '',
      facebookLoginRedirectUri: urls.facebookLoginRedirectUri,
      deauthorizeCallbackUrl: urls.deauthorizeCallbackUrl,
      dataDeletionRequestUrl: urls.dataDeletionRequestUrl,
      loginStartUrl: urls.loginStartUrl,
      loginMode: urls.loginMode,
      configId: urls.configId,
      instagramLoginUrl: urls.instagramLoginUrl,
      facebookLoginDialogUrl: urls.facebookLoginDialogUrl,
      unifiedLoginUrl: urls.unifiedLoginUrl,
      primaryLoginUrl: urls.primaryLoginUrl,
      scopes: urls.scopes,
      appId: ig.appId || null,
      hasAppSecret: Boolean(ig.appSecret),
      appSecretMasked: maskToken(ig.appSecret),
      oauthState: urls.oauthState,
      hasAccessToken: Boolean(ig.accessToken),
      accessTokenMasked: maskToken(ig.accessToken),
      connected: configured,
      connectionStatus: tokenStatus(),
      connectedAt,
      tokenExpiresAt,
      tokenType,
      username:
        typeof connectedAccount?.username === 'string' ? connectedAccount.username : null,
      name: typeof connectedAccount?.name === 'string' ? connectedAccount.name : null,
      accountType:
        typeof connectedAccount?.account_type === 'string'
          ? connectedAccount.account_type
          : null,
      profilePictureUrl:
        typeof connectedAccount?.profile_picture_url === 'string'
          ? connectedAccount.profile_picture_url
          : null,
      webhookVerifiedAt,
      webhookPostsReceived,
      webhookPostsRejected,
      lastWebhookRejectReason,
      lastWebhookRejectAt,
      messagesSent,
      messagesReceived,
      availableWebhookFields: store.OFFICIAL_WEBHOOK_FIELDS,
      selectedWebhookFields,
      webhookSubscribed,
      webhookSubscribedAt,
      webhookSubscribeError,
      webhookSubscribedFields,
      recentOauthEvents: oauthEvents.slice(0, 8),
      recentPrivacyEvents: privacyEvents.slice(0, 8),
      recentWebhookEvents: store.listWebhookEvents(12),
      signatureVerificationRequired: Boolean(ig.appSecret),
    }
  }

  function applyBody(body = {}) {
    if (typeof body.apiVersion === 'string' && body.apiVersion.trim()) {
      ig.apiVersion = body.apiVersion.trim()
    }
    if (typeof body.igUserId === 'string') {
      ig.igUserId = body.igUserId.trim()
    }
    if (typeof body.pageId === 'string') {
      ig.pageId = body.pageId.trim()
    }
    if (typeof body.verifyToken === 'string' && body.verifyToken.trim()) {
      ig.verifyToken = body.verifyToken.trim()
    }
    if (typeof body.testRecipientIgsid === 'string') {
      ig.testRecipientIgsid = body.testRecipientIgsid.trim()
    }
    if (typeof body.oauthRedirectUri === 'string') {
      ig.oauthRedirectOverride = body.oauthRedirectUri.trim()
    }
    if (typeof body.accessToken === 'string') {
      const next = body.accessToken.trim()
      if (next && !next.includes('•')) {
        ig.accessToken = next
      }
    }
    if (typeof body.appId === 'string') {
      ig.appId = body.appId.trim()
    }
    if (typeof body.appSecret === 'string') {
      const next = body.appSecret.trim()
      if (next && !next.includes('•')) {
        ig.appSecret = next
      }
    }
    if (typeof body.configId === 'string' || typeof body.facebookLoginConfigId === 'string') {
      ig.configId = String(body.configId || body.facebookLoginConfigId || '').trim()
    }
    if (typeof body.scopes === 'string' && body.scopes.trim()) {
      ig.scopes = body.scopes
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .join(',')
    }
    if (Array.isArray(body.selectedWebhookFields)) {
      selectedWebhookFields = body.selectedWebhookFields.filter((f) =>
        store.OFFICIAL_WEBHOOK_FIELDS.includes(String(f)),
      )
    }
    if (
      typeof body.appId === 'string' ||
      typeof body.appSecret === 'string' ||
      typeof body.scopes === 'string'
    ) {
      persistMetaApp()
    }
    persistConnection()
  }

  function setExpiryFromSeconds(expiresIn) {
    const seconds = Number(expiresIn)
    if (!Number.isFinite(seconds) || seconds <= 0) {
      tokenExpiresAt = null
      return
    }
    tokenExpiresAt = new Date(Date.now() + seconds * 1000).toISOString()
  }

  async function exchangeInstagramCode(code, redirectUri) {
    const form = new URLSearchParams({
      client_id: ig.appId,
      client_secret: ig.appSecret,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
      code,
    })
    const response = await fetch('https://api.instagram.com/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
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

  async function exchangeLongLivedIgToken(shortToken) {
    const params = new URLSearchParams({
      grant_type: 'ig_exchange_token',
      client_secret: ig.appSecret,
      access_token: shortToken,
    })
    const response = await fetch(`https://graph.instagram.com/access_token?${params}`)
    const text = await response.text()
    let body = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = { raw: text }
    }
    return { ok: response.ok, status: response.status, body }
  }

  async function refreshLongLivedIgToken() {
    const params = new URLSearchParams({
      grant_type: 'ig_refresh_token',
      access_token: ig.accessToken,
    })
    const response = await fetch(`https://graph.instagram.com/refresh_access_token?${params}`)
    const text = await response.text()
    let body = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = { raw: text }
    }
    return { ok: response.ok, status: response.status, body }
  }

  async function exchangeFacebookCode(code, redirectUri, { unified = false } = {}) {
    // Strip Facebook's `#_=_` suffix if a client ever forwarded it into the code value.
    const cleanCode = String(code || '')
      .replace(/#_=_$/, '')
      .replace(/#.*$/, '')
      .trim()

    // Unified Login docs exchange with client_id + client_secret + code only.
    // Classic Facebook Login also requires the same redirect_uri used at authorize time.
    /** @type {URLSearchParams[]} */
    const paramSets = []
    if (unified) {
      paramSets.push(
        new URLSearchParams({
          client_id: ig.appId,
          client_secret: ig.appSecret,
          code: cleanCode,
        }),
      )
    }
    paramSets.push(
      new URLSearchParams({
        client_id: ig.appId,
        client_secret: ig.appSecret,
        redirect_uri: redirectUri,
        code: cleanCode,
      }),
    )

    let last = { ok: false, status: 0, body: null, tried: [] }
    for (const params of paramSets) {
      for (const base of [graphUrl('/oauth/access_token'), 'https://graph.facebook.com/oauth/access_token']) {
        const url = `${base}?${params}`
        const response = await fetch(url)
        const text = await response.text()
        let body = null
        try {
          body = text ? JSON.parse(text) : null
        } catch {
          body = { raw: text }
        }
        last = {
          ok: response.ok,
          status: response.status,
          body,
          tried: [...(last.tried || []), { hasRedirectUri: params.has('redirect_uri') }],
        }
        if (response.ok && body?.access_token) return last
      }
    }
    return last
  }

  async function fetchIgProfile() {
    const probed = await probeInstagramCredentials()
    return probed.ok ? probed.account : null
  }

  /**
   * Try Instagram Graph /me, then Facebook Page → Instagram business account.
   * Returns Meta error bodies so the UI can show the real reason.
   */
  async function probeInstagramCredentials() {
    const errors = []
    const hints = []

    if (ig.appId && ig.igUserId && String(ig.igUserId) === String(ig.appId)) {
      hints.push(
        'Stored IG User ID equals Meta App ID. That is wrong. Disconnect and connect again via Unified Login, or paste the real Instagram professional account ID.',
      )
    }
    if (ig.appSecret && ig.accessToken && ig.accessToken === ig.appSecret) {
      hints.push(
        'Stored access token matches App Secret. That is wrong. Disconnect and complete Login URL OAuth (do not paste App Secret as a token).',
      )
    }

    // 1) Instagram User token host
    try {
      const me = await fetch(
        `${graphInstagramUrl('/me')}?fields=id,username,name,account_type,profile_picture_url&access_token=${encodeURIComponent(ig.accessToken)}`,
      )
      const meBody = await me.json().catch(() => null)
      if (me.ok && meBody?.id) {
        connectedAccount = meBody
        ig.igUserId = String(meBody.id)
        return { ok: true, account: meBody, via: 'graph.instagram.com/me', errors, hints }
      }
      errors.push({ via: 'graph.instagram.com/me', status: me.status, body: meBody })
    } catch (err) {
      errors.push({
        via: 'graph.instagram.com/me',
        error: err instanceof Error ? err.message : String(err),
      })
    }

    // 2) Facebook user/page token → linked Instagram professional account
    try {
      const resolved = await resolveIgFromFacebookUserToken(ig.accessToken)
      if (resolved.ok) {
        ig.accessToken = resolved.pageAccessToken || ig.accessToken
        ig.igUserId = resolved.igUserId
        ig.pageId = resolved.pageId || ig.pageId
        connectedAccount = {
          id: resolved.igUserId,
          username: resolved.username,
          name: resolved.name,
          profile_picture_url: resolved.profilePictureUrl,
          account_type: 'BUSINESS',
        }
        return {
          ok: true,
          account: connectedAccount,
          via: 'graph.facebook.com/me/accounts',
          errors,
          hints,
        }
      }
      errors.push({
        via: 'graph.facebook.com/me/accounts',
        body: resolved.error,
        pagesFound: Array.isArray(resolved.pages) ? resolved.pages.length : 0,
      })
    } catch (err) {
      errors.push({
        via: 'graph.facebook.com/me/accounts',
        error: err instanceof Error ? err.message : String(err),
      })
    }

    // 3) Direct Facebook Graph node (only if igUserId looks like a real IG id)
    if (ig.igUserId && String(ig.igUserId) !== String(ig.appId || '')) {
      try {
        const fb = await igGraphFetch(
          `/${ig.igUserId}?fields=id,username,name,profile_picture_url,account_type`,
        )
        if (fb.ok) {
          connectedAccount = fb.body
          return { ok: true, account: fb.body, via: 'graph.facebook.com/node', errors, hints }
        }
        errors.push({ via: 'graph.facebook.com/node', status: fb.status, body: fb.body })
      } catch (err) {
        errors.push({
          via: 'graph.facebook.com/node',
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    return {
      ok: false,
      account: null,
      via: null,
      errors,
      hints,
    }
  }

  function parseInstagramWebhook(body) {
    if (!body || body.object !== 'instagram') return
    const entries = Array.isArray(body.entry) ? body.entry : []
    for (const entry of entries) {
      const messaging = Array.isArray(entry?.messaging) ? entry.messaging : []
      for (const item of messaging) {
        const mid = item?.message?.mid || item?.read?.mid || item?.delivery?.mids?.[0] || null
        if (mid && !store.markMessageSeen(String(mid))) {
          store.pushWebhookEvent({
            kind: 'duplicate_skipped',
            messageId: mid,
          })
          continue
        }

        if (item?.message && !item?.message?.is_echo) {
          messagesReceived += 1
          const text =
            item?.message?.text ||
            item?.message?.attachments?.[0]?.type ||
            null
          pushEvent({
            type: 'incoming_message',
            sender: item?.sender?.id || null,
            messageId: mid,
            messageText: typeof text === 'string' ? text : 'Instagram message',
            direction: 'incoming',
            payload: { channel: 'instagram', ...item },
          })
          store.pushWebhookEvent({
            kind: 'incoming_message',
            messageId: mid,
            senderId: item?.sender?.id || null,
            text: typeof text === 'string' ? text : null,
          })
        } else if (item?.read) {
          pushEvent({
            type: 'status_read',
            sender: item?.sender?.id || null,
            messageId: mid,
            messageText: 'Instagram message read',
            payload: { channel: 'instagram', ...item },
          })
          store.pushWebhookEvent({ kind: 'read', messageId: mid, senderId: item?.sender?.id })
        } else if (item?.delivery) {
          pushEvent({
            type: 'status_delivered',
            sender: item?.sender?.id || null,
            messageId: mid,
            messageText: 'Instagram message delivered',
            payload: { channel: 'instagram', ...item },
          })
          store.pushWebhookEvent({
            kind: 'delivery',
            messageId: mid,
            senderId: item?.sender?.id,
          })
        } else if (item?.message?.is_echo) {
          pushEvent({
            type: 'outgoing_message',
            recipient: item?.recipient?.id || null,
            messageId: mid,
            messageText: item?.message?.text || 'Instagram echo',
            direction: 'outgoing',
            payload: { channel: 'instagram', ...item },
          })
        } else {
          pushEvent({
            type: 'raw_webhook',
            messageText: 'Instagram webhook messaging event',
            payload: { channel: 'instagram', ...item },
          })
          store.pushWebhookEvent({ kind: 'messaging_other', payloadKeys: Object.keys(item || {}) })
        }
      }

      const changes = Array.isArray(entry?.changes) ? entry.changes : []
      for (const change of changes) {
        pushEvent({
          type: 'raw_webhook',
          messageText: `Instagram change field=${change?.field || 'unknown'}`,
          payload: { channel: 'instagram', change },
        })
        store.pushWebhookEvent({ kind: 'change', field: change?.field || null })
      }
    }
  }

  // ---------- API routes ----------

  app.get('/api/instagram/config', (_req, res) => {
    res.json(safeConfig())
  })

  app.post('/api/instagram/config', (req, res) => {
    applyBody(req.body || {})
    pushEvent({
      type: 'raw_webhook',
      messageText: 'Instagram configuration updated (secrets never logged)',
      payload: {
        source: 'instagram_config_update',
        igUserId: ig.igUserId || null,
        appId: ig.appId || null,
        hasAccessToken: Boolean(ig.accessToken),
        hasAppSecret: Boolean(ig.appSecret),
      },
    })
    res.json({ ok: true, config: safeConfig() })
  })

  app.post('/api/instagram/oauth/login-url', (_req, res) => {
    syncMetaFromStore()
    const mode = loginMode()
    const redirectUri = resolveOauthRedirectUri()
    const state = mintOauthState({ redirectUri, mode })
    const loginUrl = buildLoginUrl(state)
    if (!loginUrl) {
      return res.status(400).json({
        ok: false,
        error: ig.configId
          ? 'Set Meta App ID + Configuration ID (config_id) in Playground settings first.'
          : 'Set Meta App ID in Playground settings first. For new Meta apps, also set Facebook Login Configuration ID.',
        config: safeConfig(),
      })
    }
    pushOauthEvent({
      kind: 'login_url_generated',
      mode,
      redirect: redirectUri,
      configId: ig.configId || null,
    })
    res.json({
      ok: true,
      loginUrl,
      loginMode: mode,
      redirectUri,
      state,
      scopes: mode === 'unified' ? null : ig.scopes,
      configId: ig.configId || null,
      config: safeConfig(),
    })
  })

  app.post('/api/instagram/verify-token/regenerate', (_req, res) => {
    ig.verifyToken = store.regenerateVerifyToken()
    persistConnection()
    res.json({ ok: true, verifyToken: ig.verifyToken, config: safeConfig() })
  })

  app.post('/api/instagram/connect', async (req, res) => {
    applyBody(req.body || {})
    if (!ig.accessToken || !ig.igUserId) {
      return res.status(400).json({
        ok: false,
        error: 'Access token and Instagram User ID (IG User ID) are required to connect.',
        config: safeConfig(),
      })
    }

    try {
      const account = await fetchIgProfile()
      if (!account) {
        return res.status(400).json({
          ok: false,
          error: 'Meta rejected these Instagram credentials',
          config: safeConfig(),
        })
      }

      connectedAt = nowIso()
      if (!tokenType) tokenType = 'long'
      persistConnection()

      pushEvent({
        type: 'raw_webhook',
        messageText: 'Instagram integration connected',
        payload: {
          source: 'instagram_connect',
          igUserId: ig.igUserId,
          username: account?.username || null,
        },
      })
      broadcastSse({
        kind: 'instagram_connection',
        connected: true,
        connectedAt,
      })

      return res.json({
        ok: true,
        connected: true,
        account,
        config: safeConfig(),
        note: 'Live Meta Graph API response for Instagram User',
      })
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Connect failed',
        config: safeConfig(),
      })
    }
  })

  app.post('/api/instagram/disconnect', (_req, res) => {
    ig.accessToken = ''
    ig.igUserId = ''
    ig.pageId = ''
    connectedAt = null
    connectedAccount = null
    tokenExpiresAt = null
    tokenType = null
    webhookSubscribed = null
    webhookSubscribedAt = null
    webhookSubscribeError = null
    webhookSubscribedFields = []
    store.clearConnection()
    persistConnection()
    pushEvent({
      type: 'raw_webhook',
      messageText: 'Instagram integration disconnected',
      payload: { source: 'instagram_disconnect' },
    })
    broadcastSse({ kind: 'instagram_connection', connected: false, connectedAt: null })
    res.json({ ok: true, connected: false, config: safeConfig() })
  })

  app.post('/api/instagram/test-connection', async (_req, res) => {
    if (!ig.accessToken) {
      return res.status(400).json({
        ok: false,
        error: 'No Instagram access token stored. Use Generate Login URL (Unified Login) first.',
        config: safeConfig(),
      })
    }
    try {
      const probed = await probeInstagramCredentials()
      if (!probed.ok) {
        const firstMeta =
          probed.errors?.[0]?.body?.error?.message ||
          probed.errors?.[0]?.error ||
          probed.hints?.[0] ||
          'Meta API request failed'
        return res.status(400).json({
          ok: false,
          error: firstMeta,
          hints: probed.hints || [],
          metaErrors: probed.errors || [],
          config: safeConfig(),
          note: 'Your last successful Meta “business connected” message is not enough. The lab still needs a valid Page/IG token from OAuth callback (or Add account → copy token).',
        })
      }
      connectedAt = nowIso()
      if (!tokenType) tokenType = 'long'
      persistConnection()
      return res.json({
        ok: true,
        account: probed.account,
        via: probed.via,
        config: safeConfig(),
      })
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Test failed',
        config: safeConfig(),
      })
    }
  })

  app.post('/api/instagram/token/refresh', async (_req, res) => {
    if (!ig.accessToken) {
      return res.status(400).json({
        ok: false,
        error: 'No access token to refresh. Connect via Instagram Login first.',
        config: safeConfig(),
      })
    }
    try {
      const refreshed = await refreshLongLivedIgToken()
      if (!refreshed.ok || !refreshed.body?.access_token) {
        return res.status(refreshed.status || 400).json({
          ok: false,
          error: refreshed.body?.error?.message || 'Token refresh failed',
          meta: refreshed.body,
          config: safeConfig(),
        })
      }
      ig.accessToken = String(refreshed.body.access_token)
      tokenType = 'long'
      setExpiryFromSeconds(refreshed.body.expires_in)
      persistConnection()
      pushOauthEvent({ kind: 'token_refreshed', expiresAt: tokenExpiresAt })
      return res.json({ ok: true, expiresAt: tokenExpiresAt, config: safeConfig() })
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Refresh failed',
        config: safeConfig(),
      })
    }
  })

  app.get('/api/instagram/subscribe-webhooks', async (_req, res) => {
    if (!ig.accessToken || !ig.igUserId) {
      return res.status(400).json({
        ok: false,
        error: 'Connect Instagram first.',
        config: safeConfig(),
      })
    }
    try {
      const useIgHost = shouldUseInstagramGraphHost()
      const result = await igGraphFetch(
        `/${ig.igUserId}/subscribed_apps`,
        {},
        useIgHost,
      )
      const data = Array.isArray(result.body?.data) ? result.body.data : []
      const subscribed = result.ok && data.length > 0
      webhookSubscribed = subscribed
      webhookSubscribedAt = nowIso()
      webhookSubscribeError = result.ok
        ? null
        : result.body?.error?.message || 'Check failed'
      webhookSubscribedFields = data.flatMap((row) =>
        Array.isArray(row?.subscribed_fields) ? row.subscribed_fields : [],
      )
      persistConnection()
      return res.json({
        ok: result.ok,
        subscribed,
        fields: webhookSubscribedFields,
        graphHost: useIgHost ? 'graph.instagram.com' : 'graph.facebook.com',
        meta: result.body,
        config: safeConfig(),
      })
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Check failed',
        config: safeConfig(),
      })
    }
  })

  app.post('/api/instagram/subscribe-webhooks', async (req, res) => {
    applyBody(req.body || {})
    if (!ig.accessToken || !ig.igUserId) {
      return res.status(400).json({
        ok: false,
        error: 'Connect Instagram first.',
        config: safeConfig(),
      })
    }
    const fields =
      selectedWebhookFields.length > 0 ? selectedWebhookFields : ['messages']
    try {
      const params = new URLSearchParams({
        subscribed_fields: fields.join(','),
      })
      const useIgHost = shouldUseInstagramGraphHost()
      const result = await igGraphFetch(
        `/${ig.igUserId}/subscribed_apps?${params}`,
        { method: 'POST', body: '{}' },
        useIgHost,
      )
      if (!result.ok) {
        webhookSubscribed = false
        webhookSubscribeError = result.body?.error?.message || 'Subscribe failed'
        webhookSubscribedAt = nowIso()
        persistConnection()
        return res.status(result.status).json({
          ok: false,
          error: webhookSubscribeError,
          meta: result.body,
          config: safeConfig(),
        })
      }
      webhookSubscribed = true
      webhookSubscribeError = null
      webhookSubscribedAt = nowIso()
      webhookSubscribedFields = fields
      persistConnection()
      pushEvent({
        type: 'raw_webhook',
        messageText: `Instagram subscribed_apps fields=${fields.join(',')}`,
        payload: {
          source: 'instagram_subscribe',
          fields,
          graphHost: useIgHost ? 'graph.instagram.com' : 'graph.facebook.com',
        },
      })
      return res.json({
        ok: true,
        subscribed: true,
        fields,
        graphHost: useIgHost ? 'graph.instagram.com' : 'graph.facebook.com',
        meta: result.body,
        config: safeConfig(),
        note: 'Also enable the same fields under Meta App → Instagram → Configure webhooks.',
      })
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Subscribe failed',
        config: safeConfig(),
      })
    }
  })

  /**
   * Lab-only: inject a fake inbound IG DM so Chat / Events can be tested
   * without waiting for Meta webhook delivery.
   */
  app.post('/api/instagram/simulate-inbound', (req, res) => {
    syncMetaFromStore()
    const body = req.body || {}
    const senderId = String(body.senderId || body.from || 'ig_lab_tester_001').trim()
    const text = String(body.text || 'Hello from lab simulate-inbound').trim()
    const mid = `lab_sim_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`
    if (!ig.igUserId) {
      return res.status(400).json({
        ok: false,
        error: 'Connect Instagram first so igUserId is known.',
        config: safeConfig(),
      })
    }
    const payload = {
      object: 'instagram',
      entry: [
        {
          id: ig.igUserId,
          time: Date.now(),
          messaging: [
            {
              sender: { id: senderId },
              recipient: { id: ig.igUserId },
              timestamp: Date.now(),
              message: { mid, text },
            },
          ],
        },
      ],
    }
    webhookPostsReceived += 1
    parseInstagramWebhook(payload)
    if (!ig.testRecipientIgsid) {
      ig.testRecipientIgsid = senderId
      persistConnection()
    }
    pushEvent({
      type: 'raw_webhook',
      messageText: 'Instagram simulate-inbound (lab)',
      payload: { channel: 'instagram', source: 'simulate_inbound', senderId, text },
    })
    store.pushWebhookEvent({
      kind: 'simulate_inbound',
      senderId,
      text,
      messageId: mid,
    })
    broadcastSse({ kind: 'instagram_webhook', webhookPostsReceived })
    return res.json({
      ok: true,
      simulated: true,
      senderId,
      text,
      messageId: mid,
      config: safeConfig(),
      note: 'This only tests the lab parser/chat. Real Meta DMs still need Configure webhooks Verify + an inbound DM to @your account.',
    })
  })

  app.post('/api/instagram/send', async (req, res) => {
    const body = req.body || {}
    const to = String(body.to || ig.testRecipientIgsid || '').trim()
    const text = String(body.text || '').trim()
    if (!ig.accessToken || !ig.igUserId) {
      return res.status(400).json({
        ok: false,
        error: 'Connect Instagram first (token + IG User ID).',
        config: safeConfig(),
      })
    }
    if (!to || !text) {
      return res.status(400).json({
        ok: false,
        error: 'Recipient Instagram-scoped ID (IGSID) and text are required.',
      })
    }

    try {
      const result = await igGraphFetch(
        `/${ig.igUserId}/messages`,
        {
          method: 'POST',
          body: JSON.stringify({
            recipient: { id: to },
            message: { text },
          }),
        },
        shouldUseInstagramGraphHost(),
      )
      if (!result.ok) {
        return res.status(result.status).json({
          ok: false,
          error: result.body?.error?.message || 'Send failed',
          meta: result.body,
        })
      }
      messagesSent += 1
      pushEvent({
        type: 'outgoing_message',
        recipient: to,
        messageText: text,
        direction: 'outgoing',
        payload: { channel: 'instagram', meta: result.body },
      })
      return res.json({
        ok: true,
        messageId: result.body?.message_id || null,
        meta: result.body,
        config: safeConfig(),
      })
    } catch (err) {
      return res.status(500).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Send failed',
      })
    }
  })

  app.get('/api/instagram/health', (_req, res) => {
    const urls = publicUrls()
    res.json({
      ok: true,
      connected: Boolean(ig.accessToken && ig.igUserId),
      connectionStatus: tokenStatus(),
      webhookVerifiedAt,
      webhookPostsReceived,
      webhookPostsRejected,
      lastWebhookRejectReason,
      lastWebhookRejectAt,
      messagesSent,
      messagesReceived,
      webhookSubscribed,
      callbackUrl: urls.webhookCallbackUrl,
      oauthRedirectUri: urls.oauthRedirectUri,
      tokenExpiresAt,
    })
  })

  // ---- OAuth / privacy callbacks ----

  app.get('/auth/instagram/login', (_req, res) => {
    syncMetaFromStore()
    const mode = loginMode()
    const redirectUri = resolveOauthRedirectUri()
    const state = mintOauthState({ redirectUri, mode })
    const loginUrl = buildLoginUrl(state)
    if (!loginUrl) {
      return res.status(400).type('html').send(`<!doctype html>
<html><body style="font-family:system-ui;padding:2rem">
  <h1>Instagram Login not ready</h1>
  <p>Set <strong>Meta App ID</strong> in Playground settings, then try again.</p>
  <p>Also set a public HTTPS tunnel base URL (or custom OAuth Redirect URI).</p>
</body></html>`)
    }
    pushOauthEvent({ kind: 'login_start', redirect: redirectUri, mode })
    pushEvent({
      type: 'raw_webhook',
      messageText: 'Instagram Login started',
      payload: { source: 'instagram_oauth_start', redirectUri: resolveOauthRedirectUri() },
    })
    return res.redirect(302, loginUrl)
  })

  app.get('/auth/instagram/callback', async (req, res) => {
    syncMetaFromStore()
    const redirectUri = resolveOauthRedirectUri()
    const code = String(req.query.code || '').trim()
    const state = String(req.query.state || '').trim()
    const error = String(req.query.error || '').trim()
    const errorReason = String(req.query.error_reason || '').trim()
    const errorDescription = String(req.query.error_description || '').trim()

    if (error) {
      pushOauthEvent({ kind: 'oauth_error', error, errorReason, errorDescription })
      return res.status(400).type('html').send(`<!doctype html>
<html><body style="font-family:system-ui;padding:2rem">
  <h1>Instagram Login failed</h1>
  <p>${errorDescription || errorReason || error}</p>
  <p><a href="/">Back to lab</a></p>
</body></html>`)
    }

    if (!code) {
      return res.status(400).type('html').send(`<!doctype html>
<html><body style="font-family:system-ui;padding:2rem">
  <h1>Missing code</h1>
  <p>Meta did not return an authorization code.</p>
</body></html>`)
    }

    if (!consumeOauthState(state)) {
      pushOauthEvent({ kind: 'state_mismatch_or_expired', state: Boolean(state) })
      return res.status(400).type('html').send(`<!doctype html>
<html><body style="font-family:system-ui;padding:2rem">
  <h1>Invalid or expired OAuth state</h1>
  <p>Start Login again from the lab (state is single-use and expires in 10 minutes).</p>
</body></html>`)
    }

    if (!ig.appId || !ig.appSecret) {
      pushOauthEvent({ kind: 'missing_app_credentials', hasCode: true })
      return res.status(400).type('html').send(`<!doctype html>
<html><body style="font-family:system-ui;padding:2rem">
  <h1>App secret required</h1>
  <p>Save Meta App ID + App Secret in Playground settings, then run Login again.</p>
</body></html>`)
    }

    try {
      const short = await exchangeInstagramCode(code, redirectUri)
      if (!short.ok) {
        pushOauthEvent({ kind: 'token_exchange_failed', status: short.status })
        return res.status(short.status).type('html').send(`<!doctype html>
<html><body style="font-family:system-ui;padding:2rem">
  <h1>Token exchange failed</h1>
  <pre>${JSON.stringify(short.body, null, 2)}</pre>
</body></html>`)
      }

      const shortToken =
        short.body?.access_token ||
        (Array.isArray(short.body?.data) ? short.body.data[0]?.access_token : null)
      const userId =
        short.body?.user_id ||
        (Array.isArray(short.body?.data) ? short.body.data[0]?.user_id : null)

      let longLived = null
      if (shortToken && ig.appSecret) {
        const ll = await exchangeLongLivedIgToken(shortToken)
        if (ll.ok && ll.body?.access_token) {
          longLived = ll.body
          ig.accessToken = String(ll.body.access_token)
          tokenType = 'long'
          setExpiryFromSeconds(ll.body.expires_in)
        } else {
          ig.accessToken = String(shortToken)
          tokenType = 'short'
          tokenExpiresAt = null
          pushOauthEvent({ kind: 'long_lived_failed' })
        }
      }

      if (userId) ig.igUserId = String(userId)
      connectedAt = nowIso()
      await fetchIgProfile()
      persistConnection()

      pushOauthEvent({
        kind: 'oauth_success',
        userId: ig.igUserId,
        longLived: Boolean(longLived),
        expiresAt: tokenExpiresAt,
      })
      pushEvent({
        type: 'raw_webhook',
        messageText: 'Instagram Login OAuth success',
        payload: {
          source: 'instagram_oauth',
          igUserId: ig.igUserId,
          username: connectedAccount?.username || null,
          longLived: Boolean(longLived),
        },
      })
      broadcastSse({ kind: 'instagram_connection', connected: true, connectedAt })

      return res.type('html').send(`<!doctype html>
<html><body style="font-family:system-ui;padding:2rem">
  <h1>Instagram Login OK</h1>
  <p>Connected @${connectedAccount?.username || ig.igUserId || 'account'}. Token stored encrypted on disk.</p>
  <p><a href="/">Back to lab → Integrations</a></p>
</body></html>`)
    } catch (err) {
      pushOauthEvent({
        kind: 'oauth_exception',
        error: err instanceof Error ? err.message : String(err),
      })
      return res.status(500).type('html').send(`<!doctype html>
<html><body style="font-family:system-ui;padding:2rem">
  <h1>OAuth exception</h1>
  <p>${err instanceof Error ? err.message : 'Unknown error'}</p>
</body></html>`)
    }
  })

  async function resolveIgFromFacebookUserToken(userToken) {
    const attempts = []

    // Unified Login (Business Integration System User token):
    // /me is NOT the Instagram account. Use assigned_instagram_accounts.
    try {
      const assignedUrl = graphUrl(
        `/me/assigned_instagram_accounts?fields=id,username,name,profile_picture_url&access_token=${encodeURIComponent(userToken)}`,
      )
      const assignedRes = await fetch(assignedUrl)
      const assignedBody = await assignedRes.json().catch(() => null)
      attempts.push({
        via: 'me/assigned_instagram_accounts',
        ok: assignedRes.ok,
        body: assignedBody,
      })
      const rows = Array.isArray(assignedBody?.data) ? assignedBody.data : []
      if (assignedRes.ok && rows[0]?.id) {
        const igNode = rows[0]
        let clientBusinessId = null
        try {
          const meBiz = await fetch(
            graphUrl(
              `/me?fields=client_business_id&access_token=${encodeURIComponent(userToken)}`,
            ),
          )
          const meBizBody = await meBiz.json().catch(() => null)
          if (meBiz.ok && meBizBody?.client_business_id) {
            clientBusinessId = String(meBizBody.client_business_id)
          }
        } catch {
          /* optional */
        }
        return {
          ok: true,
          via: 'me/assigned_instagram_accounts',
          pageId: '',
          pageName: '',
          pageAccessToken: userToken,
          igUserId: String(igNode.id),
          username: igNode.username ? String(igNode.username) : null,
          name: igNode.name ? String(igNode.name) : null,
          profilePictureUrl: igNode.profile_picture_url
            ? String(igNode.profile_picture_url)
            : null,
          clientBusinessId,
          pages: [],
          attempts,
        }
      }
    } catch (err) {
      attempts.push({
        via: 'me/assigned_instagram_accounts',
        error: err instanceof Error ? err.message : String(err),
      })
    }

    // Classic Facebook Login: Page → instagram_business_account
    try {
      const accountsUrl = graphUrl(
        `/me/accounts?fields=id,name,access_token,instagram_business_account{id,username,name,profile_picture_url}&access_token=${encodeURIComponent(userToken)}`,
      )
      const accountsRes = await fetch(accountsUrl)
      const accountsBody = await accountsRes.json().catch(() => null)
      attempts.push({ via: 'me/accounts', ok: accountsRes.ok, body: accountsBody })
      const pages = Array.isArray(accountsBody?.data) ? accountsBody.data : []
      for (const page of pages) {
        const igNode = page?.instagram_business_account
        if (igNode?.id) {
          return {
            ok: true,
            via: 'me/accounts',
            pageId: String(page.id || ''),
            pageName: String(page.name || ''),
            pageAccessToken: String(page.access_token || userToken),
            igUserId: String(igNode.id),
            username: igNode.username ? String(igNode.username) : null,
            name: igNode.name ? String(igNode.name) : null,
            profilePictureUrl: igNode.profile_picture_url
              ? String(igNode.profile_picture_url)
              : null,
            pages,
            attempts,
          }
        }
      }
      if (accountsRes.ok) {
        return {
          ok: false,
          error:
            'No Instagram professional account found. For Unified Login, Meta must share an Instagram asset. For classic login, link IG Professional to a Facebook Page.',
          pages,
          attempts,
        }
      }
      return { ok: false, error: accountsBody, pages: [], attempts }
    } catch (err) {
      attempts.push({
        via: 'me/accounts',
        error: err instanceof Error ? err.message : String(err),
      })
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        pages: [],
        attempts,
      }
    }
  }

  app.get('/auth/facebook/callback', async (req, res) => {
    syncMetaFromStore()
    const urls = publicUrls()
    const code = String(req.query.code || '').trim()
    const state = String(req.query.state || '').trim()
    const error = String(req.query.error || '').trim()
    if (error) {
      pushOauthEvent({ kind: 'facebook_oauth_error', error })
      return res.status(400).type('html').send(`<!doctype html>
<html><body style="font-family:system-ui;padding:2rem">
  <h1>Facebook Login failed</h1>
  <p>${error}</p>
</body></html>`)
    }
    const stateMeta = state ? consumeOauthState(state) : false
    if (state && !stateMeta) {
      pushOauthEvent({ kind: 'facebook_state_mismatch' })
      return res.status(400).type('html').send(`<!doctype html>
<html><body style="font-family:system-ui;padding:2rem">
  <h1>Invalid or expired OAuth state</h1>
  <p>Generate a new Login URL from the lab and try again (do not refresh an old callback tab).</p>
</body></html>`)
    }
    if (!code) return res.status(400).send('Missing code')
    if (!ig.appId || !ig.appSecret) {
      return res.status(400).type('html').send(`<!doctype html>
<html><body style="font-family:system-ui;padding:2rem">
  <h1>App credentials required</h1>
</body></html>`)
    }
    try {
      // Must match the redirect_uri used when the Login URL was generated.
      const redirectUri =
        (stateMeta && stateMeta.redirectUri) ||
        (ig.oauthRedirectOverride || '').trim() ||
        urls.facebookLoginRedirectUri
      const unified =
        (stateMeta && stateMeta.mode === 'unified') || loginMode() === 'unified'
      const token = await exchangeFacebookCode(code, redirectUri, { unified })
      if (!token.ok || !token.body?.access_token) {
        pushOauthEvent({
          kind: 'facebook_token_failed',
          body: token.body,
          redirectUri,
          appId: ig.appId,
          unified,
        })
        const metaMsg = token.body?.error?.message || 'Token exchange failed'
        return res.status(token.status || 400).type('html').send(`<!doctype html>
<html><body style="font-family:system-ui;padding:2rem;max-width:44rem">
  <h1>Facebook token exchange failed</h1>
  <p><strong>Error 191</strong> usually means Meta App Domains / Valid OAuth Redirect URIs still do not allow this exact URL.</p>
  <p>Redirect URI used in token exchange (must be whitelisted exactly):</p>
  <pre>${redirectUri}</pre>
  <p>Checklist in Meta App <code>${ig.appId}</code>:</p>
  <ol>
    <li>App settings → Basic → App Domains = <code>whatsapp-meta-api.onrender.com</code></li>
    <li>Facebook Login → Settings → Valid OAuth Redirect URIs includes the URL above</li>
    <li>Instagram Unified login → Redirect URL selects the same URL (not /webhooks/instagram)</li>
  </ol>
  <p>Faster workaround: Meta → Unified login → Add account → copy token + IG id → lab Connect with access token.</p>
  <pre>${JSON.stringify(token.body, null, 2)}</pre>
  <p style="color:#666">${metaMsg}</p>
</body></html>`)
      }

      const userToken = String(token.body.access_token)
      const resolved = await resolveIgFromFacebookUserToken(userToken)
      if (resolved.ok) {
        ig.accessToken = resolved.pageAccessToken || userToken
        ig.igUserId = resolved.igUserId
        ig.pageId = resolved.pageId || ig.pageId
        connectedAccount = {
          id: resolved.igUserId,
          username: resolved.username,
          name: resolved.name,
          profile_picture_url: resolved.profilePictureUrl,
          account_type: 'BUSINESS',
        }
      } else {
        // Keep token so operator can finish with Meta Add account / manual IG User ID.
        ig.accessToken = userToken
      }

      tokenType = unified ? 'long' : 'short'
      setExpiryFromSeconds(token.body.expires_in)
      connectedAt = nowIso()
      persistConnection()
      broadcastSse({
        kind: 'instagram_connection',
        connected: Boolean(ig.accessToken && ig.igUserId),
        connectedAt,
        username: connectedAccount?.username || null,
      })
      pushOauthEvent({
        kind: 'facebook_oauth_success',
        mode: unified ? 'unified' : loginMode(),
        igUserId: ig.igUserId || null,
        pageId: ig.pageId || null,
        resolvedIg: Boolean(resolved.ok),
        via: resolved.via || null,
        attempts: resolved.attempts || null,
      })

      const uiHint = process.env.FRONTEND_PUBLIC_URL || 'https://yetiwize.com'
      const attemptSummary = JSON.stringify(resolved.attempts || [], null, 2)
      return res.type('html').send(`<!doctype html>
<html><body style="font-family:system-ui;padding:2rem;max-width:44rem">
  <h1>Instagram connect ${resolved.ok ? 'OK' : 'partial'}</h1>
  <p>${
    resolved.ok
      ? `Linked @${resolved.username || resolved.igUserId} via ${resolved.via || 'Unified Login'}.`
      : 'Token stored, but no Instagram professional account ID was returned. During Unified Login, select/share the Instagram asset (Rahul.Yetiwize). Or use Meta → Add account → paste token + IG id in the lab.'
  }</p>
  ${
    resolved.ok
      ? ''
      : `<p><strong>What to do</strong></p>
  <ol>
    <li>Lab → Generate Login URL again</li>
    <li>In the Meta dialog, choose business portfolio and <strong>share the Instagram account</strong></li>
    <li>Or Meta Unified login → Step 2 Add account → Generate token → Connect with access token in lab</li>
  </ol>
  <details><summary>Debug attempts</summary><pre>${attemptSummary}</pre></details>`
  }
  <p><a href="${uiHint}">Back to lab</a></p>
</body></html>`)
    } catch (err) {
      return res.status(500).send(err instanceof Error ? err.message : 'Facebook OAuth failed')
    }
  })

  app.post('/auth/instagram/deauthorize', (req, res) => {
    syncMetaFromStore()
    const signed = String(req.body?.signed_request || req.query.signed_request || '')
    const parsed = parseSignedRequest(signed, ig.appSecret)
    pushPrivacyEvent({
      kind: 'deauthorize',
      ok: parsed.ok,
      userId: parsed.data?.user_id || null,
      signatureVerified: parsed.signatureVerified || false,
      error: parsed.error || null,
    })
    if (parsed.ok && parsed.data?.user_id && String(parsed.data.user_id) === String(ig.igUserId)) {
      ig.accessToken = ''
      connectedAt = null
      connectedAccount = null
      store.clearConnection()
      broadcastSse({ kind: 'instagram_connection', connected: false, connectedAt: null })
    }
    res.status(200).json({ ok: true })
  })

  app.post('/auth/instagram/data-deletion', (req, res) => {
    syncMetaFromStore()
    const signed = String(req.body?.signed_request || req.query.signed_request || '')
    const parsed = parseSignedRequest(signed, ig.appSecret)
    const confirmationCode = `igdel_${crypto.randomBytes(8).toString('hex')}`
    const urls = publicUrls()
    const statusUrl = `${urls.publicBaseUrl}/auth/instagram/data-deletion/status?code=${confirmationCode}`
    pushPrivacyEvent({
      kind: 'data_deletion',
      ok: parsed.ok,
      userId: parsed.data?.user_id || null,
      confirmationCode,
      signatureVerified: parsed.signatureVerified || false,
    })
    res.status(200).json({ url: statusUrl, confirmation_code: confirmationCode })
  })

  app.get('/auth/instagram/data-deletion/status', (req, res) => {
    const code = String(req.query.code || '')
    const match = privacyEvents.find(
      (e) => e.kind === 'data_deletion' && e.confirmationCode === code,
    )
    res.type('html').send(`<!doctype html>
<html><body style="font-family:system-ui;padding:2rem">
  <h1>Data deletion status</h1>
  <p>Confirmation code: <code>${code || '(none)'}</code></p>
  <p>Status: ${match ? 'Received by WhatsApp Cloud Lab (playground - no production user data stored).' : 'Unknown code'}</p>
</body></html>`)
  })

  app.get('/webhooks/instagram', (req, res) => {
    const mode = String(req.query['hub.mode'] || '')
    const token = String(req.query['hub.verify_token'] || '')
    const challenge = String(req.query['hub.challenge'] || '')

    if (mode === 'subscribe' && token && token === ig.verifyToken) {
      webhookVerifiedAt = nowIso()
      persistConnection()
      pushEvent({
        type: 'webhook_verification',
        messageText: 'Instagram webhook verified by Meta',
        payload: { channel: 'instagram', mode, challengeReturned: true },
      })
      store.pushWebhookEvent({ kind: 'verification', ok: true })
      broadcastSse({ kind: 'instagram_health', webhookVerifiedAt })
      return res.status(200).send(challenge)
    }

    console.warn('[instagram webhook] verification failed', {
      mode,
      tokenMatched: token === ig.verifyToken,
    })
    return res.sendStatus(403)
  })

  app.post('/webhooks/instagram', (req, res) => {
    syncMetaFromStore()
    const sig = verifyHubSignature(req, ig.appSecret)
    if (ig.appSecret && !sig.ok) {
      webhookPostsRejected += 1
      lastWebhookRejectReason = sig.reason || 'signature_rejected'
      lastWebhookRejectAt = nowIso()
      console.warn('[instagram webhook] signature rejected', sig.reason)
      store.pushWebhookEvent({ kind: 'signature_rejected', reason: sig.reason })
      pushEvent({
        type: 'api_error',
        messageText: `Instagram webhook signature rejected (${sig.reason})`,
        payload: {
          channel: 'instagram',
          source: 'webhook_signature',
          reason: sig.reason,
          hint:
            'App Secret in Playground settings must match Meta App → Settings → Basic. Wrong secret = Meta POSTs never enter Chat.',
        },
      })
      persistConnection()
      broadcastSse({
        kind: 'instagram_webhook',
        webhookPostsReceived,
        webhookPostsRejected,
        lastWebhookRejectReason,
      })
      return res.sendStatus(403)
    }

    // Acknowledge quickly; process asynchronously
    res.sendStatus(200)
    webhookPostsReceived += 1
    lastWebhookRejectReason = null
    persistConnection()

    setImmediate(() => {
      try {
        const body = req.body
        console.log('[instagram webhook] POST', {
          object: body?.object || null,
          entryCount: Array.isArray(body?.entry) ? body.entry.length : 0,
          totalPosts: webhookPostsReceived,
          signatureOk: sig.ok || !ig.appSecret,
        })
        pushEvent({
          type: 'raw_webhook',
          payload: body,
          messageText: `Instagram webhook POST (${body?.object || 'unknown'})`,
        })
        store.pushWebhookEvent({
          kind: 'post_received',
          object: body?.object || null,
          entries: Array.isArray(body?.entry) ? body.entry.length : 0,
        })
        parseInstagramWebhook(body)
        broadcastSse({ kind: 'instagram_webhook', webhookPostsReceived })
      } catch (err) {
        console.error(
          '[instagram webhook] parse error',
          err instanceof Error ? err.message : err,
        )
      }
    })
  })

  return { safeConfig }
}
