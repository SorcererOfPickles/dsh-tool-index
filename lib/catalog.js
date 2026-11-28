/**
 * Pure classification, grouping, BM25-lite lexical ranking, and compact index
 * rendering for folded tool schemas.
 *
 * Kept dependency-free so unit tests and token benchmarks can run directly on
 * real DSH tool snapshots without booting a full Cordis host.
 *
 * @module dsh-tool-index/catalog
 */

/** Reserved names owned by this plugin or DSH transports; never fold them. */
export const RESERVED_TOOL_NAMES = new Set([
  'run_code',
  'tool_search',
  'tool_call',
])

/** Default core tools kept directly callable in `auto` mode. */
export const DEFAULT_ALWAYS_ACTIVE = Object.freeze([
  'bash',
  'pwsh',
  'read',
  'read_image',
  'write',
  'edit',
  'str_replace_editor',
  'glob',
  'grep',
  'skill',
  'load_workspace_dependencies',
  'working_directory',
  'subagent',
  'subagent_fork',
  'send_message',
  'interrupt_agent',
  'list_agents',
  'job_list',
  'job_output',
  'job_kill',
  'todo_write',
  'ask_user_question',
  'exit_plan_mode',
  'present',
  'web_search',
  'web_fetch',
  'get_goal',
  'create_goal',
  'update_goal',
])

/**
 * Compile a `*` wildcard pattern into an anchored case-sensitive RegExp.
 * @param {string} pattern
 * @returns {RegExp}
 */
export function compileWildcard(pattern) {
  const escaped = pattern.replace(/[|\\{}()[\]^$+?.]/g, '\\$&')
  return new RegExp(`^${escaped.replaceAll('*', '.*')}$`)
}

/**
 * Test whether `name` matches any wildcard pattern in `patterns`.
 * @param {string} name
 * @param {readonly RegExp[]} patterns
 * @returns {boolean}
 */
export function matchesAny(name, patterns) {
  return patterns.some((re) => re.test(name))
}

/**
 * Estimate heuristic token count using DSH's own `CHARS_PER_TOKEN = 4` rule.
 * @param {unknown} value
 * @returns {number}
 */
export function estimateSchemaTokens(value) {
  const json = typeof value === 'string' ? value : JSON.stringify(value)
  if (!json) return 0
  return Math.ceil(json.length / 4)
}

/**
 * Derive a logical namespace group for a tool name so 25 MCP tools collapse
 * into a few readable lines instead of flooding the prompt.
 *
 * - `mcp__<server>__<tool>` -> `mcp:<server>`
 * - `*_mcp_resource*` -> `mcp-resources`
 * - `<prefix>_<rest>` where >=2 tools share `<prefix>` (excluding generic verbs) -> `<prefix>`
 * - otherwise -> `extensions`
 *
 * @param {readonly { name: string, description?: string }[]} tools
 * @returns {Map<string, { name: string, description: string }[]>}
 */
const GENERIC_VERB_PREFIXES = new Set([
  'get',
  'set',
  'list',
  'read',
  'write',
  'create',
  'update',
  'delete',
  'remove',
  'search',
  'fetch',
  'run',
  'send',
])

