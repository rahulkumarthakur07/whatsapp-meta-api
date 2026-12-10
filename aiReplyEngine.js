import {
  executeSlotaniTool,
  geminiToolDeclarations,
  groqTools,
  sanitizeToolArgs,
} from './slotaniPublicApi.js'

/** Keep rounds low so free Groq RPM lasts longer (each round = 1 Groq request). */
const MAX_TOOL_ROUNDS = 3
/** Booking needs more tool hops: search → outlet → services → slots → contact → otp (+ nudges). */
const MAX_BOOKING_TOOL_ROUNDS = 10
const GROQ_MIN_GAP_MS = Number(process.env.GROQ_MIN_GAP_MS || 1200)
const GROQ_RATE_RETRIES = Number(process.env.GROQ_RATE_RETRIES || 3)
const GROQ_RATE_BASE_WAIT_MS = Number(process.env.GROQ_RATE_BASE_WAIT_MS || 8000)

let groqNextAllowedAt = 0
/** @type {Promise<void>} */
let groqChain = Promise.resolve()

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function isRateLimitError(status, message = '') {
  const text = String(message || '')
  return (
    status === 429 ||
    /rate[_ ]?limit|too many requests|quota|tpm|rpm|tokens per minute|tokens per day|TPD|TPDay/i.test(
      text,
    )
  )
}

/** Daily/token-budget limits will not clear in a few seconds - do not burn retries. */
export function isHardQuotaError(message = '') {
  const text = String(message || '')
  // Do NOT match TPM "try again in Xs" or a mere /billing URL in Groq copy.
  return /tokens per day|TPD|TPDay|daily (quota|limit)|quota exceeded for metric|exceeded your current quota/i.test(
    text,
  )
}

function parseRetryAfterMs(response, body) {
  const header = response.headers?.get?.('retry-after')
  if (header) {
    const asNum = Number(header)
    if (Number.isFinite(asNum) && asNum >= 0) return Math.min(asNum * 1000, 60000)
    const asDate = Date.parse(header)
    if (!Number.isNaN(asDate)) return Math.min(Math.max(asDate - Date.now(), 0), 60000)
  }
  const fromBody =
    body?.error?.retry_after ??
    body?.retry_after ??
    body?.error?.details?.retry_delay
  if (typeof fromBody === 'number' && Number.isFinite(fromBody)) {
    return Math.min(fromBody > 1000 ? fromBody : fromBody * 1000, 60000)
  }
  return null
}

async function waitForGroqSlot() {
  const now = Date.now()
  const waitMs = Math.max(0, groqNextAllowedAt - now)
  if (waitMs > 0) {
    console.log('[groq] spacing requests', { waitMs })
    await sleep(waitMs)
  }
  groqNextAllowedAt = Date.now() + GROQ_MIN_GAP_MS
}

/**
 * Serialize Groq HTTP calls and retry on 429 with backoff.
 */
async function groqFetchJson(url, init) {
  const run = async () => {
    let lastBody = null
    let lastStatus = 0
    let lastError = 'Groq request failed'

    for (let attempt = 0; attempt <= GROQ_RATE_RETRIES; attempt += 1) {
      await waitForGroqSlot()
      const response = await fetch(url, init)
      const text = await response.text()
      let body = null
      try {
        body = text ? JSON.parse(text) : null
      } catch {
        body = { raw: text }
      }
      lastBody = body
      lastStatus = response.status
      lastError = body?.error?.message || `Groq HTTP ${response.status}`

      if (response.ok) {
        return { ok: true, status: response.status, body, response }
      }

      if (isRateLimitError(response.status, lastError) && attempt < GROQ_RATE_RETRIES) {
        if (isHardQuotaError(lastError)) {
          console.warn('[groq] hard quota / daily limit - failing fast for Gemini fallback', {
            error: lastError,
          })
          return {
            ok: false,
            status: response.status,
            body,
            response,
            error: lastError,
            rateLimited: true,
          }
        }
        const retryAfter =
          parseRetryAfterMs(response, body) ??
          GROQ_RATE_BASE_WAIT_MS * Math.pow(2, attempt)
        const waitMs = Math.min(Math.max(retryAfter, GROQ_RATE_BASE_WAIT_MS), 60000)
        console.warn('[groq] rate limited, waiting then retry', {
          attempt: attempt + 1,
          waitMs,
          error: lastError,
        })
        groqNextAllowedAt = Date.now() + waitMs
        await sleep(waitMs)
        continue
      }

      return {
        ok: false,
        status: response.status,
        body,
        response,
        error: lastError,
        rateLimited: isRateLimitError(response.status, lastError),
      }
    }

    return {
      ok: false,
      status: lastStatus,
      body: lastBody,
      error: lastError,
      rateLimited: isRateLimitError(lastStatus, lastError),
    }
  }

  const queued = groqChain.then(run, run)
  groqChain = queued.then(
    () => undefined,
    () => undefined,
  )
  return queued
}

