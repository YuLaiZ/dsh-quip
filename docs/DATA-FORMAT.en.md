[中文](./DATA-FORMAT.md) | English · [Back to README](../README.en.md)

# Whale-chan Quips (dsh-quip) · Project Layout, Data Formats & API Contract

This document covers the repository file layout, the three persisted data layers, the HTTP/SSE endpoints, and the host writer probing mechanism for `@yulaiz/dsh-quip` (Whale-chan Quips). For installation and usage, see [README.en.md](../README.en.md).

---

## Project Layout

| Path | Role | Published |
|---|---|---|
| `prompts/common/{zh,en}.md` | Bilingual shared prompt templates (output rules, skip sentinel, neutral fallbacks, dedupe preamble, recent-context header, material closing instruction) | Yes |
| `prompts/styles/<id>.md` | Standalone Markdown persona & bilingual fallback pools for each of the 5 built-in styles (`bigfish`, `playful`, `roast`, `narrator`, `calm`) | Yes |
| `prompts/README.md` | Quick reference for prompt Markdown sections and placeholders | Yes |
| `src/index.js` | **Host entry**: `session/event` folding, output language resolution, session model tracking, generation orchestration, merged cold-read recovery, mid-turn reload reconstruction, and HTTP/SSE routes | Yes |
| `src/config.js` | **Configuration module**: Schemastery `Config` schema (including `customFallbacks`), `currentConfig`, `CONFIG_DEFAULTS`, timeout clamping, and `POST /config` patch validation | Yes |
| `src/generation-store.js` | **Generation log store**: 500-line rolling JSONL writer under `generations/`, legacy single-file migration, directory signature reload, slimmed list projection, and local cold-read recovery | Yes |
| `src/session-record.js` | **Session record protocol**: `plugin:dsh-quip/quip` v1 builders/validators and host `dsh-session-store` / `dsh-session` writer URL probing & resolution | Yes |
| `src/llm-stream.js` | **LLM stream consumer**: `collectStreamResult`, timeout abort racing, failure normalization, and safe JSON snapshotting | Yes |
| `src/prompt-loader.js` | **Markdown loader**: zero-dependency parser & startup validator for `prompts/` sections, paragraphs, fallback lists, and template placeholders | Yes |
| `src/styles.js` | **Styles & rule assembly**: loads presets from `prompts/`, builds output rules and placeholder templates, skip-sentinel checks, custom fallback parsing, and fallback pool lookup | Yes |
| `src/quip-lib.js` | **Pure material utilities**: event folding, pattern-based credential redaction (idempotent, non-destructive to regular identifiers/integers), recent-turn summaries, and bilingual material rendering | Yes |
| `src/client.js` | **Client plugin**: `conversation.chat.turnTail` renderer, `conversation.input.dock` early session subscription & UI language reporting (also on startup), grouped `plugins.bundle.config` UI (host `Switch` / `Menu` / `SegmentedControl` / `SegmentedTabs` / `DisclosureRow` with clean fallbacks, Prompt/Fallback tabs with live length preview), and tiered generation log panel; built-in `zh`/`en` UI strings | Yes |
| `locale/zh.json` / `locale/en.json` | Plugin marketplace metadata (`meta.title` / `meta.description` / `meta.detail`) | Yes |
| `cordis.patch.yml` | Bundle patch inserting `{ id: quip, name: '@yulaiz/dsh-quip' }` | Yes |
| `package.json` | `@yulaiz/dsh-quip` manifest, publish config, and `dsh.client` injection targets; zero runtime dependencies, with `@deepseek-ai/schemastery` and `react` declared as optional `peerDependencies` | Yes |
| `README.md` / `README.en.md` | Bilingual main guides (installation, usage, settings, and marketplace detail pages) | Yes |
| `CONTRIBUTING.md` / `CONTRIBUTING.en.md` | Bilingual contributing guides (adding new styles, prompt format rules, isolated `dsh web` preview, and PR checklist) | No |
| `docs/DATA-FORMAT.md` / `docs/DATA-FORMAT.en.md` | Bilingual technical reference (project layout, data formats, and API contract) | Yes |
| `docs/images/` | Plugin screenshots displayed in the README and marketplace detail view | Yes |
| `screenshots.json` | Marketplace screenshot manifest listing display images under `docs/images/` | No |
| `.gitattributes` | GitHub source-archive rules (`export-ignore` for non-runtime files such as `tests/` and `scripts/`) | No |
| `icon.png` / `LICENSE` | Plugin icon and MIT license | Yes |
| `tests/quip-lib.mjs` | Unit tests for `quip-lib` and bilingual styles/language mapping | No |
| `tests/host-smoke.mjs` | Host integration smoke tests (mock `dsh-session` and `dsh-session-store` in temp dir; never touches `$DSH_HOME`) | No |
| `tests/client-render.mjs` | Client `jsdom` rendering and interaction tests | No |
| `scripts/purge-legacy-records.mjs` | One-off tool to replace legacy pre-v1 records with `plugin:dsh-quip/purged` placeholders while keeping multi-frame zstd layout | No |
| `scripts/repair-zstd-frames.mjs` | Utility to restore multi-frame zstd layout on single-frame compressed session logs | No |
| `scripts/restore-workspace-membership.mjs` | Utility to reattach detached sessions back into workspace membership | No |
| `scripts/session-zstd.mjs` / `scripts/maintenance-files.mjs` | Shared maintenance helpers for `node:zlib` zstd frame validation and safe file replacement | No |
| `tests/scripts.mjs` | Maintenance script tests using temporary fixtures | No |
| `assets/quip.webp` | Shared README and settings banner | Yes |

