/**
 * Package root of the A2UI protocol: the shared vocabulary, the RFC 6901 JSON
 * Pointer engine, the pure expression evaluator, and the dual-syntax surface
 * compiler with its patch reducer. Every export is a stateless function, a
 * constant, or a type, so a duplicated installation stays interchangeable.
 *
 * @module @deepseek-ai/dsh-util-a2ui-protocol
 */

export * from './types.ts'
export * from './pointer.ts'
export * from './evaluator.ts'
export * from './compiler.ts'
