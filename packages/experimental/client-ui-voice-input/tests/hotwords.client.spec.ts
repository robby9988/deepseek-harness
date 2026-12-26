/** Unit coverage for client-side hotword parsing and context token extraction. */
import { expect, it } from 'vitest'
import {
  collectClientHotwords,
  extractContextHotwords,
  MAX_CLIENT_HOTWORDS,
  parseCustomHotwords,
} from '../src/client/hotwords.ts'

it('parses custom hotwords across ASCII/CJK delimiters and deduplicates case-insensitively', () => {
  expect(parseCustomHotwords('')).toEqual([])
  expect(parseCustomHotwords('  DeepSeek, deepseek，Cordis;ONNX；\n  VoiceInput \r\n , ')).toEqual([
    'DeepSeek', 'Cordis', 'ONNX', 'VoiceInput',
  ])
})

it('extracts code identifiers, dotted names, and acronyms while ignoring URLs', () => {
  expect(extractContextHotwords('plain lowercase words only')).toEqual([])
  expect(extractContextHotwords(
    'Check uia.node, VoiceInput.tsx, getDraftText, speech_to_text, qwen3-asr, VNNI, ONNX, ASR, vnni and https://example.com/IgnoreMe_Token.tsx',
  )).toEqual([
    'uia.node',
    'VoiceInput.tsx',
    'getDraftText',
    'speech_to_text',
    'qwen3-asr',
    'VNNI',
    'ONNX',
    'ASR',
  ])
})

it('prioritizes custom hotwords over context tokens and caps the merged list', () => {
  expect(collectClientHotwords('Alpha', 'BetaGamma', 0)).toEqual([])
  expect(collectClientHotwords('CustomTerm, vnni', 'Check VNNI and VoiceInput.tsx')).toEqual([
    'CustomTerm', 'vnni', 'VoiceInput.tsx',
  ])
  expect(collectClientHotwords('OnlyCustom')).toEqual(['OnlyCustom'])
  const many = Array.from({ length: 30 }, (_, index) => `Term${index}`).join(', ')
  expect(collectClientHotwords(many)).toHaveLength(MAX_CLIENT_HOTWORDS)
  expect(collectClientHotwords(many, undefined, 2)).toEqual(['Term0', 'Term1'])
})
