// Fast mode (default): replaces Agent 1's turn-by-turn crawl with plain code that opens the most
// promising pages and COA documents in parallel. Agent 2 then usually needs a single model call.
// Uses the same toolbox, so every rule (robots.txt, allowed URLs, budgets, URL ledger) still applies.
import { PRODUCT_URL } from '../fetcher.js'
import { findShellPages, urlKey } from './tools.js'

const MAX_LIKELY_PAGES = Number(process.env.FAST_MAX_PAGES || 4) // testing / lab / COA / FAQ pages
const MAX_PRODUCTS = Number(process.env.FAST_MAX_PRODUCTS || 6) // product pages ([likely] first, then a spread)
const MAX_FOLLOW = Number(process.env.FAST_MAX_FOLLOW || 3) // lab / COA pages discovered from links (second hop)
const MAX_IMAGES = Number(process.env.FAST_MAX_IMAGES || 8) // COA report images to open (verification only)
const PAGE_TIMEOUT_MS = 6000
const PDF_TIMEOUT_MS = 10000

const COA_WORDS = /(coa|certificate|lab[-_ ]?(test|result|report)s?|third[-_ ]party|batch|lot[-_ ]?(number|lookup)|\blots?\b|\bqr\b|view[-_ ]?(results?|reports?)|test(ing)?[-_ ]?results?|analysis)/i
const PDF = /\.pdf(\?|$)/i
const IMAGE = /\.(jpe?g|png|webp|gif)(\?|$)/i

const kindOf = (url, origin) => {
  if (urlKey(url) === urlKey(origin)) return 'homepage'
  try {
    const path = new URL(url).pathname
    if (PRODUCT_URL.test(path)) return 'product'
    if (/faq/i.test(path)) return 'faq'
    if (COA_WORDS.test(path)) return 'testing'
  } catch {}
  return 'other'
}

/** Picks a spread of items: every `step`-th one, so large catalogues are sampled, not just the first N. */
const spread = (list, n) => {
  if (list.length <= n) return list
  const step = list.length / n
  return Array.from({ length: n }, (_, i) => list[Math.floor(i * step)])
}

