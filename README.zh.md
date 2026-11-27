# dsh-tool-index

[English](README.md) | **简体中文**

**面向 DeepSeek Harness（DSH）的按需工具索引与 Token 预算面板插件** —— 装再多 MCP Server 和扩展插件，也不用在第一轮白白烧掉 15k–40k tokens；**100% 不破坏多轮前缀 KV Cache**，且**无需等待各家模型厂商适配私有协议**。

## 为什么需要它？

在 DSH 里，每安装一个 MCP Server 或扩展工具包，它的全部工具 JSON Schema 都会在会话第 1 步被全量塞进请求顶层的 `tools` 数组。稍微多装几个 MCP，一个新会话还没开始聊天，光工具定义就能吃掉 **70+ 个工具（~15,000–35,000 tokens）**。

如果用简单的「每步 Tool RAG（每轮动态替换顶层 `tools` 数组）」，一旦某一轮工具列表变了 1 个名字，就会**彻底击穿 Prefix KV Cache（前缀缓存）**，导致推理引擎被迫把整段历史对话全部重新 prefill，越聊越慢、越聊越贵。

`dsh-tool-index` 采用缓存安全的 **双模混合按需索引（`dispatchMode: "auto"`）**：

1. **核心编程工具常驻直出**：高频基础工具（`read`、`write`、`edit`、`glob`、`grep`、`bash`/`pwsh`、`skill`、`subagent` 等）保留在顶层 `tools` 数组里，零额外往返延迟。
2. **外部 MCP 与低频扩展自动折叠进 `<deferred_tools>`**：自动按命名空间聚类压缩成超轻量目录（平均每个工具仅 ~15 tokens）。
3. **原生 ↔ 通用双模自动切换（`dispatchMode: "auto"`）**：
   - **在支持 DSH 原生动态工具的路由上**（`toolUpdate: "addition-only" | "in-history"`，如官方 `deepseek-flash`、Anthropic Messages 等）：模型调用 `tool_search` 后，插件会**按单工具粒度原生解锁**，由 DSH 自动在历史末尾追加一条缓存安全的 `developer: tool-addition` 消息，模型下一步**直接按原名原生调用**，享受完整参数校验且不重复输出 Schema 文本。
   - **在通用模型路由上**（`toolUpdate === undefined`，如 Google Gemini、OpenAI `/v1/chat/completions`、以及本地引擎 Strata / vLLM / llama.cpp）：`tool_search` 严格保持顶层 `tools` 数组 **100% 静态不变**（死保前缀 KV 缓存），在普通 `tool_result` 里返回精确 JSON Schema，并通过 `tool_call` 通用网关转发执行（完整透传 MCP 视觉图像与上下文）。
   - **无缝支持中途 `/model` 切模型与会话 `resume` 恢复**：同一会话中途从支持原生解锁的模型切到本地模型，或重启恢复历史会话，都会自动平滑衔接。
4. **Web 设置页可视化面板（设置 → 工具索引）**：
   - 实时展示 **Token 账单与节省比例**（堆叠占比条 + 当前默认模型路由的 `toolUpdate` 能力探测徽标）；
   - **两级灵活控制**：支持按插件 / MCP 分组一键切换（默认 / 直出 / 入索引），也可展开任意分组对单个工具精细钉选，修改持久化在 `~/.dsh/tool-index.json`，且仅对新开/空白会话热生效，绝不打断进行中对话的缓存。
5. **严格遵守安全边界**：折叠前仅快照当前 Agent Preset 原本可见的工具，绝不会让受限预设（如 `qq-chat*` 等沙盒预设）通过 `tool_call` 越权调用宿主工具。

## 实测对比（DSH 桌面端 74 工具真实环境）

基于真实 DSH `0.2.1` 桌面端配置（3 个 MCP Server + `dsh-scholar` + `dsh-miro` + `dsh-tool-cordis`）的真机新会话实测：

