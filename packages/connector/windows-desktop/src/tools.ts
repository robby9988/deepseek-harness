/** Bounded model tools for attached Office documents and the local Windows desktop. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type ApprovalService from '@deepseek-ai/dsh-user-approval'
import { assertNever, type JsonValue } from '@deepseek-ai/dsh-util-values'
import { buildHtmlClipboard } from './clipboard.ts'
import { WindowsDesktopError } from './error.ts'
import type { DesktopCapabilities, DesktopConfig, DesktopInvoke, DesktopOperation } from './types.ts'

const DOCUMENT = { type: 'string', required: true, description: 'Document id returned by windows_office_list in this conversation. List again after a worker restart.' } as const
const EXCEL_TARGET = {
  documentId: DOCUMENT,
  sheet: { type: 'string', required: true, description: 'Exact worksheet name.' },
  range: { type: 'string', required: true, description: 'One bounded A1 cell or rectangular range, such as A1:C20. Whole rows, whole columns, names, and external references are not accepted.' },
} as const
const OUTPUT = {
  schema: { type: 'object', additionalProperties: true } as const,
  render: (_args: object, value: Record<string, JsonValue>) => [{ type: 'text' as const, text: JSON.stringify(value) }],
}

function invalid(message: string): never {
  throw new ToolArgsError([message])
}

function text(value: string, field: string, maxChars: number, allowEmpty = false): void {
  if (!allowEmpty && value.trim().length === 0) invalid(`${field} must not be empty`)
  if (value.includes('\0')) invalid(`${field} must not contain NUL`)
  if (value.length > maxChars) invalid(`${field} exceeds the ${maxChars} character limit`)
}

function owner(exec: ToolRunContext): Agent {
  exec.signal.throwIfAborted()
  if (exec.agent === undefined) {
    throw new ToolContextUnavailableError(`${exec.name} requires a calling agent`)
  }
  return exec.agent
}

function columnNumber(column: string): number {
  let result = 0
  for (const letter of column.toUpperCase()) result = result * 26 + letter.charCodeAt(0) - 64
  return result
}

function excelTarget(args: { documentId: string; sheet: string; range: string }, config: DesktopConfig): { rows: number; columns: number } {
  text(args.documentId, 'documentId', config.maxTextChars)
  text(args.sheet, 'sheet', 31)
  const match = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})(?::\$?([A-Z]{1,3})\$?([1-9]\d{0,6}))?$/i.exec(args.range)
  if (match?.[1] === undefined || match[0] !== args.range) invalid('range must be one A1 cell or rectangular range')
  const firstColumn = columnNumber(match[1])
  const firstRow = Number(match[2])
  const lastColumn = match[3] === undefined ? firstColumn : columnNumber(match[3])
  const lastRow = match[4] === undefined ? firstRow : Number(match[4])
  if (lastColumn < firstColumn || lastRow < firstRow || lastColumn > 16_384 || lastRow > 1_048_576) {
    invalid('range must be ordered and fit within the Excel worksheet')
  }
  const rows = lastRow - firstRow + 1
  const columns = lastColumn - firstColumn + 1
  if (rows * columns > config.maxCells) invalid(`range exceeds the ${config.maxCells} cell limit`)
  return { rows, columns }
}

function filePaths(paths: string[], config: DesktopConfig): void {
  if (paths.length === 0 || paths.length > config.maxItems) invalid(`paths must contain between 1 and ${config.maxItems} files`)
  for (const path of paths) {
    text(path, 'paths entry', config.maxTextChars)
    // A drive-rooted path excludes UNC/device namespaces and relative drive paths.
    if (!/^[A-Za-z]:[\\/]/.test(path) || path.slice(2).includes(':')) {
      invalid('paths must be absolute local drive paths without UNC, device namespaces, or alternate data streams')
    }
  }
}

async function approve(
  approval: ApprovalService, exec: ToolRunContext, reason: { en: string; zh: string }, signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  const agent = owner(exec)
  const outcome = await approval.request({
    agent, toolName: exec.name, callId: exec.callId,
    reason: reason.en, displayReason: reason, signal,
  })
  signal.throwIfAborted()
  switch (outcome) {
    case 'allowed-once': return
    case 'rejected':
      throw new WindowsDesktopError('The user rejected this desktop write.', 'WINDOWS_DESKTOP_APPROVAL_REJECTED')
    case 'cancelled':
      throw new WindowsDesktopError('Approval for this desktop write was cancelled.', 'WINDOWS_DESKTOP_APPROVAL_CANCELLED')
    case 'unavailable':
      throw new WindowsDesktopError('No approval channel is available for this desktop write.', 'WINDOWS_DESKTOP_APPROVAL_UNAVAILABLE')
    /* v8 ignore next -- ApprovalService returns the closed ApprovalOutcome union handled above. */
    default: return assertNever(outcome)
  }
}

