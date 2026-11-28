/**
 * Dependency-free gateway tool builders (`tool_search` & `tool_call`),
 * dual-mode (`native` <-> `gateway`) route capability probing, and per-agent
 * installation logic.
 *
 * Dual-mode automatic switching (`dispatchMode: 'auto'`):
 * - When the session's active LLM route declares `toolUpdate` (`'in-history'`
 *   or `'addition-only'`, e.g. official `deepseek-flash` or Anthropic Messages),
 *   calling `tool_search` **natively unlocks** the matched tools by lifting
 *   their per-tool `restrict` disposer. DSH's `agent-loop` then automatically
 *   appends a cache-preserving `developer: tool-addition` block at the tail of
 *   the history so the model calls the real tool natively on the next step!
 * - When the active LLM route has `toolUpdate === undefined` (e.g. Gemini,
 *   OpenAI `/v1/chat/completions`, or local engines like Strata), `tool_search`
 *   keeps `restrict` intact (preventing top-level `tools` mutation and full
 *   Prefix KV Cache invalidation) and returns full JSON Schemas for `tool_call`.
 * - On session `resume` / `fork`, tools already present in the persisted
 *   `session.requestHeader().tools` are automatically kept unlocked so
 *   `ToolHistoryProjection` never diverges from active tool schemas.
 *
 * @module dsh-tool-index/gateway
 */

import {
  estimateSchemaTokens,
  partitionTools,
  renderDeferredIndex,
  searchCatalog,
} from './catalog.js'

/** Section order right after `MCP_SERVERS` (3100) so tool guidance stays grouped. */
export const DEFERRED_TOOLS_SECTION_ORDER = 3150

/**
 * Strip noisy `$schema` URI boilerplate while keeping all JSON Schema fields intact.
 */
function cleanParametersSchema(parameters) {
  if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
    return { type: 'object', properties: {} }
  }
  const { $schema: _schema, ...rest } = parameters
  return rest
}

/**
 * Resolve one unique target entry from exact name or unambiguous MCP short name.
 */
export function resolveFoldedTool(definitionsMap, rawName) {
  if (typeof rawName !== 'string' || !rawName.trim()) return undefined
  const target = rawName.trim()
  const exact = definitionsMap.get(target)
  if (exact) return exact

  // Allow unambiguous MCP short name (e.g. `qq_status` -> `mcp__snowluma__qq_status`)
  const matches = []
  for (const [fullName, entry] of definitionsMap.entries()) {
    if (fullName.endsWith(`__${target}`)) matches.push(entry)
  }
  return matches.length === 1 ? matches[0] : undefined
}

/**
 * Determine the active `{ provider, model }` route for an agent at tool-call time.
 * Reads the latest committed `request/header` first (exact route of the step
 * that emitted this tool call), falling back to `agent.options` or `agentDefaultModel`.
 *
 * @param {any} hostCtx
 * @param {any} agent
 * @returns {{ provider: string, model: string } | undefined}
 */
export function resolveActiveAgentRoute(hostCtx, agent) {
  try {
    const headerConfig = agent?.session?.requestHeader?.()?.config
    if (headerConfig?.provider && headerConfig?.model) {
      return { provider: headerConfig.provider, model: headerConfig.model }
    }
  } catch {}

  if (agent?.options?.provider && agent?.options?.model) {
    return { provider: agent.options.provider, model: agent.options.model }
  }

  try {
    const def = hostCtx.get?.('agentDefaultModel')?.currentSelection?.()
    if (def?.provider && def?.model) {
      return { provider: def.provider, model: def.model }
    }
  } catch {}

  return undefined
}

/**
 * Probe whether the agent's current LLM route supports cache-safe mid-conversation
 * tool additions (`toolUpdate: 'in-history' | 'addition-only'`).
 *
 * @param {any} hostCtx
 * @param {any} agent
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ supported: boolean, toolUpdate?: string, provider?: string, model?: string }>}
 */