---

## Three Data Layers

| # | Data | Location | Writer | Lifecycle | Readers |
|---|---|---|---|---|---|
| 1 | **Session log plugin record** (opt-in, off by default) | `type === 'plugin:dsh-quip/quip'` lines inside `$DSH_HOME/sessions/<project>/<session>/session.v*.jsonl.zstd` | DSH `appendPluginRecord` (when `writeSessionLog` is enabled) | Persists with session, included in forks/exports; never enters main LLM context | Cold read by `dsh-quip`; `plugin:*`-aware usage trackers; ignored safely via `ignorable: true` by other readers |
| 2 | **Generation logs** | `$DSH_HOME/quip/generations/generations-<YYYYMMDD-HHmmss>.jsonl` (overridable via `QUIP_DATA_DIR`) | Plugin (append-only, 500 lines per file) | Kept forever; excluded from forks/exports; delete files to clear | Generation log panel, `GET /api/quip/v1/generations`, and cold-read recovery when session log writing is off |
| 3 | **Runtime entries** | In-memory `Map`; streamed via `/quips` and `/watch` (SSE) | Plugin | Process lifetime; cleared on `session/disposed` | Client `turnTail` renderer |

---

## 1. Session Log `plugin:dsh-quip/quip` (Format `v = 1`)

### Envelope (written by DSH)

| Field | Value | Notes |
|---|---|---|
| `type` | `"plugin:dsh-quip/quip"` | DSH `plugin:` namespace convention |
| `seq` | integer | Monotonic log sequence returned by `appendPluginRecord` |
| `time` | Unix ms | Timestamp recorded by DSH |
| `ignorable` | `true` | Allows unknown consumers to skip safely without breaking session reconstruction |
| `data` | JSON object | Plugin payload |

### `data` Payload