/**
 * Register available desktop tools with the plugin lifetime; writes require a live approval-service generation through dispatch.
 * @param ctx - plugin context carrying tools and optional approval.
 * @param config - resolved acquisition and input budgets.
 * @param capabilities - installed Office applications whose tools can be offered.
 * @param invoke - agent-owned structured worker dispatch, with no shell text input.
 * @param lifecycle - plugin lifetime that cancels pending approval and desktop operations on unload.
 */
export function registerDesktopTools(
  ctx: Context, config: DesktopConfig, capabilities: DesktopCapabilities, invoke: DesktopInvoke, lifecycle: AbortSignal,
): void {
  let approvalGeneration: { service: ApprovalService; signal: AbortSignal } | undefined
  if (config.enableMutations) ctx.inject(['approval'], (scope) => {
    const controller = new AbortController()
    approvalGeneration = { service: scope.approval, signal: controller.signal }
    // The dependency scope ends on service replacement as well as removal;
    // its grants expire even after approval, while a write waits in the worker queue.
    return () => {
      approvalGeneration = undefined
      controller.abort(new WindowsDesktopError(
        'The approval service was unloaded. Request approval again before retrying this desktop write.',
        'WINDOWS_DESKTOP_APPROVAL_UNAVAILABLE',
      ))
    }
  })
  const prepare = (args: Record<string, JsonValue>, exec: ToolRunContext) => {
    const signal = AbortSignal.any([exec.signal, lifecycle])
    signal.throwIfAborted()
    const agent = owner(exec)
    if (Buffer.byteLength(JSON.stringify(args), 'utf8') > config.maxRequestBytes) {
      invalid(`arguments exceed the ${config.maxRequestBytes} byte request limit`)
    }
    return { agent, signal }
  }
  const dispatch = (operation: DesktopOperation, args: Record<string, JsonValue>, exec: ToolRunContext) => {
    const { agent, signal } = prepare(args, exec)
    return invoke(operation, args, signal, agent)
  }
  const mutate = async (
    operation: DesktopOperation, args: Record<string, JsonValue>, exec: ToolRunContext, reason: { en: string; zh: string },
  ) => {
    const { agent, signal } = prepare(args, exec)
    const approval = approvalGeneration
    if (approval === undefined) {
      throw new WindowsDesktopError('Desktop writes require an available approval service.', 'WINDOWS_DESKTOP_APPROVAL_UNAVAILABLE')
    }
    const combined = AbortSignal.any([signal, approval.signal])
    await approve(approval.service, exec, reason, combined)
    combined.throwIfAborted()
    return invoke(operation, args, combined, agent)
  }

  if (config.uia.enabled) {
    const target = {
      snapshotId: { type: 'string', required: true, description: 'Snapshot id returned by windows_uia_snapshot in this conversation.' },
      elementId: { type: 'string', required: true, description: 'Exact element id from that snapshot; never a name or runtime-id array.' },
    } as const
    const validateTarget = (args: { snapshotId: string; elementId: string }): void => {
      for (const [field, value] of Object.entries(args)) {
        if (!/^[A-Za-z0-9._:-]{1,256}$/.test(value)) invalid(`${field} must be an opaque UIA identity from the current snapshot`)
      }
    }
    ctx.tools.register(defineTool({
      name: 'windows_uia_snapshot',
      description: 'Read a bounded UI Automation control tree for a window or the foreground window. '
        + 'Returns names, types, bounds and supported Invoke/Value patterns, never password values. '
        + 'Ids belong to this conversation and expire after a new snapshot, an action, timeout or worker restart. '
        + 'Check truncated and reasons before treating the tree as complete.'
        + (config.ocr.fallbackForEmptyTree ? ' If there are no named non-root controls, also reads local OCR from this same identified window.' : '')
        + (config.desktopDrive ? ' The last accepted snapshot is also available at desktop:\\windows\\<decimal HWND>\\tree.json in persistent PowerShell; refresh with this tool before acting.' : ''),
      parameters: {
        windowHandle: { type: 'string', description: 'Optional nonzero HWND as a decimal or 0x hexadecimal string; absent selects foreground.' },
      },
      output: OUTPUT,
      execute: async (args, exec) => {
        if (args.windowHandle !== undefined) {
          if (!/^(?:0x[0-9a-fA-F]{1,16}|[0-9]{1,20})$/.test(args.windowHandle)
            || BigInt(args.windowHandle) === 0n || BigInt(args.windowHandle) > 0xffffffffffffffffn) {
            invalid('windowHandle must be a nonzero 64-bit HWND string')
          }
        }
        const snapshot = await dispatch('uia_snapshot', args.windowHandle === undefined ? {} : { windowHandle: args.windowHandle }, exec)
        if (!config.ocr.fallbackForEmptyTree || !Array.isArray(snapshot.nodes)
          || snapshot.nodes.some(node => node !== null && typeof node === 'object' && !Array.isArray(node)
            && typeof node.parentId === 'string' && typeof node.name === 'string' && node.name.trim() !== '')) return snapshot
        if (typeof snapshot.windowHandle !== 'string' || typeof snapshot.processId !== 'number') {
          throw new WindowsDesktopError('UIA did not identify the window for OCR.', 'WINDOWS_DESKTOP_PROTOCOL_ERROR')
        }
        const ocr = await dispatch('ocr_window', { windowHandle: snapshot.windowHandle, processId: snapshot.processId }, exec)
        const result = { ...snapshot, ocr }
        if (Buffer.byteLength(JSON.stringify(result), 'utf8') > config.maxResultBytes) {
          throw new WindowsDesktopError('Combined UIA and OCR output exceeded maxResultBytes.', 'WINDOWS_DESKTOP_OUTPUT_LIMIT')
        }
        return result
      },
      presentCall: args => ({ card: 'generic', title: 'Windows UIA controls', kind: 'read', rawInput: args }),
    }))
    if (config.enableMutations) {
      ctx.tools.register(defineTool({
        name: 'windows_uia_invoke',
        description: 'After host approval, invoke one retained UIA control. This can submit, delete or otherwise change application state. '
          + 'The action consumes its snapshot. On an unknown outcome, inspect the application and obtain a new snapshot before continuing.',
        parameters: target,
        output: OUTPUT,
        execute: (args, exec) => {
          validateTarget(args)
          return mutate('uia_invoke', { snapshotId: args.snapshotId, elementId: args.elementId }, exec, {
            en: `Allow invoking UIA control ${JSON.stringify(args.elementId)}? It may submit or change application data.`,
            zh: `是否允许调用 UIA 控件 ${JSON.stringify(args.elementId)}？该动作可能提交或修改应用数据。`,
          })
        },
        presentCall: args => ({ card: 'generic', title: 'Invoke Windows control', rawInput: args }),
      }))
      ctx.tools.register(defineTool({
        name: 'windows_uia_set_value',
        description: 'After host approval, replace a retained UIA control value using Value Pattern. '
          + 'An empty string clears the value. The action consumes its snapshot; disabled or read-only controls are rejected. '
          + 'No mouse or keyboard fallback is used, and unknown outcomes must be inspected before retrying.',
        parameters: { ...target, value: { type: 'string', required: true, description: 'Replacement text; empty clears the control.' } },
        output: OUTPUT,
        execute: (args, exec) => {
          validateTarget({ snapshotId: args.snapshotId, elementId: args.elementId })
          text(args.value, 'value', config.maxTextChars, true)
          return mutate('uia_set_value', { snapshotId: args.snapshotId, elementId: args.elementId, value: args.value }, exec, {
            en: `Allow replacing the value of UIA control ${JSON.stringify(args.elementId)}?`,
            zh: `是否允许替换 UIA 控件 ${JSON.stringify(args.elementId)} 的值？`,
          })
        },
        presentCall: args => ({ card: 'generic', title: 'Set Windows control value', rawInput: args }),
      }))
    }
  }

  ctx.tools.register(defineTool({
    name: 'windows_desktop_query',
    description: 'Read bounded local Windows process, foreground-window, hardware, or network status. Does not execute commands or change system settings.',
    parameters: { query: { type: 'string', required: true, enum: ['processes', 'foreground', 'hardware', 'network'] } },
    output: OUTPUT,
    execute: (args, exec) => dispatch('system_query', { query: args.query }, exec),
    presentCall: args => ({ card: 'generic', title: 'Windows desktop status', kind: 'read', rawInput: args }),
  }))

  const applications: string[] = []
  if (capabilities.excel) applications.push('excel')
  if (capabilities.word) applications.push('word')
  if (applications.length > 0) {
    ctx.tools.register(defineTool({
      name: 'windows_office_list',
      description: 'List documents in an already-running Excel or Word instance, including unsaved documents. Does not launch Office or open files. Returned document ids belong to this conversation and are replaced by the next list of that application.',
      parameters: { application: { type: 'string', required: true, enum: applications } },
      output: OUTPUT,
      execute: (args, exec) => dispatch('office_list', { application: args.application }, exec),
      presentCall: args => ({ card: 'generic', title: 'Open Office documents', kind: 'read', rawInput: args }),
    }))
  }

  if (capabilities.excel) {
    ctx.tools.register(defineTool({
      name: 'windows_excel_read',
      description: 'Read values from one bounded range in an attached Excel workbook, including unsaved edits. List open workbooks first to obtain a document id.',
      parameters: EXCEL_TARGET,
      output: OUTPUT,
      execute: (args, exec) => {
        excelTarget(args, config)
        return dispatch('excel_read', { documentId: args.documentId, sheet: args.sheet, range: args.range }, exec)
      },
      presentCall: args => ({ card: 'generic', title: 'Read Excel range', kind: 'read', rawInput: args }),
    }))
    if (config.enableMutations) {
      ctx.tools.register(defineTool({
        name: 'windows_excel_write',
        description: 'After user approval, replace values in one attached Excel range without saving the workbook. Values must exactly match the range dimensions. Strings starting with =, +, -, or @ after whitespace are rejected; formulas are not supported. A timeout can leave the write outcome unknown: inspect the workbook before retrying.',
        parameters: {
          ...EXCEL_TARGET,
          values: { type: 'array', required: true, items: { type: 'array', items: {
            oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }],
          } } },
        },
        output: OUTPUT,
        async execute(args, exec) {
          const target = excelTarget(args, config)
          if (args.values.length !== target.rows || args.values.some(row => row.length !== target.columns)) {
            invalid('values must be a rectangular matrix matching the target range dimensions')
          }
          for (const row of args.values) {
            for (const value of row) {
              if (typeof value !== 'string') continue
              text(value, 'cell value', config.maxTextChars, true)
              if (/^[=+\-@]/.test(value.trimStart())) invalid('formula-like cell strings are not accepted')
            }
          }
          return mutate('excel_write', { documentId: args.documentId, sheet: args.sheet, range: args.range, values: args.values }, exec, {
            en: `Allow replacing ${target.rows * target.columns} Excel cells in worksheet ${JSON.stringify(args.sheet)}, range ${args.range}, without saving?`,
            zh: `是否允许替换 Excel 工作表 ${JSON.stringify(args.sheet)} 中 ${args.range} 的 ${target.rows * target.columns} 个单元格（不保存工作簿）？`,
          })
        },
        presentCall: args => ({ card: 'generic', title: 'Write Excel range', rawInput: args }),
      }))
    }
  }

  if (capabilities.word) {
    ctx.tools.register(defineTool({
      name: 'windows_word_outline',
      description: 'Read a bounded heading outline from an already-open Word document. List open documents first to obtain a document id.',
      parameters: { documentId: DOCUMENT },
      output: OUTPUT,
      execute: (args, exec) => {
        text(args.documentId, 'documentId', config.maxTextChars)
        return dispatch('word_outline', { documentId: args.documentId }, exec)
      },
      presentCall: args => ({ card: 'generic', title: 'Read Word outline', kind: 'read', rawInput: args }),
    }))
  }

  if (!config.enableMutations) return

  if (capabilities.outlook) {
    ctx.tools.register(defineTool({
      name: 'windows_outlook_draft',
      description: 'After user approval, save a plain-text draft in an already-running classic Outlook instance. Does not send mail, add attachments, or launch Outlook. Inspect Drafts before retrying an uncertain outcome.',
      parameters: {
        subject: { type: 'string', required: true },
        body: { type: 'string', required: true },
        to: { type: 'string', description: 'Optional draft recipient text; no message is sent.' },
      },
      output: OUTPUT,
      async execute(args, exec) {
        text(args.subject, 'subject', config.maxTextChars, true)
        text(args.body, 'body', config.maxTextChars, true)
        if (args.to !== undefined) text(args.to, 'to', config.maxTextChars)
        return mutate('outlook_draft', {
          subject: args.subject, body: args.body, ...args.to === undefined ? {} : { to: args.to },
        }, exec, {
          en: 'Allow saving this plain-text Outlook draft without sending it?',
          zh: '是否允许保存此 Outlook 纯文本草稿（不发送邮件）？',
        })
      },
      presentCall: args => ({ card: 'generic', title: 'Create Outlook draft', rawInput: args }),
    }))
  }

  ctx.tools.register(defineTool({
    name: 'windows_clipboard_write',
    description: 'After user approval, replace the Windows clipboard with an HTML fragment plus plain text, or local file paths. Does not paste, press keys, send a message, or move the files.',
    parameters: {
      format: { type: 'string', required: true, enum: ['html', 'files'] },
      html: { type: 'string', description: 'HTML fragment, required for html format. Supply the fragment only, without a CF_HTML header.' },
      text: { type: 'string', description: 'Plain-text equivalent, required for html format.' },
      paths: { type: 'array', items: { type: 'string' }, description: 'Absolute local file paths, required for files format. UNC, device paths, and alternate data streams are not accepted.' },
    },
    output: OUTPUT,
    async execute(args, exec) {
      let request: Record<string, JsonValue>
      if (args.format === 'html') {
        if (args.html === undefined || args.text === undefined || args.paths !== undefined) {
          invalid('html format requires html and text, with no paths')
        }
        text(args.html, 'html', config.maxTextChars)
        text(args.text, 'text', config.maxTextChars, true)
        request = { format: 'html', html: buildHtmlClipboard(args.html), text: args.text }
      } else {
        if (args.paths === undefined || args.html !== undefined || args.text !== undefined) {
          invalid('files format requires paths, with no html or text')
        }
        filePaths(args.paths, config)
        request = { format: 'files', paths: args.paths }
      }
      return mutate('clipboard_write', request, exec, {
        en: 'Allow replacing the Windows clipboard? This does not paste or send its contents.',
        zh: '是否允许替换 Windows 剪贴板内容？此操作不会粘贴或发送内容。',
      })
    },
    presentCall: args => ({ card: 'generic', title: 'Write Windows clipboard', rawInput: args }),
  }))
}