export async function probeNativeToolUpdateSupport(hostCtx, agent, signal) {
  const route = resolveActiveAgentRoute(hostCtx, agent)
  if (!route) return { supported: false }

  const llm = hostCtx.get?.('llm')
  if (typeof llm?.resolveModelInfo !== 'function') {
    return { supported: false, ...route }
  }

  try {
    const info = await llm.resolveModelInfo(route.provider, route.model, signal)
    const toolUpdate = info?.toolUpdate
    const supported = toolUpdate === 'in-history' || toolUpdate === 'addition-only'
    return {
      supported,
      ...(toolUpdate ? { toolUpdate } : {}),
      provider: route.provider,
      model: route.model,
    }
  } catch {
    return { supported: false, ...route }
  }
}

/**
 * Extract tool names that were already unlocked in a resumed/forked session's
 * latest `request/header` so we keep them unrestricted and preserve DSH's
 * `ToolHistoryProjection` continuity (`active` === `available`).
 *
 * @param {any} agent
 * @returns {Set<string>}
 */
export function readPersistedHeaderToolNames(agent) {
  const names = new Set()
  try {
    const headerTools = agent?.session?.requestHeader?.()?.tools
    if (Array.isArray(headerTools)) {
      for (const t of headerTools) {
        if (t && typeof t.name === 'string') names.add(t.name)
      }
    }
  } catch {}
  return names
}

/**
 * Build the scoped `tool_search` Raw ToolDefinition with automatic dual-mode
 * (`native` unlock vs `gateway` schema inspection) switching.
 */
export function createToolSearchTool(schemasMap, controller) {
  return {
    name: 'tool_search',
    description:
      'Search or inspect tools listed in <deferred_tools>. Pass exact/short `names` or a keyword `query`. Depending on model support, matched tools are either natively unlocked for direct calling or returned with full JSON Schemas for `tool_call`.',
    parameters: {
      type: 'object',
      properties: {
        names: {
          type: 'array',
          items: { type: 'string' },
          description: 'Exact tool names (or MCP short names) from <deferred_tools> to load.',
        },
        query: {
          type: 'string',
          description: 'Keyword query (English or Chinese) to search deferred tool names and descriptions.',
        },
        limit: {
          type: 'integer',
          description: 'Max tools to match for a keyword query (1-25, default 8).',
        },
      },
    },
    isConcurrencySafe: () => true,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['mode', 'totalDeferred', 'matchedCount', 'unlockedNative', 'notFound', 'tools'],
        properties: {
          mode: { type: 'string', enum: ['native', 'gateway'] },
          totalDeferred: { type: 'integer' },
          matchedCount: { type: 'integer' },
          unlockedNative: { type: 'array', items: { type: 'string' } },
          notFound: { type: 'array', items: { type: 'string' } },
          tools: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['name', 'description', 'parameters'],
              properties: {
                name: { type: 'string' },
                description: { type: 'string' },
                parameters: {},
              },
            },
          },
        },
      },
      render(_args, value) {
        if (value.tools.length === 0) {
          const miss =
            value.notFound.length > 0
              ? `Not found in <deferred_tools>: ${value.notFound.join(', ')}. `
              : ''
          return [
            {
              type: 'text',
              text: `${miss}No matching deferred tools among ${value.totalDeferred} indexed tools. Try broader keywords or check <deferred_tools> for exact names.`,
            },
          ]
        }

        const prefix =
          value.notFound.length > 0
            ? `Note: unknown deferred tool(s): ${value.notFound.join(', ')}\n\n`
            : ''

        // Native mode: DSH's `tool-addition` injects the full wire schema into the
        // model's native tool declarations on the very next step — so we keep the
        // text confirmation ultra-compact instead of paying for the schema twice!
        if (value.mode === 'native' && value.unlockedNative.length > 0) {
          const summaryLines = value.tools.map((t) => {
            const req = Array.isArray(t.parameters?.required) && t.parameters.required.length > 0
              ? ` (required: ${t.parameters.required.join(', ')})`
              : ''
            return `- \`${t.name}\`${req}: ${t.description || '(no description)'}`
          })
          return [
            {
              type: 'text',
              text: [
                `${prefix}Unlocked ${value.unlockedNative.length} native tool(s) for this session:`,
                ...summaryLines,
                '',
                '(These tools are now natively active — call them DIRECTLY by their own tool name on your next step; `tool_call` also remains available as fallback.)',
              ].join('\n'),
            },
          ]
        }

        // Gateway mode: return complete JSON Schemas in tool_result (tail of history)
        // while keeping top-level `tools` 100% static for Prefix KV Cache stability.
        const blocks = value.tools.map((t) =>
          [
            `### ${t.name}`,
            t.description || '(no description)',
            'Parameters JSON Schema:',
            JSON.stringify(t.parameters, null, 2),
          ].join('\n'),
        )
        return [
          {
            type: 'text',
            text: `${prefix}${blocks.join('\n\n')}\n\n(Invoke with \`tool_call({ name: "<tool_name>", arguments: { ... } })\`.)`,
          },
        ]
      },
    },
    async execute(rawArgs, exec) {
      const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}
      const names = Array.isArray(args.names) ? args.names.filter((x) => typeof x === 'string') : []
      const query = typeof args.query === 'string' ? args.query : ''
      const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 8

      const { matched, notFound } = searchCatalog(schemasMap, { names, query, limit })
      const useNative = await controller.shouldUnlockNative(exec?.signal)

      const unlockedNative = []
      if (useNative && matched.length > 0) {
        for (const t of matched) {
          if (controller.unlockTool(t.name)) {
            unlockedNative.push(t.name)
          }
        }
      }

      return {
        mode: useNative ? 'native' : 'gateway',
        totalDeferred: controller.totalFoldedCount(),
        matchedCount: matched.length,
        unlockedNative,
        notFound,
        tools: matched.map((t) => ({
          name: t.name,
          description: t.description ?? '',
          parameters: cleanParametersSchema(t.parameters),
        })),
      }
    },
    presentCall(args) {
      if (!args || typeof args !== 'object') return undefined
      const label =
        Array.isArray(args.names) && args.names.length > 0
          ? args.names.join(', ')
          : typeof args.query === 'string' && args.query
            ? `"${args.query}"`
            : 'all'
      return {
        card: 'generic',
        kind: 'search',
        title: `Search deferred tools: ${label}`,
      }
    },
  }
}

