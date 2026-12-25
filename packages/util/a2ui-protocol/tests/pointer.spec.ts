import { describe, expect, it } from 'vitest'
import {
  applyA2UIDataPatches,
  deleteJsonPointer,
  getJsonPointer,
  parseJsonPointer,
  resolveScopedPointer,
  setJsonPointer,
} from '../src/index.ts'

describe('parseJsonPointer', () => {
  it('addresses the whole document for the root pointers', () => {
    expect(parseJsonPointer('')).toEqual([])
    expect(parseJsonPointer('/')).toEqual([])
  })

  it('decodes absolute pointers and their escapes', () => {
    expect(parseJsonPointer('/a/b')).toEqual(['a', 'b'])
    expect(parseJsonPointer('/a~1b')).toEqual(['a/b'])
    expect(parseJsonPointer('/a~0b')).toEqual(['a~b'])
    expect(parseJsonPointer('/a/')).toEqual(['a', ''])
  })

  it('rejects unprefixed, malformed, and prototype-reaching pointers', () => {
    expect(parseJsonPointer('a/b')).toBeNull()
    expect(parseJsonPointer('/a~2b')).toBeNull()
    expect(parseJsonPointer('/a~')).toBeNull()
    expect(parseJsonPointer('/__proto__')).toBeNull()
    expect(parseJsonPointer('/a/constructor')).toBeNull()
    expect(parseJsonPointer('/a/prototype/b')).toBeNull()
  })
})

describe('resolveScopedPointer', () => {
  it('passes admissible absolute pointers through', () => {
    expect(resolveScopedPointer('/a/b')).toBe('/a/b')
    expect(resolveScopedPointer('')).toBe('')
  })

  it('rejects an inadmissible absolute pointer', () => {
    expect(resolveScopedPointer('/__proto__')).toBeNull()
  })

  it('resolves relative pointers against a scope prefix', () => {
    expect(resolveScopedPointer('./field', '/items/0')).toBe('/items/0/field')
    expect(resolveScopedPointer('.', '/items/0')).toBe('/items/0')
    expect(resolveScopedPointer('./field', '/')).toBe('/field')
    expect(resolveScopedPointer('.', '/')).toBe('')
  })

  it('rejects relative pointers without an admissible scope', () => {
    expect(resolveScopedPointer('./field')).toBeNull()
    expect(resolveScopedPointer('./field', 'items')).toBeNull()
    expect(resolveScopedPointer('field', '/items')).toBeNull()
    expect(resolveScopedPointer('./', '/items')).toBeNull()
    expect(resolveScopedPointer('./__proto__', '/items')).toBeNull()
  })
})

describe('getJsonPointer', () => {
  const model = { a: { b: [10, 20] }, c: 'text' }

  it('reads records, arrays, and the whole document', () => {
    expect(getJsonPointer(model, '')).toEqual(model)
    expect(getJsonPointer(model, '/a/b/1')).toBe(20)
    expect(getJsonPointer(model, '/c')).toBe('text')
  })

  it('reads a scoped pointer against its scope', () => {
    expect(getJsonPointer(model, './b/0', '/a')).toBe(10)
  })

  it('returns undefined for inadmissible, missing, and scalar-crossing pointers', () => {
    expect(getJsonPointer(model, 'a')).toBeUndefined()
    expect(getJsonPointer(model, '/missing')).toBeUndefined()
    expect(getJsonPointer(model, '/a/b/2')).toBeUndefined()
    expect(getJsonPointer(model, '/a/b/01')).toBeUndefined()
    expect(getJsonPointer(model, '/c/0')).toBeUndefined()
  })
})

describe('setJsonPointer', () => {
  it('writes a member without mutating the input', () => {
    const model = { a: 1 }
    const written = setJsonPointer(model, '/a', 2)
    expect(written).toEqual({ a: 2 })
    expect(model).toEqual({ a: 1 })
  })

  it('creates intermediate records and arrays', () => {
    expect(setJsonPointer({}, '/a/b', 1)).toEqual({ a: { b: 1 } })
    expect(setJsonPointer({}, '/a/0/b', 1)).toEqual({ a: [{ b: 1 }] })
  })

  it('writes into an existing array and appends at its length', () => {
    expect(setJsonPointer({ a: [1, 2] }, '/a/0', 9)).toEqual({ a: [9, 2] })
    expect(setJsonPointer({ a: [1, 2] }, '/a/2', 9)).toEqual({ a: [1, 2, 9] })
    expect(setJsonPointer({ a: [{ b: 1 }] }, '/a/0/b', 2)).toEqual({ a: [{ b: 2 }] })
  })

  it('throws for pointers the model cannot accept', () => {
    expect(() => setJsonPointer({}, 'a', 1)).toThrow(TypeError)
    expect(() => setJsonPointer({}, '', 1)).toThrow(TypeError)
    expect(() => setJsonPointer({}, '/__proto__/x', 1)).toThrow(TypeError)
    expect(() => setJsonPointer({ a: [1] }, '/a/2', 1)).toThrow(TypeError)
    expect(() => setJsonPointer({ a: [1] }, '/a/01', 1)).toThrow(TypeError)
    expect(() => setJsonPointer({ a: 'text' }, '/a/b', 1)).toThrow(TypeError)
    expect(() => setJsonPointer({ a: null }, '/a/b', 1)).toThrow(TypeError)
    expect(() => setJsonPointer({ a: [null] }, '/a/0/b', 1)).toThrow(TypeError)
    expect(() => setJsonPointer({ a: { b: null } }, '/a/b/c', 1)).toThrow(TypeError)
  })

  it('writes through nested containers', () => {
    expect(setJsonPointer({ a: { b: {} } }, '/a/b/c', 2)).toEqual({ a: { b: { c: 2 } } })
    expect(setJsonPointer({ a: {} }, '/a/b/c', 2)).toEqual({ a: { b: { c: 2 } } })
    expect(() => setJsonPointer({ a: { b: 1 } }, '/a/b/c', 2)).toThrow(TypeError)
    expect(() => setJsonPointer({ a: [1] }, '/a/0/b', 2)).toThrow(TypeError)
  })
})

