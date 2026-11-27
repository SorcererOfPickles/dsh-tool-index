/**
 * dsh-tool-index — Cordis plugin entry point for DeepSeek Harness.
 *
 * Mounts:
 * 1. Per-session hybrid tool folding (`mountToolIndex`)
 * 2. Persistent UI preference store (`~/.dsh/tool-index.json`)
 * 3. Authenticated loopback HTTP routes (`/api/tool-index/status` & `/config`)
 *    backing the Web Settings Dashboard.
 *
 * @module dsh-tool-index
 */

import z from '@deepseek-ai/schemastery'
import { DEFAULT_ALWAYS_ACTIVE } from './lib/catalog.js'
import { mountToolIndex } from './lib/gateway.js'
import { ToolIndexSettingsStore, registerWebRoutes } from './lib/settings-store.js'

export const name = 'dsh-tool-index'

export const inject = ['tools', 'systemPrompt']

export const Config = z.object({
  enabled: z.boolean().default(true),
  mode: z.union(['auto', 'explicit']).default('auto'),
  dispatchMode: z.union(['auto', 'gateway', 'native']).default('auto'),
  minFoldedTools: z.number().step(1).min(1).default(3),
  excludePresets: z
    .array(z.string())
    .default(['minimal', 'ptc', 'qq-chat', 'qq-chat-v2']),
  alwaysActive: z.array(z.string()).default([...DEFAULT_ALWAYS_ACTIVE]),
  alwaysFold: z.array(z.string()).default([]),
  neverFold: z.array(z.string()).default([]),
  logSavings: z.boolean().default(true),
  settingsFile: z.union([z.string(), z.const(undefined)]),
})

export function apply(ctx, config = {}) {
  const store = new ToolIndexSettingsStore({
    ...(config.settingsFile ? { filePath: config.settingsFile } : {}),
    baseConfig: config,
  })
  mountToolIndex(ctx, store)
  registerWebRoutes(ctx, store)
}

export default apply
Object.defineProperties(apply, {
  name: { value: name },
  inject: { value: inject },
  Config: { value: Config },
})

export * from './lib/catalog.js'
export * from './lib/gateway.js'
export * from './lib/settings-store.js'