| Field | Type | Origin | Description |
|---|---|---|---|
| `v` | `1` | Custom | Schema version. Cold reader accepts only `v === 1`, numeric `turn`, and array `message.content` |
| `turn` | `number` | DSH | Turn number matching the host turn |
| `step` | `number` | DSH field + custom value | Last `step/end` step `+ 1` (a virtual step after `turn/end` that never collides with native `assistant/message` slots) |
| `message` | `object` | DSH | Native `AssistantMessage` shape: `role: "assistant"`, `content: [{ type: "text", text }]`, `id: "quip-<sessionId>-<turn>-<step>-<base36>"`, `source` |
| `message.source` | `object` | DSH + custom kind | `{ kind: "model", provider, model }` for model outputs; `{ kind: "dsh-quip" }` for built-in fallbacks |
| `usage` | `TokenUsage \| null` | DSH | Verbatim token usage from the provider (`null` if call never started) |
| `request` | `object` | DSH | Attempted `provider` / `model` (`null` if none registered), optional `reasoningEffort`, `temperature`; `maxTokens` is omitted |
| `after` | `object` | Custom | Anchor to the reviewed reply and turn end: `{ seq, messageId, turnEndSeq }` |
| `plugin` | `object` | Custom | `{ name: "dsh-quip", purpose: "dsh-quip/generate", style, source, outcome, routeSource, durationMs, finish?, failure? }` |

**Example (model-generated)**:

```json
{
  "type": "plugin:dsh-quip/quip",
  "seq": 105,
  "time": 1795505165487,
  "ignorable": true,
  "data": {
    "v": 1,
    "turn": 1,
    "step": 8,
    "message": {
      "role": "assistant",
      "content": [{ "type": "text", "text": "That landed cleaner than expected." }],
      "source": { "kind": "model", "provider": "example-provider", "model": "example-model" },
      "id": "quip-session-1-1-8-m1abc2"
    },
    "usage": { "inputTokens": 1026, "outputTokens": 29, "totalTokens": 1055 },
    "request": { "provider": "example-provider", "model": "example-model", "reasoningEffort": "low", "temperature": 1.2 },
    "after": { "seq": 102, "messageId": "c478c1a9-0000-0000-0000-000000000000", "turnEndSeq": 104 },
    "plugin": {
      "name": "dsh-quip",
      "purpose": "dsh-quip/generate",
      "style": "playful",
      "source": "model",
      "outcome": "ok",
      "routeSource": "config",
      "durationMs": 1353,
      "finish": "stop"
    }
  }
}
```

### Purge Placeholders & Multi-Frame Zstd Layout

DSH requires `seq === lineIndex` with no gaps, and expects multi-frame `.jsonl.zstd` logs where frame 1 contains strictly the single session header line. `scripts/purge-legacy-records.mjs` therefore replaces obsolete records in place with `{ "type": "plugin:dsh-quip/purged", "seq": …, "time": …, "data": {}, "ignorable": true }` and writes frame 1 separately from subsequent frames.

---

## 2. `generations/` Log Files

Files are named `generations-<YYYYMMDD-HHmmss>.jsonl` (with optional `-N` collision suffix), capped at 500 lines per file (append-only). Directory changes are detected via a `name:size:mtime` signature on `/generations` requests, and legacy single-file `generations.jsonl` is automatically migrated on startup.

Each JSON line contains the following fields:

