/**
 * Persistent user-preference store and live Token Budget Analyzer for the
 * `dsh-tool-index` Web Settings Panel.
 *
 * Why a dedicated JSON file (`~/.dsh/tool-index.json`) + HTTP route?
 * - DSH's built-in `settings` Remote wire only serves a hardcoded allowlist of
 *   first-party namespaces (`agent-loop`, `shell`, etc.).
 * - Storing UI overrides in `~/.dsh/tool-index.json` survives bundle upgrades,
 *   hot-applies immediately to both future sessions AND blank unstarted
 *   sessions, and needs zero manual YAML editing.
 *
 * @module dsh-tool-index/settings-store
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_ALWAYS_ACTIVE,
  RESERVED_TOOL_NAMES,
  estimateSchemaTokens,
  groupFoldedTools,
  partitionTools,
  renderDeferredIndex,
  summarizeDescription,
} from './catalog.js'

export const STATUS_ROUTE_PATH = '/api/tool-index/status'
export const CONFIG_ROUTE_PATH = '/api/tool-index/config'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const MAX_BODY_BYTES = 256 * 1024

export function defaultSettingsPath() {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(dshHome, 'tool-index.json')
}

/**
 * Validate and normalize user-editable UI overrides.
 */
export function normalizeOverrides(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}

  if (typeof src.enabled === 'boolean') out.enabled = src.enabled
  if (src.mode === 'auto' || src.mode === 'explicit') out.mode = src.mode
  if (src.dispatchMode === 'auto' || src.dispatchMode === 'gateway' || src.dispatchMode === 'native') {
    out.dispatchMode = src.dispatchMode
  }
  if (typeof src.minFoldedTools === 'number' && Number.isInteger(src.minFoldedTools) && src.minFoldedTools >= 1) {
    out.minFoldedTools = Math.min(src.minFoldedTools, 200)
  }
  if (Array.isArray(src.alwaysFold)) {
    out.alwaysFold = [...new Set(src.alwaysFold.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))]
  }
  if (Array.isArray(src.neverFold)) {
    out.neverFold = [...new Set(src.neverFold.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))]
  }

  return out
}

/**
 * Merge base Cordis YAML `Config` with persisted UI overrides.
 * UI overrides take precedence when present; resetting clears the override file.
 */
export function mergeEffectiveConfig(baseConfig = {}, uiOverrides = {}) {
  const base = {
    enabled: baseConfig.enabled ?? true,
    mode: baseConfig.mode ?? 'auto',
    dispatchMode: baseConfig.dispatchMode ?? 'auto',
    minFoldedTools: baseConfig.minFoldedTools ?? 3,
    excludePresets: Array.isArray(baseConfig.excludePresets)
      ? [...baseConfig.excludePresets]
      : ['minimal', 'ptc', 'qq-chat', 'qq-chat-v2'],
    alwaysActive: Array.isArray(baseConfig.alwaysActive)
      ? [...baseConfig.alwaysActive]
      : [...DEFAULT_ALWAYS_ACTIVE],
    alwaysFold: Array.isArray(baseConfig.alwaysFold) ? [...baseConfig.alwaysFold] : [],
    neverFold: Array.isArray(baseConfig.neverFold) ? [...baseConfig.neverFold] : [],
    logSavings: baseConfig.logSavings ?? true,
  }

  const norm = normalizeOverrides(uiOverrides)
  return {
    ...base,
    ...(norm.enabled !== undefined ? { enabled: norm.enabled } : {}),
    ...(norm.mode !== undefined ? { mode: norm.mode } : {}),
    ...(norm.dispatchMode !== undefined ? { dispatchMode: norm.dispatchMode } : {}),
    ...(norm.minFoldedTools !== undefined ? { minFoldedTools: norm.minFoldedTools } : {}),
    ...(norm.alwaysFold !== undefined ? { alwaysFold: norm.alwaysFold } : {}),
    ...(norm.neverFold !== undefined ? { neverFold: norm.neverFold } : {}),
  }
}

/**
 * Small file-backed store for UI overrides with in-process change listeners.
 */
export class ToolIndexSettingsStore {
  /** @param {{ filePath?: string, baseConfig?: object }} [options] */
  constructor(options = {}) {
    this.filePath = options.filePath || defaultSettingsPath()
    this.baseConfig = options.baseConfig ?? {}
    this.listeners = new Set()
    this.overrides = this._readFromDisk()
  }

  _readFromDisk() {
    try {
      if (!fs.existsSync(this.filePath)) return {}
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'))
      return normalizeOverrides(raw)
    } catch {
      return {}
    }
  }

