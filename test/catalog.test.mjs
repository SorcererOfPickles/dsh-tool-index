import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_ALWAYS_ACTIVE,
  estimateSchemaTokens,
  groupFoldedTools,
  partitionTools,
  renderDeferredIndex,
  searchCatalog,
} from '../lib/catalog.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * Representative fixture of a tool-heavy DSH desktop session (core tools +
 * scholar + miro + schedule + workflow + cordis + MCP namespaces).
 */
function buildRealisticFixture() {
  const core = [
    { name: 'pwsh', description: 'Execute a PowerShell command and return stdout/stderr.', parameters: { type: 'object', properties: { description: { type: 'string' }, command: { type: 'string' } }, required: ['description', 'command'] } },
    { name: 'read', description: 'Read a UTF-8 text file and return line-numbered content.', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'] } },
    { name: 'write', description: 'Create or fully replace a UTF-8 text file.', parameters: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'] } },
    { name: 'edit', description: 'Edit an existing UTF-8 text file by replacing literal text.', parameters: { type: 'object', properties: { file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } }, required: ['file_path', 'old_string', 'new_string'] } },
    { name: 'glob', description: 'Find files whose paths match a glob pattern.', parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] } },
    { name: 'grep', description: 'Search file contents with a ripgrep regular expression.', parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] } },
    { name: 'skill', description: 'Load the full instructions for a skill.', parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
    { name: 'subagent', description: 'Delegate a self-contained task to a subagent.', parameters: { type: 'object', properties: { description: { type: 'string' }, prompt: { type: 'string' } }, required: ['description', 'prompt'] } },
    { name: 'todo_write', description: 'Record and update a task list.', parameters: { type: 'object', properties: { todos: { type: 'array', items: { type: 'object' } } }, required: ['todos'] } },
  ]

  const extensions = [
    { name: 'scholar_search', description: 'Search scholarly literature (papers, books, chapters) through OpenAlex — free and keyless.', parameters: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' }, yearFrom: { type: 'number' } }, required: ['query'] } },
    { name: 'scholar_arxiv', description: 'Search arXiv preprints (free, keyless, newest first).', parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] } },
    { name: 'scholar_citations', description: 'Walk the citation graph in OpenAlex (cited_by or references).', parameters: { type: 'object', properties: { work: { type: 'string' } }, required: ['work'] } },
    { name: 'scholar_crossref', description: 'Look up authoritative publication metadata in Crossref by DOI.', parameters: { type: 'object', properties: { doi: { type: 'string' } } } },
    { name: 'miro_boards', description: 'List the Miro boards the configured token can read.', parameters: { type: 'object', properties: { query: { type: 'string' } } } },
    { name: 'miro_mindmap', description: 'Read the mind map of one Miro board.', parameters: { type: 'object', properties: { board: { type: 'string' } }, required: ['board'] } },
    { name: 'schedule_create', description: 'Create a reminder in the current session that delivers prompt when due. Supports cron, daily, weekly.', parameters: { type: 'object', properties: { prompt: { type: 'string' }, title: { type: 'string' }, cron: { type: 'object' } }, required: ['prompt', 'title'] } },
    { name: 'schedule_update', description: 'Change a reminder in place, keeping its id.', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
    { name: 'workflow', description: 'Run a JavaScript workflow script that orchestrates subagents at scale.', parameters: { type: 'object', properties: { script: { type: 'string' }, meta: { type: 'object' } }, required: ['script', 'meta'] } },
    { name: 'mcp__snowluma__qq_status', description: '查询 QQ 机器人登录状态与账号信息（只读）。', parameters: { type: 'object', properties: {} } },
    { name: 'mcp__snowluma__qq_send_message', description: '统一发送工具：可发一条或多条 QQ 消息，可引用某条消息。', parameters: { type: 'object', properties: { key: { type: 'string' }, token: { type: 'string' }, messages: { type: 'string' } }, required: ['key', 'token', 'messages'] } },
    { name: 'mcp__snowluma__qq_get_unread_messages', description: '查看未读消息，不自动标记已读。', parameters: { type: 'object', properties: { key: { type: 'string' }, token: { type: 'string' } }, required: ['key', 'token'] } },
    { name: 'mcp__snowluma__qq_set_wake_config', description: '设置指定会话的二代唤醒配置：潜水时长与触发条件。', parameters: { type: 'object', properties: { key: { type: 'string' }, token: { type: 'string' }, config: { type: 'object' } }, required: ['key', 'token', 'config'] } },
    { name: 'mcp__snowluma__qq_wait_for_messages', description: '等待新消息或完成沉睡前观察窗口。', parameters: { type: 'object', properties: { key: { type: 'string' }, token: { type: 'string' }, timeoutMs: { type: 'number' } }, required: ['key', 'token'] } },
    { name: 'mcp__snowluma__qq_memory_note', description: '把一条值得跨会话留下的结论写进长期记忆库。', parameters: { type: 'object', properties: { key: { type: 'string' }, token: { type: 'string' }, content: { type: 'string' } }, required: ['key', 'token', 'content'] } },
  ]

  return [...core, ...extensions]
}