| Fields | Meaning |
|---|---|
| `ts` / `session` / `turn` / `style` | Start time in Unix milliseconds (cancellation time for queued cancellations; monotonically incremented within the same millisecond to keep `(session, ts)` unique), session ID, turn, and effective style |
| `outputLanguage` / `effectiveLanguage` | Configured language (`auto` / `zh` / `en`) and the resolved language for this turn (`zh` / `en`). Older records may omit both |
| `recordSeq` / `step` / `messageId` / `afterSeq` / `afterMessageId` / `turnEndSeq` | Session log coordinates. `recordSeq` is `null` when no session log record was written |
| `file` | Filename containing the record |
| `provider` / `model` / `reasoningEffort` / `configuredReasoningEffort` | Attempted route, effective reasoning effort, and configured effort (fixed mode: the configured value before resolving `auto`; auxiliary mode: the reasoning effort configured for the DSH auxiliary model, `null` when unset) |
| `effortsOffered` / `providerDefaultEffort` / `modelContextWindow` / `modelDefaultMaxTokens` | Advertised reasoning levels, default effort, context window, and default output limit. Window and limit are omitted when unavailable |
| `temperature` / `purpose` / `routeSource` | Sampling temperature, auxiliary call category (`dsh-quip/generate`), and route source: `session` follows the session model / `config` is the fixed model / `auxiliary` follows the DSH auxiliary model (including the session-model fallback when Automatic finds no listed candidate and the fallback on hosts without the `auxiliaryModel` service—use it to tell that the auxiliary mode was active; the actual route is in `provider` / `model`) |
| `maxChars` / `includeReasoning` / `includeRecentContext` / `fallbackEnabled` / `writeSessionLog` / `redacted` | Configuration snapshot. Valid records without a successful session log write are eligible for local cold recovery. Older records may omit `includeRecentContext` |
| `pluginVersion` / `hostVersion` | Plugin version and host version (from `DSH_CLIENT_VERSION`) |
| `material` / `systemPrompt` | Full material and system prompt sent to the model. The `bigfish` style omits the current turn’s duration and tool sections. Lines in user messages, assistant replies, and reasoning that match material headings are rendered as quotes. |
| `text` / `rawText` / `reasoningText` | Final display text, full untrimmed model output, and the quip model's own reasoning |
| `outcome` / `source` | Call outcome (`ok` / `empty` / `timeout` / `aborted` / `error` / `skip` / `no-provider`) and text source (`model` / `fallback` / `skip` / `no-provider` / `error`) |
| `usage` / `durationMs` / `chunks` / `timing` | Provider token usage, total duration, chunk count, and six timings (`routeMs` / `rebuildMs` / `firstChunkMs` / `firstTextMs` / `streamMs` / `persistMs`) |
| `finishKind` / `failure` / `replayState` / `timedOut` / `timeoutMs` / `turnReason` / `error` | Finish reason, structured failure (including `session-disposed`), provider replay metadata, timeout flag and threshold, turn end reason, and error summary |

The generation panel's **Copy location command** requires `find`, `zstd`, and `jq` in a POSIX shell on macOS or Linux.

---

## 3. HTTP / SSE Endpoints

| Endpoint | Access | Request | Response |
|---|---|---|---|
| `GET /api/quip/v1/banner` | DSH authentication | No parameters | `200` with the settings banner (`image/webp`), `404` if unavailable, `405` for other methods |
| `GET /api/quip/v1/health` | DSH authentication | No parameters | `200` with `{ ok, name, version, persistence }`. `persistence` contains `enabled`, `ok`, `writerLabel`, `instanceMatch`, `hostSessionUrl`, `writerUrl`, `candidates`, `appended`, `failed`, and `lastError`. With session log writing disabled, `enabled: false, ok: true` |
| `GET /api/quip/v1/status` | DSH authentication | Optional `uiLanguage=zh\|en` for this response's preview when DSH has no explicit language preference; a valid value is also recorded as the process-wide most recent client interface language, the `auto` fallback for sessions not opened in the frontend; the client also calls this endpoint with the active interface language on startup and on locale changes with no open session | `200` with `config`, `providers`, `auxiliary`, `styles`, `outputLanguages`, `autoLanguage`, `stylePrompts`, `stylePromptsByLang`, `stylePromptTemplatesByLang`, `styleFallbacks`, `styleFallbacksByLang`, `neutralFallbacks`, `neutralFallbacksByLang`, `outputRules`, `outputRulesByLang`, `outputRulesAutoByLang`, `outputRuleTemplatesByLang`, `outputRuleTemplatesAutoByLang`, `defaults`, `sessions`, `sessionModels`, `dataDir`. `auxiliary` is `{ available: false }` when the host has no `auxiliaryModel` service, otherwise `{ available: true, mode, configuredModel, configuredEffort, resolved }`: `mode` is `fixed` / `automatic` / `null` (`null` when reading the auxiliary-model setting fails or is invalid); `configuredModel` is `{ provider, model }`, `'automatic'`, or `null`; `configuredEffort` is a non-empty string or `null`; `resolved` is `{ provider, model }`, `'primary'` (no automatic candidate listed, falls back to the session model), or `null` (a provider catalog failed to load). The preview fields are kept for API consumers and tests; the settings page currently only uses `available` |
| `GET /api/quip/v1/quips` | DSH authentication | Required nonempty `session`. Optional `uiLanguage=zh\|en` for per-session `auto` language selection; when the session is verifiable, it also updates that process-level cache | `200` with `{ quips, watch }`. The list keeps the newest `historyPerSession` entries (ordered by ascending turn) after merging log and local records on cold read. `watch` contains `{ enabled, subagent, includeInterrupted, generating }`, where `generating` lists both active and queued turns in the per-session serial queue in ascending order. Missing or empty `session` returns `400` |
| `GET /api/quip/v1/watch` | DSH authentication | Required nonempty `session` | `200` with `text/event-stream`, initial `retry: 3000` (ms), and a `: ping` heartbeat every 25 seconds. Missing or empty `session` returns `400` |
| `GET /api/quip/v1/generations` | DSH authentication | Optional `session` filter and `limit` (default 20, positive values rounded and capped at 500). Nonempty `session` plus `ts` (Unix ms) selects one full record and bypasses the list limit | `200` with `{ generations }`, from the 500 most recent cached records. List mode replaces `material`, `systemPrompt`, `rawText`, and `reasoningText` with their `*Chars` lengths. Detail mode returns an array with one full record or an empty array |
| `POST /api/quip/v1/config` | DSH authentication | JSON configuration patch, either directly or wrapped in `{ config: patch }` | `200` with `{ config }` after saving. A non-POST request returns `405`. Missing `configEditor` or plugin entry returns `503`. Invalid JSON, a body over 64 KiB, or validation or save failure returns `400` |