function parseArgs(args) {
  let parsed = {}
  if (args && typeof args === 'object') {
    parsed = args
  } else if (typeof args === 'string') {
    try {
      parsed = JSON.parse(args)
    } catch {
      parsed = {}
    }
  }
  return sanitizeToolArgs(parsed)
}

function toToolTrace(name, args, result) {
  return {
    name,
    args,
    ok: Boolean(result?.ok),
    error: result?.error || null,
    request: result?.request || null,
    response: result?.ok ? result.data : result?.data || { error: result?.error },
  }
}

async function runSlotaniTools(calls) {
  const results = []
  const traces = []
  for (const call of calls) {
    const name = call.name
    const args = parseArgs(call.args)
    console.log('[slotani-tool]', name, args)
    const result = await executeSlotaniTool(name, args)
    results.push({ name, result })
    traces.push(toToolTrace(name, args, result))
  }
  return { results, traces }
}

export function isCasualGreeting(text) {
  const t = String(text || '').trim().toLowerCase()
  if (!t || t.length > 40) return false
  return /^(hi|hii+|hello|hey|hlo|helo|hola|yo|sup|bruh|bro|ok+|okay|k+|thanks|thank you|thx|ty|bye|good morning|good night|gm|gn|namaste|namaskar|नमस्ते|नमस्कार)([\s!,.?]|$)/i.test(
    t,
  )
}

function lastUserText(history) {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (history[i].role === 'user') return history[i].content
  }
  return ''
}

function fallbackReplyFromTools(traces) {
  if (!traces.length) {
    return 'Hey! How can I help you book or find an outlet on Slotani?'
  }
  const search = traces.find((t) => t.name === 'search_outlets' && t.ok)
  const outlets = search?.response?.outlets
  if (Array.isArray(outlets) && outlets.length) {
    const names = outlets
      .slice(0, 3)
      .map((o) => o.name || o.businessName)
      .filter(Boolean)
    if (names.length) {
      return `Here are some outlets I found: ${names.join(', ')}. Want details on one of them?`
    }
  }
  if (search && search.ok && Array.isArray(outlets) && outlets.length === 0) {
    return 'I could not find matching outlets for that search. Tell me a city or business name and I will try again.'
  }
  return 'I looked that up. Tell me the city or outlet name if you want me to dig deeper.'
}

/**
 * @param {object} options
 * @param {Array<{role:string,content:string}>} options.history
 * @param {string} options.systemPrompt
 * @param {string} options.groqApiKey
 * @param {string} options.groqModel
 */
