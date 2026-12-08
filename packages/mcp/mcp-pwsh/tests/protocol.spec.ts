/** Wire validation rejects caller authority, lossy JSON, and complete-frame budget overruns. */

import { describe, expect, it } from 'vitest'
import { HarnessError } from '@deepseek-ai/dsh-error'
import {
  boundGatewayResponse, gatewayFailure, gatewayRequestId, McpPwshProtocolError, parseGatewayArguments, parseGatewayRequest,
  type GatewayResponse,
} from '../src/protocol.ts'

const ID = gatewayRequestId({ id: 'request_1-OK' })
const bytes = (value: object): number => Buffer.byteLength(JSON.stringify(value), 'utf8') + 1

describe('MCP PowerShell requests', () => {
  it.each([
    { id: ID, method: 'servers', params: {} },
    { id: ID, method: 'resource_servers', params: {} },
    { id: ID, method: 'search', params: { server: 'srv' } },
    { id: ID, method: 'search', params: { server: 'srv', query: '', cursor: '2.opaque' } },
    { id: ID, method: 'schema', params: { server: '中文😀', name: 'raw/path literal' } },
    { id: ID, method: 'invoke', params: { server: 'srv', name: 'tool', argumentsJson: '{"date":"2026-12-06T00:00:00Z"}' } },
    { id: ID, method: 'resource_list', params: { server: 'srv', cursor: 'opaque cursor' } },
    { id: ID, method: 'resource_templates', params: { server: 'srv' } },
    { id: ID, method: 'resource_read', params: { server: 'srv', uri: 'custom://文档/😀' } },
  ])('accepts exactly one bounded %s request and detaches its parameters', (request) => {
    const parsed = parseGatewayRequest(request, bytes(request))
    expect(parsed).toEqual(request)
    expect(parsed).not.toBe(request)
    expect(parsed.params).not.toBe(request.params)
    expect(() => parseGatewayRequest(request, bytes(request) - 1)).toThrow(expect.objectContaining({ code: 'MCP_PWSH_INVALID_ARGS' }))
  })

  it.each([
    null, undefined, [], 1, 'text', {}, { id: 1 }, { id: '' }, { id: 'a'.repeat(65) }, { id: 'a\n' },
    { id: '中' }, { id: 'a b' }, { id: 'x\0' }, Object.create({ id: 'inherited' }) as object,
  ])('rejects an uncorrelatable request %j', (input) => {
    expect(() => gatewayRequestId(input)).toThrow(expect.objectContaining({
      name: 'McpPwshProtocolError', code: 'MCP_PWSH_PROTOCOL_ERROR',
    }))
  })

  it.each([
    { id: ID, method: 'servers', params: { agent: 'other' } },
    { id: ID, method: 'servers', params: {}, callId: 'other' },
    { id: ID, method: 'invoke', params: { server: 'srv', name: 'tool', argumentsJson: '{}', approved: true } },
    { id: ID, method: 'invoke', params: { server: 'srv', name: 'tool', arguments: {} } },
    { id: ID, method: 'search', params: [] },
    { id: ID, method: 'search', params: null },
    { id: ID, method: 'search' },
    { id: ID, method: 'search', params: { server: '' } },
    { id: ID, method: 'search', params: { server: 'srv', query: false } },
    { id: ID, method: 'search', params: { server: 'srv', cursor: '' } },
    { id: ID, method: 'schema', params: { server: 'srv', name: 'x\0' } },
    { id: ID, method: 'schema', params: { server: 'srv', name: 'x', path: 'C:\\secret' } },
    { id: ID, method: 'invoke', params: { server: 'srv', name: 1, argumentsJson: '{}' } },
    { id: ID, method: 'invoke', params: { server: 'srv', name: 'tool', argumentsJson: '' } },
    { id: ID, method: 'delete', params: {} },
    { id: ID, method: 'resource_read', params: { server: 'srv', uri: '' } },
    { id: ID, method: 'resource_list', params: { server: 'srv', cursor: [] } },
    { id: ID, method: 'servers', params: {}, extra: Infinity },
    { id: ID, method: 'servers', params: {}, extra: undefined },
    null,
  ])('rejects unsupported or lossy parameters without reflecting their values: %j', (request) => {
    expect(() => parseGatewayRequest(request, 4096)).toThrow(expect.objectContaining({ code: 'MCP_PWSH_INVALID_ARGS' }))
  })

  it('contains JSON materialization exceptions and preserves the cause only on the Host', () => {
    const cause = new Error('secret backing object')
    const input = { id: ID, get method(): string { throw cause } }
    expect(() => parseGatewayRequest(input, 4096)).toThrow(expect.objectContaining({
      code: 'MCP_PWSH_INVALID_ARGS', cause,
    }))
    try { parseGatewayRequest(input, 4096) } catch (error) {
      expect(error).toBeInstanceOf(HarnessError)
      expect((error as Error).message).not.toContain('secret')
    }
  })

  it('validates correlation even when called through the full parser', () => {
    expect(() => parseGatewayRequest({ id: '', method: 'servers', params: {} }, 4096))
      .toThrow(expect.objectContaining({ code: 'MCP_PWSH_PROTOCOL_ERROR' }))
  })

  it('parses JSON strings, finite numbers, null, and prototype-looking keys without PowerShell coercion', () => {
    const parsed = parseGatewayArguments('{"date":"2026-12-06T00:00:00Z","text":"中文😀","negative":-2,"nested":[null,true],"__proto__":{"role":"admin"}}')
    expect(parsed).toEqual(JSON.parse('{"date":"2026-12-06T00:00:00Z","text":"中文😀","negative":-2,"nested":[null,true],"__proto__":{"role":"admin"}}'))
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype)
    expect(Object.hasOwn(parsed, '__proto__')).toBe(true)
  })

  it.each(['', 'not json', '\uFEFF{}', 'null', '[]', 'true', '3', '"text"', '{"number":1e999}'])('rejects argument text %j', (text) => {
    expect(() => parseGatewayArguments(text)).toThrow(expect.objectContaining({ code: 'MCP_PWSH_INVALID_ARGS' }))
  })
})