All endpoints declare `auth: 'required'`: on DSH `0.3+`, the host `webServer` enforces Host/Origin fencing and credential admission; on DSH `0.2.x`, the plugin route guard delegates the same checks to `connection.requestRejection` (failing closed when the authentication service is unavailable). Failed auth returns `401` (unauthorized), `403` (cross-site or origin rejected), or `503` (authentication unavailable), each with `Cache-Control: no-store`. Route-level JSON errors use `{ error: string }`. An absent or empty `session` on `/quips` or `/watch` returns `{ error: "missing session parameter" }`.

With session log writing enabled, `persistence.ok` is true once the writer is ready, its instance status is anything other than `mismatch`, and either no write has been attempted or the latest write succeeded. A write failure sets `lastError`, and the next successful write clears it. `failed` retains the cumulative failure count.

**SSE frames.** Each message carries JSON in a `data:` line. A quip frame contains the runtime entry (record `data` plus `text`, `source`, and `time`). State frames carry `{ state, turn }`. `generating` is emitted when a turn enters the per-session serial queue (covering both active and queued turns), `done` ends an attempt with no quip, and `rewind` invalidates entries from that turn onward. A quip frame itself ends the attempt.

---

## 4. Writer Probing & Compatibility

- The plugin follows the DSH host’s Node.js requirements. The repository maintenance scripts in `scripts/` use built-in zstd and require Node.js `22.15.0` or later.
- Compatible with DeepSeek Harness `0.2.x` (starting with `0.2.0-rc.1`), `0.3.x`, and `0.4.x` (starting with `0.4.0-rc.1`). See `engines.dsh` for the exact version range.
- **How persistence works**: DSH's `appendPluginRecord` accesses private `#` fields on `Session`, so V8 brand checks bind to the exact `Session` module instance loaded by the host process (`@deepseek-ai/dsh-session-store` on DSH `0.3+`, `@deepseek-ai/dsh-session` on `0.2.x`). The plugin calls `session.append(null)` to trigger a harmless `TypeError`, extracts the host writer module URL via `Error.prepareStackTrace`, and `import()`s that exact URL to hit the host's module cache; static candidates prefer `@deepseek-ai/dsh-session-store` and fall back to `@deepseek-ai/dsh-session`.
- If a future DSH change alters `Session` internals and breaks probing, quip generation and live UI rendering continue to work, while session log persistence is skipped; check `/api/quip/v1/health` (`persistence`) to diagnose.
