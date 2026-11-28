import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_ALWAYS_ACTIVE } from '../lib/catalog.js'
import { mountToolIndex } from '../lib/gateway.js'

/**
 * Faithful miniature of DSH's `ToolRuntime` + `SystemPrompt` + `LlmRuntime`
 * scoped layer semantics to verify:
 * 1. Gateway mode (`toolUpdate === undefined`, e.g. Gemini / Strata):
 *    `tool_search` keeps `restrict` intact (100% static `tools` array, zero KV
 *    cache busting) and returns full JSON Schemas for `tool_call`.
 * 2. Native unlock mode (`toolUpdate === 'addition-only' | 'in-history'`, e.g.
 *    `deepseek-flash` / Anthropic Messages):
 *    `tool_search` dynamically lifts the per-tool `restrict` disposer so the
 *    matched tool immediately enters `tools.schemas(agent)` for DSH's native
 *    `developer: tool-addition` injection, and can be called directly!
 * 3. Mid-session `/model` switching (`native` <-> `gateway`):
 *    Switching from `deepseek-flash` to `strata/gyro-gyro-m` mid-session
 *    seamlessly shifts subsequent `tool_search` calls from native unlock to
 *    cache-safe gateway mode while keeping already-unlocked tools valid.
 * 4. Session `resume` / `fork` continuity:
 *    Tools already recorded in `session.requestHeader().tools` remain
 *    unrestricted on resume while `<deferred_tools>` stays byte-identical.
 * 5. Strict security confinement: preset-denied tools (`qq-tool-restrict`)
 *    cannot be unlocked or called through `tool_call`.
 */
