import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  ToolIndexSettingsStore,
  buildDashboardStatus,
} from '../lib/settings-store.js'

describe('dsh-tool-index Web Settings Store & Token Budget Dashboard', () => {
  it('computes group token budgets, persists group/per-tool placement toggles, and resets cleanly', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tool-index-test-'))
    const filePath = path.join(tmpDir, 'tool-index.json')

    try {
      const store = new ToolIndexSettingsStore({
        filePath,
        baseConfig: { enabled: true, mode: 'auto', dispatchMode: 'auto', minFoldedTools: 2 },
      })

      const mockSchemas = [
        { name: 'read', description: 'Read UTF-8 file.', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } },
        { name: 'pwsh', description: 'Run PowerShell.', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
        { name: 'scholar_search', description: 'Search OpenAlex literature.', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
        { name: 'scholar_arxiv', description: 'Search arXiv preprints.', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
        { name: 'mcp__snowluma__qq_send_message', description: '发送 QQ 消息。', parameters: { type: 'object', properties: { key: { type: 'string' }, messages: { type: 'string' } } } },
        { name: 'mcp__snowluma__qq_status', description: '查看 QQ 状态。', parameters: { type: 'object', properties: {} } },
      ]

      const mockCtx = {
        tools: {
          schemas: () => mockSchemas,
        },
        get(service) {
          if (service === 'agentDefaultModel') {
            return { currentSelection: () => ({ provider: 'google', model: 'gemini-4-carbon' }) }
          }
          if (service === 'llm') {
            return { resolveModelInfo: async () => ({ provider: 'google', id: 'gemini-4-carbon' }) }
          }
          return undefined
        },
      }

      // 1. Initial dashboard status (`auto` defaults: core direct, scholar + mcp folded)
      const initial = await buildDashboardStatus(mockCtx, store)
      assert.equal(initial.hasOverrides, false)
      assert.equal(initial.metrics.totalTools, 6)
      assert.equal(initial.metrics.foldedTools, 4)
      assert.equal(initial.defaultModelRoute.resolvedDispatch, 'gateway')
      assert.equal(initial.groups.length, 3) // core, scholar, mcp:snowluma

      // 2. Pin entire `scholar` group as Direct (`active`) via UI action
      store.update({
        setToolsState: { names: ['scholar_search', 'scholar_arxiv'], target: 'active' },
      })
      assert.equal(fs.existsSync(filePath), true)

      const afterGroupPin = await buildDashboardStatus(mockCtx, store)
      assert.equal(afterGroupPin.hasOverrides, true)
      assert.equal(afterGroupPin.metrics.foldedTools, 2) // only the 2 MCP tools remain folded!
      const scholarGroup = afterGroupPin.groups.find((g) => g.id === 'scholar')
      assert.equal(scholarGroup.foldedCount, 0)
      assert.equal(scholarGroup.activeCount, 2)

      // 3. Drill-down: fold `pwsh` individually + switch `dispatchMode` to `native`
      store.update({
        dispatchMode: 'native',
        setToolsState: { names: ['pwsh'], target: 'folded' },
      })
      const afterSinglePin = await buildDashboardStatus(mockCtx, store)
      assert.equal(afterSinglePin.config.dispatchMode, 'native')
      assert.equal(afterSinglePin.defaultModelRoute.resolvedDispatch, 'native')
      assert.equal(afterSinglePin.metrics.foldedTools, 3) // 2 MCP + pwsh

      // 4. Reload from disk to prove persistence across restarts
      const reloadedStore = new ToolIndexSettingsStore({ filePath })
      assert.equal(reloadedStore.getEffective().dispatchMode, 'native')
      assert.deepEqual(reloadedStore.getEffective().neverFold, ['scholar_arxiv', 'scholar_search'])
      assert.deepEqual(reloadedStore.getEffective().alwaysFold, ['pwsh'])

      // 5. Reset clears file and restores pure defaults
      store.update({ reset: true })
      assert.equal(fs.existsSync(filePath), false)
      assert.equal(store.getOverrides().dispatchMode, undefined)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