export async function groqReplyWithTools(options) {
  const {
    history,
    systemPrompt,
    groqApiKey,
    groqModel,
    bookingActive = false,
    maxToolRounds,
  } = options
  if (!groqApiKey) return { ok: false, error: 'GROQ_API_KEY is not configured', toolCalls: [] }
  if (!systemPrompt.trim()) return { ok: false, error: 'Knowledge document is empty', toolCalls: [] }
  if (!history.length) return { ok: false, error: 'No chat history for this number', toolCalls: [] }

  const userText = lastUserText(history)
  const bookingTurn =
    bookingActive || isBookingIntent(userText) || looksLikeOtpCode(userText) || looksLikeEmailAndName(userText)
  const rounds = Math.max(
    2,
    Number(maxToolRounds) || (bookingTurn ? MAX_BOOKING_TOOL_ROUNDS : MAX_TOOL_ROUNDS),
  )
  const casual = !bookingTurn && isCasualGreeting(userText)

  /** @type {Array<Record<string, unknown>>} */
  const messages = [
    { role: 'system', content: systemPrompt },
    ...(bookingTurn
      ? [
          {
            role: 'system',
            content:
              'BOOKING TURN: You MUST call Slotani tools before answering. Do not invent outlets, services, times, or confirmation. If the guest named an outlet/service/time, search and select via tools, then ask only for what is still missing (usually name + email, then OTP).',
          },
        ]
      : []),
    ...(casual
      ? [
          {
            role: 'system',
            content:
              'The latest user message is a short greeting/slang only. Reply warmly in 1-2 short lines. Do not call tools. Do not continue an old outlet search unless they ask again.',
          },
        ]
      : []),
    ...history.map((item) => ({
      role: item.role === 'assistant' ? 'assistant' : 'user',
      content: item.content,
    })),
  ]

  /** @type {Array<object>} */
  const allTraces = []
  let lastBody = null
  let schemaRetryUsed = false
  let textOnlyRetryUsed = false

  for (let round = 0; round < rounds; round += 1) {
    // Last round (or casual greeting): text only. Earlier rounds may use tools.
    const disableTools = casual || round === rounds - 1 || textOnlyRetryUsed

    const fetched = await groqFetchJson('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${groqApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: groqModel,
        temperature: 0.2,
        max_tokens: 500,
        ...(disableTools
          ? {}
          : {
              tools: groqTools({ bookingOnly: bookingTurn }),
              tool_choice: 'auto',
            }),
        messages,
      }),
    })

    lastBody = fetched.body

    if (!fetched.ok) {
      const errMsg = String(fetched.error || `Groq HTTP ${fetched.status}`)
      const schemaFail = /tool call validation failed|did not match schema|expected number/i.test(
        errMsg,
      )
      const toolNoneConflict = /tool choice is none|model called a tool/i.test(errMsg)

      if (schemaFail && !schemaRetryUsed && !disableTools) {
        schemaRetryUsed = true
        messages.push({
          role: 'system',
          content:
            'Previous tool call was invalid. Retry tools without null values. Omit unknown optional fields (especially lat/lng). For "near me", use search_outlets with q=city/area only.',
        })
        round -= 1
        continue
      }

      // Model tried to call tools while we asked for a final text answer.
      if (toolNoneConflict && !textOnlyRetryUsed) {
        textOnlyRetryUsed = true
        messages.push({
          role: 'system',
          content:
            'Do NOT call tools now. Write the final short WhatsApp reply only, using any tool results already above. If results were empty, say so and ask for a city or business name.',
        })
        round -= 1
        continue
      }

      if (toolNoneConflict && allTraces.length) {
        return {
          ok: true,
          reply: fallbackReplyFromTools(allTraces),
          meta: fetched.body,
          provider: 'groq',
          toolCalls: allTraces,
          note: 'Recovered after tool-choice conflict using tool results',
        }
      }

      return {
        ok: false,
        error: errMsg,
        meta: fetched.body,
        toolCalls: allTraces,
        rateLimited: Boolean(fetched.rateLimited),
      }
    }

    const message = fetched.body?.choices?.[0]?.message
    const toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : []
    if (toolCalls.length && !disableTools) {
      messages.push(message)
      const executed = await runSlotaniTools(
        toolCalls.map((call) => ({
          name: call.function?.name,
          args: call.function?.arguments,
        })),
      )
      allTraces.push(...executed.traces)
      for (let i = 0; i < toolCalls.length; i += 1) {
        messages.push({
          role: 'tool',
          tool_call_id: toolCalls[i].id,
          content: JSON.stringify(executed.results[i]?.result || { ok: false, error: 'tool failed' }),
        })
      }
      // After tools, nudge a text answer next (still allows one more tool round if needed before last).
      messages.push({
        role: 'system',
        content:
          'Tool results are ready. Prefer a short final WhatsApp answer now. Only call another tool if critical data is still missing.',
      })
      continue
    }

    // If tools somehow appear while disabled, ignore them and ask for text.
    if (toolCalls.length && disableTools) {
      if (!textOnlyRetryUsed) {
        textOnlyRetryUsed = true
        messages.push({
          role: 'system',
          content: 'Do NOT call tools. Reply with final WhatsApp text only.',
        })
        round -= 1
        continue
      }
      return {
        ok: true,
        reply: fallbackReplyFromTools(allTraces),
        meta: fetched.body,
        provider: 'groq',
        toolCalls: allTraces,
        note: 'Ignored extra tool calls and used fallback text',
      }
    }

    const reply = String(message?.content || '').trim()
    if (!reply) {
      if (allTraces.length || casual) {
        return {
          ok: true,
          reply: fallbackReplyFromTools(allTraces),
          meta: fetched.body,
          provider: 'groq',
          toolCalls: allTraces,
          note: 'Empty model text; used fallback reply',
        }
      }
      return { ok: false, error: 'Groq returned an empty reply', meta: fetched.body, toolCalls: allTraces }
    }
    return {
      ok: true,
      reply: reply.slice(0, 3500),
      meta: fetched.body,
      provider: 'groq',
      toolCalls: allTraces,
    }
  }

  if (allTraces.length || casual) {
    return {
      ok: true,
      reply: fallbackReplyFromTools(allTraces),
      meta: lastBody,
      provider: 'groq',
      toolCalls: allTraces,
      note: 'Tool loop ended; used fallback reply',
    }
  }

  return {
    ok: false,
    error: 'Groq tool loop exceeded max rounds without a final answer',
    meta: lastBody,
    toolCalls: allTraces,
  }
}

function ollamaBaseUrl(base) {
  return String(base || process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/$/, '')
}

/**
 * Stream one Ollama /api/chat turn (NDJSON). Accumulates assistant content + tool_calls.
 * @param {{ base: string, payload: object, onPartial?: (text: string) => void }} opts
 */