/** COA documents seen in links on the fetched pages: PDFs, report images and off-domain lab portals. */
function findCoaDocuments(state, origin) {
  const host = new URL(origin).hostname.replace(/^www\./, '')
  const out = new Map()
  for (const l of state.links) {
    let u
    try {
      u = new URL(l.url)
    } catch {
      continue
    }
    const hint = COA_WORDS.test(`${u.pathname} ${l.text}`)
    const offDomain = u.hostname.replace(/^www\./, '') !== host && !/cdn\.shopify\.com$/i.test(u.hostname)
    const isDoc =
      (PDF.test(u.pathname) && (hint || /cdn\.shopify\.com|\/files\//i.test(u.href))) ||
      (IMAGE.test(u.pathname) && hint) ||
      (offDomain && hint && !IMAGE.test(u.pathname))
    if (!isDoc) continue
    const key = urlKey(u.href)
    if (!out.has(key)) out.set(key, { url: u.href, found_on: l.from, label: (l.text || '').slice(0, 80), hint })
  }
  // Documents with COA words first (a random PDF like a size guide is less likely to matter).
  return [...out.values()].sort((a, b) => Number(b.hint) - Number(a.hint)).map(({ hint, ...d }) => d)
}

/**
 * @returns {Promise<{ pages: {url,kind,why}[], coa_documents: {url,found_on,label}[], category_guess: string, notes: string[], pdfTexts: Map<string,string> }>}
 */
export async function prefetchStore({ origin, candidates, toolbox, report, log }) {
  const { likelyPages = [], otherPages = [], likelyProducts = [], otherProducts = [] } = candidates.lists || {}
  const productUrls = [...likelyProducts.map((p) => p.url), ...spread(otherProducts.map((p) => p.url), MAX_PRODUCTS)].slice(0, MAX_PRODUCTS)
  const first = [...new Set([origin, ...likelyPages.slice(0, MAX_LIKELY_PAGES), ...(likelyPages.length ? [] : otherPages.slice(0, 2)), ...productUrls])]

  let done = 0
  const total = first.length + MAX_FOLLOW
  const open = async (url) => {
    const out = await toolbox.fetchPage({ url }, { timeoutMs: PAGE_TIMEOUT_MS })
    done++
    report({ agent: 'crawler', step: 'Reading pages', done, total })
    if (out.error) log(`prefetch ${url} -> ${out.error.slice(0, 80)}`)
    return out
  }
  report({ agent: 'crawler', step: 'Reading pages', done, total })
  await Promise.all(first.map(open))

  // Second hop: same-store pages linked from what we opened that look like lab / COA pages
  // (and products when the sitemap gave us none).
  const host = new URL(origin).hostname.replace(/^www\./, '')
  const seen = new Set(toolbox.state.fetchedKeys)
  const follow = []
  for (const l of toolbox.state.links) {
    if (follow.length >= MAX_FOLLOW) break
    try {
      const u = new URL(l.url)
      if (u.hostname.replace(/^www\./, '') !== host || PDF.test(u.pathname) || IMAGE.test(u.pathname)) continue
      const wanted = COA_WORDS.test(`${u.pathname} ${l.text}`) || (!productUrls.length && PRODUCT_URL.test(u.pathname))
      const key = urlKey(u.href)
      if (!wanted || seen.has(key)) continue
      seen.add(key)
      follow.push(u.href)
    } catch {}
  }
  await Promise.all(follow.map(open))
  report({ agent: 'crawler', step: 'Pages collected', done: total, total })

  // Read the COA PDFs now, in parallel, so Agent 2 gets their text up front.
  const coaDocuments = findCoaDocuments(toolbox.state, origin).slice(0, 12)
  const pdfs = coaDocuments.filter((d) => PDF.test(new URL(d.url).pathname)).slice(0, toolbox.limits.maxPdfs)
  report({ agent: 'extractor', step: 'Reading lab reports', done: 0, total: pdfs.length + 1 })
  // Report images (e.g. scanned COA pages as .jpg): open them too, so findings that point at them are verified.
  const images = coaDocuments.filter((d) => IMAGE.test(new URL(d.url).pathname)).slice(0, MAX_IMAGES)
  const pdfTexts = new Map()
  let read = 0
  await Promise.all([
    ...pdfs.map(async (d) => {
      const out = await toolbox.readPdf({ url: d.url }, { timeoutMs: PDF_TIMEOUT_MS })
      if (out.text) pdfTexts.set(d.url, out.text)
      else log(`prefetch pdf ${d.url} -> ${String(out.error).slice(0, 80)}`)
      report({ agent: 'extractor', step: 'Reading lab reports', done: ++read, total: pdfs.length + 1 })
    }),
    ...images.map(async (d) => {
      const out = await toolbox.fetchPage({ url: d.url }, { timeoutMs: PAGE_TIMEOUT_MS })
      if (out.error) log(`prefetch image ${d.url} -> ${out.error.slice(0, 80)}`)
    }),
  ])

  const pages = toolbox.state.fetched
    .filter((f) => f.ok && f.kind === 'page')
    .map((f) => ({ url: f.url, kind: kindOf(f.url, origin), why: f.title || 'opened automatically' }))
  const notes = []
  if (!likelyPages.length && !likelyProducts.length) notes.push('No COA-related pages were found in the sitemap; pages were chosen from the homepage links and a sample of products.')
  const shells = findShellPages(toolbox.state, origin)
  if (shells.length) notes.push(`${shells.length} page(s) returned the homepage's content instead of their own: this site builds pages with JavaScript, so their product details and COA links could not be read: ${shells.slice(0, 6).join(', ')}. Do NOT report these as product pages with testing information.`)
  if (coaDocuments.length > pdfs.length) notes.push(`${coaDocuments.length - pdfs.length} linked document(s) were not read automatically (images, lab portals or over the PDF budget).`)
  return { pages, coa_documents: coaDocuments, category_guess: 'other', notes, pdfTexts }
}
