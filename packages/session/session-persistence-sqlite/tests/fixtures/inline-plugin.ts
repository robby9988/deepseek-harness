/** Direct storage composition for same-thread SQL, filesystem and lease fault injection. @module */
import { Context, type Fiber } from '@deepseek-ai/cordis'
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SqliteSessionPersistence } from '../../src/persistence.ts'
import type { Config } from '../../src/index.ts'

export const name = 'sqlite-inline-fixture'

/** Mount the worker-owned implementation directly so source-local faults reach its dependencies. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  let service!: Fiber
  ctx.effect(function* () {
    const resources = ctx.plugin({ name: 'sqlite-inline-resources', apply() {} })
    yield resources.dispose
    service = ctx.plugin({ name: 'sqlite-inline-service', apply(serviceCtx: Context) {
      const legacy = new JsonlSessionPersistence(serviceCtx.isolate('sessionPersistence'), config)
      new SqliteSessionPersistence(serviceCtx, resources.ctx, config, legacy)
    } })
    yield service.dispose
  })
  await service.await()
}
