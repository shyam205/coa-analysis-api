// Agent 1 (crawler) and Agent 2 (extractor): Google Gemini + function calling in a manual loop.
// The loop enforces tool budgets, a turn cap and a deadline, and ends when the model calls
// its final tool (report_pages / report). Server-side only: never import this from src/.
import { AnalyzeError } from '../errors.js'
import { buildCrawlerPrompt, buildExtractorPrompt } from './prompt.js'
import { FETCH_PAGE_TOOL, READ_PDF_TOOL, REPORT_EVIDENCE_TOOL, REPORT_PAGES_TOOL, urlKey } from './tools.js'
import { BLOCKED, MODEL, generate, getClient, isConfigured, toAnalyzeError, toFunctionDeclarations } from './llm.js'

export { MODEL, isConfigured, getClient, toAnalyzeError }
export const MAX_FETCHES = Number(process.env.AGENT_MAX_FETCHES || 25)
export const MAX_PDFS = Number(process.env.AGENT_MAX_PDFS || 8)
const EXTRA_FETCHES = Number(process.env.EXTRACTOR_MAX_FETCHES || 5)
const MAX_TURNS = Number(process.env.AGENT_MAX_TURNS || 40)
const MAX_PAGE_CHARS_FOR_EXTRACTOR = 6000
// Fast mode: everything is fetched before Agent 2 starts, so it writes the evidence in ONE forced call,
// with less text and less thinking (output and thinking tokens are what take the time).
const FAST_PAGE_CHARS = 3500
const FAST_PDF_CHARS = 2500
const FAST_THINKING = process.env.EXTRACTOR_THINKING_LEVEL || 'minimal'

const COA_WORDS = /\b(coas?|certificates?|labs?|laborator(y|ies)|tests?|tested|testing|results?|reports?|batch(es)?|lot|analysis|purity|potency|third[- _]?party)\b|\.pdf\b/i
/** The store's own name, e.g. transparentlabs.com -> a pattern for "Transparent Labs" / "transparent-labs" (so a brand containing "lab" doesn't match everything). */
const brandPattern = (origin) => {
  const core = new URL(origin).hostname.replace(/^www\./, '').replace(/\.myshopify\.com$/, '').split('.')[0]
  return core.length >= 4 ? new RegExp(core.split('').map((c) => c.replace(/[^a-z0-9]/gi, '')).filter(Boolean).join('[\\s_-]*'), 'gi') : null
}
const pathOf = (url) => {
  try {
    const u = new URL(url)
    return decodeURIComponent(u.pathname + u.search)
  } catch {
    return ''
  }
}
/** "- text -> url" or 'alt="…" src=url': judged on the visible text and the URL path, never the hostname. */
const coaLink = (line, brand) => {
  const m = line.match(/^-?\s*(.*?) -> (\S+)\s*$/) || line.match(/alt="(.*?)" src=(\S+)/)
  if (!m) return false
  const words = `${m[1]} ${pathOf(m[2])}`.replace(/[_/-]+/g, ' ')
  return COA_WORDS.test(brand ? words.replace(brand, ' ') : words)
}

/** Fast mode: a shorter page for Agent 2. Main text squeezed and capped, only COA-looking links and images, site-chrome text dropped. */
export function compactPage(text, brand = null) {
  const out = []
  const main = []
  let section = 'head'
  let kept = 0
  const flushMain = () => {
    if (!main.length) return
    const squeezed = main.join(' ').replace(/\s+/g, ' ').trim()
    out.push(squeezed.length > FAST_PAGE_CHARS ? `${squeezed.slice(0, FAST_PAGE_CHARS)} [...]` : squeezed)
    main.length = 0
  }
  for (const line of text.split('\n')) {
    const h = line.match(/^== (.+) ==$/)
    if (h) {
      flushMain()
      section = h[1]
      kept = 0
      if (!/HEADER \/ NAV \/ FOOTER TEXT/.test(section)) out.push(line)
      continue
    }
    if (section === 'head' || /EMBEDDED|IFRAMES|LOT ACCESS/.test(section)) out.push(line)
    else if (/^MAIN CONTENT/.test(section)) {
      if (line.trim().length > 2) main.push(line.trim())
    } else if (/^LINKS IN MAIN/.test(section)) {
      if (coaLink(line, brand) && kept++ < 20) out.push(line)
    } else if (/^LINKS IN HEADER/.test(section) || /^IMAGES/.test(section)) {
      if (coaLink(line, brand) && kept++ < 6) out.push(line)
    }
  }
  flushMain()
  // drop section titles that ended up empty
  return out.filter((l, i) => !/^== /.test(l) || (out[i + 1] !== undefined && !/^== /.test(out[i + 1]))).join('\n')
}