function createMockHarness({
  presetId = 'standard',
  presetDenied = [],
  modelCapabilities = {},
  failSchemas = false,
} = {}) {
  const globalTools = new Map()
  const hostListeners = new Map()
  const hostDisposers = []

  function registerGlobalTool(def) {
    globalTools.set(def.name, def)
  }

  // Per-agent state (supports multiple independent `deny` sets just like DSH's AnonymousEntries!)
  const agentLayers = new Map()

  function ensureLayer(agent) {
    let layer = agentLayers.get(agent)
    if (!layer) {
      layer = {
        ownTools: new Map(),
        denyEntries: new Map(),
        sections: new Map(),
        effects: [],
      }
      if (presetDenied.length > 0) {
        layer.denyEntries.set(Symbol('preset'), new Set(presetDenied))
      }
      agentLayers.set(agent, layer)
    }
    return layer
  }

  function isDenied(layer, name) {
    for (const set of layer.denyEntries.values()) {
      if (set.has(name)) return true
    }
    return false
  }

  function visibleMap(agent) {
    const layer = ensureLayer(agent)
    const map = new Map()
    for (const [name, def] of globalTools.entries()) {
      if (!isDenied(layer, name)) map.set(name, def)
    }
    for (const [name, def] of layer.ownTools.entries()) {
      map.set(name, def)
    }
    return map
  }

  const hostTools = {
    get(name, agent) {
      if (!agent) return globalTools.get(name)
      return visibleMap(agent).get(name)
    },
    schemas(agent) {
      if (failSchemas) throw new Error('boom: a foreign tool declared a non-lossless JSON schema')
      const map = agent ? visibleMap(agent) : globalTools
      return [...map.values()]
        .map((d) => ({
          name: d.name,
          description: d.description,
          parameters: structuredClone(d.parameters),
        }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    },
    async execute(exec) {
      const def = hostTools.get(exec.name, exec.agent)
      if (!def) {
        return { isError: true, error: { message: `unknown tool "${exec.name}"` }, content: [] }
      }
      const deferred = []
      const runCtx = {
        ...exec,
        deferContext(msg) {
          deferred.push(msg)
        },
        concludeTurn() {},
      }
      const value = await def.execute(exec.arguments, runCtx)
      let content = def.output.render(exec.arguments, value)
      const baseResult = { isError: false, value, content }
      if (def.projectContent) {
        const projected = def.projectContent(runCtx, baseResult)
        if (projected !== undefined) content = projected
      }
      if (def.finalizeContent) {
        const finalized = def.finalizeContent(runCtx, { ...baseResult, content })
        if (finalized !== undefined) content = finalized
      }
      return {
        isError: false,
        value,
        content,
        additionalContexts: deferred,
      }
    },
  }

  const llmService = {
    async resolveModelInfo(provider, model) {
      const key = `${provider}/${model}`
      const cap = modelCapabilities[key] ?? {}
      return {
        provider,
        id: model,
        name: model,
        ...cap,
      }
    },
  }

  const hostCtx = {
    tools: hostTools,
    logger: { info() {}, warn() {}, debug() {} },
    get(service) {
      if (service === 'agentPresets') {
        return { composedPreset: () => presetId }
      }
      if (service === 'llm') {
        return llmService
      }
      return undefined
    },
    on(event, fn) {
      const list = hostListeners.get(event) ?? []
      list.push(fn)
      hostListeners.set(event, list)
      return () => {}
    },
    effect(fn) {
      const undo = fn()
      if (typeof undo === 'function') hostDisposers.push(undo)
      return undo
    },
    emit(event, payload) {
      for (const fn of hostListeners.get(event) ?? []) fn(payload)
    },
    unloadPlugin() {
      for (const undo of hostDisposers.splice(0)) undo()
    },
  }

  function createAgent(id, { provider = 'google', model = 'gemini-4-carbon', persistedHeaderTools } = {}) {
    let activeRoute = { provider, model }
    let headerSnapshot = persistedHeaderTools
      ? { config: { ...activeRoute }, tools: persistedHeaderTools }
      : undefined

    const agent = {
      id,
      options: activeRoute,
      session: {
        id,
        requestHeader: () => headerSnapshot,
      },
      setRoute(nextProvider, nextModel) {
        activeRoute = { provider: nextProvider, model: nextModel }
        agent.options = activeRoute
        headerSnapshot = {
          config: { ...activeRoute },
          tools: hostTools.schemas(agent),
        }
      },
      commitHeader() {
        headerSnapshot = {
          config: { ...activeRoute },
          tools: hostTools.schemas(agent),
        }
      },
    }

    const layer = ensureLayer(agent)
    agent.ctx = {
      tools: {
        restrict({ deny = [] }) {
          for (const n of deny) {
            if (layer.ownTools.has(n) || !globalTools.has(n)) {
              throw new Error(`unknown or non-restrictable tool "${n}"`)
            }
          }
          const key = Symbol('restrict')
          layer.denyEntries.set(key, new Set(deny))
          return () => {
            layer.denyEntries.delete(key)
          }
        },
        register(def) {
          if (layer.ownTools.has(def.name)) throw new Error(`duplicate "${def.name}"`)
          layer.ownTools.set(def.name, def)
          return () => {
            layer.ownTools.delete(def.name)
          }
        },
      },
      systemPrompt: {
        section(sec) {
          layer.sections.set(sec.name, sec)
          return () => {
            layer.sections.delete(sec.name)
          }
        },
      },
      effect(fn) {
        const undo = fn()
        if (typeof undo === 'function') layer.effects.push(undo)
        return undo
      },
    }
    agent.dispose = () => {
      for (const undo of layer.effects.splice(0)) undo()
      hostCtx.emit('agent/disposed', { agent })
    }
    agent.sections = () => [...layer.sections.values()]
    return agent
  }

  return { hostCtx, registerGlobalTool, createAgent }
}

function seedTools(registerGlobalTool) {
  registerGlobalTool({
    name: 'read',
    description: 'Read a UTF-8 file.',
    parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    async execute(args) {
      return `FILE:${args.file_path}`
    },
  })
  registerGlobalTool({
    name: 'pwsh',
    description: 'Run PowerShell.',
    parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    async execute(args) {
      return `EXEC:${args.command}`
    },
  })
  registerGlobalTool({
    name: 'scholar_search',
    description: 'Search OpenAlex academic papers.',
    parameters: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: { query: { type: 'string' }, limit: { type: 'integer' } },
      required: ['query'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: `Papers for ${v.q} (n=${v.n})` }] },
    async execute(args, exec) {
      exec.deferContext({ role: 'user', content: [{ type: 'text', text: 'scholar-note' }] })
      return { q: args.query, n: args.limit ?? 10 }
    },
  })
  registerGlobalTool({
    name: 'mcp__snowluma__qq_get_message_images',
    description: '获取 QQ 消息图片并以视觉图像块返回。',
    parameters: { type: 'object', properties: { key: { type: 'string' }, messageId: { type: 'string' } }, required: ['key', 'messageId'] },
    output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'fallback text' }] },
    projectContent(_exec, result) {
      return [
        { type: 'text', text: `Image from ${result.value.messageId}` },
        { type: 'image', attachment: { attachmentId: 'sha256:abc', mediaType: 'image/png', width: 512, height: 512 } },
      ]
    },
    async execute(args) {
      return { messageId: args.messageId }
    },
  })
  registerGlobalTool({
    name: 'mcp__snowluma__qq_status',
    description: '查询 QQ 在线状态。',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: `Online=${v.online}` }] },
    async execute() {
      return { online: true }
    },
  })
  registerGlobalTool({
    name: 'miro_boards',
    description: 'List Miro boards.',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'array' }, render: () => [{ type: 'text', text: 'boards: 2' }] },
    async execute() {
      return ['b1', 'b2']
    },
  })
}

