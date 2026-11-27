# dsh-tool-index

**English** | [简体中文](README.zh.md)

**On-demand tool indexing for DeepSeek Harness (DSH)** — stop paying 15k–40k tokens on turn 1 for every installed MCP server and extension plugin, **without breaking Prefix KV Cache** and **without waiting for model-specific wire protocol extensions**.

## Why?

Every MCP server or tool bundle you install in DSH appends full JSON Schemas into the top-level `tools` array on step 1. With a few MCP servers installed, a fresh session easily starts with **70+ tools (~15,000–35,000 tokens)** before you even type "hello".

Naive "per-step Tool RAG" (swapping the top-level `tools` array every turn) **destroys Prefix KV Cache**, forcing the LLM engine to re-prefill the entire conversation history whenever a single tool changes.

`dsh-tool-index` takes the cache-safe **Hybrid Dual-Mode Index** approach (`dispatchMode: "auto"`):

1. **Core tools stay native**: High-frequency coding tools (`read`, `write`, `edit`, `glob`, `grep`, `bash`/`pwsh`, `skill`, `subagent`, etc.) remain directly callable in the top-level `tools` array.
2. **Extensions & MCP tools fold into `<deferred_tools>`**: Bulky MCP namespaces and low-frequency plugins are summarized into a tiny, grouped prompt catalog (~15 tokens/tool).
3. **Automatic Native ↔ Gateway Switching (`dispatchMode: "auto"`)**:
   - **On DSH Native `toolUpdate` routes** (`toolUpdate: "addition-only" | "in-history"`, e.g. official `deepseek-flash` or Anthropic Messages): calling `tool_search` **natively unlocks** the matched tools in-session! DSH automatically appends a cache-safe `developer: tool-addition` block at the tail of the history, so the model calls the tool **directly by its native name** with full structured-output schema enforcement—and without duplicating schema JSON in text.
   - **On Universal routes** (`toolUpdate === undefined`, e.g. Google Gemini, OpenAI `/v1/chat/completions`, or local engines like Strata / vLLM / llama.cpp): `tool_search` keeps the top-level `tools` array **100% static** (preventing Prefix KV Cache invalidation), returns the exact JSON Schemas in a normal `tool_result` message, and dispatches calls via `tool_call`.
   - **Seamless mid-session `/model` switching & `resume`**: Switching models mid-conversation or resuming a persisted session automatically adapts between both modes without breaking session history!
4. **Security-preserving**: Snapshots only the tools already visible to the target Agent Preset before folding—never leaks restricted host tools into sandboxed/chat presets.

## Benchmark (Live Desktop Profile Verification)

Measured on a real DSH `0.2.1` desktop profile with 3 MCP servers + `dsh-scholar` + `dsh-miro` + `dsh-tool-cordis` installed:

| Metric | Without `dsh-tool-index` | With `dsh-tool-index` (`auto`) | Delta |
|---|---:|---:|---:|
| Active top-level `tools` | 74 | 28 (26 core + 2 gateway) | **-46 tools** |
| Minified `tools` JSON size | 60,204 chars (70.2 KB) | ~13,600 chars (13.6 KB) | **-77.4% JSON** |
| Top-level `tools` tokens (`chars/4`) | ~15,051 tok | ~3,400 tok | **-11,651 tok** |
| `<deferred_tools>` index tokens | 0 tok | ~722 tok | +722 tok |
| **Net initial tool overhead** | **~15,051 tok** | **~4,122 tok** | **-10,929 tok (-72.6%)** |
| Prefix KV Cache across turns | 100% stable | **100% stable** | Zero cache busting |

## Installation

In DeepSeek Harness (Desktop or Web):

1. Open **Plugins → Install** and enter the GitHub repository URL (`https://github.com/SorcererOfPickles/dsh-tool-index`) or a local checkout path.
2. Restart DeepSeek Harness once to load the Web Settings panel (**Settings → Tool Index**).
3. No configuration required—all newly started sessions automatically fold MCP and extension tools while keeping core coding tools native.

## Compatibility

| DSH version | Status | Notes |
|---|---|---|
| **0.2.1-rc.3** | ✅ **Verified** | The desktop build this plugin was developed and tested against. All automated tests pass, and both dispatch modes were exercised in a live session: gateway mode on a Gemini route, native unlock on `deepseek-official/deepseek-flash`. |
| `0.2.0` | 🟡 Expected to work | The services and events used here are continuous across the `0.2` line. Not separately tested. |
| `0.1.7` – `0.1.x` | 🟠 Best effort | Falls back to gateway-only dispatch when `toolUpdate`, `agentPresets.acquireScope`, or `sessionProjections` are unavailable. The Settings panel may not mount on builds without the `settings.section` contract. |
| ≤ `0.1.6` | ❌ Not supported | Agent presets were directory-based (`~/.dsh/.agent-presets/`) rather than Loader rows, and the `dsh.client` / `settings.section` surface was not yet settled. |

Runtime requirements: **Node.js >= 22**, Cordis `>= 4.0.0`, and a Host composition that provides the `tools` and `systemPrompt` services (every standard DSH profile does).

Every newer capability is read defensively, so a missing API degrades one feature instead of failing the plugin:

- No `llm.resolveModelInfo` or no `toolUpdate` on the model → `dispatchMode: "auto"` always uses the cache-safe gateway (fully functional, just without the native-unlock shortcut).
- No `agentPresets.acquireScope` → the Token dashboard falls back to the global tool snapshot instead of a preset-scoped one.
- No `sessionProjections` → live re-apply after a Settings change is limited to newly created sessions.
- No `webServer` (headless deployments) → the HTTP routes stay unregistered; folding still works for agents.
- The Settings panel is wrapped in an error boundary, so a rendering failure shows an inline message instead of blanking the page.

## Configuration (`cordis.patch.yml`)

```yaml
- id: dsh-tool-index
  name: dsh-tool-index
  config:
    enabled: true
    mode: auto              # 'auto' folds everything not in alwaysActive; 'explicit' folds only alwaysFold
    dispatchMode: auto      # 'auto' (native unlock if route supports toolUpdate, else gateway) | 'gateway' | 'native'
    minFoldedTools: 3       # skip folding if fewer than N tools would be folded
    excludePresets:         # leave special presets untouched
      - minimal
      - ptc
      - qq-chat
      - qq-chat-v2
    alwaysFold: []          # wildcard patterns, e.g. ["schedule_*", "workflow"]
    neverFold: []           # wildcard patterns to keep native, e.g. ["scholar_*"]
```

## License

MIT
