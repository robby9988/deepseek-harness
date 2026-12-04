/** Stdout color controls and terminal-depth defaults for the vendored console exporter. */
import { expect, it } from 'vitest'
import { getStdoutColorLevel } from '../vendor/logger-console/src/color-level.ts'

it.each([
  { env: { FORCE_COLOR: '0' }, argv: ['--color=16m'], level: 0 },
  { env: { FORCE_COLOR: 'false' }, argv: ['--color=full'], level: 0 },
  { env: { FORCE_COLOR: '3' }, argv: ['--no-color'], level: 3 },
  { env: { FORCE_COLOR: '2' }, argv: ['--color=false'], level: 2 },
  { env: { FORCE_COLOR: '2' }, argv: ['--color'], level: 2 },
  { env: { FORCE_COLOR: '3' }, argv: ['--color=256'], level: 2 },
  { env: { FORCE_COLOR: 'true' }, argv: ['--no-color', '--color=full'], level: 3 },
  { env: {}, argv: ['--no-color', '--color=truecolor'], level: 0 },
  { env: {}, argv: ['--color', '--color=256'], level: 2 },
])('preserves explicit color-control precedence for $env and $argv', ({ env, argv, level }) => {
  expect(getStdoutColorLevel({ env, argv, isTTY: false, getColorDepth: () => 24 })).toBe(level)
})

it.each([
  { argv: ['--', '--color'], isTTY: false, level: 0 },
  { argv: ['--', '--color=16m'], isTTY: false, level: 0 },
  { argv: ['--', '--no-color'], isTTY: true, level: 3 },
  { argv: ['--color=256', '--', '--no-color'], isTTY: false, level: 2 },
  { argv: ['--no-color', '--', '--color=16m'], isTTY: true, level: 0 },
])('ignores positional color-like arguments in $argv', ({ argv, isTTY, level }) => {
  expect(getStdoutColorLevel({ env: {}, argv, isTTY, getColorDepth: () => 24 })).toBe(level)
})

it.each([
  ['', 1], ['true', 1], ['false', 0], ['0', 0], ['1', 1], ['2', 2], ['3', 3], ['4', 3],
])('allows FORCE_COLOR=%s to control a non-TTY stream', (value, level) => {
  expect(getStdoutColorLevel({ env: { FORCE_COLOR: String(value) }, argv: [], isTTY: false, getColorDepth: () => 24 })).toBe(level)
})

it.each([
  [1, 0], [2, 0], [4, 1], [8, 2], [16, 2], [24, 3], [32, 3],
])('maps a TTY color depth of %i bits to level %i', (depth, level) => {
  expect(getStdoutColorLevel({ env: {}, argv: [], isTTY: true, getColorDepth: () => depth })).toBe(level)
})

it.each([
  { env: {}, isTTY: false },
  { env: { COLORTERM: 'truecolor', TERM: 'xterm-256color' }, isTTY: false },
  { env: { NO_COLOR: '1' }, isTTY: true },
  { env: { TERM: 'dumb' }, isTTY: true },
])('keeps automatic color disabled for $env with isTTY=$isTTY', ({ env, isTTY }) => {
  expect(getStdoutColorLevel({
    env, argv: [], isTTY,
    getColorDepth: () => { throw new Error('A disabled stream must not query terminal depth') },
  })).toBe(0)
})
