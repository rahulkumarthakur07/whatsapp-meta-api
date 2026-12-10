/**
 * Allowlisted Slotani public API helpers for WhatsApp AI tool calls.
 * Browse/read helpers + controlled guest-booking writes (hold / email OTP / verify).
 */

import { createGuestBookingTools } from './guestBookingTools.js'

const DEFAULT_BASE = 'https://qa.slotani.com/api/v1'

const GUEST_BOOKING_WRITE_RE =
  /^\/outlets\/[^/]+\/(slot-holds(?:\/release)?|bookings\/guest(?:\/verify)?)$/

function env(name, fallback = '') {
  return String(process.env[name] || fallback).trim()
}

export function getSlotaniApiConfig() {
  const base = env('SLOTANI_API_BASE', DEFAULT_BASE).replace(/\/$/, '')
  return {
    base,
    cfClientId: env('CF_ACCESS_CLIENT_ID') || env('SLOTANI_CF_ACCESS_CLIENT_ID'),
    cfClientSecret: env('CF_ACCESS_CLIENT_SECRET') || env('SLOTANI_CF_ACCESS_CLIENT_SECRET'),
    configured: Boolean(base),
  }
}

function buildHeaders() {
  const { cfClientId, cfClientSecret } = getSlotaniApiConfig()
  /** @type {Record<string, string>} */
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  }
  if (cfClientId && cfClientSecret) {
    headers['CF-Access-Client-Id'] = cfClientId
    headers['CF-Access-Client-Secret'] = cfClientSecret
  }
  return headers
}

function assertSafePath(
  pathname,
  { allowOutlets = false, allowGuestBookingWrite = false, method = 'GET' } = {},
) {
  const path = String(pathname || '')
  if (path.includes('..') || path.includes('\\')) {
    throw new Error('Invalid path')
  }
  if (path.startsWith('/public/')) return path
  if (allowOutlets && path.startsWith('/outlets/')) {
    if (method === 'GET') return path
    if (allowGuestBookingWrite && GUEST_BOOKING_WRITE_RE.test(path)) return path
    throw new Error('Outlet write path not allowlisted for guest booking')
  }
  throw new Error('Only allowlisted public/outlet routes are allowed')
}

async function slotaniRequest(
  method,
  pathname,
  { query = {}, body = undefined, allowOutlets = false, allowGuestBookingWrite = false } = {},
) {
  const { base } = getSlotaniApiConfig()
  const safePath = assertSafePath(pathname, {
    allowOutlets,
    allowGuestBookingWrite,
    method,
  })
  const url = new URL(`${base}${safePath}`)
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === '') continue
    url.searchParams.set(key, String(value))
  }

  const started = Date.now()
  const response = await fetch(url.toString(), {
    method,
    headers: buildHeaders(),
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const durationMs = Date.now() - started

  const text = await response.text()
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = { raw: text.slice(0, 500) }
  }

  const request = {
    method,
    url: url.toString(),
    path: safePath,
    status: response.status,
    durationMs,
  }

  if (!response.ok) {
    const message =
      data?.error?.message ||
      data?.message ||
      (typeof data?.raw === 'string' && data.raw.includes('Cloudflare')
        ? 'Cloudflare Access blocked the request. Set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET.'
        : `Slotani API HTTP ${response.status}`)
    return { ok: false, status: response.status, error: message, data, request }
  }

  return { ok: true, status: response.status, data, request }
}

export async function slotaniPublicGet(pathname, query = {}) {
  return slotaniRequest('GET', pathname, { query, allowOutlets: false })
}

function compactJson(value, maxChars = 7000) {
  const text = JSON.stringify(value)
  if (text.length <= maxChars) return value
  return {
    truncated: true,
    preview: text.slice(0, maxChars),
    note: 'Response truncated for the model. Ask a narrower question or smaller limit.',
  }
}