/**
 * Runs one agent until it calls `finalTool`. Returns that tool's arguments.
 * handlers: { [toolName]: async (input) => ({ text } | { error }) }
 */
async function runToolLoop({ name, system, userContent, tools, handlers, finalTool, deadline, signal, log, usage, forceFirst = false, thinking }) {
  const contents = [{ role: 'user', parts: [{ text: userContent }] }]
  const functionDeclarations = toFunctionDeclarations(tools)
  let forceFinal = forceFirst // after a nudge (or from the start in fast mode), only the final tool may be called
  let nudged = false
  let retries = 0
  let turns = 0

  const nudge = (text) => {
    contents.push({ role: 'user', parts: [{ text }] })
    forceFinal = true
  }

  while (turns < MAX_TURNS) {
    if (Date.now() > deadline && !forceFinal) {
      if (nudged) break
      nudged = true
      nudge(`Time is up. Call ${finalTool} now with what you have.`)
    }

    let response
    try {
      response = await generate(
        {
        model: MODEL,
        contents,
        config: {
          systemInstruction: system,
          tools: [{ functionDeclarations }],
          toolConfig: forceFinal ? { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [finalTool] } } : undefined,
          maxOutputTokens: 16000,
          abortSignal: signal,
        },
        },
        { log, thinking },
      )
    } catch (e) {
      throw toAnalyzeError(e, log)
    }
    turns++
    usage.turns++
    const u = response.usageMetadata || {}
    usage.input += u.promptTokenCount || 0
    usage.output += (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0)
    usage.cache_read += u.cachedContentTokenCount || 0

    const candidate = response.candidates?.[0]
    if (!candidate || BLOCKED.has(candidate.finishReason) || response.promptFeedback?.blockReason) {
      throw new AnalyzeError('We couldn’t analyse this store. Please try a different one.', 422)
    }
    if (candidate.finishReason === 'MALFORMED_FUNCTION_CALL' || !candidate.content?.parts?.length) {
      // Empty or malformed tool call: ask again (up to twice), forcing the final tool.
      if (++retries > 2) break
      nudge(`Your last reply was empty or had an invalid tool call. Call ${finalTool} now with valid arguments.`)
      continue
    }
    // Keep the model's turn exactly as returned (it carries Gemini's thought signatures).
    contents.push(candidate.content)

    const calls = response.functionCalls || []
    if (!calls.length) {
      if (candidate.finishReason === 'MAX_TOKENS') throw new AnalyzeError('The analysis was cut short. Please try again.', 502)
      if (nudged) break
      nudged = true
      nudge(`You must finish by calling the ${finalTool} tool. Call it now.`)
      continue
    }

    const finalCall = calls.find((c) => c.name === finalTool)
    if (finalCall && finalCall.args && typeof finalCall.args === 'object') return finalCall.args

    // Run tools in parallel; all results go back in ONE user turn, in call order.
    const parts = await Promise.all(
      calls.map(async (c) => {
        const handler = handlers[c.name]
        const out = handler && typeof c.args?.url === 'string' ? await handler(c.args) : { error: `Unknown tool or missing url: ${c.name}` }
        log(`${name} ${c.name} ${c.args?.url ?? ''} ${out.error ? `-> ${out.error.slice(0, 80)}` : 'ok'}`)
        return { functionResponse: { id: c.id, name: c.name, response: out.error ? { error: out.error } : { output: out.text } } }
      }),
    )
    contents.push({ role: 'user', parts })
  }
  throw new AnalyzeError('The analysis did not finish. Please try again.', 502)
}

/**
 * Agent 1: explores the store and opens the relevant pages.
 * @param {{ origin: string, candidates: { text: string }, toolbox: any, deadline: number, signal?: AbortSignal, report: Function, log: Function, usage: object }} ctx
 */
