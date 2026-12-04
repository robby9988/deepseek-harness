/** Caller-owned FIFO concurrency limiter for independent GitLab reads. */

type LimitFunction = <Result>(task: () => PromiseLike<Result> | Result) => Promise<Result>

interface QueueNode {
  run: () => void
  next?: QueueNode
}

/**
 * Create a FIFO concurrency limiter with constant-time queue operations.
 * @param concurrency - maximum active tasks; a positive integer or Infinity.
 * @returns A task scheduler whose rejected tasks still release their slot.
 * @throws When concurrency is not a positive integer or Infinity.
 */
export default function pLimit(concurrency: number): LimitFunction {
  if (!((Number.isInteger(concurrency) || concurrency === Number.POSITIVE_INFINITY) && concurrency > 0)) {
    throw new TypeError('Expected `concurrency` to be a number from 1 and up')
  }

  let activeCount = 0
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
  }

  const dequeue = (): (() => void) | undefined => {
    if (!head) return undefined
    const run = head.run
    head = head.next
    if (!head) tail = undefined
    return run
  }

  const next = () => {
    activeCount -= 1
    const task = dequeue()
    if (task) task()
  }

  return <ReturnType>(fn: () => PromiseLike<ReturnType> | ReturnType): Promise<ReturnType> => {
    return new Promise<ReturnType>((resolve, reject) => {
      const run = () => {
        activeCount += 1
        void Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(next)
      }

      if (activeCount < concurrency) {
        run()
      } else {
        enqueue(run)
      }
    })
  }
}