function withRequest(result, slimData) {
  if (!result.ok) {
    return {
      ok: false,
      error: result.error,
      status: result.status,
      data: result.data,
      request: result.request,
    }
  }
  return {
    ok: true,
    status: result.status,
    data: compactJson(slimData),
    request: result.request,
  }
}

function requireOutletId(input) {
  const outletId = String(input.outletId || input.id || '').trim()
  if (!outletId) return null
  return outletId
}

/** QA public outlet payload is often `{ outlet: {...} }` with sessionServices/staffLanes. */
function unwrapOutletPublic(data) {
  const d = data?.outlet && typeof data.outlet === 'object' ? data.outlet : data || {}
  const resources = Array.isArray(d.outletResources)
    ? d.outletResources
    : Array.isArray(d.sessionResources)
      ? d.sessionResources
      : []
  const resourceName = new Map(
    resources.map((r) => [r.id, r.name || r.specialization || 'Staff']),
  )
  const services = Array.isArray(d.sessionServices) && d.sessionServices.length
    ? d.sessionServices
    : Array.isArray(d.services) && d.services.length
      ? d.services
      : []
  const staffLanes = Array.isArray(d.staffLanes)
    ? d.staffLanes.map((s) => {
        const id = s.outletResourceId || s.sessionResourceId || s.id
        return {
          id,
          name: s.name || s.displayName || resourceName.get(id) || 'Staff',
          availabilityStatus: s.availabilityStatus,
        }
      })
    : []
  return {
    ...d,
    services,
    staffLanes,
  }
}

/** Groq rejects null for plain "number"/"integer"/"string". Optional fields must allow null. */
const optionalNumber = (description) => ({
  type: ['number', 'null'],
  description: `${description} Omit this field (or null) when unknown - never invent coordinates.`,
})
const optionalInteger = (description, extra = {}) => ({
  type: ['integer', 'null'],
  description: `${description} Omit or null when unknown.`,
  ...extra,
})
const optionalString = (description) => ({
  type: ['string', 'null'],
  description: `${description} Omit or null when unknown.`,
})

const NUMERIC_KEYS = new Set([
  'lat',
  'lng',
  'limit',
  'page',
  'pageSize',
  'minRating',
])

/**
 * Drop null/empty values and coerce numeric strings so tool handlers stay resilient.
 * @param {unknown} args
 */
export function sanitizeToolArgs(args) {
  const raw = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
  /** @type {Record<string, unknown>} */
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    if (value === null || value === undefined) continue
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (!trimmed || trimmed.toLowerCase() === 'null' || trimmed.toLowerCase() === 'undefined') {
        continue
      }
      if (NUMERIC_KEYS.has(key) && /^-?\d+(\.\d+)?$/.test(trimmed)) {
        out[key] = Number(trimmed)
        continue
      }
      out[key] = trimmed
      continue
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value
      continue
    }
    if (typeof value === 'boolean') {
      out[key] = value
      continue
    }
    if (Array.isArray(value)) {
      out[key] = value
        .map((item) => {
          if (item === null || item === undefined) return null
          if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
            return item
          }
          if (item && typeof item === 'object') return item
          return null
        })
        .filter((item) => item !== null)
      continue
    }
    // Skip unexpected nested objects from the model
    if (typeof value === 'object') continue
    out[key] = value
  }
  return out
}

const guestBooking = createGuestBookingTools({ slotaniRequest, compactJson })