describe('dsh-tool-index dual-mode (native <-> gateway) runtime & KV-cache stability', () => {
  it('uses gateway mode automatically when model has no toolUpdate (Gemini / Strata), keeping top-level tools 100% static', async () => {
    const { hostCtx, registerGlobalTool, createAgent } = createMockHarness({
      presetId: 'standard',
      modelCapabilities: {
        'google/gemini-4-carbon': {}, // toolUpdate: undefined
      },
    })
    seedTools(registerGlobalTool)

    mountToolIndex(hostCtx, {
      enabled: true,
      mode: 'auto',
      dispatchMode: 'auto',
      minFoldedTools: 3,
      alwaysActive: [...DEFAULT_ALWAYS_ACTIVE],
    })

    const agent = createAgent('sess-gateway', { provider: 'google', model: 'gemini-4-carbon' })
    hostCtx.emit('agent/created', { agent })
    agent.commitHeader()

    const step1SchemasJson = JSON.stringify(hostCtx.tools.schemas(agent))
    const step1PromptJson = JSON.stringify(agent.sections())
    assert.deepEqual(
      hostCtx.tools.schemas(agent).map((s) => s.name),
      ['pwsh', 'read', 'tool_call', 'tool_search'],
    )

    // `tool_search` detects `toolUpdate === undefined` -> chooses `gateway` mode!
    const searchRes = await hostCtx.tools.execute({
      callId: 'c1',
      name: 'tool_search',
      arguments: { names: ['scholar_search', 'qq_get_message_images'] },
      agent,
      signal: new AbortController().signal,
    })
    assert.equal(searchRes.isError, false)
    assert.equal(searchRes.value.mode, 'gateway')
    assert.deepEqual(searchRes.value.unlockedNative, [])
    assert.match(searchRes.content[0].text, /Invoke with `tool_call/)

    // Prefix KV Cache invariant: top-level `tools` did NOT mutate!
    assert.equal(JSON.stringify(hostCtx.tools.schemas(agent)), step1SchemasJson)
    assert.equal(JSON.stringify(agent.sections()), step1PromptJson)

    // Call via `tool_call` (verifying vision `projectContent` & `deferContext`)
    const callImage = await hostCtx.tools.execute({
      callId: 'c2',
      name: 'tool_call',
      arguments: { name: 'qq_get_message_images', arguments: { key: 'group:123', messageId: '999' } },
      agent,
      signal: new AbortController().signal,
    })
    assert.equal(callImage.isError, false)
    assert.equal(callImage.content[1].type, 'image')
  })

  it('automatically switches to native unlock on routes with toolUpdate (e.g. deepseek-flash), and adapts on mid-session /model switch to Strata!', async () => {
    const { hostCtx, registerGlobalTool, createAgent } = createMockHarness({
      presetId: 'standard',
      modelCapabilities: {
        'deepseek-official/deepseek-flash': {
          systemPromptUpdate: 'in-history',
          toolUpdate: 'addition-only',
        },
        'strata/gyro-gyro-m': {
          // Local OpenAI-completions engine: no mid-convo toolUpdate
        },
      },
    })
    seedTools(registerGlobalTool)

    mountToolIndex(hostCtx, {
      enabled: true,
      mode: 'auto',
      dispatchMode: 'auto',
      minFoldedTools: 3,
      alwaysActive: [...DEFAULT_ALWAYS_ACTIVE],
    })

    // Start session on `deepseek-flash`
    const agent = createAgent('sess-hybrid', {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
    })
    hostCtx.emit('agent/created', { agent })
    agent.commitHeader()

    // Initially `scholar_search` is folded (not in active schemas)
    assert.ok(!hostCtx.tools.schemas(agent).some((s) => s.name === 'scholar_search'))

    // Step 1: Model calls `tool_search` on `deepseek-flash` -> automatically chooses `native` mode!
    const nativeSearch = await hostCtx.tools.execute({
      callId: 'n1',
      name: 'tool_search',
      arguments: { names: ['scholar_search'] },
      agent,
      signal: new AbortController().signal,
    })
    assert.equal(nativeSearch.isError, false)
    assert.equal(nativeSearch.value.mode, 'native')
    assert.deepEqual(nativeSearch.value.unlockedNative, ['scholar_search'])
    assert.match(nativeSearch.content[0].text, /Unlocked 1 native tool/)

    // `scholar_search` is now in `tools.schemas(agent)` so DSH `agent-loop` emits `developer: tool-addition`
    assert.ok(hostCtx.tools.schemas(agent).some((s) => s.name === 'scholar_search'))
    // Meanwhile `miro_boards` is still folded!
    assert.ok(!hostCtx.tools.schemas(agent).some((s) => s.name === 'miro_boards'))

    // Step 2: Model calls `scholar_search` DIRECTLY (natively, no `tool_call` wrapper!)
    const directRes = await hostCtx.tools.execute({
      callId: 'n2',
      name: 'scholar_search',
      arguments: { query: 'Prefix Caching', limit: 3 },
      agent,
      signal: new AbortController().signal,
    })
    assert.equal(directRes.isError, false)
    assert.equal(directRes.content[0].text, 'Papers for Prefix Caching (n=3)')

    // Step 3: User switches `/model` mid-session to local `strata/gyro-gyro-m`!
    agent.setRoute('strata', 'gyro-gyro-m')
    const strataBaselineSchemas = JSON.stringify(hostCtx.tools.schemas(agent))

    // Now model searches for `miro_boards` on Strata -> automatically shifts to `gateway` mode!
    const gatewaySearch = await hostCtx.tools.execute({
      callId: 'n3',
      name: 'tool_search',
      arguments: { names: ['miro_boards'] },
      agent,
      signal: new AbortController().signal,
    })
    assert.equal(gatewaySearch.isError, false)
    assert.equal(gatewaySearch.value.mode, 'gateway')
    assert.deepEqual(gatewaySearch.value.unlockedNative, [])

    // Strata's KV Cache stays 100% intact (`miro_boards` was NOT added to top-level `tools`)!
    assert.equal(JSON.stringify(hostCtx.tools.schemas(agent)), strataBaselineSchemas)

    // And `miro_boards` works via `tool_call`
    const miroRes = await hostCtx.tools.execute({
      callId: 'n4',
      name: 'tool_call',
      arguments: { name: 'miro_boards', arguments: {} },
      agent,
      signal: new AbortController().signal,
    })
    assert.equal(miroRes.isError, false)
    assert.equal(miroRes.content[0].text, 'boards: 2')
  })

  it('restores previously natively-unlocked tools on session resume while keeping <deferred_tools> identical', async () => {
    const { hostCtx, registerGlobalTool, createAgent } = createMockHarness({
      presetId: 'standard',
      modelCapabilities: {
        'deepseek-official/deepseek-flash': { toolUpdate: 'addition-only' },
      },
    })
    seedTools(registerGlobalTool)

    mountToolIndex(hostCtx, {
      enabled: true,
      mode: 'auto',
      dispatchMode: 'auto',
      minFoldedTools: 3,
      alwaysActive: [...DEFAULT_ALWAYS_ACTIVE],
    })

    // Fresh session prompt baseline
    const freshAgent = createAgent('sess-fresh', {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
    })
    hostCtx.emit('agent/created', { agent: freshAgent })
    const freshIndexPrompt = freshAgent.sections()[0].text

    // Resumed session whose persisted `request/header` already had `scholar_search` unlocked
    const resumedAgent = createAgent('sess-resumed', {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
      persistedHeaderTools: [
        { name: 'pwsh' },
        { name: 'read' },
        { name: 'scholar_search' },
        { name: 'tool_call' },
        { name: 'tool_search' },
      ],
    })
    hostCtx.emit('agent/created', { agent: resumedAgent })

    // `scholar_search` stays natively active on resume, while other 3 remain folded
    const resumedNames = hostCtx.tools.schemas(resumedAgent).map((s) => s.name)
    assert.deepEqual(resumedNames, ['pwsh', 'read', 'scholar_search', 'tool_call', 'tool_search'])
    // `<deferred_tools>` section is byte-identical so system prompt never drifts on resume!
    assert.equal(resumedAgent.sections()[0].text, freshIndexPrompt)
  })

  it('never allows tool_search or tool_call to unlock/invoke tools denied by a restricted preset', async () => {
    const { hostCtx, registerGlobalTool, createAgent } = createMockHarness({
      presetId: 'sandboxed-guest',
      presetDenied: ['pwsh', 'read'],
      modelCapabilities: {
        'deepseek-official/deepseek-flash': { toolUpdate: 'addition-only' },
      },
    })
    seedTools(registerGlobalTool)

    mountToolIndex(hostCtx, {
      enabled: true,
      mode: 'auto',
      dispatchMode: 'auto',
      minFoldedTools: 3,
      excludePresets: [],
    })

    const agent = createAgent('sess-guest', {
      provider: 'deepseek-official',
      model: 'deepseek-flash',
    })
    hostCtx.emit('agent/created', { agent })

    const searchHack = await hostCtx.tools.execute({
      callId: 'hack-0',
      name: 'tool_search',
      arguments: { names: ['pwsh'] },
      agent,
      signal: new AbortController().signal,
    })
    assert.deepEqual(searchHack.value.notFound, ['pwsh'])
    assert.ok(!hostCtx.tools.schemas(agent).some((s) => s.name === 'pwsh'))

    await assert.rejects(
      () =>
        hostCtx.tools.execute({
          callId: 'hack-1',
          name: 'tool_call',
          arguments: { name: 'pwsh', arguments: { command: 'whoami' } },
          agent,
          signal: new AbortController().signal,
        }),
      /Deferred tool "pwsh" is not in <deferred_tools>/,
    )
  })

  it('degrades instead of failing agent creation when the tool-schema snapshot throws', () => {
    const { hostCtx, registerGlobalTool, createAgent } = createMockHarness({ failSchemas: true })
    seedTools(registerGlobalTool)

    mountToolIndex(hostCtx, {
      enabled: true,
      mode: 'auto',
      minFoldedTools: 3,
      alwaysActive: [...DEFAULT_ALWAYS_ACTIVE],
    })

    const agent = createAgent('sess-boom')

    // `agent/created` is serial in DSH: a throw here would abort agent creation.
    assert.doesNotThrow(() => hostCtx.emit('agent/created', { agent }))

    // Nothing was mounted, and nothing was restricted: the session starts clean.
    assert.equal(agent.sections().length, 0)
  })
})
