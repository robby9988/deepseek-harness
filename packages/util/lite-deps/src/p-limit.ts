export interface LimitFunction {
  readonly activeCount: number
  readonly pendingCount: number
  concurrency: number
  clearQueue: () => void
  <Arguments extends unknown[], ReturnType>(
    fn: (...args: Arguments) => PromiseLike<ReturnType> | ReturnType,
    ...args: Arguments
  ): Promise<ReturnType>
}

interface QueueNode {
  run: () => void
  next?: QueueNode
}

/**
 * Zero-dependency O(1)-queue concurrency limiter compatible with `p-limit`.
 */
export default function pLimit(concurrency: number): LimitFunction {
  const validateConcurrency = (value: number) => {
    if (!((Number.isInteger(value) || value === Number.POSITIVE_INFINITY) && value > 0)) {
      throw new TypeError('Expected `concurrency` to be a number from 1 and up')
    }
  }
  validateConcurrency(concurrency)

  let limit = concurrency
  let activeCount = 0
  let pendingCount = 0
  let head: QueueNode | undefined
  let tail: QueueNode | undefined

  const enqueue = (run: () => void) => {
    const node: QueueNode = { run }
    if (tail) {
      tail.next = node
      tail = node
    } else {
      head = node
      tail = node
    }
    pendingCount += 1
  }

  const dequeue = (): (() => void) | undefined => {
    if (!head) return undefined
    const run = head.run
    head = head.next
    if (!head) tail = undefined
    pendingCount -= 1
    return run
  }

  const next = () => {
    activeCount -= 1
    if (activeCount < limit) {
      const task = dequeue()
      if (task) task()
    }
  }

  const resumeNext = () => {
    while (activeCount < limit && pendingCount > 0) {
      const task = dequeue()
      if (task) task()
    }
  }

  const generator = (<Arguments extends unknown[], ReturnType>(
    fn: (...args: Arguments) => PromiseLike<ReturnType> | ReturnType,
    ...args: Arguments
  ): Promise<ReturnType> => {
    return new Promise<ReturnType>((resolve, reject) => {
      const run = () => {
        activeCount += 1
        Promise.resolve()
          .then(() => fn(...args))
          .then(resolve, reject)
          .finally(next)
      }

      if (activeCount < limit) {
        run()
      } else {
        enqueue(run)
      }
    })
  }) as LimitFunction

  Object.defineProperties(generator, {
    activeCount: {
      get: () => activeCount,
    },
    pendingCount: {
      get: () => pendingCount,
    },
    concurrency: {
      get: () => limit,
      set(value: number) {
        validateConcurrency(value)
        limit = value
        queueMicrotask(resumeNext)
      },
    },
    clearQueue: {
      value: () => {
        head = undefined
        tail = undefined
        pendingCount = 0
      },
    },
  })

  return generator
}