| 指标 | 安装前（全量注入） | 安装后（`auto` 默认） | 变化 |
|---|---:|---:|---:|
| 顶层直接暴露 `tools` 数量 | 74 | 28（26 核心 + 2 网关） | **-46 个工具** |
| 压缩后 `tools` JSON 体积 | 60,204 字符（70.2 KB） | ~13,600 字符（13.6 KB） | **体积减少 77.4%** |
| 顶层 `tools` Token 开销 (`chars/4`) | ~15,051 tok | ~3,400 tok | **-11,651 tok** |
| `<deferred_tools>` 目录开销 | 0 tok | ~722 tok | +722 tok |
| **首轮净工具开销** | **~15,051 tok** | **~4,122 tok** | **-10,929 tok (-72.6%)** |
| 多轮 Prefix KV Cache | 100% 稳定 | **100% 稳定** | 零缓存失效 |

## 安装方式

在 DeepSeek Harness（桌面端或 Web 端）中：

1. 打开 **插件（Plugins）→ 安装**，填入本仓库地址 `https://github.com/SorcererOfPickles/dsh-tool-index`（或本地目录路径）。
2. 重启一次 DeepSeek Harness，使前端设置面板加载生效（左下角 **设置 → 工具索引**）。
3. 开箱即用，无需手动配置——此后每个新开会话都会自动按需折叠 MCP 与扩展工具。

## 兼容性

| DSH 版本 | 状态 | 说明 |
|---|---|---|
| **0.2.1-rc.3** | ✅ **实测通过** | 本插件开发与测试所用的桌面端版本。全部自动化测试通过，两种派发模式都在真机会话里跑通：Gemini 路由走网关模式，`deepseek-official/deepseek-flash` 走原生解锁。 |
| `0.2.0` | 🟡 预期可用 | 本插件用到的服务与事件在 `0.2` 这一代是连续的，但未单独验证。 |
| `0.1.7` – `0.1.x` | 🟠 尽力兼容 | 若缺少 `toolUpdate`、`agentPresets.acquireScope` 或 `sessionProjections`，会自动退化为纯网关模式；在没有 `settings.section` 契约的版本上，设置面板可能挂不上去。 |
| ≤ `0.1.6` | ❌ 不支持 | 那时 Agent preset 还是目录式（`~/.dsh/.agent-presets/`）而非 Loader 行，`dsh.client` / `settings.section` 这套前端契约也尚未定型。 |

运行要求：**Node.js >= 22**、Cordis `>= 4.0.0`，以及提供 `tools` 与 `systemPrompt` 服务的 Host 组合（任何标准 DSH profile 都满足）。

所有新增能力都是防御式读取的，缺少某个 API 时只会关掉对应功能，不会让插件整体失败：

- 没有 `llm.resolveModelInfo`，或模型信息里没有 `toolUpdate` → `dispatchMode: "auto"` 恒定走缓存安全的网关模式（功能完整，只是少了原生解锁那一步）。
- 没有 `agentPresets.acquireScope` → Token 账单退化为读全局工具快照，而非按预设作用域统计。
- 没有 `sessionProjections` → 设置变更后的即时热应用只对新建会话生效。
- 没有 `webServer`（headless 部署）→ HTTP 路由不注册，Agent 侧的折叠照常工作。
- 设置面板整体包了错误边界，渲染异常只显示一行内联提示，不会把页面打白。

## 进阶配置（`cordis.patch.yml`）

也可以在设置页图形化调整，或在 profile 的 `cordis.patch.yml` 里声明默认值：

```yaml
- id: dsh-tool-index
  name: dsh-tool-index
  config:
    enabled: true
    mode: auto              # 'auto' 自动折叠非核心工具；'explicit' 仅折叠 alwaysFold
    dispatchMode: auto      # 'auto'（自动探测原生/网关） | 'gateway' | 'native'
    minFoldedTools: 3       # 可折叠工具数少于 N 个时自动跳过
    excludePresets:         # 跳过特殊预设
      - minimal
      - ptc
      - qq-chat
      - qq-chat-v2
    alwaysFold: []          # 支持通配符，例如 ["schedule_*", "workflow"]
    neverFold: []           # 强制保持直出，例如 ["scholar_*"]
```

## 开源协议

MIT
