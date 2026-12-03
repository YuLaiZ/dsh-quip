中文 | [English](./DATA-FORMAT.en.md) · [返回 README](../README.md)

# 大肥鱼碎碎念（dsh-quip）· 文件清单、数据格式与接口契约

本文档记录 `@yulaiz/dsh-quip`（大肥鱼碎碎念）的仓库文件清单、三类落盘数据的格式契约、HTTP / SSE 端点说明以及宿主写入器探测机制。用户安装与设置说明见 [README.md](../README.md)。

---

## 项目文件清单

| 路径 | 职责 | 随包发布 |
|---|---|---|
| `prompts/common/{zh,en}.md` | 双语公共提示词模板（输出规则、跳过哨兵、中性兜底池、历史去重引导语、轻量前情标题、素材收尾指令） | 是 |
| `prompts/styles/<id>.md` | 5 套内置风格（`bigfish` / `playful` / `roast` / `narrator` / `calm`）的独立 Markdown 人设与中英兜底池 | 是 |
| `prompts/README.md` | 提示词与兜底池 Markdown 格式速查 | 是 |
| `src/index.js` | **Host 主入口**：`session/event` 折叠、输出语言解析、会话模型跟踪、生成编排、冷读合并恢复、重载补折与 HTTP / SSE 路由 | 是 |
| `src/config.js` | **配置模块**：Schemastery `Config` schema（含 `customFallbacks`）、`currentConfig`、`CONFIG_DEFAULTS`、超时钳制与 `POST /config` 补丁校验 | 是 |
| `src/generation-store.js` | **生成记录存储**：`generations/` 按 500 条分文件滚动写入、旧单文件迁移、目录签名重载、列表瘦身与本地记录冷读 | 是 |
| `src/session-record.js` | **会话日志协议**：`plugin:dsh-quip/quip` v1 构造与校验、宿主 `dsh-session` 写入器 URL 探测与解析 | 是 |
| `src/llm-stream.js` | **LLM 流消费**：`collectStreamResult`、超时中止竞态、失败事实归一化与安全 JSON 快照 | 是 |
| `src/prompt-loader.js` | **Markdown 加载器**：零依赖解析 `prompts/` 的二级标题、段落、兜底列表、占位符模板及启动校验 | 是 |
| `src/styles.js` | **风格与规则装配**：从 `prompts/` 加载预设、公共输出规则及带占位符模板、跳过哨兵识别、自定义兜底池解析与兜底抽取 | 是 |
| `src/quip-lib.js` | **素材纯逻辑**：事件折叠、5 条规则密钥脱敏（幂等、不误杀普通标识符与纯整数）、轻量前情摘要与双语素材渲染 | 是 |
| `src/client.js` | **Client 半边**：`conversation.chat.turnTail` 尾注渲染、`conversation.input.dock` 提前订阅与语言上报、`settings.section` 多卡片分组设置页（宿主 `Switch` / `Menu` / `SegmentedControl` / `SegmentedTabs` / `DisclosureRow` 优先复用、提示词/兜底池 Tab 与长度实时预览）、分层生成记录面板；内置 `zh` / `en` UI 词典 | 是 |
| `locale/zh.json` / `locale/en.json` | 插件市场元信息（`meta.title` / `meta.description` / `meta.detail`） | 是 |
| `cordis.patch.yml` | Bundle patch，向 profile 插入 `{ id: quip, name: '@yulaiz/dsh-quip' }` | 是 |
| `package.json` | `@yulaiz/dsh-quip` 包定义与 `dsh.client` 注入目标；唯一运行时依赖 `@deepseek-ai/schemastery` | 是 |
| `README.md` / `README.en.md` | 中英文主文档（安装、使用、设置说明，同时作为插件详情页） | 是 |
| `CONTRIBUTING.md` / `CONTRIBUTING.en.md` | 中英文贡献指南（新增风格步骤、Markdown 规范、隔离 `dsh web` 预览与 PR 清单） | 否 |
| `docs/DATA-FORMAT.md` / `docs/DATA-FORMAT.en.md` | 中英文参考文档（文件清单、数据格式与接口契约） | 是 |
| `icon.png` / `LICENSE` | 插件图标与 MIT 许可证 | 是 |
| `tests/quip-lib.mjs` | `quip-lib` 与双语风格 / 语言映射单元测试 | 否 |
| `tests/host-smoke.mjs` | Host 集成冒烟测试（临时目录 mock `dsh-session`，不碰 `$DSH_HOME`） | 否 |
| `tests/client-render.mjs` | Client `jsdom` 渲染与交互测试 | 否 |
| `scripts/purge-legacy-records.mjs` | 一次性清理脚本：将历史旧版 record 原位替换为 `plugin:dsh-quip/purged` 占位行并保留多帧 zstd 结构 | 否 |
| `scripts/repair-zstd-frames.mjs` | 工具脚本：修复被压成单帧的 zstd 会话日志，恢复「首帧独占 header」结构 | 否 |
| `scripts/restore-workspace-membership.mjs` | 工具脚本：将掉出工作区列表的会话重新挂回 `sessionIds` | 否 |

---

