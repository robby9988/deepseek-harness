/** Typed 8-language locale dictionary for the Subagent Optical Patchbay surface. */

const zh = {
  'patchbay.toggle': '拓扑连线',
  'patchbay.legend': '{count} 个子智能体连线',
  'patchbay.root': '主会话',
} as const

export type PatchbayLocaleKey = keyof typeof zh

const dictionaries: Record<string, Record<PatchbayLocaleKey, string>> = {
  zh,
  en: {
    'patchbay.toggle': 'Patchbay',
    'patchbay.legend': '{count} linked subagents',
    'patchbay.root': 'Root',
  },
  ja: {
    'patchbay.toggle': 'トポロジー',
    'patchbay.legend': '{count} 件のサブエージェント接続',
    'patchbay.root': 'ルート',
  },
  es: {
    'patchbay.toggle': 'Topología',
    'patchbay.legend': '{count} subagentes conectados',
    'patchbay.root': 'Raíz',
  },
  fr: {
    'patchbay.toggle': 'Topologie',
    'patchbay.legend': '{count} sous-agents reliés',
    'patchbay.root': 'Racine',
  },
  de: {
    'patchbay.toggle': 'Topologie',
    'patchbay.legend': '{count} verknüpfte Subagenten',
    'patchbay.root': 'Wurzel',
  },
  ru: {
    'patchbay.toggle': 'Топология',
    'patchbay.legend': 'Связанных субагентов: {count}',
    'patchbay.root': 'Корень',
  },
  pt: {
    'patchbay.toggle': 'Topologia',
    'patchbay.legend': '{count} subagentes conectados',
    'patchbay.root': 'Raiz',
  },
}

function activeLanguage(): string {
  if (typeof document !== 'undefined') {
    const htmlLang = document.documentElement.lang.trim().toLowerCase()
    if (htmlLang.length > 0) return htmlLang.slice(0, 2)
  }
  if (typeof navigator !== 'undefined' && navigator.language.length > 0) {
    return navigator.language.toLowerCase().slice(0, 2)
  }
  return 'en'
}

/**
 * Translate a patchbay key using the active document locale.
 * @param key - Typed dictionary key.
 * @param params - Optional interpolation parameters.
 * @returns Localized string.
 */
export function tPatchbay(
  key: PatchbayLocaleKey,
  params?: Record<string, string | number>,
): string {
  const dict = dictionaries[activeLanguage()] ?? dictionaries.en ?? zh
  let text: string = dict[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replace(`{${k}}`, String(v))
    }
  }
  return text
}
