/** Owned child that emits exactly ten MiB while respecting stdout backpressure. @module */
import { once } from 'node:events'
import { STDOUT_BYTES, STDOUT_CHUNK_BYTES } from './workload.ts'

const chunk = Buffer.alloc(STDOUT_CHUNK_BYTES, 'x')
for (let bytes = 0; bytes < STDOUT_BYTES; bytes += chunk.length) {
  if (!process.stdout.write(chunk)) await once(process.stdout, 'drain')
}
