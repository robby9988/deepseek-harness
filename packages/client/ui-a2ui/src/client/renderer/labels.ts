/** Localized copy adapters for the Cordis-free content primitives the surface renders. */
import type {
  CodeToolbarLabels, DiffBlockLabels, JsonTreeLabels, MarkdownLabels,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'

/** The dictionary seat every renderer reads. */
export type A2UITranslate = TranslateNS<'a2ui'>

/**
 * Build the shared code-card toolbar copy.
 * @param t - A2UI locale seat.
 * @returns the toolbar labels.
 */
export function codeToolbarLabels(t: A2UITranslate): CodeToolbarLabels {
  return { codeLabel: t('code.label'), wrapLabel: t('code.wrap'), unwrapLabel: t('code.unwrap') }
}

/**
 * Build the Markdown chrome copy.
 * @param t - A2UI locale seat.
 * @returns the Markdown labels.
 */
export function markdownLabels(t: A2UITranslate): MarkdownLabels {
  return {
    code: { copyLabel: t('markdown.copy'), copiedLabel: t('markdown.copied'), toolbarLabels: codeToolbarLabels(t) },
    footnotes: t('markdown.footnotes'),
  }
}

/**
 * Build the diff card copy.
 * @param t - A2UI locale seat.
 * @returns the diff labels.
 */
export function diffLabels(t: A2UITranslate): DiffBlockLabels {
  return {
    ...codeToolbarLabels(t),
    copy: t('markdown.copy'),
    copied: t('markdown.copied'),
    collapseAria: t('diff.collapseAria'),
    expandAria: hidden => t('diff.expandAria', { hidden }),
    collapse: t('diff.collapse'),
    expand: hidden => t('diff.expand', { hidden }),
  }
}

/**
 * Build the JSON inspector copy.
 * @param t - A2UI locale seat.
 * @returns the JSON tree labels.
 */
export function jsonLabels(t: A2UITranslate): JsonTreeLabels {
  return {
    copyValue: t('json.copyValue'),
    copyJson: t('json.copyJson'),
    copyPath: t('json.copyPath'),
    copyPrettyJson: t('json.copyPrettyJson'),
    copyCompactJson: t('json.copyCompactJson'),
    copied: t('json.copied'),
    copyFailed: t('json.copyFailed'),
    collapseNode: t('json.collapseNode'),
    expandNode: t('json.expandNode'),
    copyButtonTitle: action => t('json.copyButtonTitle', { action }),
  }
}