export const SLOTANI_TOOL_DEFINITIONS = [
  ...guestBooking.definitions,
  {
    name: 'search_outlets',
    description:
      'Search bookable Slotani outlets (branches). For "near me" without coordinates, put a city/area in q (e.g. Kathmandu) and omit lat/lng. Only pass lat/lng when the user provided real numbers.',
    parameters: {
      type: 'object',
      properties: {
        q: optionalString('Free-text search (name, city, service). Prefer this when location is unknown.'),
        limit: optionalInteger('Max outlets to return (1-10)', { minimum: 1, maximum: 10 }),
        lat: optionalNumber('User latitude only when known'),
        lng: optionalNumber('User longitude only when known'),
      },
    },
  },
  {
    name: 'search_businesses',
    description:
      'Search public businesses directory (brand-level browse). Use when the user asks for a business brand rather than a branch/outlet.',
    parameters: {
      type: 'object',
      properties: {
        q: optionalString('Search text'),
        limit: optionalInteger('Max results (1-10)', { minimum: 1, maximum: 10 }),
      },
    },
  },
  {
    name: 'get_business_detail',
    description:
      'Get public business detail by publicSlug (brand page). Includes outlets/services summary when available.',
    parameters: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Business publicSlug, e.g. medhavi-beauty-hub' },
      },
      required: ['slug'],
    },
  },
  {
    name: 'get_offer_banners',
    description:
      'Get live public offer banners. Pass lat/lng only when known; otherwise omit them.',
    parameters: {
      type: 'object',
      properties: {
        lat: optionalNumber('User latitude only when known'),
        lng: optionalNumber('User longitude only when known'),
        limit: optionalInteger('Max banners (1-10)', { minimum: 1, maximum: 10 }),
      },
    },
  },
  {
    name: 'get_subscription_plans',
    description: 'List public Slotani subscription plans for businesses.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_business_types',
    description: 'List public business types Slotani supports (salon, clinic, etc.).',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'get_outlet_public',
    description:
      'Get the public booking card for one outlet (services, staff lanes, booking mode, ETA preview). Requires outletId from search_outlets.',
    parameters: {
      type: 'object',
      properties: {
        outletId: { type: 'string', description: 'Outlet id from search_outlets' },
        resourceId: optionalString('Optional staff/resource id for ETA'),
      },
      required: ['outletId'],
    },
  },
  {
    name: 'get_available_slots',
    description:
      'Get bookable appointment slots for an outlet on a date (YYYY-MM-DD). Use after you know outletId.',
    parameters: {
      type: 'object',
      properties: {
        outletId: { type: 'string' },
        date: { type: 'string', description: 'Local date YYYY-MM-DD' },
        resourceId: optionalString('Optional staff resource id'),
        serviceIds: optionalString('Optional comma-separated service ids'),
      },
      required: ['outletId', 'date'],
    },
  },
  {
    name: 'get_outlet_health',
    description: 'Get live queue health / wait signal for an outlet.',
    parameters: {
      type: 'object',
      properties: {
        outletId: { type: 'string' },
      },
      required: ['outletId'],
    },
  },
  {
    name: 'get_closest_slot',
    description:
      'Travel-aware soonest slot. Only call when the user gave real lat/lng numbers. If location is unknown, ask for city/area or use search_outlets with q instead.',
    parameters: {
      type: 'object',
      properties: {
        outletId: { type: 'string' },
        lat: { type: ['number', 'null'], description: 'Required real latitude; do not pass null' },
        lng: { type: ['number', 'null'], description: 'Required real longitude; do not pass null' },
        resourceId: optionalString('Optional staff resource id'),
        serviceIds: optionalString('Optional comma-separated service ids'),
      },
      required: ['outletId'],
    },
  },
  {
    name: 'search_business_reviews',
    description: 'Search published guest reviews for a business by publicSlug or business id.',
    parameters: {
      type: 'object',
      properties: {
        slug: { type: 'string', description: 'Business publicSlug or id' },
        page: optionalInteger('Page number', { minimum: 1 }),
        pageSize: optionalInteger('Page size 1-20', { minimum: 1, maximum: 20 }),
        search: optionalString('Optional text filter'),
        minRating: optionalInteger('Minimum star rating 1-5', { minimum: 1, maximum: 5 }),
      },
      required: ['slug'],
    },
  },
]