async function streamOllamaChat(opts) {
  const { base, payload, onPartial } = opts
  const response = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, stream: true }),
  })

  if (!response.ok) {
    const text = await response.text()
    let body = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = { raw: text }
    }
    return {
      ok: false,
      status: response.status,
      error: body?.error || `Ollama HTTP ${response.status}`,
      body,
      message: null,
    }
  }

  if (!response.body) {
    return { ok: false, status: response.status, error: 'Ollama returned empty body', body: null, message: null }
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let content = ''
  /** @type {Array<object>} */
  let toolCalls = []
  /** @type {object | null} */
  let lastChunk = null
  let lastPartialAt = 0
  const PARTIAL_EVERY_MS = 90

  const emitPartial = (force = false) => {
    if (typeof onPartial !== 'function') return
    const now = Date.now()
    if (!force && now - lastPartialAt < PARTIAL_EVERY_MS) return
    lastPartialAt = now
    onPartial(content)
  }

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const lines = buffer.split('\n')
    buffer = lines.pop() || ''
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let chunk
      try {
        chunk = JSON.parse(trimmed)
      } catch {
        continue
      }
      lastChunk = chunk
      if (chunk?.error) {
        return {
          ok: false,
          status: response.status,
          error: String(chunk.error),
          body: chunk,
          message: null,
        }
      }
      const piece = chunk?.message?.content
      if (typeof piece === 'string' && piece.length) {
        content += piece
        emitPartial(false)
      }
      if (Array.isArray(chunk?.message?.tool_calls) && chunk.message.tool_calls.length) {
        toolCalls = chunk.message.tool_calls
      }
    }
  }

  if (buffer.trim()) {
    try {
      const chunk = JSON.parse(buffer.trim())
      lastChunk = chunk
      if (chunk?.error) {
        return {
          ok: false,
          status: response.status,
          error: String(chunk.error),
          body: chunk,
          message: null,
        }
      }
      const piece = chunk?.message?.content
      if (typeof piece === 'string' && piece.length) content += piece
      if (Array.isArray(chunk?.message?.tool_calls) && chunk.message.tool_calls.length) {
        toolCalls = chunk.message.tool_calls
      }
    } catch {
      // ignore trailing junk
    }
  }

  emitPartial(true)

  const message = {
    role: 'assistant',
    content,
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
  }

  return {
    ok: true,
    status: response.status,
    error: null,
    body: { ...(lastChunk || {}), message },
    message,
  }
}

/**
 * Extract assistant text from Ollama native / OpenAI-compat payloads.
 * Qwen3/Sathi often fills `thinking`/`reasoning` and leaves content empty unless think=false.
 */
function extractOllamaText(message) {
  if (!message || typeof message !== 'object') return ''
  const content = String(message.content || '').trim()
  if (content) return content
  // Last resort: never return long chain-of-thought as customer text
  return ''
}

/**
 * Sathi/Qwen ChatML sometimes writes tool calls as XML in content instead of tool_calls[].
 * @param {string} content
 * @returns {{ calls: Array<{name:string,args:unknown}>, cleaned: string }}
 */
function parseChatMlToolCalls(content) {
  const text = String(content || '')
  /** @type {Array<{name:string,args:unknown}>} */
  const calls = []
  const re = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi
  let match
  while ((match = re.exec(text)) !== null) {
    const raw = String(match[1] || '').trim()
    try {
      const parsed = JSON.parse(raw)
      const name = String(parsed?.name || '').trim()
      if (name) calls.push({ name, args: parsed.arguments ?? {} })
    } catch {
      // ignore malformed blocks
    }
  }
  const cleaned = text
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
    .replace(/<tool_call>[\s\S]*$/gi, '')
    .replace(/<\/?tool_call>/gi, '')
    .trim()
  return { calls, cleaned, hadToolMarkup: /<\/?tool_call>/i.test(text) }
}

export function isBookingIntent(text) {
  const t = String(text || '').toLowerCase()
  return /book|booking|garnu|garncha|garnxa|slot|appointment|salon|haircut|reserve|beauty|hub|otp|verify|confirm|भर्ना|बुक|बुकि[ंङ]ग|समय/.test(
    t,
  )
}

export function looksLikeOtpCode(text) {
  return /^\s*\d{6}\s*$/.test(String(text || ''))
}

export function looksLikeEmailAndName(text) {
  const t = String(text || '')
  return /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i.test(t)
}

/** True when the model actually hit Slotani booking/browse APIs. */
export function usedBookingApis(toolCalls = []) {
  const names = new Set([
    'search_outlets',
    'search_businesses',
    'get_outlet_public',
    'get_available_slots',
    'guest_booking_get_state',
    'guest_booking_select_outlet',
    'guest_booking_select_services',
    'guest_booking_select_team',
    'guest_booking_list_slots',
    'guest_booking_select_slot',
    'guest_booking_set_contact',
    'guest_booking_send_otp',
    'guest_booking_verify_otp',
    'guest_booking_cancel',
  ])
  return (toolCalls || []).some((t) => names.has(t.name) && t.ok)
}

