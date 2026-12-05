/** Deterministic external search backend for the shipped preset composition tests. */
export const name = 'web-presets-search'

/** Register through the real Web provider seam before Agents are created. */
export const inject = ['web']

/**
 * Supply keyless search results while retaining the shipped tool and readiness checks.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Loader-owned provider context.
 * @param {{ ready: boolean }} config - Whether this fixture can serve a search.
 */
export function apply(ctx, config) {
  ctx.web.registerSearchProvider({
    id: name,
    available: () => true,
    ready: async () => config.ready,
    search: async ({ query }) => ({
      sources: [{ url: 'https://example.test/preset-search', title: query }],
      truncated: false,
    }),
  })
}
