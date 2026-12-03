[中文](./DATA-FORMAT.md) | English · [Back to README](../README.en.md)

# Whale-chan Quips (dsh-quip) · Project Layout, Data Formats & API Contract

This document covers the repository file layout, the three persisted data layers, the HTTP/SSE endpoints, and the host writer probing mechanism for `@yulaiz/dsh-quip` (Whale-chan Quips). For installation and usage, see [README.en.md](../README.en.md).

---

## Project Layout

| Path | Role | Published |
|---|---|---|
| `src/index.js` | **Host plugin**: `session/event` folding, output language resolution (per-session client fallback), session model tracking, host `dsh-session` writer probing, `ctx.llm.stream` execution, stream finish classification, optional session log writing & `generations/` persistence, merged cold-read recovery, mid-turn reload reconstruction, HTTP/SSE routes, and `Config` schema | Yes |
| `src/client.js` | **Client plugin**: `conversation.chat.turnTail` renderer (SSE state-driven pending indicator, accent-bar caption, host `Tooltip`), `conversation.input.dock` early session subscription & UI language reporting (with `locale/change` listener), `settings.section` card (style/language prompt preview, advanced options), generation log panel; built-in `zh`/`en` UI strings | Yes |
| `src/quip-lib.js` | **Pure material utilities**: event folding, 5-rule secret redaction (idempotent, non-destructive to regular identifiers/integers), bilingual material rendering | Yes |
| `src/styles.js` | **Styles & language helpers**: `zh`/`en` presets and fallback pools for all 5 built-in styles (`bigfish`, `playful`, `roast`, `narrator`, `calm`), neutral fallbacks, bilingual output rules, skip-sentinel detection, output language mapping | Yes |
| `locale/zh.json` / `locale/en.json` | Plugin marketplace metadata (`meta.title` / `meta.description` / `meta.detail`) | Yes |
| `cordis.patch.yml` | Bundle patch inserting `{ id: quip, name: '@yulaiz/dsh-quip' }` | Yes |
| `package.json` | `@yulaiz/dsh-quip` manifest and `dsh.client` injection targets; sole runtime dependency `@deepseek-ai/schemastery` | Yes |
| `README.md` / `README.en.md` | Bilingual main guides (installation, usage, settings, and marketplace detail pages) | Yes |
| `docs/DATA-FORMAT.md` / `docs/DATA-FORMAT.en.md` | Bilingual technical reference (project layout, data formats, and API contract) | Yes |
| `icon.png` / `LICENSE` | Plugin icon and MIT license | Yes |
| `tests/quip-lib.mjs` | Unit tests for `quip-lib` and bilingual styles/language mapping | No |
| `tests/host-smoke.mjs` | Host integration smoke tests (mock `dsh-session` in temp dir; never touches `$DSH_HOME`) | No |
| `tests/client-render.mjs` | Client `jsdom` rendering and interaction tests | No |
| `scripts/purge-legacy-records.mjs` | One-off tool to replace legacy pre-v1 records with `plugin:dsh-quip/purged` placeholders while keeping multi-frame zstd layout | No |
| `scripts/repair-zstd-frames.mjs` | Utility to restore multi-frame zstd layout on single-frame compressed session logs | No |
| `scripts/restore-workspace-membership.mjs` | Utility to reattach detached sessions back into workspace membership | No |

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

Each JSON line mirrors the trace object:
- Identity & coordinates: `ts`, `session`, `turn`, `style`, `recordSeq`, `step`, `messageId`, `afterSeq`, `afterMessageId`, `turnEndSeq`, `file`
- Language selection: `outputLanguage` (`auto`, `zh`, or `en`) and `effectiveLanguage` (`zh` or `en`); older entries may omit both fields
- Routing & metadata: `provider`, `model`, `reasoningEffort`, `configuredReasoningEffort`, `effortsOffered`, `providerDefaultEffort`, `modelContextWindow`, `modelDefaultMaxTokens`, `temperature`, `purpose`, `routeSource`
- Config & versions: `maxChars`, `includeReasoning`, `includeRecentContext`, `fallbackEnabled`, `writeSessionLog`, `redacted`, `pluginVersion`, `hostVersion`
- Content & outcome: `material`, `systemPrompt`, `text`, `rawText`, `reasoningText`, `outcome`, `source`, `usage`, `durationMs`, `chunks`, `timing` (`routeMs`, `rebuildMs`, `firstChunkMs`, `firstTextMs`, `streamMs`, `persistMs`), `finishKind`, `failure`, `replayState`, `timedOut`, `timeoutMs`, `turnReason`, `error`

---

## 3. HTTP / SSE Endpoints

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /api/quip/v1/health` | Anonymous | Version & persistence diagnostics (`persistence.enabled` and `persistence.ok`; `enabled: false, ok: true` when session writing is off; when enabled, `writerLabel: 'host-probed'` and `instanceMatch: 'match'` indicate healthy probing, `'pending'` before first write) |
| `GET /api/quip/v1/status` | Anonymous | Current `config`, `providers`, `styles`, `outputLanguages`, `autoLanguage`, `stylePrompts`, `stylePromptsByLang`, `outputRules`, `outputRulesByLang`, `outputRulesAutoByLang`, `defaults`, `sessions`, `sessionModels`, `dataDir`. Optional `?uiLanguage=zh\|en` supplies the preview language for that response when DSH has no explicit preference |
| `GET /api/quip/v1/quips?session=<id>` | Required | Session quip list (cold read merges session log records and local `generations/` records) and `watch: { enabled, subagent, includeInterrupted, generating }`. Optional `uiLanguage=zh\|en` is stored per session for `auto` when DSH has no explicit preference |
| `GET /api/quip/v1/watch?session=<id>` | Required | SSE stream emitting quip frames (`data` + `text`/`source`/`time`) and state frames `{ state: 'generating' \| 'done', turn }` |
| `GET /api/quip/v1/generations` | Required | `?limit=` returns slimmed list (up to 500, replacing large fields with `*Chars` lengths); `?session=<id>&ts=<ms>` returns the full entry |
| `POST /api/quip/v1/config` | Required | Validates and persists configuration updates |

---

## 4. Writer Probing & Compatibility

- Minimum DSH version: `0.2.0-rc.1` (see `engines.dsh`).
- **How persistence works**: DSH's `appendPluginRecord` accesses private `#` fields on `Session`, so V8 brand checks bind to the exact `dsh-session` module instance loaded by the host process. The plugin calls `session.append(null)` to trigger a harmless `TypeError`, extracts the host `dsh-session` module URL via `Error.prepareStackTrace`, and `import()`s that exact URL to hit the host's module cache.
- If a future DSH change alters `Session` internals and breaks probing, quip generation and live UI rendering continue to work, while session log persistence is skipped; check `/api/quip/v1/health` (`persistence`) to diagnose.
