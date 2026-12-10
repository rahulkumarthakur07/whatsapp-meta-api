/**
 * Allowlisted guest-booking write tools for WhatsApp AI (OTP email flow).
 */
import {
  getBookingPhone,
  getWizard,
  publicWizardView,
  resetWizard,
  toE164,
  updateWizard,
  wizardIsActive,
} from './guestBookingWizard.js'

/**
 * @param {(method:string, pathname:string, opts?:object) => Promise<object>} slotaniRequest
 * @param {(value:unknown, max?:number) => unknown} compactJson
 */
export function createGuestBookingTools({ slotaniRequest, compactJson }) {
  function requirePhone() {
    const phone = getBookingPhone()
    if (!phone) {
      return { ok: false, error: 'Internal error: booking phone context missing' }
    }
    return { ok: true, phone }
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

  const definitions = [
    {
      name: 'guest_booking_get_state',
      description:
        'REQUIRED whenever you are unsure of the booking step. Returns live wizard step, outlet, services, slot, contact, nextHint. Call this before inventing the next action.',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'guest_booking_cancel',
      description:
        'Reset the booking wizard. Use when the guest wants to start over, change outlet, or book again after a finished booking.',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'guest_booking_select_outlet',
      description:
        'Step A after search_outlets. Pass outletId EXACTLY from search_outlets/get_outlet_public results. Never invent an outletId. Loads services/staff into wizard state.',
      parameters: {
        type: 'object',
        properties: {
          outletId: { type: 'string', description: 'Real outlet id from search_outlets' },
        },
        required: ['outletId'],
      },
    },
    {
      name: 'guest_booking_select_services',
      description:
        'Step B. Pass serviceIds ONLY from the outlet catalog returned by select_outlet / get_state. Never invent service ids or names.',
      parameters: {
        type: 'object',
        properties: {
          serviceIds: {
            type: 'array',
            items: { type: 'string' },
            description: 'Real service ids from wizard catalog',
          },
        },
        required: ['serviceIds'],
      },
    },
    {
      name: 'guest_booking_select_team',
      description:
        'Step C only if teamRequired=true. Pass outletResourceId from wizard staff list, or skip=true for any available. Do not invent staff.',
      parameters: {
        type: 'object',
        properties: {
          outletResourceId: { type: ['string', 'null'] },
          skip: { type: ['boolean', 'null'], description: 'True = any available staff' },
        },
      },
    },
    {
      name: 'guest_booking_list_slots',
      description:
        'Step D. List REAL available slots for date YYYY-MM-DD after services (and team if required). Show only times returned by this tool.',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: 'YYYY-MM-DD' },
        },
        required: ['date'],
      },
    },
    {
      name: 'guest_booking_select_slot',
      description:
        'Step D continued. Pass preferredTime as the exact ISO slotTime string from guest_booking_list_slots. Creates a short hold. Never invent a time.',
      parameters: {
        type: 'object',
        properties: {
          preferredTime: { type: 'string', description: 'Exact ISO slotTime from list_slots' },
        },
        required: ['preferredTime'],
      },
    },
    {
      name: 'guest_booking_set_contact',
      description:
        'Step E. Save guest full name + email for OTP. Do not send OTP until this succeeds. Phone comes from WhatsApp when available.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          email: { type: 'string', description: 'Email for OTP (Gmail preferred)' },
        },
        required: ['name', 'email'],
      },
    },
    {
      name: 'guest_booking_send_otp',
      description:
        'Step F. Emails a 6-digit OTP. Requires outlet+services+slot+contact already saved. After success, ask for the code - do NOT claim booking is confirmed yet.',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'guest_booking_verify_otp',
      description:
        'Final step. Verify 6-digit OTP and CREATE the booking. ONLY after this succeeds may you tell the guest they are booked, using confirmation fields from the tool response.',
      parameters: {
        type: 'object',
        properties: {
          otp: { type: 'string', description: '6-digit code from email' },
        },
        required: ['otp'],
      },
    },
  ]

  async function execute(name, input = {}) {
    switch (name) {
      case 'guest_booking_get_state': {
        const ctx = requirePhone()
        if (!ctx.ok) return ctx
        const state = getWizard(ctx.phone)
        return {
          ok: true,
          data: compactJson({
            active: wizardIsActive(ctx.phone) || state.step === 'done',
            ...publicWizardView(state),
            servicesCatalog: state.servicesCatalog.slice(0, 20),
            staffCatalog: state.staffCatalog.slice(0, 20),
          }),
        }
      }
      case 'guest_booking_cancel': {
        const ctx = requirePhone()
        if (!ctx.ok) return ctx
        const state = getWizard(ctx.phone)
        if (state.outletId && state.holdToken) {
          await slotaniRequest(
            'POST',
            `/outlets/${encodeURIComponent(state.outletId)}/slot-holds/release`,
            {
              body: { holdToken: state.holdToken },
              allowOutlets: true,
              allowGuestBookingWrite: true,
            },
          )
        }
        const next = resetWizard(ctx.phone)
        return { ok: true, data: compactJson({ cancelled: true, ...publicWizardView(next) }) }
      }
      case 'guest_booking_select_outlet': {
        const ctx = requirePhone()
        if (!ctx.ok) return ctx
        const outletId = String(input.outletId || '').trim()
        if (!outletId) return { ok: false, error: 'outletId is required' }
        const result = await slotaniRequest(
          'GET',
          `/outlets/${encodeURIComponent(outletId)}/public`,
          { allowOutlets: true },
        )
        if (!result.ok) return result
        const raw = result.data || {}
        const d = raw.outlet && typeof raw.outlet === 'object' ? raw.outlet : raw
        const resources = Array.isArray(d.outletResources)
          ? d.outletResources
          : Array.isArray(d.sessionResources)
            ? d.sessionResources
            : []
        const resourceName = new Map(
          resources.map((r) => [r.id, r.name || r.specialization || 'Staff']),
        )
        const serviceRows = Array.isArray(d.sessionServices) && d.sessionServices.length
          ? d.sessionServices
          : Array.isArray(d.services)
            ? d.services
            : []
        const servicesCatalog = serviceRows.map((s) => ({
          id: s.id,
          name: s.name || s.id,
          durationMinutes: s.durationMinutes,
          price: s.price,
        }))
        const staffCatalog = Array.isArray(d.staffLanes)
          ? d.staffLanes.map((s) => {
              const id = s.outletResourceId || s.sessionResourceId || s.id
              return {
                id,
                name: s.name || s.displayName || resourceName.get(id) || 'Staff',
                availabilityStatus: s.availabilityStatus,
              }
            })
          : []
        const teamRequired = staffCatalog.length > 0
        const next = updateWizard(ctx.phone, {
          step: 'services',
          outletId,
          outletName: d.name || null,
          businessPublicSlug: d.business?.publicSlug || null,
          servicesCatalog,
          staffCatalog,
          teamRequired,
          serviceIds: [],
          selectedServices: [],
          outletResourceId: null,
          staffName: null,
          date: null,
          preferredTime: null,
          holdToken: null,
          holdExpiresAt: null,
          bookingId: null,
          bookingStatus: null,
          confirmationSummary: null,
          phoneE164: toE164(ctx.phone),
        })
        return withRequest(result, {
          ...publicWizardView(next),
          servicesCatalog: servicesCatalog.slice(0, 20),
          staffCatalog: staffCatalog.slice(0, 20),
          message:
            'Outlet selected. Ask the guest which service(s) they want, then call guest_booking_select_services.',
        })
      }
      case 'guest_booking_select_services': {
        const ctx = requirePhone()
        if (!ctx.ok) return ctx
        const state = getWizard(ctx.phone)
        if (!state.outletId) return { ok: false, error: 'Select an outlet first' }
        const serviceIds = Array.isArray(input.serviceIds)
          ? input.serviceIds.map((id) => String(id).trim()).filter(Boolean)
          : []
        if (!serviceIds.length) return { ok: false, error: 'serviceIds required' }
        const selectedServices = serviceIds.map((id) => {
          const found = state.servicesCatalog.find((s) => s.id === id)
          return { id, name: found?.name || id }
        })
        const nextStep = state.teamRequired ? 'team' : 'slots'
        const next = updateWizard(ctx.phone, {
          serviceIds,
          selectedServices,
          step: nextStep,
          preferredTime: null,
          holdToken: null,
          holdExpiresAt: null,
        })
        return {
          ok: true,
          data: compactJson({
            ...publicWizardView(next),
            message: state.teamRequired
              ? 'Services saved. Ask which team member (or any), then guest_booking_select_team.'
              : 'Services saved. Ask which date, then guest_booking_list_slots.',
          }),
        }
      }
      case 'guest_booking_select_team': {
        const ctx = requirePhone()
        if (!ctx.ok) return ctx
        const state = getWizard(ctx.phone)
        if (!state.outletId) return { ok: false, error: 'Select an outlet first' }
        if (!state.serviceIds.length) return { ok: false, error: 'Select services first' }
        const skip = input.skip === true || !input.outletResourceId
        let outletResourceId = null
        let staffName = 'Any available'
        if (!skip) {
          outletResourceId = String(input.outletResourceId).trim()
          const found = state.staffCatalog.find((s) => s.id === outletResourceId)
          staffName = found?.name || outletResourceId
        }
        const next = updateWizard(ctx.phone, {
          outletResourceId,
          staffName,
          step: 'slots',
          preferredTime: null,
          holdToken: null,
          holdExpiresAt: null,
        })
        return {
          ok: true,
          data: compactJson({
            ...publicWizardView(next),
            message: 'Team choice saved. Ask for a date (YYYY-MM-DD), then guest_booking_list_slots.',
          }),
        }
      }
      case 'guest_booking_list_slots': {
        const ctx = requirePhone()
        if (!ctx.ok) return ctx
        const state = getWizard(ctx.phone)
        if (!state.outletId) return { ok: false, error: 'Select an outlet first' }
        if (!state.serviceIds.length) return { ok: false, error: 'Select services first' }
        const date = String(input.date || '').trim()
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
          return { ok: false, error: 'date must be YYYY-MM-DD' }
        }
        const result = await slotaniRequest(
          'GET',
          `/outlets/${encodeURIComponent(state.outletId)}/available-slots`,
          {
            query: {
              date,
              resourceId: state.outletResourceId || undefined,
              serviceIds: state.serviceIds.join(','),
            },
            allowOutlets: true,
          },
        )
        if (!result.ok) return result
        updateWizard(ctx.phone, { date, step: 'slots' })
        const slots = Array.isArray(result.data?.slots) ? result.data.slots : []
        const available = slots.filter((s) => s.available !== false).slice(0, 24)
        return withRequest(result, {
          date,
          availableCount: available.length,
          slots: available.map((s) => ({
            slotTime: s.slotTime,
            outletResourceId: s.outletResourceId,
          })),
          message:
            available.length > 0
              ? 'Show these times to the guest. When they pick one, call guest_booking_select_slot with preferredTime.'
              : 'No slots that day. Ask for another date and call guest_booking_list_slots again.',
        })
      }
      case 'guest_booking_select_slot': {
        const ctx = requirePhone()
        if (!ctx.ok) return ctx
        const state = getWizard(ctx.phone)
        if (!state.outletId) return { ok: false, error: 'Select an outlet first' }
        if (!state.serviceIds.length) return { ok: false, error: 'Select services first' }
        const preferredTime = String(input.preferredTime || '').trim()
        if (!preferredTime) return { ok: false, error: 'preferredTime is required (ISO)' }
        const body = {
          slotTime: preferredTime,
          serviceIds: state.serviceIds,
          ...(state.outletResourceId ? { outletResourceId: state.outletResourceId } : {}),
          ...(state.holdToken ? { holdToken: state.holdToken } : {}),
        }
        const result = await slotaniRequest(
          'POST',
          `/outlets/${encodeURIComponent(state.outletId)}/slot-holds`,
          {
            body,
            allowOutlets: true,
            allowGuestBookingWrite: true,
          },
        )
        if (!result.ok) return result
        const hold = result.data || {}
        const next = updateWizard(ctx.phone, {
          preferredTime: hold.slotTime || preferredTime,
          holdToken: hold.holdToken || null,
          holdExpiresAt: hold.expiresAt || null,
          outletResourceId: hold.outletResourceId || state.outletResourceId,
          step: 'contact',
        })
        return withRequest(result, {
          ...publicWizardView(next),
          message:
            'Slot held. Ask for the guest full name and Gmail, then guest_booking_set_contact.',
        })
      }
      case 'guest_booking_set_contact': {
        const ctx = requirePhone()
        if (!ctx.ok) return ctx
        const state = getWizard(ctx.phone)
        if (!state.preferredTime) return { ok: false, error: 'Select a slot first' }
        const name = String(input.name || '').trim()
        const email = String(input.email || '').trim().toLowerCase()
        if (!name) return { ok: false, error: 'name is required' }
        if (!email || !email.includes('@')) return { ok: false, error: 'valid email is required' }
        const next = updateWizard(ctx.phone, {
          name,
          email,
          phoneE164: state.phoneE164 || toE164(ctx.phone),
          step: 'contact',
        })
        return {
          ok: true,
          data: compactJson({
            ...publicWizardView(next),
            message: 'Contact saved. Call guest_booking_send_otp to email the 6-digit code.',
          }),
        }
      }
      case 'guest_booking_send_otp': {
        const ctx = requirePhone()
        if (!ctx.ok) return ctx
        const state = getWizard(ctx.phone)
        if (!state.outletId || !state.preferredTime || !state.name || !state.email) {
          return {
            ok: false,
            error: 'Need outlet, slot, name, and email before sending OTP',
          }
        }
        const body = {
          name: state.name,
          email: state.email,
          preferEmail: true,
          preferredTime: state.preferredTime,
          serviceIds: state.serviceIds,
          ...(state.phoneE164 ? { phone: state.phoneE164 } : {}),
          ...(state.outletResourceId ? { outletResourceId: state.outletResourceId } : {}),
          ...(state.holdToken ? { holdToken: state.holdToken } : {}),
        }
        const result = await slotaniRequest(
          'POST',
          `/outlets/${encodeURIComponent(state.outletId)}/bookings/guest`,
          {
            body,
            allowOutlets: true,
            allowGuestBookingWrite: true,
          },
        )
        if (!result.ok) return result
        const next = updateWizard(ctx.phone, {
          step: 'otp',
          otpChannel: result.data?.channel || 'EMAIL',
          holdExpiresAt: result.data?.holdExpiresAt || state.holdExpiresAt,
        })
        return withRequest(result, {
          ...publicWizardView(next),
          channel: result.data?.channel || 'EMAIL',
          message:
            'OTP sent to email. Ask the guest for the 6-digit code, then guest_booking_verify_otp.',
        })
      }
      case 'guest_booking_verify_otp': {
        const ctx = requirePhone()
        if (!ctx.ok) return ctx
        const state = getWizard(ctx.phone)
        const otp = String(input.otp || '').trim()
        if (!/^\d{6}$/.test(otp)) return { ok: false, error: 'otp must be 6 digits' }
        if (!state.outletId || !state.preferredTime || !state.name || !state.email) {
          return { ok: false, error: 'Booking wizard incomplete' }
        }
        const body = {
          name: state.name,
          email: state.email,
          otp,
          otpChannel: 'EMAIL',
          preferredTime: state.preferredTime,
          serviceIds: state.serviceIds,
          ...(state.phoneE164 ? { phone: state.phoneE164 } : {}),
          ...(state.outletResourceId ? { outletResourceId: state.outletResourceId } : {}),
          ...(state.holdToken ? { holdToken: state.holdToken } : {}),
        }
        const result = await slotaniRequest(
          'POST',
          `/outlets/${encodeURIComponent(state.outletId)}/bookings/guest/verify`,
          {
            body,
            allowOutlets: true,
            allowGuestBookingWrite: true,
          },
        )
        if (!result.ok) return result
        const d = result.data || {}
        const confirmationSummary = [
          'Booking confirmed.',
          state.outletName ? `Outlet: ${state.outletName}` : null,
          state.selectedServices?.length
            ? `Services: ${state.selectedServices.map((s) => s.name).join(', ')}`
            : null,
          state.staffName ? `Team: ${state.staffName}` : null,
          state.preferredTime ? `Time: ${state.preferredTime}` : null,
          d.bookingId ? `Booking id: ${d.bookingId}` : null,
          d.status ? `Status: ${d.status}` : null,
          d.position != null ? `Queue position: ${d.position}` : null,
        ]
          .filter(Boolean)
          .join('\n')
        const next = updateWizard(ctx.phone, {
          step: 'done',
          bookingId: d.bookingId || null,
          bookingStatus: d.status || null,
          confirmationSummary,
          holdToken: null,
        })
        return withRequest(result, {
          ...publicWizardView(next),
          bookingId: d.bookingId,
          status: d.status,
          position: d.position,
          etaWindowStart: d.etaWindowStart,
          etaWindowEnd: d.etaWindowEnd,
          preferredTime: d.preferredTime || state.preferredTime,
          requiresPayment: d.requiresPayment,
          confirmationSummary,
          message: 'Booking done. Show confirmationSummary to the guest in WhatsApp.',
        })
      }
      default:
        return null
    }
  }

  return { definitions, execute }
}
