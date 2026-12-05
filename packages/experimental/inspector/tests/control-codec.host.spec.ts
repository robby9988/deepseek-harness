/** Exact decoder unit tests for Inspector lifecycle control messages. */

import { describe, expect, it } from 'vitest'
import {
  parseInspectorClientBootstrap,
  parseInspectorHostControl,
  parseInspectorWorkerConfig,
  parseInspectorWorkerControl,
} from '../src/shared/bridge/control-codec.ts'

const VALID_WORKER_CONFIG = {
  host: '127.0.0.1',
  startPort: 0,
  targetId: 'target-1',
  clientToken: 'token-1',
  clientOrigins: ['http://127.0.0.1:3080'],
  maxSourceFrameBytes: 65_536,
  maxSourceRecordsPerFrame: 128,
  maxRetainedRequests: 512,
  maxJournalBytes: 1_048_576,
  clientRuntimeTimeoutMs: 5_000,
  maxCordisNodes: 10_000,
  maxDisconnectedCordisTrees: 0,
  maxClientSourceBytes: 1_048_576,
}

const VALID_CLIENT_BOOTSTRAP = {
  endpoint: 'ws://127.0.0.1:9229/inspector',
  protocol: 'dsh-inspector.v1',
  maxQueuedRecords: 100,
  maxQueuedBytes: 65_536,
  maxRecordsPerFrame: 32,
  maxFrameBytes: 32_768,
  reconnectBaseMs: 250,
  reconnectMaxMs: 5_000,
  queryTimeoutMs: 10_000,
  maxRuntimeObjectsPerSession: 256,
  maxRuntimePropertiesPerResult: 64,
  maxCordisNodes: 10_000,
  maxClientSourceBytes: 1_048_576,
}

describe('parseInspectorWorkerConfig', () => {
  it('accepts a valid Worker configuration including zero-allowed bounds', () => {
    expect(parseInspectorWorkerConfig(VALID_WORKER_CONFIG)).toEqual(VALID_WORKER_CONFIG)
  })

  it('rejects invalid host, identity fields, origins, and port bounds', () => {
    expect(() => parseInspectorWorkerConfig({ ...VALID_WORKER_CONFIG, host: '0.0.0.0' }))
      .toThrow('Worker host must be 127.0.0.1')
    expect(() => parseInspectorWorkerConfig({ ...VALID_WORKER_CONFIG, targetId: '' }))
      .toThrow('Worker targetId must be a non-empty string')
    expect(() => parseInspectorWorkerConfig({ ...VALID_WORKER_CONFIG, clientToken: '' }))
      .toThrow('Worker clientToken must be a non-empty string')
    expect(() => parseInspectorWorkerConfig({ ...VALID_WORKER_CONFIG, clientOrigins: [123] }))
      .toThrow('Worker clientOrigins must be strings')
    expect(() => parseInspectorWorkerConfig({ ...VALID_WORKER_CONFIG, startPort: 65_536 }))
      .toThrow('Worker startPort must not exceed 65535')
    expect(() => parseInspectorWorkerConfig({ ...VALID_WORKER_CONFIG, startPort: -1 }))
      .toThrow('startPort must be a non-negative safe integer')
    expect(() => parseInspectorWorkerConfig({ ...VALID_WORKER_CONFIG, maxSourceFrameBytes: 0 }))
      .toThrow('maxSourceFrameBytes must be a positive safe integer')
  })
})

describe('parseInspectorHostControl', () => {
  it('accepts shutdown and rejects unknown host commands', () => {
    expect(parseInspectorHostControl({ type: 'shutdown' })).toEqual({ type: 'shutdown' })
    expect(() => parseInspectorHostControl({ type: 'restart' })).toThrow('unknown Host control message')
  })
})

describe('parseInspectorWorkerControl', () => {
  it('accepts ready, failure, and stopped worker lifecycle events', () => {
    expect(parseInspectorWorkerControl({ type: 'ready', host: '127.0.0.1', port: 9229, targetId: 't-1' }))
      .toEqual({ type: 'ready', host: '127.0.0.1', port: 9229, targetId: 't-1' })
    expect(parseInspectorWorkerControl({ type: 'failure', message: 'bind failed' }))
      .toEqual({ type: 'failure', message: 'bind failed' })
    expect(parseInspectorWorkerControl({ type: 'stopped' })).toEqual({ type: 'stopped' })
  })

  it('rejects malformed or unknown worker control messages', () => {
    expect(() => parseInspectorWorkerControl(null)).toThrow('Worker control message must have a type')
    expect(() => parseInspectorWorkerControl({ type: 'ready', host: 123, port: 0, targetId: 't-1' }))
      .toThrow('invalid Worker ready identity')
    expect(() => parseInspectorWorkerControl({ type: 'failure', message: 42 }))
      .toThrow('invalid Worker failure')
    expect(() => parseInspectorWorkerControl({ type: 'unknown' }))
      .toThrow('unknown Worker control message')
  })
})

describe('parseInspectorClientBootstrap', () => {
  it('accepts a valid loopback ws bootstrap payload', () => {
    expect(parseInspectorClientBootstrap(VALID_CLIENT_BOOTSTRAP)).toEqual(VALID_CLIENT_BOOTSTRAP)
  })

  it('rejects invalid endpoints, protocol lengths, and reconnect bounds', () => {
    expect(() => parseInspectorClientBootstrap({ ...VALID_CLIENT_BOOTSTRAP, endpoint: 123 }))
      .toThrow('Client bootstrap endpoint and protocol must be strings')
    expect(() => parseInspectorClientBootstrap({ ...VALID_CLIENT_BOOTSTRAP, endpoint: 'not-a-url' }))
      .toThrow('Client bootstrap endpoint must be an absolute URL')
    expect(() => parseInspectorClientBootstrap({ ...VALID_CLIENT_BOOTSTRAP, endpoint: 'wss://127.0.0.1:9229' }))
      .toThrow('Client bootstrap endpoint must use ws on 127.0.0.1')
    expect(() => parseInspectorClientBootstrap({ ...VALID_CLIENT_BOOTSTRAP, endpoint: 'ws://localhost:9229' }))
      .toThrow('Client bootstrap endpoint must use ws on 127.0.0.1')
    expect(() => parseInspectorClientBootstrap({ ...VALID_CLIENT_BOOTSTRAP, protocol: '' }))
      .toThrow('Client bootstrap protocol must contain 1 to 256 characters')
    expect(() => parseInspectorClientBootstrap({ ...VALID_CLIENT_BOOTSTRAP, protocol: 'p'.repeat(257) }))
      .toThrow('Client bootstrap protocol must contain 1 to 256 characters')
    expect(() => parseInspectorClientBootstrap({ ...VALID_CLIENT_BOOTSTRAP, reconnectBaseMs: 5_000, reconnectMaxMs: 1_000 }))
      .toThrow('reconnectMaxMs must be at least reconnectBaseMs')
  })
})
