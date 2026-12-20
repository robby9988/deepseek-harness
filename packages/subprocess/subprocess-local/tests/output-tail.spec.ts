/** Tail ownership and whole-stream byte coordinates independent of input chunking. */
import { describe, expect, it } from 'vitest'
import { OutputTail } from '../src/output-tail.ts'

describe('OutputTail', () => {
  it.each([false, true])('starts empty and keeps the exact cap without reporting loss (copy=%s)', (copy) => {
    const tail = new OutputTail(4, copy)
    expect(tail.readFrom(0)).toEqual({ text: '', nextOffset: 0, lossy: false })
    expect(tail.byteLength).toBe(0)
    expect(tail.totalBytes).toBe(0)
    expect(tail.truncated).toBe(false)
    tail.push(Buffer.from('abcd'))
    expect(tail.snapshot()).toEqual({ bytes: Buffer.from('abcd'), totalBytes: 4 })
    expect(tail.truncated).toBe(false)
    tail.push(Buffer.from('efgh'))
    expect(tail.readFrom(0)).toEqual({ text: 'efgh', nextOffset: 8, lossy: true })
    expect(tail.readFrom(4)).toEqual({ text: 'efgh', nextOffset: 8, lossy: false })
    tail.push(Buffer.from('ijklm'))
    expect(tail.readFrom(8)).toEqual({ text: 'jklm', nextOffset: 13, lossy: true })
    expect(tail.byteLength).toBe(4)
    expect(tail.totalBytes).toBe(13)
    expect(tail.truncated).toBe(true)
  })

  it.each([false, true])('keeps the same byte suffix under uneven and UTF-8-splitting chunks (copy=%s)', (copy) => {
    const source = Buffer.from('A中🚀Z\n')
    const cap = 7
    const partitions = [[source.length], Array.from({ length: source.length }, () => 1), [2, 3, 1, 4], [0, 2, 0, 8]]
    for (const lengths of partitions) {
      const tail = new OutputTail(cap, copy)
      let consumed = 0
      for (const length of lengths) {
        tail.push(source.subarray(consumed, consumed + length))
        consumed += length
      }
      expect(consumed).toBe(source.length)
      const suffix = source.subarray(source.length - cap)
      expect(tail.snapshot()).toEqual({ bytes: suffix, totalBytes: source.length })
      expect(tail.byteLength).toBe(cap)
      expect(tail.truncated).toBe(true)
      for (const offset of [0, source.length - cap, 4, source.length, source.length + 5]) {
        const lossy = offset < source.length - cap
        expect(tail.readFrom(offset)).toEqual({
          text: (lossy ? suffix : source.subarray(offset)).toString('utf8'),
          nextOffset: source.length,
          lossy,
        })
      }
    }
  })

  it('copies small views of a large allocation and keeps partial-head bytes independent', () => {
    const allocation = Buffer.alloc(1024 * 1024)
    allocation.write('abcdef', 100)
    const first = allocation.subarray(100, 106)
    const second = Buffer.allocUnsafeSlow(4)
    second.write('ghij')
    const tail = new OutputTail(8, true)
    tail.push(first)
    expect(tail.buffers()[0]?.buffer).not.toBe(allocation.buffer)
    tail.push(second)
    first.fill(0)
    second.fill(0)
    expect(tail.readFrom(0)).toEqual({ text: 'cdefghij', nextOffset: 10, lossy: true })
    expect(tail.buffers().reduce((sum, chunk) => sum + chunk.length, 0)).toBe(8)
  })

  it('keeps the legacy borrowed-buffer behavior while snapshots own independent bytes', () => {
    const input = Buffer.from('abcd')
    const tail = new OutputTail(3, false)
    tail.push(input)
    expect(tail.buffers()[0]?.buffer).toBe(input.buffer)
    input.write('X', 2)
    expect(tail.readFrom(1)).toEqual({ text: 'bXd', nextOffset: 4, lossy: false })
    const snapshot = tail.snapshot()
    snapshot.bytes.fill(0)
    expect(tail.readFrom(1).text).toBe('bXd')
    tail.push(Buffer.from('ef'))
    expect(snapshot.totalBytes).toBe(4)
    expect(snapshot.bytes).toEqual(Buffer.alloc(3))
    expect(tail.readFrom(4)).toEqual({ text: 'ef', nextOffset: 6, lossy: false })
    expect(tail.readFrom(4)).toEqual({ text: 'ef', nextOffset: 6, lossy: false })
  })

  it('takes an exact-cap owned buffer without a second full-buffer copy', () => {
    const first = Buffer.allocUnsafeSlow(4)
    first.write('abcd')
    const tail = new OutputTail(4, true)
    tail.pushOwned(first)
    expect(tail.buffers()[0]).toBe(first)
    expect(tail.readFrom(0)).toEqual({ text: 'abcd', nextOffset: 4, lossy: false })
    const next = Buffer.allocUnsafeSlow(4)
    next.write('efgh')
    tail.pushOwned(next)
    expect(tail.buffers()[0]).toBe(next)
    expect(tail.readFrom(0)).toEqual({ text: 'efgh', nextOffset: 8, lossy: true })
    expect(tail.readFrom(4)).toEqual({ text: 'efgh', nextOffset: 8, lossy: false })
  })

  it('transfers small owned chunks but copies a partially discarded head', () => {
    const first = Buffer.allocUnsafeSlow(6)
    first.write('abcdef')
    const next = Buffer.allocUnsafeSlow(4)
    next.write('ghij')
    const tail = new OutputTail(8, true)
    tail.pushOwned(first)
    expect(tail.buffers()[0]).toBe(first)
    tail.pushOwned(next)
    expect(tail.buffers()[0]?.buffer).not.toBe(first.buffer)
    expect(tail.buffers()[0]?.toString()).toBe('cdef')
    expect(tail.buffers()[1]).toBe(next)
    expect(tail.readFrom(0)).toEqual({ text: 'cdefghij', nextOffset: 10, lossy: true })
    expect(tail.readFrom(6)).toEqual({ text: 'ghij', nextOffset: 10, lossy: false })
  })

  it('copies only the retained fragment of an oversized owned allocation', () => {
    const allocation = Buffer.alloc(1024 * 1024, 0x61)
    allocation.write('中XYZ', allocation.length - 6)
    const tail = new OutputTail(5, true)
    tail.pushOwned(allocation)
    expect(tail.buffers()[0]?.buffer).not.toBe(allocation.buffer)
    expect(tail.buffers()[0]?.length).toBe(5)
    expect(tail.snapshot()).toEqual({ bytes: allocation.subarray(-5), totalBytes: allocation.length })
    expect(tail.readFrom(0)).toEqual({
      text: allocation.subarray(-5).toString('utf8'), nextOffset: allocation.length, lossy: true,
    })
  })

  it.each([false, true])('retains no bytes at a zero cap but advances whole-stream cursors (copy=%s)', (copy) => {
    // SubprocessCollect permits zero: this is a byte-retention limit, not a positive allocation size.
    const tail = new OutputTail(0, copy)
    tail.push(Buffer.alloc(0))
    expect(tail.truncated).toBe(false)
    tail.push(Buffer.from('abc'))
    tail.push(Buffer.alloc(0))
    expect(tail.byteLength).toBe(0)
    expect(tail.totalBytes).toBe(3)
    expect(tail.truncated).toBe(true)
    expect(tail.snapshot()).toEqual({ bytes: Buffer.alloc(0), totalBytes: 3 })
    expect(tail.readFrom(0)).toEqual({ text: '', nextOffset: 3, lossy: true })
    expect(tail.readFrom(3)).toEqual({ text: '', nextOffset: 3, lossy: false })
  })
})
