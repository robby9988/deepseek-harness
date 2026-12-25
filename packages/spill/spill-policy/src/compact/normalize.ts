/** Lossless terminal-control cleanup for collected tool output text. @module @deepseek-ai/dsh-spill-policy/compact/normalize */

/** Input parsing states for the single-pass terminal-control state machine. */
type NormalizeState = 'ground' | 'escape' | 'escapeIntermediate' | 'csiParam' | 'csiIntermediate' | 'osc' | 'string'

/** Terminal-control trigger code units; without any of them cleanup is a zero-copy no-op. */
const TRIGGER_CODES = new Set([0x1b, 0x9b, 0x9d, 0x90, 0x98, 0x9e, 0x9f, 0x9c, 0x07, 0x08, 0x0d])

/** Whether a UTF-16 code unit is a high surrogate. */
function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

/** Whether a UTF-16 code unit is a low surrogate. */
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/** Finish the current logical line, retaining the final non-empty carriage-return frame. */
function finalizeLine(out: string[], line: string[], lastFrame: string | undefined, newline: boolean): void {
  const current = line.join('')
  out.push(current.length > 0 ? current : lastFrame ?? '')
  if (newline) out.push('\n')
}

/**
 * Strip terminal control sequences and apply terminal line semantics without losing text.
 * Escape/CSI/OSC/DCS/SOS/PM/APC sequences, bare BEL/ST, backspaces, and carriage-return
 * progress frames are removed in one linear pass; CRLF terminates a line with LF, and
 * ordinary blank lines pass through unchanged.
 * @param text - raw output text captured from a tool.
 * @returns cleaned text, or the original string when no trigger code unit exists.
 */
export function stripTerminalControl(text: string): string {
  let hasTrigger = false
  for (let index = 0; index < text.length; index += 1) {
    if (TRIGGER_CODES.has(text.charCodeAt(index))) {
      hasTrigger = true
      break
    }
  }
  if (!hasTrigger) return text

  const out: string[] = []
  let line: string[] = []
  let lastFrame: string | undefined
  let state: NormalizeState = 'ground'
  let index = 0

  while (index < text.length) {
    const code = text.charCodeAt(index)
    if (state === 'ground') {
      if (code === 0x1b) {
        state = 'escape'
        index += 1
      } else if (code === 0x9b) {
        state = 'csiParam'
        index += 1
      } else if (code === 0x9d) {
        state = 'osc'
        index += 1
      } else if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
        state = 'string'
        index += 1
      } else if (code === 0x9c || code === 0x07) {
        index += 1
      } else if (code === 0x08) {
        line.pop()
        index += 1
      } else if (code === 0x0d) {
        const frame = line.join('')
        if (frame.length > 0) lastFrame = frame
        line = []
        index += 1
      } else if (code === 0x0a) {
        finalizeLine(out, line, lastFrame, true)
        line = []
        lastFrame = undefined
        index += 1
      } else {
        const next = text.charCodeAt(index + 1)
        if (isHighSurrogate(code) && isLowSurrogate(next)) {
          line.push(text.slice(index, index + 2))
          index += 2
        } else {
          line.push(text.charAt(index))
          index += 1
        }
      }
      continue
    }

    if (state === 'escape') {
      if (code === 0x5b) {
        state = 'csiParam'
        index += 1
      } else if (code === 0x5d) {
        state = 'osc'
        index += 1
      } else if (code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f) {
        state = 'string'
        index += 1
      } else if (code >= 0x20 && code <= 0x2f) {
        state = 'escapeIntermediate'
        index += 1
      } else if (code >= 0x30 && code <= 0x7e) {
        state = 'ground'
        index += 1
      } else {
        state = 'ground'
      }
      continue
    }

    if (state === 'escapeIntermediate') {
      if (code >= 0x20 && code <= 0x2f) {
        index += 1
      } else if (code >= 0x30 && code <= 0x7e) {
        state = 'ground'
        index += 1
      } else {
        state = 'ground'
      }
      continue
    }

    if (state === 'csiParam') {
      if (code >= 0x30 && code <= 0x3f) {
        index += 1
      } else if (code >= 0x20 && code <= 0x2f) {
        state = 'csiIntermediate'
        index += 1
      } else if (code >= 0x40 && code <= 0x7e) {
        state = 'ground'
        index += 1
      } else {
        state = 'ground'
      }
      continue
    }

    if (state === 'csiIntermediate') {
      if (code >= 0x20 && code <= 0x2f) {
        index += 1
      } else if (code >= 0x40 && code <= 0x7e) {
        state = 'ground'
        index += 1
      } else {
        state = 'ground'
      }
      continue
    }

    if (state === 'osc') {
      if (code === 0x07 || code === 0x9c) {
        state = 'ground'
        index += 1
      } else if (code === 0x1b && text.charCodeAt(index + 1) === 0x5c) {
        state = 'ground'
        index += 2
      } else if (code === 0x0a || code === 0x0d) {
        state = 'ground'
      } else {
        index += 1
      }
      continue
    }

    if (code === 0x9c) {
      state = 'ground'
      index += 1
    } else if (code === 0x1b && text.charCodeAt(index + 1) === 0x5c) {
      state = 'ground'
      index += 2
    } else if (code === 0x0a || code === 0x0d) {
      state = 'ground'
    } else {
      index += 1
    }
  }

  finalizeLine(out, line, lastFrame, false)
  return out.join('')
}