  _writeToDisk(nextOverrides) {
    const clean = normalizeOverrides(nextOverrides)
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    if (Object.keys(clean).length === 0) {
      try {
        fs.rmSync(this.filePath, { force: true })
      } catch {}
    } else {
      const tmp = `${this.filePath}.tmp-${process.pid}`
      fs.writeFileSync(tmp, JSON.stringify(clean, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
      fs.renameSync(tmp, this.filePath)
    }
    this.overrides = clean
  }

  setBaseConfig(nextBase) {
    this.baseConfig = nextBase ?? {}
    this._emit()
  }

  getOverrides() {
    return structuredClone(this.overrides)
  }

  getEffective() {
    return mergeEffectiveConfig(this.baseConfig, this.overrides)
  }

  /**
   * Apply a partial UI update or high-level tool/group placement action.
   *
   * Supported patch shapes:
   * - Scalar fields: `{ enabled, mode, dispatchMode, minFoldedTools, alwaysFold, neverFold }`
   * - `{ reset: true }`: clear all UI overrides back to `cordis.patch.yml` defaults
   * - `{ setToolsState: { names: string[], target: 'active' | 'folded' | 'auto' } }`:
   *   one-click group or per-tool toggle from the UI!
   */
  update(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('patch must be a JSON object')
    }

    if (patch.reset === true) {
      this._writeToDisk({})
      this._emit()
      return this.getEffective()
    }

    const effectiveBefore = this.getEffective()
    let alwaysFold = new Set(this.overrides.alwaysFold ?? effectiveBefore.alwaysFold)
    let neverFold = new Set(this.overrides.neverFold ?? effectiveBefore.neverFold)

    if (patch.setToolsState && typeof patch.setToolsState === 'object') {
      const { names, target } = patch.setToolsState
      if (!Array.isArray(names) || !['active', 'folded', 'auto'].includes(target)) {
        throw new Error('setToolsState requires names[] and target ("active" | "folded" | "auto")')
      }
      for (const rawName of names) {
        if (typeof rawName !== 'string') continue
        const toolName = rawName.trim()
        if (!toolName || RESERVED_TOOL_NAMES.has(toolName)) continue
        alwaysFold.delete(toolName)
        neverFold.delete(toolName)
        if (target === 'active') {
          neverFold.add(toolName)
        } else if (target === 'folded') {
          alwaysFold.add(toolName)
        }
      }
    }

    const next = {
      ...this.overrides,
      ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(patch.mode === 'auto' || patch.mode === 'explicit' ? { mode: patch.mode } : {}),
      ...(patch.dispatchMode === 'auto' || patch.dispatchMode === 'gateway' || patch.dispatchMode === 'native'
        ? { dispatchMode: patch.dispatchMode }
        : {}),
      ...(typeof patch.minFoldedTools === 'number' ? { minFoldedTools: patch.minFoldedTools } : {}),
      ...(Array.isArray(patch.alwaysFold) ? { alwaysFold: patch.alwaysFold } : {}),
      ...(Array.isArray(patch.neverFold) ? { neverFold: patch.neverFold } : {}),
      ...(patch.setToolsState
        ? {
            alwaysFold: [...alwaysFold].sort(),
            neverFold: [...neverFold].sort(),
          }
        : {}),
    }

    this._writeToDisk(next)
    this._emit()
    return this.getEffective()
  }

  subscribe(fn) {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }

  _emit() {
    for (const fn of this.listeners) {
      try {
        fn(this.getEffective())
      } catch {}
    }
  }
}

/**
 * Collect all candidate tool schemas for a target preset (`standard` by default)
 * so the Settings UI shows accurate real-world numbers (including preset-mounted
 * coding tools like `read`, `pwsh`, `subagent`, plus all global MCP servers!).
 */
export async function collectCatalogSchemas(ctx, presetId = 'standard') {
  const presetService = ctx.get?.('agentPresets')
  if (typeof presetService?.acquireScope === 'function') {
    let lease
    try {
      lease = await presetService.acquireScope(presetId)
      const schemas = ctx.tools.schemas(lease.key)
      return schemas.filter((s) => !RESERVED_TOOL_NAMES.has(s.name))
    } catch {
      // Fall through to global schemas if preset is absent
    } finally {
      if (lease && typeof lease[Symbol.asyncDispose] === 'function') {
        try {
          await lease[Symbol.asyncDispose]()
        } catch {}
      }
    }
  }
  return ctx.tools.schemas().filter((s) => !RESERVED_TOOL_NAMES.has(s.name))
}

/**
 * Classify a tool into a clean UI group (Core vs MCP vs Plugin namespaces).
 */
function classifyDisplayGroup(toolName, coreSet) {
  if (toolName.startsWith('mcp__')) {
    const rest = toolName.slice(5)
    const sep = rest.indexOf('__')
    return {
      id: sep > 0 ? `mcp:${rest.slice(0, sep)}` : 'mcp',
      kind: 'mcp',
    }
  }
  if (toolName.includes('mcp_resource')) {
    return { id: 'mcp-resources', kind: 'extension' }
  }
  if (coreSet.has(toolName)) {
    return { id: 'core (built-in)', kind: 'core' }
  }
  const idx = toolName.indexOf('_')
  if (idx > 0) {
    const prefix = toolName.slice(0, idx)
    if (!['get', 'set', 'list', 'read', 'write', 'create', 'update', 'delete'].includes(prefix)) {
      return { id: prefix, kind: 'extension' }
    }
  }
  return { id: 'extensions', kind: 'extension' }
}

/**
 * Build the complete Token Budget & Grouping Dashboard snapshot for the UI.
 */
export async function buildDashboardStatus(ctx, store, options = {}) {
  const effective = store.getEffective()
  const overrides = store.getOverrides()
  const presetId = options.presetId || 'standard'
  const allSchemas = await collectCatalogSchemas(ctx, presetId)

  // Compute default auto disposition vs user override per tool
  const defaultPartition = partitionTools({
    visibleSchemas: allSchemas,
    config: {
      ...effective,
      alwaysFold: [],
      neverFold: [],
    },
  })
  const defaultFoldedNames = new Set(defaultPartition.folded.map((s) => s.name))

  const currentPartition = effective.enabled
    ? partitionTools({ visibleSchemas: allSchemas, config: effective })
    : { active: [...allSchemas], folded: [], skippedReason: 'plugin disabled' }

  const activeSet = new Set(currentPartition.active.map((s) => s.name))
  const foldedSet = new Set(currentPartition.folded.map((s) => s.name))
  const alwaysFoldSet = new Set(effective.alwaysFold ?? [])
  const neverFoldSet = new Set(effective.neverFold ?? [])
  const coreSet = new Set(DEFAULT_ALWAYS_ACTIVE)

  // Estimate gateway schema + `<deferred_tools>` overhead when folding is active
  const gatewayOverheadTokens = currentPartition.folded.length > 0 ? 225 : 0
  const indexText =
    currentPartition.folded.length > 0 ? renderDeferredIndex(currentPartition.folded) : ''
  const indexTokens = indexText ? estimateSchemaTokens(indexText) : 0

  const beforeTokens = estimateSchemaTokens(allSchemas)
  const activeTokens = estimateSchemaTokens(currentPartition.active)
  const afterTotalTokens =
    currentPartition.folded.length > 0
      ? activeTokens + gatewayOverheadTokens + indexTokens
      : beforeTokens
  const netSavedTokens = Math.max(0, beforeTokens - afterTotalTokens)
  const savedPercent =
    beforeTokens > 0 ? Number(((netSavedTokens / beforeTokens) * 100).toFixed(1)) : 0

  // Probe default model's native `toolUpdate` support so the UI can show a live badge!
  let defaultModelRoute = null
  try {
    const sel = ctx.get?.('agentDefaultModel')?.currentSelection?.()
    if (sel?.provider && sel?.model) {
      const llm = ctx.get?.('llm')
      const info = await llm?.resolveModelInfo?.(sel.provider, sel.model)
      const toolUpdate = info?.toolUpdate ?? null
      defaultModelRoute = {
        provider: sel.provider,
        model: sel.model,
        toolUpdate,
        resolvedDispatch:
          effective.dispatchMode === 'gateway'
            ? 'gateway'
            : effective.dispatchMode === 'native'
              ? 'native'
              : toolUpdate
                ? 'native'
                : 'gateway',
      }
    }
  } catch {}

  // Group tools and compute per-group token budgets
  const groupMap = new Map()
  for (const schema of allSchemas) {
    const { id: groupId, kind } = classifyDisplayGroup(schema.name, coreSet)
    let group = groupMap.get(groupId)
    if (!group) {
      group = {
        id: groupId,
        kind,
        totalTokens: 0,
        activeCount: 0,
        foldedCount: 0,
        tools: [],
      }
      groupMap.set(groupId, group)
    }
    const tokens = estimateSchemaTokens(schema)
    const isFolded = foldedSet.has(schema.name)
    const overrideState = neverFoldSet.has(schema.name)
      ? 'active'
      : alwaysFoldSet.has(schema.name)
        ? 'folded'
        : 'auto'
    const autoDefaultState = defaultFoldedNames.has(schema.name) ? 'folded' : 'active'

    group.totalTokens += tokens
    if (isFolded) group.foldedCount += 1
    else group.activeCount += 1

    group.tools.push({
      name: schema.name,
      summary: summarizeDescription(schema.description, 84),
      tokens,
      effectiveState: isFolded ? 'folded' : 'active',
      overrideState,
      autoDefaultState,
    })
  }

  // Sort groups: largest token consumers first (putting MCP/bloat right at the top!)
  const groups = [...groupMap.values()]
    .map((g) => ({
      ...g,
      tools: g.tools.sort((a, b) => b.tokens - a.tokens || (a.name < b.name ? -1 : 1)),
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || (a.id < b.id ? -1 : 1))

  return {
    presetId,
    hasOverrides: Object.keys(overrides).length > 0,
    config: {
      enabled: effective.enabled,
      mode: effective.mode,
      dispatchMode: effective.dispatchMode,
      minFoldedTools: effective.minFoldedTools,
      alwaysFold: effective.alwaysFold,
      neverFold: effective.neverFold,
    },
    defaultModelRoute,
    metrics: {
      totalTools: allSchemas.length,
      activeTools: currentPartition.active.length + (currentPartition.folded.length > 0 ? 2 : 0),
      foldedTools: currentPartition.folded.length,
      beforeTokens,
      activeSchemaTokens: activeTokens + gatewayOverheadTokens,
      indexTokens,
      afterTotalTokens,
      netSavedTokens,
      savedPercent,
      skippedReason: currentPartition.skippedReason ?? null,
    },
    groups,
    indexPreview: indexText,
  }
}

/**
 * Security gate matching DSH's authenticated loopback check (`connection.requestRejection`).
 */
function checkRequestAllowed(ctx, req) {
  const connection = ctx.get?.('connection')
  if (typeof connection?.requestRejection === 'function') {
    try {
      return connection.requestRejection(req)
    } catch {
      return 403
    }
  }
  const hostHeader = req.headers?.host ?? ''
  const hostName = hostHeader.split(':')[0]
  if (!LOOPBACK_HOSTS.has(hostName)) return 403
  if (req.headers?.['sec-fetch-site'] === 'cross-site') return 403
  return undefined
}

async function readJsonBody(req) {
  const chunks = []
  let received = 0
  for await (const chunk of req) {
    received += chunk.length
    if (received > MAX_BODY_BYTES) {
      const err = new Error('request body too large')
      err.statusCode = 413
      throw err
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text.trim() ? JSON.parse(text) : {}
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

/**
 * Register `/api/tool-index/status` (GET) and `/api/tool-index/config` (GET/POST)
 * when `webServer` is present in the profile.
 */
export function registerWebRoutes(ctx, store) {
  ctx.inject(['webServer'], (webCtx) => {
    const disposeStatus = webCtx.webServer.register({
      kind: 'exact',
      path: STATUS_ROUTE_PATH,
      handler: async (req, res) => {
        const rejection = checkRequestAllowed(webCtx, req)
        if (rejection !== undefined) {
          res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8' })
          res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
          return
        }
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'method not allowed' })
          return
        }
        try {
          const url = new URL(req.url ?? '/', 'http://127.0.0.1')
          const presetId = url.searchParams.get('preset') || 'standard'
          const status = await buildDashboardStatus(webCtx, store, { presetId })
          sendJson(res, 200, status)
        } catch (err) {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) })
        }
      },
    })

    const disposeConfig = webCtx.webServer.register({
      kind: 'exact',
      path: CONFIG_ROUTE_PATH,
      handler: async (req, res) => {
        const rejection = checkRequestAllowed(webCtx, req)
        if (rejection !== undefined) {
          res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8' })
          res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
          return
        }
        try {
          if (req.method === 'GET') {
            sendJson(res, 200, {
              effective: store.getEffective(),
              overrides: store.getOverrides(),
            })
            return
          }
          if (req.method === 'POST') {
            const patch = await readJsonBody(req)
            store.update(patch)
            const status = await buildDashboardStatus(webCtx, store, {
              presetId: typeof patch.presetId === 'string' ? patch.presetId : 'standard',
            })
            sendJson(res, 200, status)
            return
          }
          sendJson(res, 405, { error: 'method not allowed' })
        } catch (err) {
          const code = err?.statusCode === 413 ? 413 : 400
          sendJson(res, code, { error: err instanceof Error ? err.message : String(err) })
        }
      },
    })

    webCtx.effect(
      () => () => {
        try {
          disposeStatus?.()
        } catch {}
        try {
          disposeConfig?.()
        } catch {}
      },
      'dsh-tool-index:web-routes',
    )
  })
}
