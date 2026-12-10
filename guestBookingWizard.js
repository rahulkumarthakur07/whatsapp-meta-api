/**
 * Per-WhatsApp-phone guest booking wizard state for the Meta lab.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AsyncLocalStorage } from 'node:async_hooks'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DATA_DIR = path.join(__dirname, 'data')
const WIZARD_FILE = path.join(DATA_DIR, 'guest-booking-wizards.json')

/** @typedef {'idle'|'outlet'|'services'|'team'|'slots'|'contact'|'otp'|'done'} WizardStep */

/**
 * @typedef {object} GuestBookingWizard
 * @property {WizardStep} step
 * @property {string|null} outletId
 * @property {string|null} outletName
 * @property {string|null} businessPublicSlug
 * @property {Array<{id:string,name:string,durationMinutes?:number,price?:unknown}>} servicesCatalog
 * @property {Array<{id:string,name:string,availabilityStatus?:string}>} staffCatalog
 * @property {string[]} serviceIds
 * @property {Array<{id:string,name:string}>} selectedServices
 * @property {boolean} teamRequired
 * @property {string|null} outletResourceId
 * @property {string|null} staffName
 * @property {string|null} date
 * @property {string|null} preferredTime
 * @property {string|null} holdToken
 * @property {string|null} holdExpiresAt
 * @property {string|null} name
 * @property {string|null} email
 * @property {string|null} phoneE164
 * @property {string|null} otpChannel
 * @property {string|null} bookingId
 * @property {string|null} bookingStatus
 * @property {string|null} confirmationSummary
 * @property {string} updatedAt
 */

/** @type {Map<string, GuestBookingWizard>} */
const wizards = new Map()

const bookingPhoneAls = new AsyncLocalStorage()

function emptyWizard() {
  return {
    step: 'idle',
    outletId: null,
    outletName: null,
    businessPublicSlug: null,
    servicesCatalog: [],
    staffCatalog: [],
    serviceIds: [],
    selectedServices: [],
    teamRequired: false,
    outletResourceId: null,
    staffName: null,
    date: null,
    preferredTime: null,
    holdToken: null,
    holdExpiresAt: null,
    name: null,
    email: null,
    phoneE164: null,
    otpChannel: null,
    bookingId: null,
    bookingStatus: null,
    confirmationSummary: null,
    updatedAt: new Date().toISOString(),
  }
}

function normalizePhoneKey(phone) {
  return String(phone || '').replace(/\D/g, '')
}

export function toE164(phone) {
  const digits = normalizePhoneKey(phone)
  if (!digits) return null
  return `+${digits}`
}

export function runWithBookingPhone(phone, fn) {
  return bookingPhoneAls.run({ phone: normalizePhoneKey(phone) }, fn)
}

export function getBookingPhone() {
  return bookingPhoneAls.getStore()?.phone || null
}

function loadWizardsFromDisk() {
  try {
    if (!fs.existsSync(WIZARD_FILE)) return
    const raw = JSON.parse(fs.readFileSync(WIZARD_FILE, 'utf8'))
    if (!raw || typeof raw !== 'object') return
    for (const [phone, state] of Object.entries(raw)) {
      if (phone && state && typeof state === 'object') {
        wizards.set(phone, { ...emptyWizard(), ...state })
      }
    }
  } catch {
    // ignore corrupt file
  }
}

let saveTimer = null
function scheduleSave() {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    try {
      if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })
      const obj = Object.fromEntries(wizards.entries())
      fs.writeFileSync(WIZARD_FILE, JSON.stringify(obj, null, 2), 'utf8')
    } catch (err) {
      console.warn('[guest-booking] save failed', err instanceof Error ? err.message : err)
    }
  }, 250)
}

loadWizardsFromDisk()

/**
 * @param {string} phone
 * @returns {GuestBookingWizard}
 */
export function getWizard(phone) {
  const key = normalizePhoneKey(phone)
  if (!key) return emptyWizard()
  if (!wizards.has(key)) wizards.set(key, emptyWizard())
  return wizards.get(key)
}

/**
 * @param {string} phone
 * @param {Partial<GuestBookingWizard>} patch
 */
export function updateWizard(phone, patch) {
  const key = normalizePhoneKey(phone)
  if (!key) throw new Error('phone required for booking wizard')
  const current = getWizard(key)
  const next = {
    ...current,
    ...patch,
    updatedAt: new Date().toISOString(),
  }
  wizards.set(key, next)
  scheduleSave()
  return next
}

export function resetWizard(phone) {
  const key = normalizePhoneKey(phone)
  if (!key) return emptyWizard()
  const next = emptyWizard()
  wizards.set(key, next)
  scheduleSave()
  return next
}

export function wizardIsActive(phone) {
  const step = getWizard(phone).step
  return step !== 'idle' && step !== 'done'
}

export function publicWizardView(state) {
  return {
    step: state.step,
    outletId: state.outletId,
    outletName: state.outletName,
    businessPublicSlug: state.businessPublicSlug,
    selectedServices: state.selectedServices,
    teamRequired: state.teamRequired,
    staffName: state.staffName,
    outletResourceId: state.outletResourceId,
    date: state.date,
    preferredTime: state.preferredTime,
    holdExpiresAt: state.holdExpiresAt,
    name: state.name,
    email: state.email,
    otpChannel: state.otpChannel,
    bookingId: state.bookingId,
    bookingStatus: state.bookingStatus,
    confirmationSummary: state.confirmationSummary,
    nextHint:
      state.step === 'idle'
        ? 'Ask city/outlet, search_outlets, then guest_booking_select_outlet with a real outletId'
        : state.step === 'outlet' || state.step === 'services'
          ? 'Offer services from wizard state only, then guest_booking_select_services with real serviceIds'
          : state.step === 'team'
            ? 'Offer staff from wizard state, or guest_booking_select_team with skip=true'
            : state.step === 'slots'
              ? 'Ask date YYYY-MM-DD, guest_booking_list_slots, then guest_booking_select_slot with exact ISO preferredTime'
              : state.step === 'contact'
                ? 'Ask full name + email, then guest_booking_set_contact'
                : state.step === 'otp'
                  ? 'OTP was emailed - ask for 6-digit code, then guest_booking_verify_otp. Do not claim booked yet.'
                  : state.step === 'done'
                    ? 'Booking finished - say confirmationSummary only. Offer new booking via guest_booking_cancel if they want another.'
                    : 'Call guest_booking_get_state and continue the playbook in order',
  }
}
