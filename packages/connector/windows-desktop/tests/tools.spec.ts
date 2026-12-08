/** Desktop tool validation, approval, and registration lifetime through the real tool pipeline. */
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import ApprovalService, { type ApprovalOutcome, type ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { buildHtmlClipboard } from '../src/clipboard.ts'
import { resolveDesktopConfig } from '../src/config.ts'
import { registerDesktopTools } from '../src/tools.ts'
import type { DesktopCapabilities, DesktopConfig, DesktopInvoke } from '../src/types.ts'

interface FixtureOptions {
  config?: Partial<DesktopConfig>
  capabilities?: DesktopCapabilities
  approval?: ApprovalOutcome
  noAnswerer?: boolean
}

async function fixture(options: FixtureOptions = {}) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create(brandString<SessionId>('desktop-tools-test'))
  agent.session.append('turn/start', { turn: 1 })
  const requests: ApprovalRequest[] = []
  const decisions: ApprovalOutcome[] = []
  ctx.on('session/event', (session, event) => {
    if (session === agent.session && event.type === 'approval/decided') decisions.push(event.data.outcome)
  })
  if (options.approval !== undefined || options.noAnswerer) {
    await ctx.plugin(ApprovalService)
    if (options.approval !== undefined) {
      const outcome = options.approval
      ctx.on('approval/request', (request) => {
        requests.push(request)
        return Promise.resolve(outcome)
      })
    }
  }
  const invoke = vi.fn<DesktopInvoke>().mockResolvedValue({ acknowledged: true })
  const config = resolveDesktopConfig(options.config ?? {})
  const capabilities = options.capabilities ?? { excel: true, word: true, outlook: true }
  const plugin = ctx.plugin({
    name: 'desktop-tools-test', inject: ['tools'],
    apply: (inner: Context) => {
      const lifecycle = new AbortController()
      inner.effect(() => () => { lifecycle.abort() })
      registerDesktopTools(inner, config, capabilities, invoke, lifecycle.signal)
    },
  })
  await plugin
  const call = (name: string, args: Record<string, JsonValue>, signal = new AbortController().signal) => executeToolFixture(ctx, {
    name, arguments: args, signal, agent, callId: brandString<ToolCallId>('desktop-call'),
  })
  return { ctx, agent, requests, decisions, invoke, plugin, config, call }
}

const TARGET = { documentId: 'attached-workbook', sheet: '报表', range: 'A1:B2' }
const VALUES = [[1, 'done'], [null, true]]