describe('deleteJsonPointer', () => {
  it('removes a member without mutating the input', () => {
    const model = { a: 1, b: 2 }
    const removed = deleteJsonPointer(model, '/a')
    expect(removed).toEqual({ b: 2 })
    expect(model).toEqual({ a: 1, b: 2 })
  })

  it('removes an array position and a nested member', () => {
    expect(deleteJsonPointer({ a: [1, 2, 3] }, '/a/1')).toEqual({ a: [1, 3] })
    expect(deleteJsonPointer({ a: { b: 1, c: 2 } }, '/a/b')).toEqual({ a: { c: 2 } })
  })

  it('keeps the same model when the pointer addresses nothing', () => {
    const model = { a: { b: 1 } }
    expect(deleteJsonPointer(model, '/missing')).toBe(model)
    expect(deleteJsonPointer(model, '/a/c')).toBe(model)
    expect(deleteJsonPointer({ a: [1] }, '/a/4')).toEqual({ a: [1] })
    expect(deleteJsonPointer({ a: [{ b: 1 }] }, '/a/0/c')).toEqual({ a: [{ b: 1 }] })
  })

  it('throws for pointers the model cannot accept', () => {
    expect(() => deleteJsonPointer({}, 'a')).toThrow(TypeError)
    expect(() => deleteJsonPointer({}, '/')).toThrow(TypeError)
    expect(() => deleteJsonPointer({ a: [1] }, '/a/01')).toThrow(TypeError)
    expect(() => deleteJsonPointer({ a: 'text' }, '/a/b')).toThrow(TypeError)
  })

  it('removes through nested containers', () => {
    expect(deleteJsonPointer({ a: [{ b: 1, c: 2 }] }, '/a/0/b')).toEqual({ a: [{ c: 2 }] })
    expect(() => deleteJsonPointer({ a: [1] }, '/a/0/b')).toThrow(TypeError)
    expect(deleteJsonPointer({ a: { b: { c: 1 } } }, '/a/b/c')).toEqual({ a: { b: {} } })
    expect(() => deleteJsonPointer({ a: { b: 'text' } }, '/a/b/c')).toThrow(TypeError)
    const model = { a: { b: { c: 1 } } }
    expect(deleteJsonPointer(model, '/a/b/missing')).toBe(model)
  })
})

describe('applyA2UIDataPatches', () => {
  it('applies writes and removals in order', () => {
    const result = applyA2UIDataPatches({ a: 1 }, [
      { path: '/a', value: 2 },
      { path: '/b', value: { c: [1] } },
      { path: '/a', remove: true },
    ])
    expect(result).toEqual({ ok: true, dataModel: { b: { c: [1] } } })
  })

  it('accepts an empty batch', () => {
    const result = applyA2UIDataPatches({ a: 1 }, [])
    expect(result.ok).toBe(true)
  })

  it('reports every pointer the model cannot accept and leaves the input untouched', () => {
    const model = { a: 1 }
    const result = applyA2UIDataPatches(model, [
      { path: 'a', value: 2 },
      { path: '', value: 2 },
      { path: '/a/b', value: 2 },
    ])
    expect(result.ok).toBe(false)
    expect(!result.ok && result.issues.map(issue => issue.code)).toEqual([
      'INVALID_POINTER', 'INVALID_POINTER', 'INVALID_PATCH_TARGET',
    ])
    expect(model).toEqual({ a: 1 })
  })

  it('reports a removal that crosses a scalar', () => {
    const result = applyA2UIDataPatches({ a: 'text' }, [{ path: '/a/b', remove: true }])
    expect(!result.ok && result.issues[0]?.code).toBe('INVALID_PATCH_TARGET')
  })
})