export async function executeSlotaniTool(name, args = {}) {
  const input = sanitizeToolArgs(args)

  const guestResult = await guestBooking.execute(name, input)
  if (guestResult) return guestResult

  switch (name) {
    case 'search_outlets': {
      const limit = Math.min(Math.max(Number(input.limit) || 5, 1), 10)
      const rawQ = String(input.q || '').trim()
      // Long queries like "Sharu Beauty Hub Kathmandu" often return 0 on browse search.
      // Retry with shorter variants so booking can continue.
      const qVariants = []
      if (rawQ) qVariants.push(rawQ)
      const words = rawQ.split(/\s+/).filter(Boolean)
      if (words.length > 3) qVariants.push(words.slice(0, 3).join(' '))
      if (words.length > 2) qVariants.push(words.slice(0, 2).join(' '))
      if (words.length > 1) qVariants.push(words[0])
      const uniqueQs = [...new Set(qVariants.filter(Boolean))]

      let result = null
      let outlets = []
      let usedQ = rawQ
      for (const q of uniqueQs) {
        result = await slotaniRequest('GET', '/public/browse/outlets', {
          query: { q, limit, lat: input.lat, lng: input.lng },
        })
        if (!result.ok) return result
        outlets = Array.isArray(result.data?.outlets) ? result.data.outlets : []
        usedQ = q
        if (outlets.length) break
      }
      if (!result) {
        return { ok: false, error: 'q is required for search_outlets' }
      }
      const slim = outlets.slice(0, limit).map((o) => ({
        id: o.id,
        name: o.name,
        slug: o.slug,
        city: o.city,
        address: o.address,
        distanceKm: o.distanceKm ?? null,
        bookingSuspendedNow: o.bookingSuspendedNow,
        businessName: o.business?.name,
        businessPublicSlug: o.business?.publicSlug,
      }))
      return withRequest(result, {
        count: slim.length,
        outlets: slim,
        searchedQ: usedQ,
        originalQ: rawQ,
      })
    }
    case 'search_businesses': {
      const limit = Math.min(Math.max(Number(input.limit) || 5, 1), 10)
      const result = await slotaniRequest('GET', '/public/browse', {
        query: { q: input.q, limit },
      })
      if (!result.ok) return result
      const businesses =
        result.data?.businesses || result.data?.items || result.data?.data || result.data
      const list = Array.isArray(businesses) ? businesses : []
      const slim = list.slice(0, limit).map((b) => ({
        id: b.id,
        name: b.name,
        publicSlug: b.publicSlug,
        city: b.cityName || b.city,
        category: b.category,
        averageRating: b.averageRating,
        reviewCount: b.reviewCount,
      }))
      return withRequest(result, { count: slim.length, businesses: slim })
    }
    case 'get_business_detail': {
      const slug = String(input.slug || '').trim()
      if (!slug) return { ok: false, error: 'slug is required' }
      const result = await slotaniRequest(
        'GET',
        `/public/businesses/${encodeURIComponent(slug)}`,
      )
      if (!result.ok) return result
      const b = result.data || {}
      const slim = {
        id: b.id,
        name: b.name,
        publicSlug: b.publicSlug,
        category: b.category,
        subcategory: b.subcategory,
        city: b.cityName,
        state: b.stateName,
        country: b.countryName,
        location: b.location,
        slogan: b.slogan,
        brandDescription: b.brandDescription,
        websiteUrl: b.websiteUrl,
        socialWhatsappUrl: b.socialWhatsappUrl,
        outlets: Array.isArray(b.outlets)
          ? b.outlets.slice(0, 8).map((o) => ({
              id: o.id,
              name: o.name,
              slug: o.slug,
              address: o.address,
              city: o.city,
            }))
          : undefined,
        services: Array.isArray(b.services)
          ? b.services.slice(0, 12).map((s) => ({
              id: s.id,
              name: s.name,
              durationMinutes: s.durationMinutes,
              price: s.price,
            }))
          : undefined,
      }
      return withRequest(result, slim)
    }
    case 'get_offer_banners': {
      const result = await slotaniRequest('GET', '/public/browse/offer-banners', {
        query: {
          lat: input.lat,
          lng: input.lng,
          limit: Math.min(Math.max(Number(input.limit) || 5, 1), 10),
        },
      })
      if (!result.ok) return result
      return withRequest(result, result.data)
    }
    case 'get_subscription_plans': {
      const result = await slotaniRequest('GET', '/public/subscription-plans')
      if (!result.ok) return result
      return withRequest(result, result.data)
    }
    case 'get_business_types': {
      const result = await slotaniRequest('GET', '/public/business-types')
      if (!result.ok) return result
      return withRequest(result, result.data)
    }
    case 'get_outlet_public': {
      const outletId = requireOutletId(input)
      if (!outletId) return { ok: false, error: 'outletId is required' }
      const result = await slotaniRequest(
        'GET',
        `/outlets/${encodeURIComponent(outletId)}/public`,
        {
          query: { resourceId: input.resourceId },
          allowOutlets: true,
        },
      )
      if (!result.ok) return result
      const d = unwrapOutletPublic(result.data)
      const slim = {
        id: d.id || outletId,
        name: d.name,
        status: d.status,
        city: d.city || d.business?.cityName,
        address: d.address || d.business?.location,
        bookingApprovalMode: d.bookingApprovalMode,
        verificationPolicy: d.verificationPolicy,
        allowWaitlist: d.allowWaitlist,
        remainingCapacity: d.remainingCapacity,
        bookingSuspendedNow: d.bookingSuspendedNow,
        business: d.business
          ? {
              name: d.business.name,
              publicSlug: d.business.publicSlug,
            }
          : undefined,
        services: Array.isArray(d.services)
          ? d.services.slice(0, 15).map((s) => ({
              id: s.id,
              name: s.name,
              durationMinutes: s.durationMinutes,
              price: s.price,
            }))
          : [],
        staffLanes: Array.isArray(d.staffLanes)
          ? d.staffLanes.slice(0, 12).map((s) => ({
              id: s.id || s.outletResourceId,
              name: s.name || s.displayName,
              availabilityStatus: s.availabilityStatus,
            }))
          : [],
        etaPreview: d.etaPreview || null,
      }
      return withRequest(result, slim)
    }
    case 'get_available_slots': {
      const outletId = requireOutletId(input)
      const date = String(input.date || '').trim()
      if (!outletId) return { ok: false, error: 'outletId is required' }
      if (!date) return { ok: false, error: 'date is required (YYYY-MM-DD)' }
      const result = await slotaniRequest(
        'GET',
        `/outlets/${encodeURIComponent(outletId)}/available-slots`,
        {
          query: {
            date,
            resourceId: input.resourceId,
            serviceIds: input.serviceIds,
          },
          allowOutlets: true,
        },
      )
      if (!result.ok) return result
      const slots = Array.isArray(result.data?.slots) ? result.data.slots : []
      const available = slots.filter((s) => s.available !== false).slice(0, 20)
      return withRequest(result, {
        outletId,
        date,
        unsupported: result.data?.unsupported || false,
        totalSlots: slots.length,
        availableCount: slots.filter((s) => s.available !== false).length,
        slots: available.map((s) => ({
          slotTime: s.slotTime,
          available: s.available,
          outletResourceId: s.outletResourceId,
        })),
      })
    }
    case 'get_outlet_health': {
      const outletId = requireOutletId(input)
      if (!outletId) return { ok: false, error: 'outletId is required' }
      const result = await slotaniRequest(
        'GET',
        `/outlets/${encodeURIComponent(outletId)}/health`,
        { allowOutlets: true },
      )
      if (!result.ok) return result
      return withRequest(result, result.data)
    }
    case 'get_closest_slot': {
      const outletId = requireOutletId(input)
      if (!outletId) return { ok: false, error: 'outletId is required' }
      if (
        typeof input.lat !== 'number' ||
        typeof input.lng !== 'number' ||
        !Number.isFinite(input.lat) ||
        !Number.isFinite(input.lng)
      ) {
        return {
          ok: false,
          error:
            'lat and lng numbers are required for closest slot. Ask the user for their area/city, or use search_outlets with q instead.',
        }
      }
      const result = await slotaniRequest(
        'GET',
        `/outlets/${encodeURIComponent(outletId)}/closest-slot`,
        {
          query: {
            lat: input.lat,
            lng: input.lng,
            resourceId: input.resourceId,
            serviceIds: input.serviceIds,
          },
          allowOutlets: true,
        },
      )
      if (!result.ok) return result
      return withRequest(result, result.data)
    }
    case 'search_business_reviews': {
      const slug = String(input.slug || '').trim()
      if (!slug) return { ok: false, error: 'slug is required' }
      const page = Math.min(Math.max(Number(input.page) || 1, 1), 20)
      const pageSize = Math.min(Math.max(Number(input.pageSize) || 5, 1), 20)
      const body = {
        page,
        pageSize,
        ...(input.search ? { search: String(input.search) } : {}),
        ...(input.minRating
          ? { filters: { minRating: Number(input.minRating) } }
          : {}),
      }
      const result = await slotaniRequest(
        'POST',
        `/public/businesses/${encodeURIComponent(slug)}/reviews/search`,
        { body },
      )
      if (!result.ok) return result
      const items = Array.isArray(result.data?.items) ? result.data.items : []
      return withRequest(result, {
        total: result.data?.total,
        summary: result.data?.summary || result.data?.slotaniSummary,
        items: items.slice(0, pageSize).map((r) => ({
          rating: r.rating,
          title: r.title,
          body: r.body,
          authorDisplayName: r.authorDisplayName,
          createdAt: r.createdAt,
        })),
      })
    }
    default:
      return { ok: false, error: `Unknown tool: ${name}` }
  }
}

