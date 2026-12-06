/** Tool-owned scheduling declarations keep validation and model schemas separate. */
import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { defineTool, projectToolSchema, ToolArgsError } from '../src/index.ts'
import type { ToolExecutionToken, ToolRunContext } from '../src/index.ts'

function execution(): ToolRunContext {
  const callId = brandString<ToolCallId>('prepared-read')
  return {
    name: 'lookup', callId, rootCallId: callId,
    token: Symbol('test execution') as ToolExecutionToken,
    arguments: { key: 'a' }, signal: new AbortController().signal,
    deferContext() {}, concludeTurn() {},
  }
}

describe('tool scheduling metadata', () => {
  it('keeps resource declarations and prepared acquisitions out of the model schema', async () => {
    const scope = {}
    const prepared = vi.fn((key: string) => Promise.resolve({
      scope, key, run: () => Promise.resolve(key),
    }))
    const tool = defineTool({
      name: 'lookup', description: 'Read one named value.',
      parameters: { key: { type: 'string', required: true } },
      accessMode: 'read',
      lockKeys(args) {
        expectTypeOf(args.key).toEqualTypeOf<string>()
        return [`records:${args.key}`]
      },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) { return args.key },
      prepareRead(args, exec) {
        expectTypeOf(exec.signal).toEqualTypeOf<AbortSignal>()
        return prepared(args.key)
      },
    })

    expect(Object.keys(projectToolSchema(tool, false)).sort()).toEqual(['description', 'name', 'parameters'])
    expect(tool.accessMode).toBe('read')
    expect(tool.lockKeys?.({ key: 'a' })).toEqual(['records:a'])
    const read = await tool.prepareRead?.({ key: 'a' }, execution())
    expect(read?.scope).toBe(scope)
    expect(read?.key).toBe('a')
    expect(await read?.run(new AbortController().signal)).toBe('a')
    expect(prepared).toHaveBeenCalledExactlyOnceWith('a')
  })

  it('validates each prepared caller before its callback and rejects invalid lock inputs', async () => {
    const scope = {}
    const prepare = vi.fn(() => Promise.resolve({ scope, key: 'same', run: () => Promise.resolve(null) }))
    const keys = vi.fn(() => ['records:a'])
    const tool = defineTool({
      name: 'lookup', description: 'Read one named value.',
      parameters: { key: { type: 'string', required: true } },
      accessMode: 'read', lockKeys: keys, prepareRead: prepare,
      output: { schema: { type: 'null' }, render: () => [] },
      async execute() { return null },
    })

    await expect(tool.prepareRead?.({}, execution())).rejects.toMatchObject({
      name: 'ToolArgsError', code: 'INVALID_ARGS',
    })
    expect(() => tool.lockKeys?.({ key: 3 })).toThrow(ToolArgsError)
    expect(prepare).not.toHaveBeenCalled()
    expect(keys).not.toHaveBeenCalled()
    await tool.prepareRead?.({ key: 'a' }, execution())
    await tool.prepareRead?.({ key: 'a' }, execution())
    expect(prepare).toHaveBeenCalledTimes(2)
  })

  it('preserves preparation failures and leaves declarations absent unless requested', async () => {
    const failure = new Error('preparation failed')
    const ordinary = defineTool({
      name: 'ordinary', description: 'Return a fixed value.', parameters: {},
      output: { schema: { type: 'null' }, render: () => [] },
      async execute() { return null },
    })
    expect(ordinary).not.toHaveProperty('accessMode')
    expect(ordinary).not.toHaveProperty('lockKeys')
    expect(ordinary).not.toHaveProperty('prepareRead')
    const failing = defineTool({
      name: 'failing', description: 'Reject preparation.', parameters: {},
      output: { schema: { type: 'null' }, render: () => [] },
      accessMode: 'read',
      async execute() { return null },
      async prepareRead() { throw failure },
    })
    await expect(failing.prepareRead?.({}, execution())).rejects.toBe(failure)
  })
})
