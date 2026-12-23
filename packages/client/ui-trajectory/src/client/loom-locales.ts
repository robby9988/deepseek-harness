/** Typed 8-language locale dictionary for the Causal Loom trajectory DAG surface. */

const zh = {
  'loom.modeSwitcherAria': '切换轨迹视图',
  'loom.modeTable': '表格轨迹',
  'loom.modeCanvas': '因果织机',
  'loom.coarsen': '粗粒化折叠',
  'loom.fitView': '适配居中',
  'loom.zoomOut': '缩小画布',
  'loom.zoomIn': '放大画布',
  'loom.nodesCount': '{count} 个节点',
  'loom.parallelGroup': '并发工具组 ({count})',
  'loom.play': '回放',
  'loom.pause': '暂停',
  'loom.timelineAria': '因果时序回放条',
  'loom.stepProgress': '步骤 {current} / {total}',
} as const

export type LoomLocaleKey = keyof typeof zh

const dictionaries: Record<string, Record<LoomLocaleKey, string>> = {
  zh,
  en: {
    'loom.modeSwitcherAria': 'Switch trajectory view',
    'loom.modeTable': 'Table view',
    'loom.modeCanvas': 'Causal loom',
    'loom.coarsen': 'Coarsen parallel calls',
    'loom.fitView': 'Fit view',
    'loom.zoomOut': 'Zoom out',
    'loom.zoomIn': 'Zoom in',
    'loom.nodesCount': '{count} nodes',
    'loom.parallelGroup': 'Parallel tools ({count})',
    'loom.play': 'Replay',
    'loom.pause': 'Pause',
    'loom.timelineAria': 'Causal timeline scrubber',
    'loom.stepProgress': 'Step {current} / {total}',
  },
  ja: {
    'loom.modeSwitcherAria': '軌跡ビューを切り替え',
    'loom.modeTable': 'テーブル表示',
    'loom.modeCanvas': '因果グラフ',
    'loom.coarsen': '並列呼び出しを折りたたむ',
    'loom.fitView': '全体を表示',
    'loom.zoomOut': '縮小',
    'loom.zoomIn': '拡大',
    'loom.nodesCount': '{count} ノード',
    'loom.parallelGroup': '並列ツール ({count})',
    'loom.play': '再生',
    'loom.pause': '一時停止',
    'loom.timelineAria': '因果タイムラインスライダー',
    'loom.stepProgress': 'ステップ {current} / {total}',
  },
  es: {
    'loom.modeSwitcherAria': 'Cambiar vista de trayectoria',
    'loom.modeTable': 'Vista de tabla',
    'loom.modeCanvas': 'Grafo causal',
    'loom.coarsen': 'Agrupar llamadas paralelas',
    'loom.fitView': 'Ajustar vista',
    'loom.zoomOut': 'Alejar',
    'loom.zoomIn': 'Acercar',
    'loom.nodesCount': '{count} nodos',
    'loom.parallelGroup': 'Herramientas paralelas ({count})',
    'loom.play': 'Reproducir',
    'loom.pause': 'Pausar',
    'loom.timelineAria': 'Control de línea temporal causal',
    'loom.stepProgress': 'Paso {current} / {total}',
  },
  fr: {
    'loom.modeSwitcherAria': 'Changer la vue de trajectoire',
    'loom.modeTable': 'Vue tableau',
    'loom.modeCanvas': 'Graphe causal',
    'loom.coarsen': 'Regrouper les appels parallèles',
    'loom.fitView': 'Ajuster la vue',
    'loom.zoomOut': 'Zoom arrière',
    'loom.zoomIn': 'Zoom avant',
    'loom.nodesCount': '{count} nœuds',
    'loom.parallelGroup': 'Outils parallèles ({count})',
    'loom.play': 'Rejouer',
    'loom.pause': 'Pause',
    'loom.timelineAria': 'Curseur de chronologie causale',
    'loom.stepProgress': 'Étape {current} / {total}',
  },
  de: {
    'loom.modeSwitcherAria': 'Trajektorienansicht wechseln',
    'loom.modeTable': 'Tabellenansicht',
    'loom.modeCanvas': 'Kausalgraph',
    'loom.coarsen': 'Parallele Aufrufe bündeln',
    'loom.fitView': 'Ansicht einpassen',
    'loom.zoomOut': 'Verkleinern',
    'loom.zoomIn': 'Vergrößern',
    'loom.nodesCount': '{count} Knoten',
    'loom.parallelGroup': 'Parallele Werkzeuge ({count})',
    'loom.play': 'Wiedergeben',
    'loom.pause': 'Pausieren',
    'loom.timelineAria': 'Kausale Zeitleiste',
    'loom.stepProgress': 'Schritt {current} / {total}',
  },
  ru: {
    'loom.modeSwitcherAria': 'Переключить вид траектории',
    'loom.modeTable': 'Таблица',
    'loom.modeCanvas': 'Причинный граф',
    'loom.coarsen': 'Свернуть параллельные вызовы',
    'loom.fitView': 'По размеру',
    'loom.zoomOut': 'Уменьшить',
    'loom.zoomIn': 'Увеличить',
    'loom.nodesCount': '{count} узлов',
    'loom.parallelGroup': 'Параллельные инструменты ({count})',
    'loom.play': 'Воспроизвести',
    'loom.pause': 'Пауза',
    'loom.timelineAria': 'Шкала времени причинности',
    'loom.stepProgress': 'Шаг {current} / {total}',
  },
  pt: {
    'loom.modeSwitcherAria': 'Alternar visualização da trajetória',
    'loom.modeTable': 'Visualização em tabela',
    'loom.modeCanvas': 'Grafo causal',
    'loom.coarsen': 'Agrupar chamadas paralelas',
    'loom.fitView': 'Ajustar visualização',
    'loom.zoomOut': 'Diminuir zoom',
    'loom.zoomIn': 'Aumentar zoom',
    'loom.nodesCount': '{count} nós',
    'loom.parallelGroup': 'Ferramentas paralelas ({count})',
    'loom.play': 'Reproduzir',
    'loom.pause': 'Pausar',
    'loom.timelineAria': 'Linha do tempo causal',
    'loom.stepProgress': 'Etapa {current} / {total}',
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
 * Translate a Causal Loom key using the active document locale.
 * @param key - Typed dictionary key.
 * @param params - Optional interpolation parameters.
 * @returns Localized string.
 */
export function tLoom(
  key: LoomLocaleKey,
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
