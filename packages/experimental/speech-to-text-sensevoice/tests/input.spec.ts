/** Model language mapping, hotword normalization, and casing restoration. */
import { expect, it } from 'vitest'
import {
  applyHotwordCasing,
  languages,
  languagesForModel,
  mapLanguageHint,
  normalizeHotwords,
  validateInput,
} from '../src/input.ts'

it('returns supported languages and native hints for each model family', () => {
  expect(languagesForModel('sensevoice')).toBe(languages)
  expect(languagesForModel('qwen3-asr')).toEqual(['auto', 'zh', 'en', 'yue', 'ja', 'ko', 'es', 'fr', 'de', 'ru', 'pt'])
  expect(languagesForModel('funasr-nano')).toEqual(['auto', 'zh', 'en', 'ja'])

  expect(mapLanguageHint('sensevoice', 'zh')).toBe('zh')
  expect(mapLanguageHint('qwen3-asr', 'auto')).toBe('')
  expect(mapLanguageHint('qwen3-asr', 'zh')).toBe('Chinese')
  expect(mapLanguageHint('qwen3-asr', 'es')).toBe('Spanish')
  expect(mapLanguageHint('qwen3-asr', 'unknown')).toBe('')
  expect(mapLanguageHint('funasr-nano', 'auto')).toBe('')
  expect(mapLanguageHint('funasr-nano', 'zh')).toBe('中文')
  expect(mapLanguageHint('funasr-nano', 'en')).toBe('英文')
  expect(mapLanguageHint('funasr-nano', 'ja')).toBe('日文')
  expect(mapLanguageHint('funasr-nano', 'unknown')).toBe('')
})

it('sanitizes, deduplicates, and bounds hotwords', () => {
  expect(normalizeHotwords(undefined, 5)).toEqual([])
  expect(normalizeHotwords(['TypeScript'], 0)).toEqual([])
  expect(normalizeHotwords([
    '  DeepSeek,  Harness\n',
    'deepseek harness',
    '[Cordis] (v4)',
    ',,,\t\r\n',
    'Qwen3-ASR',
    'ExtraWord',
  ], 3)).toEqual(['DeepSeek Harness', 'Cordis v4', 'Qwen3-ASR'])
})

it('restores canonical casing for exact ASCII identifier hotwords without touching substrings', () => {
  expect(applyHotwordCasing('', ['TypeScript'])).toBe('')
  expect(applyHotwordCasing('hello world', [])).toBe('hello world')
  expect(applyHotwordCasing('hello world', ['中', 'A'])).toBe('hello world')
  expect(applyHotwordCasing(
    'use deepseek-harness with api and rapid api_key plus typescript.',
    ['api', 'TypeScript', 'DeepSeek-Harness', '中'],
  )).toBe('use DeepSeek-Harness with api and rapid api_key plus TypeScript.')
  expect(applyHotwordCasing('check foo.bar and foo', ['foo', 'Foo.Bar'])).toBe('check Foo.Bar and foo')
})

it('validates input against caller-supplied language lists', () => {
  const wav = Buffer.alloc(46)
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24); wav.writeUInt32LE(32000, 28)
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(2, 40)
  expect(validateInput(wav, 'es', 64, languagesForModel('qwen3-asr'))).toBeCloseTo(1 / 16000)
  expect(() => validateInput(wav, 'es', 64, languagesForModel('funasr-nano'))).toThrow('language')
})
