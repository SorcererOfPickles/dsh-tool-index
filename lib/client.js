/**
 * dsh-tool-index Web Client Half (zero build step, zero Harness UI-primitive imports).
 *
 * Registers the "Tool Index / 工具索引" Settings section (`settings.section`, order 16,
 * right below Built-in Plugins), featuring:
 * 1. Live Token Budget & Prefix KV Cache Savings Dashboard (with stacked visual bar).
 * 2. Master switch & Dispatch Mode selector (`Auto` / `Gateway` / `Native`), plus
 *    live capability badge for the active default LLM route.
 * 3. Two-level Tool Placement Table:
 *    - Group-level one-click controls (Fold Group / Keep Group Direct / Auto) —
 *      solves 95% of use cases with a single click!
 *    - Expandable per-tool drill-down for fine-grained pinning (`Direct` / `Indexed` / `Auto`).
 * 4. Collapsible `<deferred_tools>` system-prompt live preview.
 *
 * Styling uses ONLY `--dsw-alias-*` CSS custom properties verified from `Theme.listTokens`.
 */
window.__ModuleLoader__.load({
  id: 'dsh-tool-index',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'settings.dshToolIndex'
    const STATUS_URL = '/api/tool-index/status'
    const CONFIG_URL = '/api/tool-index/config'
    const NAV_ROW_SELECTOR = '[role="dialog"] nav button'
    const NAV_ICON_ATTR = 'data-dsh-tool-index-nav-icon'

    const DICT = {
      en: {
        nav: 'Tool Index',
        title: 'Tool Index & Token Budget',
        subtitle:
          'Fold bulky MCP & extension tool schemas into a compact on-demand catalog while keeping Prefix KV Cache 100% stable.',
        enabledLabel: 'Enable on-demand tool indexing',
        enabledHint: 'Applies to newly started (and blank unstarted) sessions; active chats keep their cached tool header.',
        dispatchLabel: 'Dispatch strategy',
        dispatchHint:
          'Auto unlocks tools natively when the model supports mid-conversation tool additions, otherwise uses the cache-safe gateway.',
        dispatchAuto: 'Auto (Recommended)',
        dispatchGateway: 'Gateway only (Universal)',
        dispatchNative: 'Native unlock',
        resetBtn: 'Reset overrides',
        refreshBtn: 'Refresh',
        savedLabel: 'Net saved / session',
        beforeLabel: 'Raw tools',
        afterLabel: 'After indexing',
        foldedCountLabel: 'Indexed tools',
        barDirect: 'Direct schemas',
        barIndex: 'Compact <deferred_tools>',
        barSaved: 'Saved budget',
        routeProbePrefix: 'Current default model:',
        routeNativeBadge: 'Native toolUpdate supported → unlocks directly',
        routeGatewayBadge: 'No wire toolUpdate → uses static KV-safe gateway',
        groupsTitle: 'Tool Groups & Placement',
        groupsHint:
          'Click a group action to switch an entire MCP server or plugin at once, or expand a group to pin individual tools.',
        stateAuto: 'Auto',
        stateActive: 'Direct',
        stateFolded: 'Indexed',
        groupAllDirect: 'All Direct',
        groupAllFolded: 'All Indexed',
        groupMixed: 'Mixed',
        previewTitle: 'Preview generated <deferred_tools> prompt block',
        loading: 'Analyzing installed tool schemas…',
        loadError: 'Failed to load Tool Index status: ',
        toolsUnit: 'tools',
      },
      zh: {
        nav: '工具索引',
        title: '工具按需索引与 Token 账单',
        subtitle:
          '将庞大的 MCP 与扩展插件 Schema 折叠为超轻量目录，按需检索调用，同时 100% 保持多轮前缀 KV Cache 稳定。',
        enabledLabel: '启用工具按需折叠索引',
        enabledHint: '对新开会话（及尚未发消息的空白会话）立即生效；进行中的对话保持原工具头不破坏缓存。',
        dispatchLabel: '调用派发模式',
        dispatchHint:
          '自动模式会探测当前模型能力：支持增量加工具时自动原生解锁直调，否则走不破缓存的通用网关转发。',
        dispatchAuto: '自动切换 (推荐)',
        dispatchGateway: '仅通用网关 (全兼容)',
        dispatchNative: '强制原生解锁',
        resetBtn: '恢复默认规则',
        refreshBtn: '刷新账单',
        savedLabel: '首轮净省 Token',
        beforeLabel: '原始全量工具',
        afterLabel: '折叠后总开销',
        foldedCountLabel: '已入索引工具',
        barDirect: '常驻直出 Schema',
        barIndex: '<deferred_tools> 目录',
        barSaved: '净省下的上下文预算',
        routeProbePrefix: '当前默认模型路由：',
        routeNativeBadge: '支持原生 toolUpdate → 检索后原生解锁直调',
        routeGatewayBadge: '无协议层动态工具 → 自动走 KV 缓存安全网关',
        groupsTitle: '按插件 / MCP 分组管理（支持展开单选）',
        groupsHint:
          '默认已为你保留核心编程工具直出、自动折叠外部扩展。可按整组一键切换，或点开某组单独钉住常用工具。',
        stateAuto: '默认',
        stateActive: '直出',
        stateFolded: '入索引',
        groupAllDirect: '全部直出',
        groupAllFolded: '全部折叠',
        groupMixed: '混合配置',
        previewTitle: '查看实际注入模型的 <deferred_tools> 目录原文',
        loading: '正在扫描并计算已安装工具的 Token 账单…',
        loadError: '工具索引面板加载失败：',
        toolsUnit: '个工具',
      },
    }

    const CSS = `
.dti-root {
  max-width: 760px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  color: var(--dsw-alias-label-primary);
  padding-bottom: 28px;
}
.dti-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}
.dti-title {
  margin: 0;
  font-size: 18px;
  font-weight: 600;
  line-height: 26px;
}
.dti-subtitle {
  margin: 4px 0 0;
  font-size: 13px;
  line-height: 19px;
  color: var(--dsw-alias-label-secondary);
}
.dti-card {
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-1);
  padding: 14px 16px;
}
.dti-metrics-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(145px, 1fr));
  gap: 10px;
  margin-bottom: 12px;
}
.dti-metric-box {
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
}
.dti-metric-val {
  font-size: 20px;
  font-weight: 600;
  line-height: 26px;
  font-variant-numeric: tabular-nums;
}
.dti-metric-val[data-tone="success"] {
  color: var(--dsw-alias-state-success-primary);
}
.dti-metric-lbl {
  font-size: 12px;
  line-height: 16px;
  color: var(--dsw-alias-label-secondary);
  margin-top: 2px;
}
.dti-bar-track {
  display: flex;
  height: 10px;
  border-radius: 5px;
  overflow: hidden;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
}
.dti-bar-seg-direct {
  background: var(--dsw-alias-brand-primary);
  transition: width 0.2s ease;
}
.dti-bar-seg-index {
  background: var(--dsw-alias-state-warn-primary);
  transition: width 0.2s ease;
}
.dti-bar-seg-saved {
  background: var(--dsw-alias-state-success-primary);
  opacity: 0.32;
  transition: width 0.2s ease;
}
.dti-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 14px;
  margin-top: 8px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
}
.dti-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.dti-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  display: inline-block;
}
.dti-route-banner {
  margin-top: 10px;
  padding: 8px 10px;
  border-radius: 7px;
  background: var(--dsw-alias-bg-layer-2);
  font-size: 12px;
  line-height: 18px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.dti-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
}
.dti-badge[data-kind="success"] {
  color: var(--dsw-alias-state-success-primary);
  border-color: var(--dsw-alias-state-success-primary);
}
.dti-badge[data-kind="brand"] {
  color: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
}
.dti-setting-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 0;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.dti-setting-row:first-child {
  padding-top: 2px;
}
.dti-setting-row:last-child {
  border-bottom: none;
  padding-bottom: 2px;
}
.dti-row-title {
  font-size: 14px;
  font-weight: 500;
  line-height: 20px;
}
.dti-row-hint {
  font-size: 12px;
  line-height: 17px;
  color: var(--dsw-alias-label-secondary);
  margin-top: 2px;
}
.dti-switch {
  position: relative;
  width: 40px;
  height: 22px;
  border-radius: 11px;
  border: none;
  cursor: pointer;
  background: var(--dsw-alias-state-idle-primary);
  transition: background 0.15s ease;
  flex-shrink: 0;
  padding: 0;
}
.dti-switch[aria-checked="true"] {
  background: var(--dsw-alias-brand-primary);
}
.dti-switch:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.dti-switch-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--dsw-alias-bg-base);
  transition: transform 0.15s ease;
}
.dti-switch[aria-checked="true"] .dti-switch-thumb {
  transform: translateX(18px);
}
.dti-seg-group {
  display: inline-flex;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 7px;
  overflow: hidden;
  background: var(--dsw-alias-bg-layer-2);
  flex-shrink: 0;
}
.dti-seg-btn {
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary);
  padding: 4px 10px;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
  font-family: inherit;
}
.dti-seg-btn:hover {
  color: var(--dsw-alias-label-primary);
}
.dti-seg-btn[data-active="true"] {
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}
.dti-btn {
  border: 1px solid var(--dsw-alias-border-l2);
  background: var(--dsw-alias-bg-layer-1);
  color: var(--dsw-alias-label-primary);
  border-radius: 7px;
  padding: 5px 11px;
  font-size: 12px;
  line-height: 18px;
  cursor: pointer;
  font-family: inherit;
}
.dti-btn:hover:not(:disabled) {
  background: var(--dsw-alias-bg-layer-2);
}
.dti-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.dti-group-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 10px;
}
.dti-group-card {
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  overflow: hidden;
}
.dti-group-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 12px;
}
.dti-group-expand {
  display: flex;
  align-items: center;
  gap: 8px;
  background: transparent;
  border: none;
  color: inherit;
  cursor: pointer;
  padding: 0;
  text-align: left;
  font-family: inherit;
  min-width: 0;
  flex: 1;
}
.dti-group-name {
  font-size: 13px;
  font-weight: 600;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.dti-group-meta {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary);
  font-variant-numeric: tabular-nums;
}
.dti-tool-list {
  border-top: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  padding: 4px 12px;
}
.dti-tool-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 7px 0;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
}
.dti-tool-row:last-child {
  border-bottom: none;
}
.dti-tool-name {
  font-size: 12px;
  font-weight: 500;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  word-break: break-all;
}
.dti-tool-desc {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary);
  margin-top: 1px;
}
.dti-pre {
  margin: 10px 0 0;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-2);
  border: 1px solid var(--dsw-alias-border-l1);
  font-size: 11.5px;
  line-height: 17px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 280px;
  overflow: auto;
}
`

    function ensureStyles() {
      const id = 'dsh-tool-index-styles'
      if (typeof document === 'undefined' || document.getElementById(id)) return () => {}
      const style = document.createElement('style')
      style.id = id
      style.textContent = CSS
      document.head.appendChild(style)
      return () => {
        style.remove()
      }
    }

    /** Custom 16x16 funnel+magnifier nav icon matching shipped settings icons. */
    function navMaskUrl() {
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="#000" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">' +
        '<path d="M2 3h12L9.2 8.2v3.6L6.8 13V8.2L2 3Z"/>' +
        '<circle cx="12.2" cy="12" r="2"/>' +
        '<path d="M13.7 13.5 15 14.8"/>' +
        '</svg>'
      return `data:image/svg+xml,${encodeURIComponent(svg)}`
    }

    function claimNavIcon(getLabel) {
      if (typeof document === 'undefined') return () => {}
      const style = document.createElement('style')
      const url = navMaskUrl()
      style.textContent = [
        `[${NAV_ICON_ATTR}] > svg { display: none; }`,
        `[${NAV_ICON_ATTR}]::before {`,
        `  content: ''; flex: none; width: 16px; height: 16px;`,
        `  background-color: currentColor;`,
        `  -webkit-mask-image: url("${url}"); mask-image: url("${url}");`,
        `  -webkit-mask-repeat: no-repeat; mask-repeat: no-repeat;`,
        `  -webkit-mask-position: center; mask-position: center;`,
        `  -webkit-mask-size: contain; mask-size: contain;`,
        `}`,
      ].join('\n')
      document.head.appendChild(style)

      const sync = () => {
        const wanted = String(getLabel() ?? '').trim()
        if (!wanted) return
        for (const row of document.querySelectorAll(NAV_ROW_SELECTOR)) {
          if (String(row.textContent ?? '').trim() === wanted) {
            row.setAttribute(NAV_ICON_ATTR, '')
          } else {
            row.removeAttribute(NAV_ICON_ATTR)
          }
        }
      }
      sync()
      const observer = new MutationObserver(sync)
      observer.observe(document.body, { childList: true, subtree: true, characterData: true })
      return () => {
        observer.disconnect()
        style.remove()
        for (const row of document.querySelectorAll(`[${NAV_ICON_ATTR}]`)) {
          row.removeAttribute(NAV_ICON_ATTR)
        }
      }
    }

    function formatTokens(n) {
      const num = Number(n) || 0
      return num >= 1000 ? `${(num / 1000).toFixed(1)}k` : String(num)
    }

    class PanelErrorBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { err: null }
      }
      static getDerivedStateFromError(error) {
        return { err: error instanceof Error ? error.message : String(error) }
      }
      render() {
        if (this.state.err) {
          return h(
            'div',
            { className: 'dti-card', style: { color: 'var(--dsw-alias-state-error-primary)' } },
            `Tool Index UI Error: ${this.state.err}`,
          )
        }
        return this.props.children
      }
    }

    function SwitchControl({ checked, disabled, onChange, label }) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': Boolean(checked),
          'aria-label': label,
          disabled,
          className: 'dti-switch',
          onClick: () => onChange(!checked),
        },
        h('span', { className: 'dti-switch-thumb' }),
      )
    }

    function SegmentedChoice({ options, value, disabled, onChange }) {
      return h(
        'div',
        { className: 'dti-seg-group' },
        options.map((opt) =>
          h(
            'button',
            {
              key: opt.value,
              type: 'button',
              disabled,
              className: 'dti-seg-btn',
              'data-active': value === opt.value ? 'true' : undefined,
              onClick: () => {
                if (value !== opt.value) onChange(opt.value)
              },
            },
            opt.label,
          ),
        ),
      )
    }

    function ToolIndexSection({ t }) {
      const [data, setData] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const [expandedGroups, setExpandedGroups] = React.useState(() => ({}))
      const [showPreview, setShowPreview] = React.useState(false)

      const loadStatus = React.useCallback(async () => {
        setLoading(true)
        setError(null)
        try {
          const res = await fetch(STATUS_URL, { credentials: 'same-origin' })
          const json = await res.json()
          if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`)
          setData(json)
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        } finally {
          setLoading(false)
        }
      }, [])

      React.useEffect(() => {
        loadStatus()
      }, [loadStatus])

      const applyPatch = async (patch) => {
        setBusy(true)
        setError(null)
        try {
          const res = await fetch(CONFIG_URL, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(patch),
          })
          const json = await res.json()
          if (!res.ok) throw new Error(json?.error || `HTTP ${res.status}`)
          setData(json)
        } catch (err) {
          setError(err instanceof Error ? err.message : String(err))
        } finally {
          setBusy(false)
        }
      }

      const toggleExpand = (groupId) => {
        setExpandedGroups((prev) => ({ ...prev, [groupId]: !prev[groupId] }))
      }

      if (loading && !data) {
        return h('div', { className: 'dti-root' }, h('div', { className: 'dti-card' }, t('loading')))
      }

      if (error && !data) {
        return h(
          'div',
          { className: 'dti-root' },
          h(
            'div',
            { className: 'dti-card', style: { color: 'var(--dsw-alias-state-error-primary)' } },
            t('loadError'),
            error,
          ),
        )
      }

      const metrics = data?.metrics || {}
      const cfg = data?.config || {}
      const before = Math.max(1, metrics.beforeTokens || 1)
      const directPct = Math.min(100, ((metrics.activeSchemaTokens || 0) / before) * 100)
      const indexPct = Math.min(100 - directPct, ((metrics.indexTokens || 0) / before) * 100)
      const savedPct = Math.max(0, 100 - directPct - indexPct)
      const route = data?.defaultModelRoute

      const placementOptions = [
        { value: 'auto', label: t('stateAuto') },
        { value: 'active', label: t('stateActive') },
        { value: 'folded', label: t('stateFolded') },
      ]

      return h(
        'div',
        { className: 'dti-root' },
        // Header
        h(
          'div',
          { className: 'dti-header' },
          h(
            'div',
            null,
            h('h2', { className: 'dti-title' }, t('title')),
            h('p', { className: 'dti-subtitle' }, t('subtitle')),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: '8px', flexShrink: 0 } },
            data?.hasOverrides
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'dti-btn',
                    disabled: busy,
                    onClick: () => applyPatch({ reset: true }),
                  },
                  t('resetBtn'),
                )
              : null,
            h(
              'button',
              {
                type: 'button',
                className: 'dti-btn',
                disabled: busy || loading,
                onClick: loadStatus,
              },
              t('refreshBtn'),
            ),
          ),
        ),

        error
          ? h(
              'div',
              { style: { fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)' } },
              error,
            )
          : null,

        // 1. Token Budget Dashboard Card
        h(
          'div',
          { className: 'dti-card' },
          h(
            'div',
            { className: 'dti-metrics-grid' },
            h(
              'div',
              { className: 'dti-metric-box' },
              h(
                'div',
                { className: 'dti-metric-val', 'data-tone': metrics.netSavedTokens > 0 ? 'success' : undefined },
                metrics.netSavedTokens > 0
                  ? `-${formatTokens(metrics.netSavedTokens)} (${metrics.savedPercent}%)`
                  : '0',
              ),
              h('div', { className: 'dti-metric-lbl' }, t('savedLabel')),
            ),
            h(
              'div',
              { className: 'dti-metric-box' },
              h('div', { className: 'dti-metric-val' }, `~${formatTokens(metrics.beforeTokens)} tok`),
              h('div', { className: 'dti-metric-lbl' }, `${t('beforeLabel')} (${metrics.totalTools} ${t('toolsUnit')})`),
            ),
            h(
              'div',
              { className: 'dti-metric-box' },
              h('div', { className: 'dti-metric-val' }, `~${formatTokens(metrics.afterTotalTokens)} tok`),
              h('div', { className: 'dti-metric-lbl' }, `${t('afterLabel')} (${metrics.activeTools} ${t('toolsUnit')})`),
            ),
            h(
              'div',
              { className: 'dti-metric-box' },
              h('div', { className: 'dti-metric-val' }, `${metrics.foldedTools} / ${metrics.totalTools}`),
              h('div', { className: 'dti-metric-lbl' }, `${t('foldedCountLabel')} (~${metrics.indexTokens} tok)`),
            ),
          ),

          // Stacked bar
          h(
            'div',
            { className: 'dti-bar-track' },
            h('div', { className: 'dti-bar-seg-direct', style: { width: `${directPct.toFixed(1)}%` } }),
            h('div', { className: 'dti-bar-seg-index', style: { width: `${indexPct.toFixed(1)}%` } }),
            h('div', { className: 'dti-bar-seg-saved', style: { width: `${savedPct.toFixed(1)}%` } }),
          ),
          h(
            'div',
            { className: 'dti-legend' },
            h(
              'span',
              { className: 'dti-legend-item' },
              h('span', { className: 'dti-dot', style: { background: 'var(--dsw-alias-brand-primary)' } }),
              `${t('barDirect')}: ~${formatTokens(metrics.activeSchemaTokens)} tok`,
            ),
            h(
              'span',
              { className: 'dti-legend-item' },
              h('span', { className: 'dti-dot', style: { background: 'var(--dsw-alias-state-warn-primary)' } }),
              `${t('barIndex')}: ~${formatTokens(metrics.indexTokens)} tok`,
            ),
            h(
              'span',
              { className: 'dti-legend-item' },
              h('span', { className: 'dti-dot', style: { background: 'var(--dsw-alias-state-success-primary)' } }),
              `${t('barSaved')}: ~${formatTokens(metrics.netSavedTokens)} tok`,
            ),
          ),

          // Live active model capability probe banner
          route
            ? h(
                'div',
                { className: 'dti-route-banner' },
                h(
                  'span',
                  null,
                  t('routeProbePrefix'),
                  h('strong', null, `${route.provider} / ${route.model}`),
                ),
                h(
                  'span',
                  {
                    className: 'dti-badge',
                    'data-kind': route.resolvedDispatch === 'native' ? 'success' : 'brand',
                  },
                  route.toolUpdate ? t('routeNativeBadge') : t('routeGatewayBadge'),
                ),
              )
            : null,
        ),

        // 2. Controls Card
        h(
          'div',
          { className: 'dti-card' },
          h(
            'div',
            { className: 'dti-setting-row' },
            h(
              'div',
              null,
              h('div', { className: 'dti-row-title' }, t('enabledLabel')),
              h('div', { className: 'dti-row-hint' }, t('enabledHint')),
            ),
            h(SwitchControl, {
              checked: cfg.enabled !== false,
              disabled: busy,
              label: t('enabledLabel'),
              onChange: (next) => applyPatch({ enabled: next }),
            }),
          ),
          h(
            'div',
            { className: 'dti-setting-row' },
            h(
              'div',
              null,
              h('div', { className: 'dti-row-title' }, t('dispatchLabel')),
              h('div', { className: 'dti-row-hint' }, t('dispatchHint')),
            ),
            h(SegmentedChoice, {
              disabled: busy || cfg.enabled === false,
              value: cfg.dispatchMode || 'auto',
              options: [
                { value: 'auto', label: t('dispatchAuto') },
                { value: 'gateway', label: t('dispatchGateway') },
                { value: 'native', label: t('dispatchNative') },
              ],
              onChange: (modeVal) => applyPatch({ dispatchMode: modeVal }),
            }),
          ),
        ),

        // 3. Two-Level Group & Per-Tool Placement Card
        h(
          'div',
          { className: 'dti-card' },
          h('div', { className: 'dti-row-title' }, t('groupsTitle')),
          h('div', { className: 'dti-row-hint' }, t('groupsHint')),
          h(
            'div',
            { className: 'dti-group-list' },
            (data?.groups || []).map((group) => {
              const isOpen = Boolean(expandedGroups[group.id])
              const allNames = group.tools.map((x) => x.name)
              const allOverriddenActive = group.tools.every((x) => x.overrideState === 'active')
              const allOverriddenFolded = group.tools.every((x) => x.overrideState === 'folded')
              const allOverriddenAuto = group.tools.every((x) => x.overrideState === 'auto')
              const groupChoice = allOverriddenAuto
                ? 'auto'
                : allOverriddenActive
                  ? 'active'
                  : allOverriddenFolded
                    ? 'folded'
                    : 'mixed'

              const statusBadgeText =
                group.foldedCount === group.tools.length
                  ? t('groupAllFolded')
                  : group.foldedCount === 0
                    ? t('groupAllDirect')
                    : `${group.foldedCount}/${group.tools.length} ${t('stateFolded')}`

              return h(
                'div',
                { key: group.id, className: 'dti-group-card' },
                h(
                  'div',
                  { className: 'dti-group-head' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'dti-group-expand',
                      onClick: () => toggleExpand(group.id),
                    },
                    h('span', { style: { fontSize: '11px', width: '12px' } }, isOpen ? '▼' : '▶'),
                    h('span', { className: 'dti-group-name' }, group.id),
                    h(
                      'span',
                      { className: 'dti-group-meta' },
                      `${group.tools.length} ${t('toolsUnit')} · ~${formatTokens(group.totalTokens)} tok`,
                    ),
                    h(
                      'span',
                      {
                        className: 'dti-badge',
                        'data-kind': group.foldedCount > 0 ? 'success' : undefined,
                      },
                      statusBadgeText,
                    ),
                  ),
                  h(SegmentedChoice, {
                    disabled: busy || cfg.enabled === false,
                    value: groupChoice,
                    options: placementOptions,
                    onChange: (target) => applyPatch({ setToolsState: { names: allNames, target } }),
                  }),
                ),
                isOpen
                  ? h(
                      'div',
                      { className: 'dti-tool-list' },
                      group.tools.map((tool) =>
                        h(
                          'div',
                          { key: tool.name, className: 'dti-tool-row' },
                          h(
                            'div',
                            { style: { minWidth: 0, flex: 1 } },
                            h(
                              'div',
                              { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
                              h('span', { className: 'dti-tool-name' }, tool.name),
                              h(
                                'span',
                                { className: 'dti-group-meta' },
                                `~${tool.tokens} tok`,
                              ),
                            ),
                            tool.summary ? h('div', { className: 'dti-tool-desc' }, tool.summary) : null,
                          ),
                          h(SegmentedChoice, {
                            disabled: busy || cfg.enabled === false,
                            value: tool.overrideState,
                            options: [
                              {
                                value: 'auto',
                                label: `${t('stateAuto')} (${tool.autoDefaultState === 'folded' ? t('stateFolded') : t('stateActive')})`,
                              },
                              { value: 'active', label: t('stateActive') },
                              { value: 'folded', label: t('stateFolded') },
                            ],
                            onChange: (target) =>
                              applyPatch({ setToolsState: { names: [tool.name], target } }),
                          }),
                        ),
                      ),
                    )
                  : null,
              )
            }),
          ),
        ),

        // 4. Collapsible Prompt Preview
        data?.indexPreview
          ? h(
              'div',
              { className: 'dti-card' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'dti-group-expand',
                  onClick: () => setShowPreview((v) => !v),
                },
                h('span', { style: { fontSize: '11px', width: '12px' } }, showPreview ? '▼' : '▶'),
                h('span', { className: 'dti-row-title', style: { fontSize: '13px' } }, t('previewTitle')),
              ),
              showPreview ? h('pre', { className: 'dti-pre' }, data.indexPreview) : null,
            )
          : null,
      )
    }

    function WrappedSection(props) {
      return h(PanelErrorBoundary, null, h(ToolIndexSection, props))
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind(NS)
        ctx.effect(() => ctx.locale.register(NS, DICT), 'dsh-tool-index:locale')
        ctx.effect(() => ensureStyles(), 'dsh-tool-index:styles')
        ctx.effect(() => claimNavIcon(() => t('nav')), 'dsh-tool-index:nav-icon')

        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            {
              name: 'settings.section',
              id: 'tool-index',
              order: 16,
              label: () => t('nav'),
              inject: () => ({ t }),
            },
            WrappedSection,
          ),
        )
      },
    }
  },
})
