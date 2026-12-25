import { describe, expect, it } from 'vitest'
import { stripTerminalControl } from '../src/compact/normalize.ts'

describe('stripTerminalControl', () => {
  it('returns plain text untouched through the zero-copy fast path', () => {
    const plain = 'line 1\n\n\nline 2\n'
    expect(stripTerminalControl(plain)).toBe(plain)
  })

  it('strips SGR, colon-separated SGR, intermediate CSI, and 8-bit C1 CSI sequences', () => {
    const input = '\x1b[31mred\x1b[0m \x1b[38:2:255:0:0mcolon\x1b[4:3mcurl\x1b[0m \x1b[1 qcur\x1b[2 !p\x9b32mc1\x9b0m'
    expect(stripTerminalControl(input)).toBe('red coloncurl curc1')
  })

  it('strips OSC 8 hyperlinks containing parentheses, OSC 133 marks, and 8-bit OSC sequences', () => {
    const osc8Bel = '\x1b]8;;https://example.com/path_(1)\x07link\x1b]8;;\x07'
    const osc133St = '\x1b]133;A\x1b\\prompt\x1b]133;B\x1b\\'
    const c1Osc = '\x9d0;title\x9cbody\x1b]0;esc-inside\x1bXstill-osc\x07end'
    expect(stripTerminalControl(`${osc8Bel} ${osc133St} ${c1Osc}`)).toBe('link prompt bodyend')
  })

  it('strips DCS/SOS/PM/APC control strings and two-byte/intermediate ESC sequences', () => {
    const dcs = '\x1bP1$r0m\x1b\\ok'
    const c1Strings = '\x90dcs\x9c\x98sos\x1b\\\x9epm\x1bXbody\x9c\x9fapc\x1b\\'
    const escSeq = '\x1b7saved\x1b(Bascii\x1b  0multi\x1bXsos\x1b\\\x1b^pm\x1b\\\x1b_apc\x1b\\'
    expect(stripTerminalControl(`${dcs} ${c1Strings} ${escSeq}`)).toBe('ok  savedasciimulti')
  })

  it('recovers cleanly from malformed escape and CSI sequences without dropping trailing text', () => {
    expect(stripTerminalControl('\x1b\nnext')).toBe('\nnext')
    expect(stripTerminalControl('\x1b \nnext')).toBe('\nnext')
    expect(stripTerminalControl('\x1b[3\nnext')).toBe('\nnext')
    expect(stripTerminalControl('\x1b[3  \nnext')).toBe('\nnext')
    expect(stripTerminalControl('before\x1b]8;;unterminated')).toBe('before')
    expect(stripTerminalControl('before\x1bPunterminated')).toBe('before')
    expect(stripTerminalControl('before\x1b]8;;unterminated\nafter')).toBe('before\nafter')
    expect(stripTerminalControl('before\x1bPunterminated\r\nafter')).toBe('before\nafter')
  })

  it('handles bare BEL/ST, backspaces with surrogate pairs, CRLF, and carriage-return progress frames', () => {
    expect(stripTerminalControl('a\x07\x9cb\x08c')).toBe('ac')
    expect(stripTerminalControl('hi😀\x08!\r\nsecond\r\n\r\n')).toBe('hi!\nsecond\n\n')
    expect(stripTerminalControl('10%\r50%\r100%\nnext')).toBe('100%\nnext')
    expect(stripTerminalControl('keep\r\r\nfinal\r')).toBe('keep\nfinal')
    expect(stripTerminalControl('lone-\uD800-char\r\n')).toBe('lone-\uD800-char\n')
  })

  it('completes linear-time scans on large adversarial unterminated sequences without backtracking', () => {
    const adversarial = `${'\x1b['.repeat(100_000)}mdone`
    const started = performance.now()
    const cleaned = stripTerminalControl(adversarial)
    const elapsedMs = performance.now() - started
    expect(cleaned).toBe('done')
    expect(elapsedMs).toBeLessThan(1000)
  })
})