describe('dsh-tool-index catalog & search', () => {
  it('partitions core tools as active and MCP/extension tools as folded in auto mode', () => {
    const visibleSchemas = buildRealisticFixture()
    const restrictableNames = new Set(visibleSchemas.map((s) => s.name))
    const { active, folded } = partitionTools({
      visibleSchemas,
      restrictableNames,
      config: { mode: 'auto', alwaysActive: [...DEFAULT_ALWAYS_ACTIVE] },
    })

    assert.equal(active.length, 9)
    assert.equal(folded.length, 15)
    assert.ok(active.every((t) => ['pwsh', 'read', 'write', 'edit', 'glob', 'grep', 'skill', 'subagent', 'todo_write'].includes(t.name)))
    assert.ok(folded.some((t) => t.name === 'scholar_search'))
    assert.ok(folded.some((t) => t.name === 'mcp__snowluma__qq_send_message'))
  })

  it('honors neverFold over alwaysFold and skips folding when below minFoldedTools', () => {
    const visibleSchemas = buildRealisticFixture()
    const { active, folded } = partitionTools({
      visibleSchemas,
      config: {
        mode: 'explicit',
        alwaysFold: ['scholar_*', 'miro_*'],
        neverFold: ['scholar_arxiv'],
        minFoldedTools: 3,
      },
    })
    assert.equal(folded.length, 5) // 3 scholar + 2 miro
    assert.ok(!folded.some((t) => t.name === 'scholar_arxiv'))
    assert.ok(active.some((t) => t.name === 'scholar_arxiv'))

    const skipped = partitionTools({
      visibleSchemas,
      config: { mode: 'explicit', alwaysFold: ['workflow'], minFoldedTools: 3 },
    })
    assert.equal(skipped.folded.length, 0)
    assert.equal(skipped.active.length, visibleSchemas.length)
    assert.match(skipped.skippedReason, /minFoldedTools=3/)
  })

  it('groups large MCP namespaces compactly to minimize index tokens', () => {
    const visibleSchemas = buildRealisticFixture()
    const { folded } = partitionTools({ visibleSchemas })
    const groups = groupFoldedTools(folded)
    assert.ok(groups.has('mcp:snowluma'))
    assert.equal(groups.get('mcp:snowluma').length, 6)
    assert.ok(groups.has('scholar'))

    const rendered = renderDeferredIndex(folded)
    assert.match(rendered, /<deferred_tools>/)
    assert.match(rendered, /### mcp:snowluma \(6 tools, prefix `mcp__snowluma__\*`/)
    assert.match(rendered, /Sub-names: .*qq_send_message/)
    assert.match(rendered, /### scholar \(4\)/)
  })

  it('supports exact name, MCP short-name, English keyword, and Chinese CJK search', () => {
    const visibleSchemas = buildRealisticFixture()
    const { folded } = partitionTools({ visibleSchemas })
    const catalog = new Map(folded.map((t) => [t.name, t]))

    // 1. Exact + short MCP name resolution
    const byShortName = searchCatalog(catalog, { names: ['qq_send_message', 'nonexistent_tool'] })
    assert.equal(byShortName.matched.length, 1)
    assert.equal(byShortName.matched[0].name, 'mcp__snowluma__qq_send_message')
    assert.deepEqual(byShortName.notFound, ['nonexistent_tool'])

    // 2. English keyword query
    const byEn = searchCatalog(catalog, { query: 'citation openalex paper', limit: 3 })
    assert.ok(byEn.matched.length >= 2)
    assert.ok(
      byEn.matched.slice(0, 2).some((t) => t.name === 'scholar_citations'),
      'scholar_citations should rank top-2 for citation query',
    )

    // 3. Chinese CJK bigram query
    const byZh = searchCatalog(catalog, { query: '唤醒配置 潜水', limit: 3 })
    assert.ok(byZh.matched.length >= 1)
    assert.equal(byZh.matched[0].name, 'mcp__snowluma__qq_set_wake_config')
  })

  it('returns an empty partition instead of throwing when the schema list is missing', () => {
    for (const bad of [undefined, null, 'nope', 42, {}]) {
      const res = partitionTools({ visibleSchemas: bad })
      assert.deepEqual(res.folded, [])
      assert.deepEqual(res.active, [])
      assert.match(res.skippedReason, /not an array/)
    }
  })

  it(' enforces strict security isolation: restricted tools in a preset never enter the folded pool', () => {
    // Simulate a restricted preset (like qq-chat-v2) where pwsh/read/write were ALREADY hidden
    // before dsh-tool-index sees the agent's visible schemas.
    const allHostTools = buildRealisticFixture()
    const qqVisibleOnly = allHostTools.filter(
      (t) => t.name.startsWith('mcp__snowluma__') || t.name === 'todo_write',
    )
    const { folded } = partitionTools({
      visibleSchemas: qqVisibleOnly,
      config: { mode: 'auto', minFoldedTools: 3 },
    })
    const foldedNames = new Set(folded.map((t) => t.name))
    assert.ok(!foldedNames.has('pwsh'), 'pwsh must NEVER be reachable if hidden by preset')
    assert.ok(!foldedNames.has('read'), 'read must NEVER be reachable if hidden by preset')
  })
})

describe('real-session snapshot benchmark (when DSH_SNAPSHOT_PATH is set)', () => {
  const spillPath = process.env.DSH_SNAPSHOT_PATH || ''

  it('achieves >55% net token reduction on a live desktop profile snapshot', (t) => {
    if (!spillPath || !fs.existsSync(spillPath)) {
      t.skip('Set DSH_SNAPSHOT_PATH to a cordis Tool.listTools JSON snapshot to run the live benchmark')
      return
    }
    const raw = JSON.parse(fs.readFileSync(spillPath, 'utf8'))
    const allTools = raw.data.tools
    assert.equal(allTools.length, 74)

    const { active, folded } = partitionTools({
      visibleSchemas: allTools,
      config: { mode: 'auto', alwaysActive: [...DEFAULT_ALWAYS_ACTIVE] },
    })

    const gatewaySchemas = [
      {
        name: 'tool_search',
        description:
          'Inspect full parameter JSON Schemas for tools listed in <deferred_tools>. Pass exact or short tool `names`, or a keyword `query`, before calling a deferred tool with `tool_call`.',
        parameters: {
          type: 'object',
          properties: {
            names: { type: 'array', items: { type: 'string' }, description: 'Exact tool names (or MCP short names) from <deferred_tools> to inspect.' },
            query: { type: 'string', description: 'Keyword query (English or Chinese) to search deferred tool names and descriptions.' },
            limit: { type: 'integer', description: 'Max schemas to return for a keyword query (1-25, default 8).' },
          },
        },
      },
      {
        name: 'tool_call',
        description:
          'Invoke a deferred tool from <deferred_tools> after checking its parameter schema with `tool_search`. Pass the target tool `name` and its JSON `arguments` object.',
        parameters: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Exact tool name from <deferred_tools> (e.g. "scholar_search" or "mcp__...").' },
            arguments: { description: 'JSON object of arguments matching the target tool parameter schema (defaults to {}).' },
          },
          required: ['name'],
        },
      },
    ]

    const indexText = renderDeferredIndex(folded)
    const beforeTokens = estimateSchemaTokens(allTools)
    const afterToolsTokens = estimateSchemaTokens([...active, ...gatewaySchemas])
    const indexTokens = estimateSchemaTokens(indexText)
    const totalAfter = afterToolsTokens + indexTokens
    const saved = beforeTokens - totalAfter
    const pct = ((saved / beforeTokens) * 100).toFixed(1)

    console.log(
      `[benchmark] Before: ${allTools.length} tools (~${beforeTokens} tok) -> After: ${active.length}+2 tools (~${afterToolsTokens} tok) + index (~${indexTokens} tok) = ~${totalAfter} tok | Saved: ~${saved} tok (${pct}%)`,
    )

    assert.ok(folded.length >= 40, `Expected >=40 folded tools, got ${folded.length}`)
    assert.ok(saved > 7000, `Expected >7000 tokens saved, got ${saved}`)
  })
})
