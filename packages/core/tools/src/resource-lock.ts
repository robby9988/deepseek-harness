/** Atomic read/write leases for one owning tool scheduler. @module */

/** All resources one tool body needs for its whole execution. */
export interface ResourceLockRequest {
  /** Reads may overlap other reads; writes exclude overlapping reads and writes. */
  readonly mode: 'read' | 'write'
  /** Exact canonical resource names; `*` and an empty list cover every resource. */
  readonly keys: readonly string[]
}

/** One request waiting for an atomic grant. */
interface WaitingRequest {
  readonly request: ResourceLockRequest
  readonly signal: AbortSignal
  readonly resolve: (release: () => void) => void
  readonly abort: () => void
}

/**
 * Instance-owned resource leases. Conflicting requests retain arrival order;
 * unrelated requests may pass a blocked waiter. Multi-resource acquisition is
 * atomic, so callers never hold a partial set while waiting for the rest.
 * Cancellation removes waiting requests; a granted lease stays held until its
 * owner releases it after the tool body reaches quiescence.
 */
export class ResourceLockManager {
  private readonly active = new Set<ResourceLockRequest>()
  private readonly waiting: WaitingRequest[] = []

  /**
   * Acquire every requested resource or wait without holding any of them.
   * @param input - access mode and canonical resource names, copied on entry.
   * @param signal - caller cancellation while waiting; active work owns its cancellation.
   * @returns an idempotent release function after the whole request is granted.
   * @throws the signal's reason when cancelled before a grant.
   */
  acquire(input: ResourceLockRequest, signal: AbortSignal): Promise<() => void> {
    const request: ResourceLockRequest = {
      mode: input.mode,
      keys: input.keys.length === 0 ? ['*'] : [...new Set(input.keys)],
    }
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- preserve the pipeline's cancellation identity
    if (signal.aborted) return Promise.reject(signal.reason)
    return new Promise((resolve, reject) => {
      const waiter: WaitingRequest = {
        request, signal, resolve,
        abort: () => {
          this.waiting.splice(this.waiting.indexOf(waiter), 1)
          signal.removeEventListener('abort', waiter.abort)
          // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- preserve the caller's original cancellation reason
          reject(signal.reason)
          this.drain()
        },
      }
      this.waiting.push(waiter)
      signal.addEventListener('abort', waiter.abort, { once: true })
      this.drain()
    })
  }

  /** Grant every request whose active and earlier waiting predecessors permit it. */
  private drain(): void {
    const blocked: ResourceLockRequest[] = []
    for (let index = 0; index < this.waiting.length;) {
      // oxlint-disable-next-line typescript/no-non-null-assertion -- bounded by the loop condition
      const waiter = this.waiting[index]!
      const { request } = waiter
      if ([...this.active, ...blocked].some(other => conflicts(request, other))) {
        blocked.push(request)
        index++
        continue
      }
      this.waiting.splice(index, 1)
      waiter.signal.removeEventListener('abort', waiter.abort)
      this.active.add(request)
      waiter.resolve(() => {
        if (!this.active.delete(request)) return
        this.drain()
      })
    }
  }
}

/** Whether at least one writer touches a resource the other request covers. */
function conflicts(left: ResourceLockRequest, right: ResourceLockRequest): boolean {
  if (left.mode === 'read' && right.mode === 'read') return false
  if (left.keys.includes('*') || right.keys.includes('*')) return true
  return left.keys.some(key => right.keys.includes(key))
}
