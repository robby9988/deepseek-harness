/** Cancellable ordinary-event HTTP exports, including retry waits and response reads. */
import { gzipSync } from 'node:zlib'
import { postBuffer } from '@deepseek-ai/dsh-util-lite-deps'
import { createOtlpNetworkExportDelegate, OTLPExporterBase } from '@opentelemetry/otlp-exporter-base'
import { JsonLogsSerializer } from '@opentelemetry/otlp-transformer'
import type { LogRecordExporter } from '@opentelemetry/sdk-logs'
import { createLogExporterMetrics, type LogExporterOptions, logTransportOptions } from './transport.ts'

/**
 * Create a channel-owned exporter whose cancellation releases requests and retry timers.
 * @param options - explicit collector and SDK HTTP settings.
 * @param signal - channel cancellation, shared by current and future batch exports.
 * @returns the SDK exporter; shutdown also destroys its owned HTTP agent.
 */
export function createEventLogExporter(options: LogExporterOptions, signal: AbortSignal): LogRecordExporter {
  const config = logTransportOptions(options)
  let agent: ReturnType<typeof config.agentFactory> | undefined
  const exporter = new OTLPExporterBase(createOtlpNetworkExportDelegate(config, JsonLogsSerializer, createLogExporterMetrics(config.url), {
    async send(data, timeoutMillis) {
      signal.throwIfAborted()
      agent ??= config.agentFactory(new URL(config.url).protocol)
      const selectedAgent = await agent
      const headers = await config.headers()
      signal.throwIfAborted()
      const compressed = config.compression === 'gzip'
      const response = await postBuffer(config.url, {
        body: compressed ? gzipSync(data) : Buffer.from(data),
        headers: {
          ...headers,
          ...(compressed ? { 'content-encoding': 'gzip' } : {}),
          ...(config.userAgent === undefined ? {} : { 'user-agent': config.userAgent }),
        },
        agent: selectedAgent,
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMillis)]),
        maxResponseBytes: 4 * 1024 * 1024,
        retry: { limit: 5, statusCodes: [429, 502, 503, 504], backoffLimitMs: 5000 },
      })
      if (response.statusCode >= 300) throw new Error(`OTLP collector returned HTTP ${response.statusCode}`)
      return { status: 'success', data: response.body }
    },
    shutdown() { /* The exporter awaits agent cleanup below. */ },
  }))
  let shutdown: Promise<void> | undefined
  return {
    export: (records, callback) => { exporter.export(records, callback) },
    forceFlush: () => exporter.forceFlush(),
    shutdown() {
      shutdown ??= (async () => {
        try { await exporter.shutdown() }
        finally { (await agent)?.destroy() }
      })()
      return shutdown
    },
  }
}
