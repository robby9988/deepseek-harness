/** Real child that waits for a parent handshake and emits twenty MiB with pipe backpressure. @module */

import { once } from 'node:events'
import { outputChunk, PRODUCER_CHUNK_BYTES, STDOUT_BYTES } from './workload.ts'

process.stderr.write('READY\n')
process.stdin.setEncoding('utf8')
let input = ''
for await (const part of process.stdin) {
  if (typeof part !== 'string') throw new Error('Output fixture received non-text input')
  input += part
  if (input.length > 3) throw new Error('Output fixture received an oversized start request')
}
if (input !== 'GO\n') throw new Error('Output fixture did not receive its start request')
for (let index = 0; index < STDOUT_BYTES / PRODUCER_CHUNK_BYTES; index++) {
  if (!process.stdout.write(outputChunk(index))) await once(process.stdout, 'drain')
}