## 三类数据概览

| # | 数据 | 位置 | 写入者 | 生命周期 | 消费者 |
|---|---|---|---|---|---|
| 1 | **会话日志 plugin record**（可选，默认关闭） | `$DSH_HOME/sessions/<project>/<session>/session.v*.jsonl.zstd` 中 `type === 'plugin:dsh-quip/quip'` 的行 | DSH `appendPluginRecord`（开启 `writeSessionLog` 时写入） | 随会话持久、随 fork / 导出携带；不进主模型上下文 | 本插件冷读；支持 `plugin:*` 的统计工具；其余读者按 `ignorable` 跳过 |
| 2 | **生成过程记录** | `$DSH_HOME/quip/generations/generations-<YYYYMMDD-HHmmss>.jsonl`（`QUIP_DATA_DIR` 可覆盖） | 插件自写（每文件 500 条，只追加不重写） | 永久保留；不随 fork / 导出；删文件即删历史 | 设置卡「查看生成记录」、`GET /api/quip/v1/generations`、关闭会话写入时的冷读恢复 |
| 3 | **运行时 entry** | 进程内存 `Map`；经 `/quips`、`/watch`（SSE）输出 | 插件自维护 | 进程内；会话 dispose 即清 | Client `turnTail` 渲染 |

---

## 1. 会话日志 `plugin:dsh-quip/quip`（Format `v = 1`）

### 外层信封（由 DSH 写入）

| 字段 | 取值 | 说明 |
|---|---|---|
| `type` | `"plugin:dsh-quip/quip"` | DSH `plugin:` 命名空间约定 |
| `seq` | 整数 | DSH 分配的连续日志序号（`appendPluginRecord` 返回） |
| `time` | Unix 毫秒 | DSH 写入时刻 |
| `ignorable` | `true` | DSH 约定：不识别该 `type` 的读者可安全跳过，不影响会话重建 |
| `data` | JSON 对象 | 插件自有负载 |

### `data` 字段表

| 字段 | 类型 | 归属 | 含义 |
|---|---|---|---|
| `v` | `1` | 自定义 | record 格式版本；冷读仅识别 `v === 1`、`turn` 为数字、`message.content` 为数组的记录 |
| `turn` | `number` | DSH 约定 | 本轮 turn 号 |
| `step` | `number` | DSH 字段名 + 自定义取值 | 本轮最后一个 `step/end` 的 `step + 1`，占一个主循环永远不会走到的虚拟步，避免与同轮 `assistant/message` 冲突 |
| `message` | `object` | DSH 约定 | 原生 `AssistantMessage` 形状：`role: "assistant"`、`content: [{ type: "text", text }]`、`id: "quip-<sessionId>-<turn>-<step>-<base36>"`、`source` |
| `message.source` | `object` | DSH 约定 + 自定义 kind | 模型生成时为 `{ kind: "model", provider, model }`；兜底句为 `{ kind: "dsh-quip" }`（不挂模型归属） |
| `usage` | `TokenUsage \| null` | DSH 约定 | 原样透传该次模型调用的用量（含 `reasoningTokens` 等可选字段）；未调通为 `null` |
| `request` | `object` | DSH 约定 | 尝试调用的路由与采样参数：`provider` / `model`（无路由时为 `null`）、可选 `reasoningEffort`、`temperature`；刻意省略 `maxTokens` |
| `after` | `object` | 自定义 | 锚定本轮最后一条 `assistant/message` 与 `turn/end`：`{ seq, messageId, turnEndSeq }` |
| `plugin` | `object` | 自定义 | `{ name: "dsh-quip", purpose: "dsh-quip/generate", style, source, outcome, routeSource, durationMs, finish?, failure? }` |

**典型示例（模型生成）**：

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
      "content": [{ "type": "text", "text": "（叉腰）这波三个文件一发入魂。" }],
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

### 清除占位行与多帧 zstd 结构

DSH 要求会话日志 `seq === 行号 - 1` 严格连续，且 `.jsonl.zstd` 为**多帧**结构——第一帧必须恰好只有 session header 一行，其后每批追加独立压缩帧。因此 `scripts/purge-legacy-records.mjs` 清理历史旧版本记录时，会原位替换为 `{ "type": "plugin:dsh-quip/purged", "seq": …, "time": …, "data": {}, "ignorable": true }`，并在重写时保留首帧 header 独占一帧的格式。

---

## 2. `generations/` 生成过程记录

文件命名：`generations-<YYYYMMDD-HHmmss>.jsonl`（撞名带 `-N` 后缀），每文件最多 500 条只追加不重写；插件通过目录文件列表签名（`名:size:mtime`）感知手动删文件；启动时若存在旧版单文件 `generations.jsonl` 会自动改名迁入目录。

每行 JSON 包含字段：

