interface EncodingSpec {
  encoding: string
  q: number
  order: number
}

function parseAcceptEncoding(header: string | undefined): EncodingSpec[] {
  if (!header || header.trim() === '') {
    return [{ encoding: '*', q: 1, order: 0 }]
  }

  const specs: EncodingSpec[] = []
  const parts = header.split(',')
  let hasIdentity = false
  let minQ = 1

  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i]!.trim()
    if (!raw) continue
    const [rawEnc, ...params] = raw.split(';')
    const encoding = (rawEnc ?? '').trim().toLowerCase()
    if (!encoding) continue

    let q = 1
    for (const p of params) {
      const match = /^\s*q\s*=\s*([01](?:\.\d{1,3})?)\s*$/iu.exec(p)
      if (match) {
        q = Number(match[1])
        break
      }
    }
    if (Number.isNaN(q) || q < 0 || q > 1) continue
    if (encoding === 'identity') hasIdentity = true
    if (q < minQ) minQ = q
    specs.push({ encoding, q, order: i })
  }

  // Per RFC 9110 §12.5.3, identity is acceptable unless explicitly rejected with q=0 or * ;q=0
  if (!hasIdentity) {
    const wildcard = specs.find((s) => s.encoding === '*')
    if (!wildcard) {
      specs.push({ encoding: 'identity', q: minQ > 0 ? 0.0001 : 0, order: specs.length })
    }
  }

  return specs
}

/**
 * Select the best content-coding from `available` given an HTTP `Accept-Encoding` header.
 * Drop-in replacement for `new Negotiator(req).encoding(available)`.
 */
export function selectEncoding(
  acceptEncodingHeader: string | string[] | undefined,
  available: readonly string[] = ['identity'],
): string | undefined {
  const header = Array.isArray(acceptEncodingHeader) ? acceptEncodingHeader.join(', ') : acceptEncodingHeader
  const specs = parseAcceptEncoding(header)
  const exactMap = new Map<string, EncodingSpec>()
  let wildcard: EncodingSpec | undefined

  for (const spec of specs) {
    if (spec.encoding === '*') {
      if (!wildcard || spec.q > wildcard.q) wildcard = spec
    } else if (!exactMap.has(spec.encoding)) {
      exactMap.set(spec.encoding, spec)
    }
  }

  let best: { encoding: string; q: number; specificity: number; order: number } | undefined

  for (const candidate of available) {
    const lc = candidate.toLowerCase()
    const exact = exactMap.get(lc)
    let q = 0
    let specificity = 0
    let order = Number.MAX_SAFE_INTEGER

    if (exact) {
      q = exact.q
      specificity = 2
      order = exact.order
    } else if (wildcard) {
      q = wildcard.q
      specificity = 1
      order = wildcard.order
    }

    if (q <= 0) continue

    if (
      !best ||
      q > best.q ||
      (q === best.q && specificity > best.specificity) ||
      (q === best.q && specificity === best.specificity && order < best.order)
    ) {
      best = { encoding: candidate, q, specificity, order }
    }
  }

  return best?.encoding
}