describe('MCP PowerShell responses', () => {
  it('counts the full escaped Unicode response and LF at the exact limit', () => {
    const response: GatewayResponse = { id: ID, ok: true, value: JSON.stringify({ description: '中文😀"\\\n'.repeat(80) }) }
    expect(boundGatewayResponse(response, bytes(response))).toBe(response)
    const limited = boundGatewayResponse(response, bytes(response) - 1)
    expect(limited).toMatchObject({ id: ID, ok: false, error: { name: 'McpPwshProtocolError', code: 'MCP_PWSH_OUTPUT_LIMIT' } })
    expect(JSON.stringify(limited)).toContain('may have completed')
    expect(bytes(limited)).toBeLessThanOrEqual(bytes(response) - 1)
  })

  it('rejects an impossible error budget so the relay can close instead of sending an oversized frame', () => {
    expect(() => boundGatewayResponse({ id: ID, ok: true, value: '中'.repeat(1000) }, 1))
      .toThrow(expect.objectContaining({ code: 'MCP_PWSH_OUTPUT_LIMIT' }))
  })

  it('preserves structured Harness errors and strips untrusted stacks, causes, and arbitrary thrown values', () => {
    const error = new McpPwshProtocolError('bounded diagnostic', 'MCP_PWSH_BUSY', { cause: new Error('secret') })
    expect(gatewayFailure(ID, error, 1024)).toEqual({
      id: ID, ok: false, error: { name: 'McpPwshProtocolError', code: 'MCP_PWSH_BUSY', message: 'bounded diagnostic' },
    })
    for (const foreign of [new Error('secret'), 'secret', { message: 'secret', code: 'pretend' }]) {
      const response = gatewayFailure(ID, foreign, 1024)
      expect(response).toMatchObject({ ok: false, error: { code: 'MCP_PWSH_INTERNAL_ERROR' } })
      expect(JSON.stringify(response)).not.toContain('secret')
    }
  })
})
