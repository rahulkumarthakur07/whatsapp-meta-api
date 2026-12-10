/**
 * Voice-first reply style for WhatsApp auto-reply + TTS.
 * Keep prompts and spoken text short, clear, one language.
 */

export const VOICE_REPLY_STYLE_RULES = `
## Spoken reply style (mandatory)
Your reply will be read aloud as a WhatsApp voice note. Write for speaking, not for screens.

Rules:
- One language only: Nepali OR English. Match the customer's latest message.
- If they write Nepali (Devanagari or Romanized Nepali), reply in simple clear Nepali.
- If they write English, reply in simple clear English.
- Do not mix Nepali and English in the same reply (no Hinglish/Nepanglish sentences).
- Keep it short: usually 1-3 short sentences. Prefer under 280 characters.
- Only the next useful step. No greetings fluff, no "I hope that helps", no long lists.
- No emojis, no markdown, no bullets, no numbering like "1)" "2)", no asterisks, no hashtags.
- No URLs, no email formatting lectures, no code, no tool names, no JSON.
- Spell out times and dates in plain words when helpful (for example "tomorrow at three PM").
- Ask at most one clear question at the end if you need information.
- Never invent outlets, prices, or slots.
`.trim()

/**
 * Light cleanup so TTS does not speak markdown/emoji junk.
 * Does not translate - only strips noise.
 * @param {string} text
 */
export function prepareTextForSpeech(text) {
  let out = String(text || '')

  // Remove markdown / list chrome
  out = out.replace(/```[\s\S]*?```/g, ' ')
  out = out.replace(/`([^`]+)`/g, '$1')
  out = out.replace(/\*\*([^*]+)\*\*/g, '$1')
  out = out.replace(/\*([^*]+)\*/g, '$1')
  out = out.replace(/^#{1,6}\s+/gm, '')
  out = out.replace(/^\s*[-*•]\s+/gm, '')
  out = out.replace(/^\s*\d+[.)]\s+/gm, '')

  // Strip URLs (spoken badly)
  out = out.replace(/https?:\/\/\S+/gi, '')
  out = out.replace(/\bwww\.\S+/gi, '')

  // Strip emojis / symbols TTS mangles
  out = out.replace(/\p{Extended_Pictographic}/gu, '')
  out = out.replace(/[\uFE0F\u200D]/g, '')

  // Soften separators that become "slash" / "dash" noise
  out = out.replace(/\s*[|_/\\]+\s*/g, ' ')
  out = out.replace(/\s{2,}/g, ' ')
  out = out.replace(/\n{2,}/g, '\n')
  out = out
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('. ')

  out = out.replace(/\s+([,.!?])/g, '$1')
  out = out.replace(/([.!?]){2,}/g, '$1')
  out = out.trim()

  // Hard cap for voice notes
  if (out.length > 500) {
    out = `${out.slice(0, 497).trim()}...`
  }
  return out
}

/**
 * Detect if text is mostly Devanagari (Nepali/Hindi script).
 * @param {string} text
 */
export function looksDevanagari(text) {
  const s = String(text || '')
  const dev = (s.match(/[\u0900-\u097F]/g) || []).length
  const latin = (s.match(/[A-Za-z]/g) || []).length
  return dev > 0 && dev >= latin * 0.35
}
