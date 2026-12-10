/**
 * Step-by-step progress for AI activity UI.
 */

/**
 * @typedef {'pending' | 'running' | 'done' | 'failed' | 'skipped'} StepStatus
 * @typedef {{ id: string, label: string, weight: number, status: StepStatus, detail?: string | null, at?: string | null }} PipelineStep
 */

/**
 * @param {'text' | 'voice_in'} kind
 * @param {{ responseMode?: 'text' | 'voice' | 'both' }} [opts]
 * @returns {PipelineStep[]}
 */
export function buildPipelineSteps(kind, opts = {}) {
  const mode = opts.responseMode || 'text'
  const wantTts = mode === 'voice' || mode === 'both'
  const wantTextSend = mode === 'text' || mode === 'both'

  /** @type {PipelineStep[]} */
  const steps = []

  if (kind === 'voice_in') {
    steps.push(
      { id: 'received', label: 'Voice message received', weight: 5, status: 'pending', detail: null, at: null },
      { id: 'download', label: 'Download audio from WhatsApp', weight: 10, status: 'pending', detail: null, at: null },
      { id: 'transcribe', label: 'Speech → text (Whisper)', weight: 15, status: 'pending', detail: null, at: null },
    )
  } else {
    steps.push({
      id: 'received',
      label: 'Message received',
      weight: 5,
      status: 'pending',
      detail: null,
      at: null,
    })
  }

  steps.push(
    {
      id: 'llm',
      label: 'AI generating reply',
      weight: kind === 'voice_in' ? 30 : 40,
      status: 'pending',
      detail: null,
      at: null,
    },
    {
      id: 'tools',
      label: 'Slotani API tools',
      weight: 15,
      status: 'pending',
      detail: null,
      at: null,
    },
  )

  if (wantTts) {
    steps.push({
      id: 'tts',
      label: 'Text → speech (Piper / Orpheus / gTTS)',
      weight: 20,
      status: 'pending',
      detail: null,
      at: null,
    })
  } else {
    steps.push({
      id: 'tts',
      label: 'Text → speech',
      weight: 5,
      status: 'skipped',
      detail: 'Text-only mode',
      at: null,
    })
  }

  steps.push({
    id: 'send',
    label: wantTextSend && wantTts
      ? 'Send WhatsApp text + audio'
      : wantTts
        ? 'Send WhatsApp voice note'
        : 'Send WhatsApp text',
    weight: 15,
    status: 'pending',
    detail: null,
    at: null,
  })

  return steps
}

/**
 * @param {PipelineStep[]} steps
 */
export function computeProgressPercent(steps) {
  if (!steps.length) return 0
  const total = steps.reduce((s, x) => s + (x.weight || 1), 0)
  let earned = 0
  for (const step of steps) {
    const w = step.weight || 1
    if (step.status === 'done' || step.status === 'skipped') earned += w
    else if (step.status === 'running') earned += w * 0.45
    else if (step.status === 'failed') earned += w * 0.45
  }
  return Math.max(0, Math.min(100, Math.round((earned / total) * 100)))
}

/**
 * Mutable pipeline helper that publishes activity updates.
 */
export function createActivityPipeline(publishFn, basePartial, kind = 'text') {
  const steps = buildPipelineSteps(kind, { responseMode: basePartial.responseMode })
  let activityId = basePartial.id || null

  function snapshot(extra = {}) {
    const progressPercent = computeProgressPercent(steps)
    const current =
      steps.find((s) => s.status === 'running') || steps.find((s) => s.status === 'failed')
    // Omit nullish reply/error from base so step updates do not wipe a live streamed reply.
    const {
      reply: baseReply,
      error: baseError,
      ok: baseOk,
      toolCalls: baseToolCalls,
      ...baseRest
    } = basePartial
    const payload = {
      ...baseRest,
      id: activityId || undefined,
      steps: steps.map((s) => ({ ...s })),
      progressPercent,
      currentStep: current?.id || null,
      currentStepLabel: current?.label || null,
      pending: extra.pending !== undefined ? extra.pending : true,
      ...extra,
    }
    if ('reply' in extra) {
      // keep extra.reply (including null clear)
    } else if (baseReply != null) {
      payload.reply = baseReply
    }
    if ('error' in extra) {
      // keep
    } else if (baseError != null) {
      payload.error = baseError
    }
    if ('ok' in extra) {
      // keep
    } else if (baseOk != null) {
      payload.ok = baseOk
    }
    if ('toolCalls' in extra) {
      // keep
    } else if (Array.isArray(baseToolCalls) && baseToolCalls.length) {
      payload.toolCalls = baseToolCalls
    }
    const entry = publishFn(payload)
    activityId = entry.id
    basePartial.id = entry.id
    return entry
  }

  return {
    /** @returns {string} activity id */
    start(detail) {
      const first = steps[0]
      if (first) {
        first.status = 'running'
        first.detail = detail || null
        first.at = new Date().toISOString()
      }
      const entry = snapshot({ pending: true, ok: false })
      return entry.id
    },
    /**
     * @param {string} stepId
     * @param {StepStatus} status
     * @param {string | null} [detail]
     */
    set(stepId, status, detail = null) {
      const step = steps.find((s) => s.id === stepId)
      if (!step) return snapshot()
      // Mark earlier pending steps done/skipped when jumping ahead
      const idx = steps.findIndex((s) => s.id === stepId)
      for (let i = 0; i < idx; i += 1) {
        if (steps[i].status === 'pending' || steps[i].status === 'running') {
          if (steps[i].status !== 'skipped') {
            steps[i].status = 'done'
            steps[i].at = steps[i].at || new Date().toISOString()
          }
        }
      }
      step.status = status
      step.detail = detail
      step.at = new Date().toISOString()
      return snapshot({ pending: true })
    },
    getId() {
      return activityId
    },
    finish(extra = {}) {
      for (const step of steps) {
        if (step.status === 'running') {
          step.status = extra.ok === false ? 'failed' : 'done'
          step.at = new Date().toISOString()
        } else if (step.status === 'pending') {
          step.status = extra.ok === false ? 'skipped' : 'done'
          if (!step.detail && extra.ok === false) step.detail = 'Skipped after failure'
          step.at = new Date().toISOString()
        }
      }
      return snapshot({
        pending: false,
        progressPercent: extra.ok === false ? computeProgressPercent(steps) : 100,
        ...extra,
      })
    },
    getSteps() {
      return steps.map((s) => ({ ...s }))
    },
  }
}