/**
 * Build the scoped `tool_call` gateway Raw ToolDefinition.
 * Always remains registered as a universal fallback — even if a tool was
 * unlocked natively and the user later switches `/model` mid-session.
 */
export function createToolCallGateway(definitionsMap) {
  /** @type {WeakMap<object, { content: any[] }>} */
  const projectedContents = new WeakMap()
  /** @type {WeakMap<object, { content: any[] }>} */
  const finalizedContents = new WeakMap()

  return {
    name: 'tool_call',
    description:
      'Invoke a deferred tool from <deferred_tools> (after checking its schema with `tool_search` when in gateway mode). Pass the target tool `name` and its JSON `arguments` object.',
    parameters: {
      type: 'object',
      required: ['name'],
      properties: {
        name: {
          type: 'string',
          description: 'Exact tool name from <deferred_tools> (e.g. "scholar_search" or "mcp__...").',
        },
        arguments: {
          type: 'object',
          description: 'JSON object of arguments matching the target tool parameter schema (defaults to {}).',
        },
      },
    },
    isConcurrencySafe(args) {
      const target = resolveFoldedTool(definitionsMap, args?.name)
      if (!target?.definition?.isConcurrencySafe) return false
      try {
        return target.definition.isConcurrencySafe(args?.arguments ?? {}) === true
      } catch {
        return false
      }
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['tool', 'content'],
        properties: {
          tool: { type: 'string' },
          content: { type: 'array', items: {} },
          rawValue: {},
        },
      },
      render(_args, value) {
        return Array.isArray(value.content) && value.content.length > 0
          ? value.content
          : [{ type: 'text', text: JSON.stringify(value.rawValue ?? null, null, 2) }]
      },
    },
    projectContent(exec, result) {
      const entry = projectedContents.get(exec)
      projectedContents.delete(exec)
      if (!entry || result.isError) return undefined
      return entry.content
    },
    finalizeContent(exec) {
      const entry = finalizedContents.get(exec)
      finalizedContents.delete(exec)
      if (!entry) return undefined
      return entry.content
    },
    async execute(rawArgs, exec) {
      if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs) || typeof rawArgs.name !== 'string') {
        throw new Error('invalid arguments: "name" (string) is required')
      }
      const entry = resolveFoldedTool(definitionsMap, rawArgs.name)
      if (!entry) {
        const available = [...definitionsMap.keys()].sort()
        const hint =
          available.length <= 20
            ? `Indexed tools: ${available.join(', ')}`
            : `Call tool_search({ query: "..." }) to list matching names among ${available.length} indexed tools.`
        throw new Error(
          `Deferred tool "${rawArgs.name}" is not in <deferred_tools> (if it is an active core tool, call it directly; otherwise check its name). ${hint}`,
        )
      }

      const { definition } = entry
      const callArgs = rawArgs.arguments === undefined ? {} : rawArgs.arguments
      if (typeof callArgs !== 'object' || callArgs === null || Array.isArray(callArgs)) {
        throw new Error(`tool_call arguments for "${definition.name}" must be a JSON object`)
      }

      const subExec = {
        ...exec,
        name: definition.name,
        arguments: callArgs,
      }

      const rawValue = await definition.execute(callArgs, subExec)
      const rendered = definition.output.render(callArgs, rawValue)

      if (typeof definition.projectContent === 'function') {
        const syntheticResult = {
          isError: false,
          value: rawValue,
          content: rendered,
        }
        const projected = definition.projectContent(subExec, syntheticResult)
        if (projected !== undefined) {
          projectedContents.set(exec, { content: projected })
        }
      }
      if (typeof definition.finalizeContent === 'function') {
        const syntheticResult = {
          isError: false,
          value: rawValue,
          content: rendered,
        }
        const finalized = definition.finalizeContent(subExec, syntheticResult)
        if (finalized !== undefined) {
          finalizedContents.set(exec, { content: finalized })
        }
      }

      const safeTextContent = rendered.map((block) =>
        block?.type === 'text'
          ? { type: 'text', text: String(block.text ?? '') }
          : { type: 'text', text: `[${block?.type ?? 'content'} block]` },
      )

      return {
        tool: definition.name,
        content: safeTextContent,
        ...(rawValue !== undefined ? { rawValue } : {}),
      }
    },
    presentCall(args) {
      if (!args || typeof args !== 'object') return undefined
      const entry = resolveFoldedTool(definitionsMap, args?.name)
      if (entry?.definition?.presentCall) {
        try {
          const custom = entry.definition.presentCall(args?.arguments ?? {})
          if (custom) return custom
        } catch {}
      }
      return {
        card: 'generic',
        kind: 'execute',
        title: `Call deferred tool: ${args?.name ?? 'unknown'}`,
        rawInput: args?.arguments,
      }
    },
  }
}