| 字段 | 含义 |
|---|---|
| `ts` / `session` / `turn` / `style` | 发起毫秒时间戳、会话 id、轮次、生效风格 |
| `outputLanguage` / `effectiveLanguage` | 配置值（`auto` / `zh` / `en`）与本轮选定的目标语言（`zh` / `en`）。旧记录可省略这两个字段 |
| `recordSeq` / `step` / `messageId` / `afterSeq` / `afterMessageId` / `turnEndSeq` | 对应会话日志定位坐标（未写入会话日志时 `recordSeq` 为 `null`） |
| `file` | 所属记录文件名 |
| `provider` / `model` / `reasoningEffort` / `configuredReasoningEffort` | 尝试的路由、生效思考等级与解析 `auto` 前的配置等级 |
| `effortsOffered` / `providerDefaultEffort` / `modelContextWindow` / `modelDefaultMaxTokens` | 模型公布的思考等级、默认等级、上下文窗口与默认输出上限（未公布则省略窗口/上限键） |
| `temperature` / `purpose` / `routeSource` | 采样温度、辅助调用分类（`dsh-quip/generate`）、路由来源（`session` / `config`） |
| `maxChars` / `includeReasoning` / `includeRecentContext` / `fallbackEnabled` / `writeSessionLog` / `redacted` | 当次生成生效的配置快照（`writeSessionLog === false` 的记录在冷读时由插件回读恢复；旧记录可省略 `includeRecentContext`） |
| `pluginVersion` / `hostVersion` | 插件版本与宿主版本（来自 `DSH_CLIENT_VERSION`） |
| `material` / `systemPrompt` | 发送给模型的完整素材与系统提示词 |
| `text` / `rawText` / `reasoningText` | 最终展示文本、模型原始输出（未 `trim`）、碎碎念模型自身思考全文 |
| `outcome` / `source` | 模型调用结局（`ok` / `empty` / `timeout` / `aborted` / `error` / `skip` / `no-provider`）与最终文本来源（`model` / `fallback` / `skip` / `no-provider` / `error`） |
| `usage` / `durationMs` / `chunks` / `timing` | 原样 token 用量、总耗时、chunk 数、6 段耗时明细（`routeMs` / `rebuildMs` / `firstChunkMs` / `firstTextMs` / `streamMs` / `persistMs`） |
| `finishKind` / `failure` / `replayState` / `timedOut` / `timeoutMs` / `turnReason` / `error` | 结束原因、结构化失败事实（含 `session-disposed`）、provider 回放元数据、超时标志与阈值、轮次结束原因、错误摘要 |

---

## 3. HTTP / SSE 端点

| 端点 | 认证 | 用途 |
|---|---|---|
| `GET /api/quip/v1/health` | 匿名 | 版本与持久化诊断（含 `persistence.enabled` 与 `persistence.ok`；关闭写入时 `enabled` 为 `false`、`ok` 为 `true`；开启后 `writerLabel: 'host-probed'` 且 `instanceMatch: 'match'` 表示正常，首次写入前为 `pending`） |
| `GET /api/quip/v1/status` | 匿名 | 当前 `config`、`providers`、`styles`、`outputLanguages`、`autoLanguage`、`stylePrompts`、`stylePromptsByLang`、`stylePromptTemplatesByLang`、`styleFallbacks`、`styleFallbacksByLang`、`neutralFallbacks`、`neutralFallbacksByLang`、`outputRules`、`outputRulesByLang`、`outputRulesAutoByLang`、`outputRuleTemplatesByLang`、`outputRuleTemplatesAutoByLang`、`defaults`、`sessions`、`sessionModels`、`dataDir`（目录 realpath）。无 DSH 语言偏好时可用 `?uiLanguage=zh\|en` 为本次响应提供自动预览语言 |
| `GET /api/quip/v1/quips?session=<id>` | 需认证 | 会话碎碎念列表（冷读合并会话日志与本机 `generations/` 记录）与 `watch: { enabled, subagent, includeInterrupted, generating }`。可选 `uiLanguage=zh\|en` 在 DSH 未显式设置语言偏好时按会话隔离保存供 `auto` 使用 |
| `GET /api/quip/v1/watch?session=<id>` | 需认证 | SSE 增量推送：碎碎念帧（record `data` + `text`/`source`/`time`）与状态帧 `{ state: 'generating' \| 'done', turn }` |
| `GET /api/quip/v1/generations` | 需认证 | `?limit=` 取最近记录列表（上限 500，裁剪大字段改带 `*Chars` 字数）；`?session=<id>&ts=<ms>` 取单条完整记录 |
| `POST /api/quip/v1/config` | 需认证 | 校验并写回插件配置 |

---

## 4. 写入器探测与兼容性

- 最低要求 DeepSeek Harness `0.2.0-rc.1`（以 `engines.dsh` 为准）。
- **写入器探测原理**：DSH 的 `appendPluginRecord` 通过 `Session` 私有方法写入，V8 私有方法品牌检查绑定到宿主加载的那份 `dsh-session` 类定义。插件对宿主 Session 实例调 `session.append(null)` 触发无副作用 `TypeError`，通过 `Error.prepareStackTrace` 获取宿主 `dsh-session` 模块 URL 并 `import()` 命中同一模块缓存。
- 若未来 DSH 变更 `Session` 内部结构导致探测失效，碎碎念仍可正常生成并实时展示，但不会写入会话日志；可通过 `/api/quip/v1/health` 的 `persistence` 字段诊断。