export function verifyOtpSucceeded(toolCalls = []) {
  return (toolCalls || []).some(
    (t) => t.name === 'guest_booking_verify_otp' && t.ok && t.response?.bookingId,
  )
}

export function claimsBookingConfirmed(reply) {
  return /booking (is )?confirm|confirmed|you('re| are) booked|booking done|reservation (is )?confirm/i.test(
    String(reply || ''),
  )
}

/** Models that cannot call tools - booking must use Groq/Gemini AI instead. */
export function ollamaModelLacksTools(model) {
  return /gemma3/i.test(String(model || ''))
}

function nepaliBookingFallback() {
  return 'हजुर, booking सुरु गरौं। कुन शहर र कुन service चाहियो? उदाहरण: Kathmandu, haircut।'
}

/**
 * Local Ollama chat (e.g. Sathi) with Slotani tools.
 * STT/TTS stay on Groq elsewhere - this is chat only.
 *
 * @param {object} options
 * @param {Array<{role:string,content:string}>} options.history
 * @param {string} options.systemPrompt
 * @param {string} [options.ollamaBaseUrl]
 * @param {string} options.ollamaModel
 * @param {boolean} [options.bookingActive]
 * @param {(partial: string) => void} [options.onPartial] live token callback for UI
 */
export async function ollamaReplyWithTools(options) {
  const {
    history,
    systemPrompt,
    ollamaModel,
    bookingActive = false,
    onPartial,
    maxToolRounds,
  } = options
  const base = ollamaBaseUrl(options.ollamaBaseUrl)
  const model = String(ollamaModel || '').trim()
  if (!model) return { ok: false, error: 'OLLAMA_MODEL is not configured', toolCalls: [] }
  if (!systemPrompt.trim()) return { ok: false, error: 'Knowledge document is empty', toolCalls: [] }
  if (!history.length) return { ok: false, error: 'No chat history for this number', toolCalls: [] }

  const userText = lastUserText(history)
  const bookingTurn =
    bookingActive || isBookingIntent(userText) || looksLikeOtpCode(userText) || looksLikeEmailAndName(userText)
  const rounds = Math.max(
    2,
    Number(maxToolRounds) || (bookingTurn ? MAX_BOOKING_TOOL_ROUNDS : MAX_TOOL_ROUNDS),
  )
  const casual = !bookingTurn && isCasualGreeting(userText)
  const nepaliHint = bookingTurn
    ? 'ONE language only. Short WhatsApp reply after tools. No emojis/markdown/URLs/tool names.'
    : [
        'Spoken WhatsApp style: short, clear, to the point.',
        'Use ONE language only - Nepali OR English - matching the customer. Do not mix both in one reply.',
        'If they write Nepali (Devanagari or Romanized), reply in simple Nepali. If English, reply in simple English.',
        'No emojis, markdown, bullets, URLs, or tool names. Usually 1-3 short sentences. Ask at most one question.',
      ].join(' ')

  /** @type {Array<Record<string, unknown>>} */
  const messages = [
    { role: 'system', content: `${systemPrompt}\n\n${nepaliHint}` },
    ...(bookingTurn
      ? [
          {
            role: 'system',
            content:
              'BOOKING TURN: Call search_outlets NOW if they named an outlet. Do not write plain text first.',
          },
        ]
      : []),
    ...(casual
      ? [
          {
            role: 'system',
            content:
              'The latest user message is a short greeting only. Reply warmly in 1-2 short lines. Do not call tools.',
          },
        ]
      : []),
    // Keep booking context short for local models (speed + better tool focus).
    ...(bookingTurn ? history.slice(-8) : history).map((item) => ({
      role: item.role === 'assistant' ? 'assistant' : 'user',
      content: item.content,
    })),
  ]

  /** @type {Array<object>} */
  const allTraces = []
  let lastBody = null
  let chatMlStripRetryUsed = false
  let toolsUnsupported = false
  let bookingToolNudges = 0

  for (let round = 0; round < rounds; round += 1) {
    const hasBookingTools = usedBookingApis(allTraces)
    // Keep tools available on booking turns until at least one booking API succeeds.
    // Only force a text wrap-up after tools ran (or on pure chat turns).
    const disableTools =
      casual ||
      toolsUnsupported ||
      (round === rounds - 1 && (!bookingTurn || hasBookingTools))
    // Stream final/text-only turns so AI activity can show tokens live.
    // Tool rounds stay non-stream so tool_calls arrive as one complete object.
    const wantStream = Boolean(disableTools && typeof onPartial === 'function')
    const payload = {
      model,
      stream: false,
      think: false,
      messages,
      options: {
        temperature: bookingTurn ? 0 : 0.2,
        // Tool rounds stay short so local 4B CPUs finish; final text can be longer.
        num_predict: disableTools ? 400 : bookingTurn ? 256 : 700,
      },
      ...(disableTools
        ? {}
        : {
            tools: groqTools({ bookingOnly: bookingTurn }),
          }),
    }

    let body = null
    let message = {}

    try {
      if (wantStream) {
        if (typeof onPartial === 'function') onPartial('')
        const streamed = await streamOllamaChat({
          base,
          payload,
          onPartial: (partial) => {
            if (typeof onPartial === 'function') onPartial(partial)
          },
        })
        body = streamed.body
        lastBody = body
        if (!streamed.ok) {
          const ollamaError = String(streamed.error || '')
          if (/does not support tools/i.test(ollamaError) && !toolsUnsupported) {
            toolsUnsupported = true
            console.warn('[ollama] model has no tools', { model, bookingTurn })
            if (bookingTurn) {
              return {
                ok: false,
                error: ollamaError,
                toolsUnsupported: true,
                needsToolCapableProvider: true,
                meta: body,
                toolCalls: allTraces,
                provider: 'ollama',
              }
            }
            round -= 1
            continue
          }
          return {
            ok: false,
            error: ollamaError || 'Ollama stream failed',
            meta: body,
            toolCalls: allTraces,
            toolsUnsupported,
          }
        }
        message = streamed.message || {}
      } else {
        const roundTimeoutMs = bookingTurn ? 120000 : 90000
        const controller = new AbortController()
        const kill = setTimeout(() => controller.abort(), roundTimeoutMs)
        let response
        try {
          response = await fetch(`${base}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: controller.signal,
          })
        } catch (err) {
          clearTimeout(kill)
          if (err?.name === 'AbortError') {
            return {
              ok: false,
              error: `Ollama round timed out after ${roundTimeoutMs}ms`,
              toolCalls: allTraces,
              needsToolCapableProvider: bookingTurn,
              timedOut: true,
              provider: 'ollama',
            }
          }
          throw err
        }
        clearTimeout(kill)
        const text = await response.text()
        try {
          body = text ? JSON.parse(text) : null
        } catch {
          body = { raw: text }
        }
        lastBody = body

        const ollamaError = String(body?.error || '')
        if (ollamaError) {
          if (/does not support tools/i.test(ollamaError) && !toolsUnsupported) {
            toolsUnsupported = true
            console.warn('[ollama] model has no tools', { model, bookingTurn })
            if (bookingTurn) {
              return {
                ok: false,
                error: ollamaError,
                toolsUnsupported: true,
                needsToolCapableProvider: true,
                meta: body,
                toolCalls: allTraces,
                provider: 'ollama',
              }
            }
            round -= 1
            continue
          }
          return {
            ok: false,
            error: ollamaError,
            meta: body,
            toolCalls: allTraces,
            toolsUnsupported,
          }
        }

        if (!response.ok) {
          return {
            ok: false,
            error: body?.error || `Ollama HTTP ${response.status}`,
            meta: body,
            toolCalls: allTraces,
          }
        }
        message = body?.message || {}
      }
    } catch (err) {
      return {
        ok: false,
        error: `Ollama unreachable at ${base}: ${err instanceof Error ? err.message : String(err)}`,
        toolCalls: allTraces,
      }
    }

    let toolCalls = Array.isArray(message?.tool_calls) ? message.tool_calls : []
    const rawContent = extractOllamaText(message)
    const chatMl = parseChatMlToolCalls(rawContent)

    // Prefer structured tool_calls; also accept ChatML <tool_call> in content.
    if (!toolCalls.length && chatMl.calls.length) {
      toolCalls = chatMl.calls.map((c, i) => ({
        id: `chatml_${round}_${i}`,
        function: { name: c.name, arguments: c.args },
      }))
    }

    // qwen3 sometimes duplicates the same tool in one response - keep first only.
    if (toolCalls.length > 1) {
      const seen = new Set()
      toolCalls = toolCalls.filter((call) => {
        const name = call.function?.name || call.name || ''
        const args = call.function?.arguments ?? call.arguments ?? {}
        const key = `${name}:${typeof args === 'string' ? args : JSON.stringify(args)}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
    }

    if (toolCalls.length && !disableTools) {
      messages.push({
        role: 'assistant',
        content: chatMl.cleaned || message.content || '',
        tool_calls: toolCalls,
      })
      const executed = await runSlotaniTools(
        toolCalls.map((call) => ({
          name: call.function?.name || call.name,
          args: call.function?.arguments ?? call.arguments,
        })),
      )
      allTraces.push(...executed.traces)
      for (let i = 0; i < toolCalls.length; i += 1) {
        messages.push({
          role: 'tool',
          content: JSON.stringify(executed.results[i]?.result || { ok: false, error: 'tool failed' }),
        })
      }
      messages.push({
        role: 'system',
        content: bookingTurn
          ? 'Tool results are ready. Continue the booking playbook with the NEXT required tool if the step is incomplete. Only send a short WhatsApp question when you need the guest to choose (outlet/service/time/name/email/OTP). Never invent data.'
          : 'Tool results are ready. Prefer a short final WhatsApp answer now. Only call another tool if critical data is still missing. Never invent tools that were not provided.',
      })
      continue
    }

    // Booking: model answered in plain text without tools - nudge and retry.
    if (bookingTurn && !disableTools && !usedBookingApis(allTraces) && bookingToolNudges < 3) {
      bookingToolNudges += 1
      console.warn('[ollama] booking reply without tools; nudging', {
        model,
        nudge: bookingToolNudges,
        preview: String(rawContent || '').slice(0, 120),
      })
      if (rawContent || chatMl.cleaned) {
        messages.push({
          role: 'assistant',
          content: chatMl.cleaned || rawContent,
        })
      }
      messages.push({
        role: 'system',
        content:
          'STOP. That answer used no Slotani tools. Call search_outlets now (or guest_booking_get_state if a wizard is active). Do not write a normal chat reply until after a tool result.',
      })
      continue
    }

    // Casual / final round: strip hallucinated tool XML; never send it to WhatsApp.
    let reply = chatMl.cleaned || (chatMl.hadToolMarkup ? '' : rawContent)
    if ((chatMl.calls.length || chatMl.hadToolMarkup) && disableTools) {
      if (!chatMlStripRetryUsed) {
        chatMlStripRetryUsed = true
        messages.push({
          role: 'assistant',
          content: rawContent,
        })
        messages.push({
          role: 'system',
          content:
            'Do NOT emit <tool_call> tags or invent tools. Reply with a short natural WhatsApp message only. If they want booking, ask city and service.',
        })
        round -= 1
        continue
      }
      const safeReply =
        chatMl.cleaned ||
        (casual
          ? 'नमस्ते! Slotani मा कसरी सहयोग गरौं - booking वा outlet खोज्ने?'
          : bookingTurn
            ? nepaliBookingFallback()
            : fallbackReplyFromTools(allTraces))
      return {
        ok: true,
        reply: String(safeReply).slice(0, 3500),
        meta: body,
        provider: 'ollama',
        toolCalls: allTraces,
        note: 'Stripped hallucinated ChatML tool call',
      }
    }

    // Always strip leftover ChatML tool tags from customer-facing text.
    const finalParsed = parseChatMlToolCalls(reply)
    reply = finalParsed.cleaned || (finalParsed.hadToolMarkup || finalParsed.calls.length ? '' : reply)

    if (!reply) {
      const fallback = casual
        ? 'नमस्ते! Slotani मा कसरी सहयोग गरौं?'
        : allTraces.length
          ? fallbackReplyFromTools(allTraces)
          : bookingTurn
            ? nepaliBookingFallback()
            : 'म बुझिनँ। कृपया फेरि छोटो लेख्नुहोस् - booking वा outlet खोज्ने?'
      return {
        ok: true,
        reply: fallback,
        meta: body,
        provider: 'ollama',
        toolCalls: allTraces,
        note: 'Empty Ollama text; used fallback reply',
      }
    }

    return {
      ok: true,
      reply: reply.slice(0, 3500),
      meta: body,
      provider: 'ollama',
      toolCalls: allTraces,
    }
  }

  if (allTraces.length || casual || bookingTurn) {
    return {
      ok: true,
      reply: allTraces.length
        ? fallbackReplyFromTools(allTraces)
        : casual
          ? 'नमस्ते! Slotani मा कसरी सहयोग गरौं?'
          : nepaliBookingFallback(),
      meta: lastBody,
      provider: 'ollama',
      toolCalls: allTraces,
      note: 'Ollama tool loop ended; used fallback reply',
    }
  }

  return {
    ok: true,
    reply: 'म बुझिनँ। कृपया फेरि छोटो लेख्नुहोस्।',
    meta: lastBody,
    provider: 'ollama',
    toolCalls: allTraces,
    note: 'Ollama tool loop ended without tools; used generic fallback',
  }
}

/**
 * @param {object} options
 * @param {Array<{role:string,content:string}>} options.history
 * @param {string} options.systemPrompt
 * @param {string} options.geminiApiKey
 * @param {string} options.geminiModel
 */
export async function geminiReplyWithTools(options) {
  const {
    history,
    systemPrompt,
    geminiApiKey,
    geminiModel,
    bookingActive = false,
    maxToolRounds,
  } = options
  if (!geminiApiKey) return { ok: false, error: 'GEMINI_API_KEY is not configured', toolCalls: [] }
  if (!systemPrompt.trim()) return { ok: false, error: 'Knowledge document is empty', toolCalls: [] }
  if (!history.length) return { ok: false, error: 'No chat history for this number', toolCalls: [] }

  const userText = lastUserText(history)
  const bookingTurn =
    bookingActive || isBookingIntent(userText) || looksLikeOtpCode(userText) || looksLikeEmailAndName(userText)
  const rounds = Math.max(
    2,
    Number(maxToolRounds) || (bookingTurn ? MAX_BOOKING_TOOL_ROUNDS : MAX_TOOL_ROUNDS),
  )
  const casual = !bookingTurn && isCasualGreeting(userText)
  const systemText = [
    systemPrompt,
    bookingTurn
      ? 'BOOKING TURN: You MUST call Slotani tools before answering. Do not invent outlets, services, times, or confirmation. If outlet/service/time were named, search and select via tools, then ask only for missing name/email or OTP.'
      : '',
    casual
      ? 'The latest user message is a short greeting/slang only. Reply warmly in 1-2 short lines. Do not call tools.'
      : '',
  ]
    .filter(Boolean)
    .join('\n\n')

  /** @type {Array<Record<string, unknown>>} */
  let contents = history.map((item) => ({
    role: item.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: item.content }],
  }))

  const model = encodeURIComponent(geminiModel || 'gemini-3.8-flash')
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(geminiApiKey)}`
  /** @type {Array<object>} */
  const allTraces = []
  let lastBody = null

  for (let round = 0; round < rounds; round += 1) {
    const disableTools = casual || round === rounds - 1
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: systemText }] },
        contents,
        ...(disableTools
          ? {
              tool_config: { function_calling_config: { mode: 'NONE' } },
            }
          : {
              tools: [{ function_declarations: geminiToolDeclarations({ bookingOnly: bookingTurn }) }],
              tool_config: { function_calling_config: { mode: 'AUTO' } },
            }),
        generationConfig: {
          temperature: 0.2,
          maxOutputTokens: 500,
        },
      }),
    })

    const text = await response.text()
    let body = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = { raw: text }
    }
    lastBody = body

    if (!response.ok) {
      const errMsg = body?.error?.message || `Gemini HTTP ${response.status}`
      if (/tool|function call/i.test(errMsg) && allTraces.length) {
        return {
          ok: true,
          reply: fallbackReplyFromTools(allTraces),
          meta: body,
          provider: 'gemini',
          toolCalls: allTraces,
          note: 'Recovered after Gemini tool conflict',
        }
      }
      return {
        ok: false,
        error: errMsg,
        meta: body,
        toolCalls: allTraces,
        rateLimited: isRateLimitError(response.status, errMsg),
      }
    }

    const parts = body?.candidates?.[0]?.content?.parts
    if (!Array.isArray(parts) || !parts.length) {
      if (allTraces.length || casual) {
        return {
          ok: true,
          reply: fallbackReplyFromTools(allTraces),
          meta: body,
          provider: 'gemini',
          toolCalls: allTraces,
        }
      }
      return { ok: false, error: 'Gemini returned an empty reply', meta: body, toolCalls: allTraces }
    }

    const functionCalls = parts.filter((part) => part.functionCall?.name)
    if (functionCalls.length && !disableTools) {
      const responseParts = []
      for (const part of functionCalls) {
        const call = part.functionCall
        const args = sanitizeToolArgs(call.args || {})
        console.log('[slotani-tool]', call.name, args)
        const executed = await executeSlotaniTool(call.name, args)
        allTraces.push(toToolTrace(call.name, args, executed))
        responseParts.push({
          functionResponse: {
            name: call.name,
            response: executed,
          },
        })
      }
      contents = [
        ...contents,
        { role: 'model', parts },
        { role: 'user', parts: responseParts },
      ]
      continue
    }

    if (functionCalls.length && disableTools) {
      return {
        ok: true,
        reply: fallbackReplyFromTools(allTraces),
        meta: body,
        provider: 'gemini',
        toolCalls: allTraces,
        note: 'Ignored tool calls while tools disabled',
      }
    }

    const reply = parts.map((part) => part?.text || '').join('\n').trim()
    if (!reply) {
      return {
        ok: true,
        reply: fallbackReplyFromTools(allTraces),
        meta: body,
        provider: 'gemini',
        toolCalls: allTraces,
      }
    }
    return {
      ok: true,
      reply: reply.slice(0, 3500),
      meta: body,
      provider: 'gemini',
      toolCalls: allTraces,
    }
  }

  return {
    ok: true,
    reply: fallbackReplyFromTools(allTraces),
    meta: lastBody,
    provider: 'gemini',
    toolCalls: allTraces,
    note: 'Gemini loop ended; used fallback reply',
  }
}