export async function runCrawler({ origin, candidates, toolbox, deadline, signal, report, log, usage }) {
  const total = toolbox.limits.maxFetches
  report({ agent: 'crawler', step: 'Reading pages', done: 0, total })
  const fetchPage = async (input) => {
    const out = await toolbox.fetchPage(input)
    report({ agent: 'crawler', step: 'Reading pages', done: toolbox.state.fetches, total })
    return out
  }
  const input = await runToolLoop({
    name: 'crawler',
    system: buildCrawlerPrompt({ maxFetches: total }),
    userContent: `Inspect this store: ${origin}\n\nCandidate URLs:\n${candidates.text}`,
    tools: [FETCH_PAGE_TOOL, REPORT_PAGES_TOOL],
    handlers: { fetch_page: fetchPage },
    finalTool: 'report_pages',
    deadline,
    signal,
    log,
    usage,
  })
  report({ agent: 'crawler', step: 'Pages collected', done: total, total })
  return {
    pages: Array.isArray(input.pages) ? input.pages : [],
    coa_documents: Array.isArray(input.coa_documents) ? input.coa_documents : [],
    category_guess: input.category_guess || 'other',
    notes: Array.isArray(input.notes) ? input.notes : [],
  }
}

/** Agent 2: reads the crawled pages + COA documents and writes the evidence JSON. */
export async function runExtractor({ origin, crawl, toolbox, deadline, signal, report, log, usage }) {
  toolbox.limits.maxFetches = toolbox.state.fetches + EXTRA_FETCHES
  const docs = crawl.coa_documents
  const fast = Boolean(crawl.pdfTexts) // fast mode: everything was fetched in code already
  const brand = fast ? brandPattern(origin) : null
  const preRead = crawl.pdfTexts || new Map() // fast mode: PDFs already read in code
  const unread = docs.filter((d) => !preRead.has(d.url))
  const total = Math.max(1, Math.min(MAX_PDFS, unread.length) + 1) // + 1 for writing the evidence
  let done = 0
  report({ agent: 'extractor', step: fast ? 'Writing the evidence' : 'Reading lab reports', done, total: fast ? 1 : total })
  const counted = (fn) => async (input) => {
    const out = await fn(input)
    done = Math.min(total - 1, done + 1)
    report({ agent: 'extractor', step: 'Reading lab reports', done, total })
    return out
  }

  // Hand over every page the crawler opened (relevant ones first), each capped.
  const kindOf = new Map(crawl.pages.map((p) => [urlKey(p.url), p]))
  const pages = [...toolbox.state.pageText.entries()].sort(([a], [b]) => (kindOf.has(a) ? 0 : 1) - (kindOf.has(b) ? 0 : 1))
  const pageBlocks = pages.map(([key, text]) => {
    const meta = kindOf.get(key)
    const head = meta ? `### [${meta.kind}] ${meta.why}` : '### [other]'
    if (fast) return `${head}\n${compactPage(text, brand)}`
    return `${head}\n${text.length > MAX_PAGE_CHARS_FOR_EXTRACTOR ? `${text.slice(0, MAX_PAGE_CHARS_FOR_EXTRACTOR)}\n[... truncated]` : text}`
  })

  const userContent = [
    `Store: ${origin}`,
    `Agent 1 category guess: ${crawl.category_guess}`,
    '',
    `## COA documents found by Agent 1 (${docs.length})`,
    ...(docs.length ? docs.map((d) => `- ${d.url} (found on ${d.found_on}${d.label ? `; "${d.label}"` : ''})${preRead.has(d.url) ? ' [already read below]' : ''}`) : ['(none)']),
    '',
    ...(preRead.size
      ? [`## COA documents already read for you (${preRead.size}): do NOT call read_pdf for these`, ...[...preRead.values()].map((t) => `### PDF\n${fast && t.length > FAST_PDF_CHARS ? `${t.slice(0, FAST_PDF_CHARS)}\n[... rest of the report not shown]` : t}`), '']
      : []),
    '## Agent 1 notes',
    ...(crawl.notes.length ? crawl.notes.map((n) => `- ${n}`) : ['(none)']),
    '',
    `## Pages Agent 1 opened (${pages.length})`,
    ...pageBlocks,
    ...(fast ? ['', 'All pages and documents have already been fetched for you. Call report now with the evidence JSON.'] : []),
  ].join('\n')

  const evidence = await runToolLoop({
    name: 'extractor',
    system: buildExtractorPrompt({ maxPdfs: toolbox.limits.maxPdfs, extraFetches: EXTRA_FETCHES }),
    userContent,
    tools: fast ? [REPORT_EVIDENCE_TOOL] : [READ_PDF_TOOL, FETCH_PAGE_TOOL, REPORT_EVIDENCE_TOOL],
    handlers: fast ? {} : { read_pdf: counted(toolbox.readPdf), fetch_page: counted(toolbox.fetchPage) },
    finalTool: 'report',
    forceFirst: fast,
    thinking: fast ? FAST_THINKING : undefined,
    deadline,
    signal,
    log,
    usage,
  })
  report({ agent: 'extractor', step: 'Evidence written', done: total, total })
  return evidence
}