export function groupFoldedTools(tools) {
  const prefixCounts = new Map()
  for (const tool of tools) {
    if (tool.name.startsWith('mcp__') || tool.name.includes('mcp_resource')) continue
    const idx = tool.name.indexOf('_')
    if (idx > 0) {
      const prefix = tool.name.slice(0, idx)
      if (!GENERIC_VERB_PREFIXES.has(prefix)) {
        prefixCounts.set(prefix, (prefixCounts.get(prefix) ?? 0) + 1)
      }
    }
  }

  const groups = new Map()
  for (const tool of tools) {
    let key = 'extensions'
    if (tool.name.startsWith('mcp__')) {
      const rest = tool.name.slice(5)
      const sep = rest.indexOf('__')
      key = sep > 0 ? `mcp:${rest.slice(0, sep)}` : 'mcp'
    } else if (tool.name.includes('mcp_resource')) {
      key = 'mcp-resources'
    } else {
      const idx = tool.name.indexOf('_')
      if (idx > 0) {
        const prefix = tool.name.slice(0, idx)
        if ((prefixCounts.get(prefix) ?? 0) >= 2) key = prefix
      }
    }
    let list = groups.get(key)
    if (!list) {
      list = []
      groups.set(key, list)
    }
    list.push(tool)
  }

  return new Map([...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

/**
 * Extract the first concise sentence/clause from a tool description.
 * @param {string} description
 * @param {number} maxChars
 * @returns {string}
 */
export function summarizeDescription(description, maxChars = 72) {
  if (typeof description !== 'string') return ''
  const clean = description.replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const firstStop = clean.search(/(?:[。！？；]|[.!;](?:\s|$))/)
  const head = firstStop > 0 ? clean.slice(0, firstStop) : clean
  return head.length <= maxChars ? head : `${head.slice(0, maxChars - 1)}…`
}

/**
 * Partition an agent's currently visible schemas into `active` and `folded`.
 *
 * Security & correctness invariants:
 * 1. Only schemas ALREADY visible to this agent (`visibleSchemas`) are
 *    considered, and only names in `restrictableNames` can be hidden via
 *    `ctx.tools.restrict({ deny })`.
 * 2. Reserved names (`run_code`, `tool_search`, `tool_call`) are never folded.
 * 3. `neverFold` wins over `alwaysFold`, which wins over `alwaysActive`.
 * 4. If fewer than `minFoldedTools` would be folded, folding is skipped so
 *    small presets never pay gateway overhead for 1-2 tools.
 *
 * @param {object} input
 * @param {readonly { name: string, description: string, parameters: Record<string, unknown> }[]} input.visibleSchemas
 * @param {ReadonlySet<string>} [input.restrictableNames]
 * @param {object} [input.config]
 * @returns {{
 *   folded: { name: string, description: string, parameters: Record<string, unknown> }[],
 *   active: { name: string, description: string, parameters: Record<string, unknown> }[],
 *   skippedReason?: string
 * }}
 */
export function partitionTools({ visibleSchemas, restrictableNames, config = {} }) {
  // Never let a missing/odd schema list turn into a `TypeError` upstream; the
  // caller treats an empty `folded` list as "nothing to do this time".
  if (!Array.isArray(visibleSchemas)) {
    return {
      folded: [],
      active: [],
      skippedReason: 'visibleSchemas was not an array',
    }
  }
  const mode = config.mode ?? 'auto'
  const minFoldedTools = config.minFoldedTools ?? 3
  const alwaysActiveRe = (config.alwaysActive ?? DEFAULT_ALWAYS_ACTIVE).map(compileWildcard)
  const alwaysFoldRe = (config.alwaysFold ?? []).map(compileWildcard)
  const neverFoldRe = (config.neverFold ?? []).map(compileWildcard)

  const candidates = []
  const kept = []

  for (const schema of visibleSchemas) {
    const { name } = schema
    if (RESERVED_TOOL_NAMES.has(name)) {
      kept.push(schema)
      continue
    }
    if (restrictableNames && !restrictableNames.has(name)) {
      // Agent-own scoped registration cannot be masked by `tools.restrict()`.
      kept.push(schema)
      continue
    }
    if (matchesAny(name, neverFoldRe)) {
      kept.push(schema)
      continue
    }
    if (matchesAny(name, alwaysFoldRe)) {
      candidates.push(schema)
      continue
    }
    if (mode === 'explicit') {
      kept.push(schema)
      continue
    }
    // `auto` mode: keep `alwaysActive`, fold everything else (MCP + extensions + heavy extras)
    if (matchesAny(name, alwaysActiveRe)) {
      kept.push(schema)
    } else {
      candidates.push(schema)
    }
  }

  if (candidates.length < minFoldedTools) {
    return {
      folded: [],
      active: [...visibleSchemas],
      skippedReason: `only ${candidates.length} foldable tool(s) (< minFoldedTools=${minFoldedTools})`,
    }
  }

  return {
    folded: candidates,
    active: kept,
  }
}

/**
 * Render the compact `<deferred_tools>` prompt section.
 *
 * Format design (per `agent-experience` guidelines):
 * - Small groups (<= 4 tools): list each tool with a 1-line micro-summary so
 *   the model knows exact names immediately.
 * - Large groups (> 4 tools, e.g. 26 QQ MCP tools): list group header, count,
 *   short capability summary, and compact short names (stripping redundant
 *   `mcp__<server>__` prefix while noting the full prefix pattern) so 26 tools
 *   take ~120 tokens instead of 5,000 tokens.
 *
 * @param {readonly { name: string, description: string }[]} foldedTools
 * @param {{ maxSummaryChars?: number }} [options]
 * @returns {string}
 */
export function renderDeferredIndex(foldedTools, options = {}) {
  if (!foldedTools || foldedTools.length === 0) return ''
  const maxSummaryChars = options.maxSummaryChars ?? 68
  const sorted = [...foldedTools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const groups = groupFoldedTools(sorted)

  const lines = [
    '<deferred_tools>',
    `${sorted.length} additional tools are indexed here to save context. Their schemas are NOT loaded yet.`,
    'To use one: call `tool_search` first (by exact/short `names` or keyword `query`); follow its returned instruction (call directly if natively unlocked, or invoke via `tool_call`).',
    '',
  ]

  for (const [groupName, items] of groups.entries()) {
    if (items.length <= 4) {
      lines.push(`### ${groupName} (${items.length})`)
      for (const item of items) {
        const brief = summarizeDescription(item.description, maxSummaryChars)
        lines.push(brief ? `- \`${item.name}\`: ${brief}` : `- \`${item.name}\``)
      }
    } else {
      const mcpPrefixMatch = groupName.startsWith('mcp:') ? `mcp__${groupName.slice(4)}__` : ''
      const sampleBriefs = items
        .slice(0, 3)
        .map((t) => summarizeDescription(t.description, 32))
        .filter(Boolean)
        .join('; ')
      if (mcpPrefixMatch) {
        const shortNames = items.map((t) =>
          t.name.startsWith(mcpPrefixMatch) ? t.name.slice(mcpPrefixMatch.length) : t.name,
        )
        lines.push(
          `### ${groupName} (${items.length} tools, prefix \`${mcpPrefixMatch}*\`${sampleBriefs ? ` — ${sampleBriefs}` : ''})`,
        )
        lines.push(`- Sub-names: ${shortNames.join(', ')}`)
      } else {
        lines.push(`### ${groupName} (${items.length} tools${sampleBriefs ? ` — ${sampleBriefs}` : ''})`)
        lines.push(`- Tools: ${items.map((t) => `\`${t.name}\``).join(', ')}`)
      }
    }
  }

  lines.push('</deferred_tools>')
  return lines.join('\n')
}

/**
 * Light suffix stemmer for English words so singular/plural (`citation` <->
 * `citations`, `query` <-> `queries`) match cleanly without external NLP libs.
 * @param {string} word
 * @returns {string}
 */
function stemAscii(word) {
  if (word.length <= 3) return word
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`
  if (word.endsWith('es') && word.length > 4 && /(?:sh|ch|x|s|z)es$/.test(word)) {
    return word.slice(0, -2)
  }
  if (word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1)
  return word
}

/**
 * Tokenize English identifiers, snake_case, camelCase, and CJK bigrams/unigrams
 * for fast zero-dependency lexical search across English & Chinese tool docs.
 *
 * @param {string} text
 * @returns {string[]}
 */
export function tokenizeQuery(text) {
  if (typeof text !== 'string' || !text.trim()) return []
  const normalized = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
  const tokens = []
  for (const match of normalized.matchAll(/[a-z0-9]+|[\u4e00-\u9fff]+/g)) {
    const seg = match[0]
    if (/^[a-z0-9]+$/.test(seg)) {
      if (seg.length >= 2) {
        const stem = stemAscii(seg)
        tokens.push(stem)
        if (stem !== seg) tokens.push(seg)
      }
    } else {
      // Emit CJK 2-grams (or single char if length 1) for accurate Chinese matching
      if (seg.length === 1) {
        tokens.push(seg)
      } else {
        for (let i = 0; i < seg.length - 1; i++) {
          tokens.push(seg.slice(i, i + 2))
        }
      }
    }
  }
  return tokens
}

/**
 * Search folded tools by exact/short names and/or keyword query (BM25-style).
 *
 * Supports convenient short names for MCP tools: passing `qq_send_message`
 * automatically resolves `mcp__snowluma__qq_send_message` if unambiguous!
 *
 * @param {Map<string, { name: string, description: string, parameters: Record<string, unknown> }>} catalog
 * @param {{ names?: readonly string[], query?: string, limit?: number }} request
 * @returns {{
 *   matched: { name: string, description: string, parameters: Record<string, unknown> }[],
 *   notFound: string[]
 * }}
 */
export function searchCatalog(catalog, { names = [], query = '', limit = 8 } = {}) {
  const cappedLimit = Math.min(Math.max(Math.trunc(limit || 8), 1), 25)
  const results = new Map()
  const notFound = []

  // 1. Resolve explicit `names` (exact match, or unambiguous suffix after `__`)
  for (const raw of names) {
    if (typeof raw !== 'string') continue
    const target = raw.trim()
    if (!target) continue
    const exact = catalog.get(target)
    if (exact) {
      results.set(exact.name, exact)
      continue
    }
    const suffixMatches = []
    for (const tool of catalog.values()) {
      if (tool.name.endsWith(`__${target}`) || tool.name.toLowerCase() === target.toLowerCase()) {
        suffixMatches.push(tool)
      }
    }
    if (suffixMatches.length > 0) {
      for (const hit of suffixMatches) results.set(hit.name, hit)
    } else {
      notFound.push(target)
    }
  }

  // 2. Lexical / BM25-lite search for `query`
  const q = typeof query === 'string' ? query.trim() : ''
  if (q.length > 0) {
    const qLower = q.toLowerCase()
    const qTokens = tokenizeQuery(q)
    const docs = [...catalog.values()]
    const N = Math.max(docs.length, 1)

    // Document frequency per token
    const df = new Map()
    const docData = docs.map((tool) => {
      const nameTokens = tokenizeQuery(tool.name)
      const propNames = Object.keys(tool.parameters?.properties ?? {})
      const descTokens = tokenizeQuery(`${tool.description ?? ''} ${propNames.join(' ')}`)
      const seen = new Set([...nameTokens, ...descTokens])
      for (const tok of seen) df.set(tok, (df.get(tok) ?? 0) + 1)
      return { tool, nameTokens, descTokens }
    })

    const scored = []
    for (const { tool, nameTokens, descTokens } of docData) {
      if (results.has(tool.name)) continue
      let score = 0
      const nameLower = tool.name.toLowerCase()
      const descLower = (tool.description ?? '').toLowerCase()

      if (nameLower === qLower) score += 50
      else if (nameLower.includes(qLower)) score += 20
      else if (descLower.includes(qLower)) score += 8

      const nameSet = new Map()
      for (const t of nameTokens) nameSet.set(t, (nameSet.get(t) ?? 0) + 1)
      const descSet = new Map()
      for (const t of descTokens) descSet.set(t, (descSet.get(t) ?? 0) + 1)

      for (const qt of qTokens) {
        const idf = Math.log(1 + (N - (df.get(qt) ?? 0) + 0.5) / ((df.get(qt) ?? 0) + 0.5))
        const nTf = nameSet.get(qt) ?? 0
        const dTf = descSet.get(qt) ?? 0
        if (nTf > 0) score += idf * 4.0
        if (dTf > 0) score += idf * Math.min(dTf, 3) * 1.2
      }

      if (score > 0) scored.push({ tool, score })
    }

    scored.sort((a, b) => b.score - a.score || (a.tool.name < b.tool.name ? -1 : 1))
    for (const { tool } of scored) {
      if (results.size >= cappedLimit) break
      results.set(tool.name, tool)
    }
  }

  // If caller passed neither `names` nor `query`, return the first `cappedLimit` tools alphabetically
  if (names.length === 0 && !q) {
    for (const tool of [...catalog.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (results.size >= cappedLimit) break
      results.set(tool.name, tool)
    }
  }

  return {
    matched: [...results.values()],
    notFound,
  }
}