describe('desktop tool registration', () => {
  it('offers reads by default and removes all tools on plugin unload', async () => {
    const f = await fixture()
    expect(f.ctx.tools.getAll().map(tool => tool.name).sort()).toEqual([
      'windows_desktop_query', 'windows_excel_read', 'windows_office_list', 'windows_word_outline',
    ])
    await f.plugin.dispose()
    expect(f.ctx.tools.getAll()).toEqual([])
  })

  it('omits absent Office applications while keeping system and opted-in clipboard access', async () => {
    const f = await fixture({
      capabilities: { excel: false, word: false, outlook: false }, config: { enableMutations: true },
    })
    expect(f.ctx.tools.getAll().map(tool => tool.name).sort()).toEqual(['windows_clipboard_write', 'windows_desktop_query'])
  })

  it('rejects listing an application that the capability probe did not find', async () => {
    const f = await fixture({ capabilities: { excel: false, word: true, outlook: false } })
    expect(await f.call('windows_office_list', { application: 'excel' })).toMatchObject({
      isError: true, error: { info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } },
    })
    expect(f.invoke).not.toHaveBeenCalled()
    expect(await f.call('windows_office_list', { application: 'word' })).toMatchObject({ isError: false })
  })

  it('returns canonical structured values without approval for reads', async () => {
    const f = await fixture()
    f.invoke.mockResolvedValueOnce({ query: 'foreground', window: { title: '用户报表', hwnd: '123' } })
    const result = await f.call('windows_desktop_query', { query: 'foreground' })
    expect(result).toMatchObject({
      isError: false,
      value: { query: 'foreground', window: { title: '用户报表', hwnd: '123' } },
      content: [{ type: 'text', text: '{"query":"foreground","window":{"title":"用户报表","hwnd":"123"}}' }],
    })
    expect(f.invoke).toHaveBeenCalledWith('system_query', { query: 'foreground' }, expect.any(AbortSignal), f.agent)
    expect(f.requests).toEqual([])
  })

  it.each<{ name: string; title: string; args: Record<string, JsonValue>; read?: true }>([
    { name: 'windows_desktop_query', title: 'Windows desktop status', args: { query: 'foreground' }, read: true },
    { name: 'windows_office_list', title: 'Open Office documents', args: { application: 'excel' }, read: true },
    { name: 'windows_excel_read', title: 'Read Excel range', args: TARGET, read: true },
    { name: 'windows_excel_write', title: 'Write Excel range', args: { ...TARGET, values: VALUES } },
    { name: 'windows_word_outline', title: 'Read Word outline', args: { documentId: 'word-document' }, read: true },
    { name: 'windows_outlook_draft', title: 'Create Outlook draft', args: { subject: 'Review', body: 'Draft only' } },
    { name: 'windows_clipboard_write', title: 'Write Windows clipboard', args: { format: 'files', paths: ['C:\\report.docx'] } },
  ])('presents $name for review without approval or desktop side effects', async ({ name, title, args, read }) => {
    const f = await fixture({ config: { enableMutations: true }, approval: 'allowed-once' })
    const before = structuredClone(args)
    expect(f.ctx.tools.get(name)?.presentCall?.(args)).toEqual({
      card: 'generic', title, rawInput: args, ...read ? { kind: 'read' } : {},
    })
    expect(args).toEqual(before)
    expect(f.requests).toEqual([])
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it('requires an owning agent even for a read', async () => {
    const f = await fixture()
    const result = await executeToolFixture(f.ctx, {
      name: 'windows_desktop_query', arguments: { query: 'hardware' },
      signal: new AbortController().signal, callId: brandString<ToolCallId>('missing-owner'),
    })
    expect(result).toMatchObject({ isError: true, error: { info: { code: 'TOOL_CONTEXT_UNAVAILABLE' } } })
    expect(f.invoke).not.toHaveBeenCalled()
  })
})

describe('desktop input validation', () => {
  it('adds text-only OCR to the same logged empty UIA snapshot only when opted in', async () => {
    const f = await fixture({ config: resolveDesktopConfig({
      uia: { enabled: true }, ocr: { enabled: true, fallbackForEmptyTree: true },
    }) })
    const snapshot = { snapshotId: 'tree', windowHandle: '101', processId: 42, nodes: [], truncated: false, reasons: [] }
    const ocr = { text: 'Canvas report', words: [], truncated: false }
    f.invoke.mockResolvedValueOnce(snapshot).mockResolvedValueOnce(ocr)
    expect(await f.call('windows_uia_snapshot', {})).toMatchObject({ isError: false, value: { ...snapshot, ocr } })
    expect(f.invoke.mock.calls.map(call => call.slice(0, 2))).toEqual([
      ['uia_snapshot', {}], ['ocr_window', { windowHandle: '101', processId: 42 }],
    ])
    f.invoke.mockClear().mockResolvedValueOnce({ ...snapshot, nodes: [{ parentId: 'root', name: 'Save' }] })
    expect(await f.call('windows_uia_snapshot', {})).toMatchObject({ isError: false })
    expect(f.invoke).toHaveBeenCalledTimes(1)
  })

  it('refuses combined UIA/OCR overflow and never retries a failed UIA read', async () => {
    const f = await fixture({ config: resolveDesktopConfig({
      maxResultBytes: 1024, uia: { enabled: true }, ocr: { enabled: true, fallbackForEmptyTree: true },
    }) })
    f.invoke.mockResolvedValueOnce({ windowHandle: '101', processId: 42, nodes: [], padding: 'a'.repeat(600) })
      .mockResolvedValueOnce({ text: 'b'.repeat(600) })
    expect(await f.call('windows_uia_snapshot', {})).toMatchObject({ isError: true, error: { info: { code: 'WINDOWS_DESKTOP_OUTPUT_LIMIT' } } })
    f.invoke.mockClear().mockRejectedValueOnce(new Error('UIA provider failed'))
    expect(await f.call('windows_uia_snapshot', {})).toMatchObject({ isError: true })
    expect(f.invoke).toHaveBeenCalledTimes(1)
  })

  it.each(['A:A', '1:3', 'B2:A1', 'XFE1', 'A1048577', 'Sheet1!A1', '[other.xlsx]A1', 'A0', 'A1; Remove-Item x', 'A1\0', 'A1\n'])('rejects invalid Excel target %j before dispatch', async (range) => {
    const f = await fixture()
    expect(await f.call('windows_excel_read', { ...TARGET, range })).toMatchObject({
      isError: true, error: { info: { code: 'INVALID_ARGS' } },
    })
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it('accepts bounded absolute A1 references and enforces the exact cell budget', async () => {
    const f = await fixture({ config: { maxCells: 4 } })
    expect(await f.call('windows_excel_read', { ...TARGET, range: '$a$1:$b$2' })).toMatchObject({ isError: false })
    expect(f.invoke.mock.calls[0]?.slice(0, 2)).toEqual(['excel_read', { ...TARGET, range: '$a$1:$b$2' }])
    f.invoke.mockClear()
    expect(await f.call('windows_excel_read', { ...TARGET, range: 'A1:B3' })).toMatchObject({ isError: true })
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it.each(['', '  ', 'x\0y'])('rejects invalid document ids %j', async (documentId) => {
    const f = await fixture()
    expect(await f.call('windows_word_outline', { documentId })).toMatchObject({
      isError: true, error: { info: { code: 'INVALID_ARGS' } },
    })
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it('preserves document identifiers as data and bounds text fields', async () => {
    const f = await fixture({ config: { maxTextChars: 8 } })
    expect(await f.call('windows_word_outline', { documentId: "x';$y" })).toMatchObject({ isError: false })
    expect(f.invoke.mock.calls[0]?.slice(0, 2)).toEqual(['word_outline', { documentId: "x';$y" }])
    f.invoke.mockClear()
    expect(await f.call('windows_word_outline', { documentId: '123456789' })).toMatchObject({ isError: true })
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it.each(['=1+1', ' +SUM(A1)', '\t-2', '\r\n@SUM(A1)'])('rejects formula-like Excel strings %j before approval', async (value) => {
    const f = await fixture({ config: { enableMutations: true }, approval: 'allowed-once' })
    expect(await f.call('windows_excel_write', { ...TARGET, range: 'A1', values: [[value]] })).toMatchObject({
      isError: true, error: { info: { code: 'INVALID_ARGS' } },
    })
    expect(f.requests).toEqual([])
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it.each([[], [[1, 2]], [[1], [2, 3]], [[1, 2], [3, {}]]].map(values => ({ values })))('rejects an incompatible Excel value matrix $values', async ({ values }) => {
    const f = await fixture({ config: { enableMutations: true }, approval: 'allowed-once' })
    expect(await f.call('windows_excel_write', { ...TARGET, values })).toMatchObject({ isError: true })
    expect(f.requests).toEqual([])
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it.each([
    { format: 'html', html: '<b>a</b>' },
    { format: 'html', html: '<b>a</b>', text: 'a', paths: ['C:\\x'] },
    { format: 'files', paths: ['C:\\x'], text: 'a' },
    { format: 'files', paths: [] },
    { format: 'files' },
  ])('rejects incomplete or mixed clipboard arguments %j', async (args) => {
    const f = await fixture({ config: { enableMutations: true }, approval: 'allowed-once' })
    expect(await f.call('windows_clipboard_write', args)).toMatchObject({ isError: true })
    expect(f.requests).toEqual([])
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it.each(['relative.txt', 'C:relative.txt', '\\\\server\\share\\x', '\\\\?\\C:\\x', '\\\\.\\C:\\x', 'C:\\x:secret', 'C:\\x\0y'])('rejects unsafe clipboard path %j', async (path) => {
    const f = await fixture({ config: { enableMutations: true }, approval: 'allowed-once' })
    expect(await f.call('windows_clipboard_write', { format: 'files', paths: [path] })).toMatchObject({
      isError: true, error: { info: { code: 'INVALID_ARGS' } },
    })
    expect(f.requests).toEqual([])
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it('bounds clipboard item count and the whole argument byte count before approval', async () => {
    const f = await fixture({ config: { enableMutations: true, maxItems: 1, maxRequestBytes: 1024 }, approval: 'allowed-once' })
    expect(await f.call('windows_clipboard_write', { format: 'files', paths: ['C:\\x', 'C:\\y'] })).toMatchObject({ isError: true })
    expect(await f.call('windows_outlook_draft', { subject: 'draft', body: '中'.repeat(400) })).toMatchObject({
      isError: true, error: { info: { code: 'INVALID_ARGS' } },
    })
    expect(f.requests).toEqual([])
    expect(f.invoke).not.toHaveBeenCalled()
  })
})

describe('desktop mutation approval', () => {
  it.each([
    ['rejected', 'WINDOWS_DESKTOP_APPROVAL_REJECTED'],
    ['cancelled', 'WINDOWS_DESKTOP_APPROVAL_CANCELLED'],
    ['unavailable', 'WINDOWS_DESKTOP_APPROVAL_UNAVAILABLE'],
  ] as const)('does not dispatch when approval is %s', async (approval, code) => {
    const f = await fixture({ config: { enableMutations: true }, approval })
    const result = await f.call('windows_excel_write', { ...TARGET, values: VALUES })
    expect(result).toMatchObject({ isError: true, error: { info: { name: 'WindowsDesktopError', code } } })
    expect(f.invoke).not.toHaveBeenCalled()
    expect(f.decisions).toEqual([approval])
  })

  it.each([false, true])('fails closed when the approval service or its answerer is missing (service present: %s)', async (noAnswerer) => {
    const f = await fixture({ config: { enableMutations: true }, noAnswerer })
    expect(await f.call('windows_outlook_draft', { subject: 'a', body: 'b' })).toMatchObject({
      isError: true, error: { info: { code: 'WINDOWS_DESKTOP_APPROVAL_UNAVAILABLE' } },
    })
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it('uses a late-loaded approval service without changing the offered schemas', async () => {
    const f = await fixture({ config: { enableMutations: true } })
    const offered = f.ctx.tools.getAll().map(tool => tool.name)
    expect(await f.call('windows_excel_write', { ...TARGET, values: VALUES })).toMatchObject({
      isError: true, error: { info: { code: 'WINDOWS_DESKTOP_APPROVAL_UNAVAILABLE' } },
    })
    expect(f.invoke).not.toHaveBeenCalled()
    await f.ctx.plugin(ApprovalService)
    f.ctx.on('approval/request', () => Promise.resolve<ApprovalOutcome>('allowed-once'))
    expect(await f.call('windows_excel_write', { ...TARGET, values: VALUES })).toMatchObject({ isError: false })
    expect(f.invoke).toHaveBeenCalledOnce()
    expect(f.decisions).toEqual(['allowed-once'])
    expect(f.ctx.tools.getAll().map(tool => tool.name)).toEqual(offered)
  })

  it('cannot bypass executor approval through an allow decision in pre-execute policy', async () => {
    const f = await fixture({ config: { enableMutations: true }, approval: 'rejected' })
    f.ctx.on('tools/pre-execute', async () => ({ kind: 'allow' as const }))
    expect(await f.call('windows_clipboard_write', { format: 'files', paths: ['C:\\report.docx'] })).toMatchObject({ isError: true })
    expect(f.requests).toHaveLength(1)
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it('does not ask or dispatch a pre-aborted call', async () => {
    const f = await fixture({ config: { enableMutations: true }, approval: 'allowed-once' })
    expect(await f.call('windows_excel_write', { ...TARGET, values: VALUES }, AbortSignal.abort())).toMatchObject({
      isError: true, error: { info: { name: 'AbortError' } },
    })
    expect(f.requests).toEqual([])
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it('observes cancellation during approval before invoking the worker', async () => {
    const f = await fixture({ config: { enableMutations: true }, noAnswerer: true })
    const controller = new AbortController()
    f.ctx.on('approval/request', () => {
      controller.abort()
      return Promise.resolve<ApprovalOutcome>('allowed-once')
    })
    expect(await f.call('windows_outlook_draft', { subject: 'draft', body: 'text' }, controller.signal)).toMatchObject({
      isError: true, error: { info: { name: 'AbortError' } },
    })
    expect(f.invoke).not.toHaveBeenCalled()
  })

  it('dispatches approved Excel literals, preserving negative numbers and empty cells', async () => {
    const f = await fixture({ config: { enableMutations: true }, approval: 'allowed-once' })
    const values = [[-2, "'=formula text"], [null, '']]
    expect(await f.call('windows_excel_write', { ...TARGET, values })).toMatchObject({ isError: false })
    expect(f.invoke.mock.calls[0]?.slice(0, 2)).toEqual(['excel_write', { ...TARGET, values }])
    expect(f.requests[0]?.toolName).toBe('windows_excel_write')
    expect(f.requests[0]?.callId).toBe('desktop-call')
    expect(f.requests[0]?.agent.id).toBe(f.agent.id)
  })

  it('creates only a plain-text draft with optional recipient data', async () => {
    const f = await fixture({ config: { enableMutations: true }, approval: 'allowed-once' })
    const args = { subject: 'Review', body: 'Not sent', to: 'person@example.com' }
    expect(await f.call('windows_outlook_draft', args)).toMatchObject({ isError: false })
    expect(f.invoke.mock.calls[0]?.slice(0, 2)).toEqual(['outlook_draft', args])
    expect(await f.call('windows_outlook_draft', { subject: '', body: '' })).toMatchObject({ isError: false })
    expect(f.invoke.mock.calls[1]?.[1]).toEqual({ subject: '', body: '' })
  })

  it('sends UTF-8 CF_HTML with a plain-text fallback and local file paths without pasting', async () => {
    const f = await fixture({ config: { enableMutations: true }, approval: 'allowed-once' })
    const html = '<b>你好🌎</b>'
    expect(await f.call('windows_clipboard_write', { format: 'html', html, text: '你好🌎' })).toMatchObject({ isError: false })
    expect(f.invoke.mock.calls[0]?.slice(0, 2)).toEqual(['clipboard_write', { format: 'html', html: buildHtmlClipboard(html), text: '你好🌎' }])
    expect(await f.call('windows_clipboard_write', { format: 'files', paths: ['C:\\报告.docx', 'D:/budget.xlsx'] })).toMatchObject({ isError: false })
    expect(f.invoke.mock.calls[1]?.slice(0, 2)).toEqual(['clipboard_write', { format: 'files', paths: ['C:\\报告.docx', 'D:/budget.xlsx'] }])
    expect(f.requests).toHaveLength(2)
  })
})