/**
 * Check whether an agent's session is still blank (has not started turn 1 yet),
 * meaning re-applying tool folding will NOT invalidate any Prefix KV Cache.
 */
function isBlankUnstartedAgent(ctx, agent) {
  try {
    if (agent?.session?.requestHeader?.() !== undefined) return false
    const projections = ctx.get?.('sessionProjections')
    const boundary = projections?.stateOf?.(agent?.session, 'turnBoundary')
    if (boundary && (boundary.openTurnStartSeq !== null || boundary.lastTurn > 0)) {
      return false
    }
    return true
  } catch {
    return false
  }
}

/**
 * Mount the `dsh-tool-index` lifecycle on a Cordis host context.
 * Accepts either a plain `config` object or a dynamic `{ getEffective(), subscribe() }` store.
 */
export function mountToolIndex(ctx, configOrStore = {}) {
  const isStore =
    configOrStore &&
    typeof configOrStore === 'object' &&
    typeof configOrStore.getEffective === 'function'
  const readConfig = () => (isStore ? configOrStore.getEffective() : configOrStore)

  const agentCleanups = new Map()

  function detachAgent(agent) {
    const cleanup = agentCleanups.get(agent)
    if (!cleanup) return
    agentCleanups.delete(agent)
    try {
      cleanup()
    } catch {}
  }

  function installForAgent(agent) {
    detachAgent(agent)

    const config = readConfig()
    if (config.enabled === false) return

    const dispatchMode = config.dispatchMode ?? 'auto'

    try {
      const presetService = ctx.get?.('agentPresets')
      const presetId = presetService?.composedPreset?.(agent.ctx)
      if (presetId && (config.excludePresets ?? []).includes(presetId)) {
        return
      }
    } catch {}

    // `agent/created` is a serial event: a throw here fails agent creation
    // outright. Snapshotting the schema list validates every third-party
    // registration's JSON, so one malformed tool from another plugin could
    // otherwise take the whole session down. Degrade instead of propagating:
    // leave the tool surface untouched and let the session start.
    let preSchemas
    try {
      preSchemas = ctx.tools.schemas(agent)
    } catch (err) {
      ctx.logger?.warn?.(
        `[dsh-tool-index] agent ${agent.id}: tool schema snapshot failed, leaving tools untouched: ${String(err)}`,
      )
      return
    }
    if (!Array.isArray(preSchemas)) return
    if (preSchemas.some((s) => s.name === 'run_code')) return

    const restrictableNames = new Set()
    const capturedDefinitions = new Map()

    for (const schema of preSchemas) {
      const def = ctx.tools.get(schema.name, agent)
      if (!def) continue
      capturedDefinitions.set(schema.name, { schema, definition: def })
      restrictableNames.add(schema.name)
    }

    const { folded, skippedReason } = partitionTools({
      visibleSchemas: preSchemas,
      restrictableNames,
      config,
    })

    if (folded.length === 0) {
      if (config.logSavings && skippedReason) {
        ctx.logger?.debug?.(`[dsh-tool-index] agent ${agent.id}: skipped (${skippedReason})`)
      }
      return
    }

    // Resume / fork continuity: if this session already has a committed
    // `request/header` (resumed/forked session), keep any previously unlocked
    // folded tool unrestricted so DSH's `ToolHistoryProjection` stays intact.
    const persistedActiveNames = readPersistedHeaderToolNames(agent)
    const hasPersistedHeader = persistedActiveNames.size > 0

    /** @type {Map<string, () => void>} per-tool restriction disposers for granular native unlock */
    const perToolRestricters = new Map()
    const otherDisposers = []
    const allFoldedSchemas = []
    const foldedDefsMap = new Map()
    const foldedSchemasMap = new Map()

    for (const schema of folded) {
      const entry = capturedDefinitions.get(schema.name)
      if (!entry) continue

      const alreadyUnlockedInHistory = hasPersistedHeader && persistedActiveNames.has(schema.name)
      if (alreadyUnlockedInHistory) {
        // Still keep it in `foldedDefsMap` & `foldedSchemasMap` so `tool_search` /
        // `tool_call` know about it, and keep `<deferred_tools>` byte-identical!
        allFoldedSchemas.push(schema)
        foldedDefsMap.set(schema.name, entry)
        foldedSchemasMap.set(schema.name, schema)
        continue
      }

      try {
        const unrestrict = agent.ctx.tools.restrict({ deny: [schema.name] })
        perToolRestricters.set(schema.name, unrestrict)
        allFoldedSchemas.push(schema)
        foldedDefsMap.set(schema.name, entry)
        foldedSchemasMap.set(schema.name, schema)
      } catch {
        // Non-restrictable agent-local tool stays active
      }
    }

    if (allFoldedSchemas.length < (config.minFoldedTools ?? 3)) {
      for (const undo of perToolRestricters.values()) {
        try {
          undo()
        } catch {}
      }
      perToolRestricters.clear()
      return
    }

    const indexText = renderDeferredIndex(allFoldedSchemas)
    const beforeTokens = estimateSchemaTokens(preSchemas)

    const controller = {
      totalFoldedCount: () => allFoldedSchemas.length,
      async shouldUnlockNative(signal) {
        if (dispatchMode === 'gateway') return false
        if (dispatchMode === 'native') return true
        // `auto`: dynamically inspect the active model's `toolUpdate` capability!
        const probe = await probeNativeToolUpdateSupport(ctx, agent, signal)
        return probe.supported
      },
      unlockTool(toolName) {
        const unrestrict = perToolRestricters.get(toolName)
        if (!unrestrict) {
          // Already unlocked earlier in this session (or on resume)
          return foldedDefsMap.has(toolName)
        }
        perToolRestricters.delete(toolName)
        try {
          unrestrict()
          ctx.logger?.info?.(`[dsh-tool-index] session ${agent.id}: natively unlocked "${toolName}" via DSH toolUpdate`)
          return true
        } catch {
          return false
        }
      },
    }

    const searchTool = createToolSearchTool(foldedSchemasMap, controller)
    const callTool = createToolCallGateway(foldedDefsMap)

    try {
      otherDisposers.push(agent.ctx.tools.register(searchTool))
      otherDisposers.push(agent.ctx.tools.register(callTool))
      otherDisposers.push(
        agent.ctx.systemPrompt.section({
          name: 'dsh-tool-index:deferred-catalog',
          order: DEFERRED_TOOLS_SECTION_ORDER,
          interpolate: false,
          text: indexText,
        }),
      )
    } catch (err) {
      for (const d of otherDisposers.splice(0)) {
        try {
          d()
        } catch {}
      }
      for (const undo of perToolRestricters.values()) {
        try {
          undo()
        } catch {}
      }
      perToolRestricters.clear()
      ctx.logger?.warn?.(`[dsh-tool-index] failed to mount on agent ${agent.id}: ${String(err)}`)
      return
    }

    if (config.logSavings) {
      const afterSchemas = ctx.tools.schemas(agent)
      const afterTokens = estimateSchemaTokens(afterSchemas)
      const indexTokens = estimateSchemaTokens(indexText)
      const netSaved = beforeTokens - (afterTokens + indexTokens)
      ctx.logger?.info?.(
        `[dsh-tool-index] session ${agent.id} (dispatchMode=${dispatchMode}): folded ${perToolRestricters.size}/${preSchemas.length} tools | schemas ${beforeTokens} -> ${afterTokens} tok + index ${indexTokens} tok (net saved ~${netSaved} tok/turn)`,
      )
    }

    let cleaned = false
    const cleanupAll = () => {
      if (cleaned) return
      cleaned = true
      agentCleanups.delete(agent)
      for (let i = otherDisposers.length - 1; i >= 0; i--) {
        try {
          otherDisposers[i]()
        } catch {}
      }
      otherDisposers.length = 0
      for (const undo of perToolRestricters.values()) {
        try {
          undo()
        } catch {}
      }
      perToolRestricters.clear()
    }

    agent.ctx.effect(() => cleanupAll, 'dsh-tool-index:agent')
    agentCleanups.set(agent, cleanupAll)
  }

  ctx.on('agent/created', ({ agent }) => {
    installForAgent(agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    detachAgent(agent)
  })

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'agent-preset/selected') return
    const agents = ctx.get?.('agents')
    const agent = agents?.get?.(session.id)
    if (!agent) return
    installForAgent(agent)
  })

  // When the user edits settings in the Web UI, hot-reapply ONLY to blank
  // unstarted sessions (e.g. an open "New Chat" tab), leaving active multi-turn
  // conversations untouched so their Prefix KV Cache never busts mid-chat!
  const unsubscribeStore =
    isStore && typeof configOrStore.subscribe === 'function'
      ? configOrStore.subscribe(() => {
          const liveAgents = ctx.get?.('agents')?.list?.() ?? []
          for (const agent of liveAgents) {
            if (isBlankUnstartedAgent(ctx, agent)) {
              installForAgent(agent)
            }
          }
        })
      : null

  ctx.effect(
    () => () => {
      unsubscribeStore?.()
      for (const cleanup of [...agentCleanups.values()]) {
        cleanup()
      }
      agentCleanups.clear()
    },
    'dsh-tool-index:host',
  )
}