/**
 * Gemini rejects JSON Schema `type: ["string","null"]` (array).
 * Collapse to a single concrete type; omit/null is handled by sanitizeToolArgs.
 */
function toGeminiSchema(node) {
  if (Array.isArray(node)) {
    return node.map((item) => toGeminiSchema(item))
  }
  if (!node || typeof node !== 'object') return node

  /** @type {Record<string, unknown>} */
  const out = {}
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' && Array.isArray(value)) {
      const nonNull = value.filter((t) => t !== 'null' && t !== 'undefined')
      out.type = nonNull[0] || 'string'
      continue
    }
    out[key] = toGeminiSchema(value)
  }
  return out
}

/** Tools needed for guest booking (keep small for local 4B models). */
export const BOOKING_TOOL_NAMES = new Set([
  'search_outlets',
  'get_outlet_public',
  'get_available_slots',
  'guest_booking_get_state',
  'guest_booking_cancel',
  'guest_booking_select_outlet',
  'guest_booking_select_services',
  'guest_booking_select_team',
  'guest_booking_list_slots',
  'guest_booking_select_slot',
  'guest_booking_set_contact',
  'guest_booking_send_otp',
  'guest_booking_verify_otp',
])

/**
 * @param {{ bookingOnly?: boolean }} [opts]
 */
export function groqTools(opts = {}) {
  const bookingOnly = Boolean(opts.bookingOnly)
  return SLOTANI_TOOL_DEFINITIONS.filter((tool) =>
    bookingOnly ? BOOKING_TOOL_NAMES.has(tool.name) : true,
  ).map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }))
}

/**
 * @param {{ bookingOnly?: boolean }} [opts]
 */
export function geminiToolDeclarations(opts = {}) {
  const bookingOnly = Boolean(opts.bookingOnly)
  return SLOTANI_TOOL_DEFINITIONS.filter((tool) =>
    bookingOnly ? BOOKING_TOOL_NAMES.has(tool.name) : true,
  ).map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: toGeminiSchema(tool.parameters || { type: 'object', properties: {} }),
  }))
}

export function listSlotaniToolNames() {
  return SLOTANI_TOOL_DEFINITIONS.map((t) => t.name)
}
