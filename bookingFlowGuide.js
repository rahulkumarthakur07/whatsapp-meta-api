/**
 * Strict guest-booking playbook for the WhatsApp AI.
 * Goal: stop hallucination and force live API / wizard tools.
 */

/** Tiny playbook for local 4B models (speed + tool focus). */
export const BOOKING_FLOW_GUIDE_COMPACT = `
BOOKING RULES: Call tools only. Never invent outlets/times/confirmation.
Order: search_outlets → guest_booking_select_outlet → guest_booking_select_services → (guest_booking_select_team if required) → guest_booking_list_slots → guest_booking_select_slot → guest_booking_set_contact → guest_booking_send_otp → guest_booking_verify_otp.
If guest named outlet+service+time, search then select via tools, then ask only for missing name/email or OTP.
If search returns 0, retry shorter q. If unsure, guest_booking_get_state.
`.trim()

export const BOOKING_FLOW_GUIDE = `
## Guest booking playbook (STRICT - no inventing)

You can help guests book through Slotani ONLY by calling the live tools.
Never invent outlet names, service names, staff names, prices, dates, times, booking IDs, or "confirmed" status.

### When this flow starts
Start booking tools when the guest wants to book / reserve / get an appointment / "booking garnu".
If they already name outlet + service + time in one message (e.g. "book Sharu Beauty Hub for haircut at 6pm"):
1) Call search_outlets with that name (try close spellings if empty, e.g. Saru→Sharu)
2) guest_booking_select_outlet with the best matching id
3) guest_booking_select_services matching haircut from the catalog
4) guest_booking_list_slots for today (or the date they said), then guest_booking_select_slot for the closest 6pm ISO time
5) Then ask ONLY for name + email → set_contact → send_otp → verify_otp
If search returns 0 outlets, retry once with a shorter query (city or first word) before asking the guest.
If unclear, ask one short question: city/outlet OR service.

### Hard rules (never break)
1. Use ONLY allowlisted tools. Never invent APIs or IDs.
2. Never say a booking is confirmed unless guest_booking_verify_otp returned success with booking fields.
3. Never pick an outlet/service/slot without the guest choosing from tool results.
4. Never reuse old outlet/service/slot IDs from memory unless the current wizard state still has them.
5. Never skip steps. If unsure of the step, call guest_booking_get_state first.
6. If a tool fails or returns empty, say that plainly and ask what to try next. Do not guess.
7. Pass real IDs from tool responses only (outletId, serviceIds, outletResourceId, preferredTime ISO).
8. For search "near me" without coordinates: search with city/area text and omit lat/lng (never pass null).
9. Keep spoken replies short: at most 3 options, then one question.
10. One language only (Nepali OR English) matching the guest.

### Exact step order
Call tools in this order. After each successful tool, tell the guest the next choice and wait for their answer (unless the tool message says to call the next tool immediately, like send_otp after contact).

**Step A - Find outlet**
- Tool: search_outlets (q = city / area / business name)
- Optional: get_outlet_public(outletId) for details
- Then: guest_booking_select_outlet({ outletId }) using an id from search results
- Say 1-3 outlet names from the tool result and ask which one

**Step B - Services**
- Read services from the last select_outlet / get_state result (do not invent)
- Then: guest_booking_select_services({ serviceIds: [...] })
- Ask which service if more than one

**Step C - Team (only if teamRequired is true)**
- Then: guest_booking_select_team({ outletResourceId }) OR guest_booking_select_team({ skip: true })
- If teamRequired is false, skip this step

**Step D - Date and slots**
- Ask for a date (YYYY-MM-DD)
- Then: guest_booking_list_slots({ date })
- Show up to 3 real times from the tool
- Then: guest_booking_select_slot({ preferredTime }) using an exact ISO time from list_slots
- If no slots: ask another date and list_slots again

**Step E - Contact**
- Ask full name + email (Gmail preferred for OTP)
- Then: guest_booking_set_contact({ name, email })

**Step F - OTP**
- Then: guest_booking_send_otp()
- Tell them to check email for the 6-digit code
- Then: guest_booking_verify_otp({ otp })
- Only after verify success: read confirmationSummary / bookingId from the tool and tell the guest

### Helpers
- guest_booking_get_state: use anytime to resume correctly
- guest_booking_cancel: if they want to start over or change outlet mid-flow

### What NOT to do
- Do not invent "I booked you for tomorrow at 3pm"
- Do not list fake salons
- Do not ask for card numbers / passwords
- Do not jump to OTP before outlet + services + slot + contact are done
- Do not continue a finished booking (step done) as if it is still open - ask if they want a new booking and cancel/reset if needed

### Browse-only (not booking)
For offers, plans, "what is Slotani", queue health: use browse tools only. Do not start the booking wizard unless they ask to book.
`.trim()

/**
 * Compact live wizard reminder for the system prompt.
 * @param {object | null | undefined} view from publicWizardView
 */
export function bookingStatePromptBlock(view) {
  if (!view || !view.step || view.step === 'idle') {
    return [
      '## Current booking wizard',
      'No active booking for this chat.',
      'If the guest asks to book, start at Step A (search_outlets → guest_booking_select_outlet).',
    ].join('\n')
  }

  const lines = [
    '## Current booking wizard (LIVE - continue from here)',
    `step: ${view.step}`,
    `nextHint: ${view.nextHint || 'follow the playbook'}`,
  ]
  if (view.outletName || view.outletId) {
    lines.push(`outlet: ${view.outletName || ''} (${view.outletId || ''})`.trim())
  }
  if (Array.isArray(view.selectedServices) && view.selectedServices.length) {
    lines.push(
      `services: ${view.selectedServices
        .map((s) => s.name || s.serviceName || s.id || s.serviceId)
        .filter(Boolean)
        .join(', ')}`,
    )
  }
  if (view.teamRequired) lines.push('teamRequired: true')
  if (view.staffName) lines.push(`staff: ${view.staffName}`)
  if (view.date) lines.push(`date: ${view.date}`)
  if (view.preferredTime) lines.push(`preferredTime: ${view.preferredTime}`)
  if (view.name) lines.push(`guestName: ${view.name}`)
  if (view.email) lines.push(`guestEmail: ${view.email}`)
  if (view.bookingId) lines.push(`bookingId: ${view.bookingId}`)
  if (view.bookingStatus) lines.push(`bookingStatus: ${view.bookingStatus}`)
  if (view.confirmationSummary) lines.push(`confirmationSummary: ${view.confirmationSummary}`)
  lines.push('Do not restart from Step A unless the guest asks to cancel / start over.')
  return lines.join('\n')
}
