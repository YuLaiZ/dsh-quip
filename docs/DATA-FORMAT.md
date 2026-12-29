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
| `src/session-record.js` | **会话日志协议**：`plugin:dsh-quip/quip` v1 构造与校验、宿主 `dsh-session-store` / `dsh-session` 写入器 URL 探测与解析 | 是 |
| `src/llm-stream.js` | **LLM 流消费**：`collectStreamResult`、超时中止竞态、失败事实归一化与安全 JSON 快照 | 是 |
| `src/prompt-loader.js` | **Markdown 加载器**：零依赖解析 `prompts/` 的二级标题、段落、兜底列表、占位符模板及启动校验 | 是 |
| `src/styles.js` | **风格与规则装配**：从 `prompts/` 加载预设、公共输出规则及带占位符模板、跳过哨兵识别、自定义兜底池解析与兜底抽取 | 是 |
| `src/quip-lib.js` | **素材纯逻辑**：事件折叠、凭据模式脱敏、轻量前情摘要与双语素材渲染 | 是 |
| `src/client.js` | **Client 半边**：`conversation.chat.turnTail` 尾注渲染、`conversation.input.dock` 提前订阅与语言上报（启动即报到）、`plugins.bundle.config` 多卡片分组设置页（宿主 `Switch` / `Menu` / `SegmentedControl` / `SegmentedTabs` / `DisclosureRow` 优先复用、提示词/兜底池 Tab 与长度实时预览）、分层生成记录面板；内置 `zh` / `en` UI 词典 | 是 |
| `locale/zh.json` / `locale/en.json` | 插件市场元信息（`meta.title` / `meta.description` / `meta.detail`） | 是 |
| `cordis.patch.yml` | Bundle patch，向 profile 插入 `{ id: quip, name: '@yulaiz/dsh-quip' }` | 是 |
| `package.json` | `@yulaiz/dsh-quip` 包定义、发布配置与 `dsh.client` 注入目标；零运行时依赖，`@deepseek-ai/schemastery` 与 `react` 声明为可选 `peerDependencies` | 是 |
| `README.md` / `README.en.md` | 中英文主文档（安装、使用、设置说明，同时作为插件详情页） | 是 |
| `CONTRIBUTING.md` / `CONTRIBUTING.en.md` | 中英文贡献指南（新增风格步骤、Markdown 规范、隔离 `dsh web` 预览与 PR 清单） | 否 |
| `docs/DATA-FORMAT.md` / `docs/DATA-FORMAT.en.md` | 中英文参考文档（文件清单、数据格式与接口契约） | 是 |
| `docs/images/` | 插件效果截图（供 README 与插件市场详情页展示） | 是 |
| `screenshots.json` | 插件市场截图清单（声明 `docs/images/` 下的展示图顺序） | 否 |
| `.gitattributes` | GitHub 源码归档规则（通过 `export-ignore` 排除 `tests/`、`scripts/` 等非运行时文件） | 否 |
| `icon.png` / `LICENSE` | 插件图标与 MIT 许可证 | 是 |
| `tests/quip-lib.mjs` | `quip-lib` 与双语风格 / 语言映射单元测试 | 否 |
| `tests/host-smoke.mjs` | Host 集成冒烟测试（临时目录 mock `dsh-session` 与 `dsh-session-store`，不碰 `$DSH_HOME`） | 否 |
| `tests/client-render.mjs` | Client `jsdom` 渲染与交互测试 | 否 |
| `scripts/purge-legacy-records.mjs` | 一次性清理脚本：将历史旧版 record 原位替换为 `plugin:dsh-quip/purged` 占位行并保留多帧 zstd 结构 | 否 |
| `scripts/repair-zstd-frames.mjs` | 工具脚本：修复被压成单帧的 zstd 会话日志，恢复「首帧独占 header」结构 | 否 |
| `scripts/restore-workspace-membership.mjs` | 工具脚本：将掉出工作区列表的会话重新挂回 `sessionIds` | 否 |
| `scripts/session-zstd.mjs` / `scripts/maintenance-files.mjs` | 运维脚本共用的 `node:zlib` zstd 帧校验及文件安全替换工具 | 否 |
| `tests/scripts.mjs` | 使用临时夹具验证运维脚本 | 否 |
| `assets/quip.webp` | README 与设置页共用横幅 | 是 |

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
| `ts` / `session` / `turn` / `style` | 发起毫秒时间戳（排队取消时为取消时刻；同毫秒内单调递增以保证 `(session, ts)` 唯一）、会话 id、轮次、生效风格 |
| `outputLanguage` / `effectiveLanguage` | 配置值（`auto` / `zh` / `en`）与本轮选定的目标语言（`zh` / `en`）。旧记录可省略这两个字段 |
| `recordSeq` / `step` / `messageId` / `afterSeq` / `afterMessageId` / `turnEndSeq` | 对应会话日志定位坐标（未写入会话日志时 `recordSeq` 为 `null`） |
| `file` | 所属记录文件名 |
| `provider` / `model` / `reasoningEffort` / `configuredReasoningEffort` | 尝试的路由、生效思考等级与配置等级（固定模式记解析 `auto` 前的配置值；跟随辅助模式记 DSH 辅助模型配置的推理等级，未指定为 `null`） |
| `effortsOffered` / `providerDefaultEffort` / `modelContextWindow` / `modelDefaultMaxTokens` | 模型公布的思考等级、默认等级、上下文窗口与默认输出上限（未公布则省略窗口/上限键） |
| `temperature` / `purpose` / `routeSource` | 采样温度、辅助调用分类（`dsh-quip/generate`）、路由来源：`session` 跟随会话模型 / `config` 固定模型 / `auxiliary` 跟随 DSH 辅助模型（含自动模式全部未命中回落会话模型、以及旧版宿主无 `auxiliaryModel` 服务时的回退——排查时据此看出处于跟随辅助模式，实际路由看 `provider` / `model`） |
| `maxChars` / `includeReasoning` / `includeRecentContext` / `fallbackEnabled` / `writeSessionLog` / `redacted` | 当次生成生效的配置快照（未成功写入会话日志的有效记录可参与本机冷读恢复；旧记录可省略 `includeRecentContext`） |
| `pluginVersion` / `hostVersion` | 插件版本与宿主版本（来自 `DSH_CLIENT_VERSION`） |
| `material` / `systemPrompt` | 发送给模型的完整素材与系统提示词。`bigfish` 省略本轮耗时和工具使用段落。用户发言、助手回复和思考正文中与素材标题撞车的行以引用显示。 |
| `text` / `rawText` / `reasoningText` | 最终展示文本、模型原始输出（未 `trim`）、碎碎念模型自身思考全文 |
| `outcome` / `source` | 模型调用结局（`ok` / `empty` / `timeout` / `aborted` / `error` / `skip` / `no-provider`）与最终文本来源（`model` / `fallback` / `skip` / `no-provider` / `error`） |
| `usage` / `durationMs` / `chunks` / `timing` | 原样 token 用量、总耗时、chunk 数、6 段耗时明细（`routeMs` / `rebuildMs` / `firstChunkMs` / `firstTextMs` / `streamMs` / `persistMs`） |
| `finishKind` / `failure` / `replayState` / `timedOut` / `timeoutMs` / `turnReason` / `error` | 结束原因、结构化失败事实（含 `session-disposed`）、provider 回放元数据、超时标志与阈值、轮次结束原因、错误摘要 |

生成记录面板的「复制定位命令」依赖 `find`、`zstd`、`jq`，适用于 macOS / Linux 的 POSIX shell。

---

## 3. HTTP / SSE 端点

| 端点 | 访问 | 请求 | 响应 |
|---|---|---|---|
| `GET /api/quip/v1/banner` | DSH 认证 | 无参数 | `200` 返回设置页横幅（`image/webp`），文件不可用时返回 `404`，其他方法返回 `405` |
| `GET /api/quip/v1/health` | DSH 认证 | 无参数 | `200` 返回 `{ ok, name, version, persistence }`。`persistence` 含 `enabled`、`ok`、`writerLabel`、`instanceMatch`、`hostSessionUrl`、`writerUrl`、`candidates`、`appended`、`failed` 与 `lastError`。关闭会话日志写入时为 `enabled: false, ok: true` |
| `GET /api/quip/v1/status` | DSH 认证 | 可选 `uiLanguage=zh\|en`，在 DSH 无显式语言偏好时为本次响应提供预览语言；合法值同时会被记为进程内最近一次客户端界面语言，供未在前端打开的会话 `auto` 回退；客户端启动时及无打开会话的语言切换也会带当前界面语言调用本端点 | `200` 返回当前 `config`、`providers`、`auxiliary`、`styles`、`outputLanguages`、`autoLanguage`、`stylePrompts`、`stylePromptsByLang`、`stylePromptTemplatesByLang`、`styleFallbacks`、`styleFallbacksByLang`、`neutralFallbacks`、`neutralFallbacksByLang`、`outputRules`、`outputRulesByLang`、`outputRulesAutoByLang`、`outputRuleTemplatesByLang`、`outputRuleTemplatesAutoByLang`、`defaults`、`sessions`、`sessionModels`、`dataDir`（目录 realpath）。`auxiliary` 在宿主无 `auxiliaryModel` 服务时为 `{ available: false }`，否则为 `{ available: true, mode, configuredModel, configuredEffort, resolved }`：`mode` 为 `fixed` / `automatic` / `null`（辅助模型配置读取失败或结构异常时为 `null`）；`configuredModel` 为 `{ provider, model }`、`'automatic'` 或 `null`；`configuredEffort` 为非空字符串或 `null`；`resolved` 为 `{ provider, model }`、`'primary'`（自动模式候选全部未命中，回落会话模型）或 `null`（有 provider 目录拉取失败，暂无法判定）。预览字段保留给接口消费者与测试，设置页当前只用 `available` |
| `GET /api/quip/v1/quips` | DSH 认证 | 必填非空 `session`。可选 `uiLanguage=zh\|en`，供该会话的 `auto` 语言选择使用；会话可验证时该值同时更新该进程级缓存 | `200` 返回 `{ quips, watch }`。冷读合并会话日志与本机记录，列表只保留最近 `historyPerSession` 条（按轮次升序）。`watch` 为 `{ enabled, subagent, includeInterrupted, generating }`，其中 `generating` 包含同会话串行队列中正在生成及排队等待的轮次（升序排列）。缺少 `session` 或为空时返回 `400` |
| `GET /api/quip/v1/watch` | DSH 认证 | 必填非空 `session` | `200`，类型为 `text/event-stream`，开头发送 `retry: 3000`（毫秒），每 25 秒发送 `: ping` 心跳。缺少 `session` 或为空时返回 `400` |
| `GET /api/quip/v1/generations` | DSH 认证 | 可选 `session` 过滤、`limit` 限条数（默认 20，正数四舍五入，上限 500）。非空 `session` 与 `ts`（Unix 毫秒）一起传入时按键查询单条全文，不受列表条数限制 | `200` 返回 `{ generations }`，查询范围为缓存的最近 500 条。列表用 `*Chars` 长度替代 `material`、`systemPrompt`、`rawText`、`reasoningText`。全文查询返回包含一条完整记录的数组，未找到时返回空数组 |
| `POST /api/quip/v1/config` | DSH 认证 | JSON 配置补丁，直接传入或用 `{ config: patch }` 包装 | 保存成功返回 `200 { config }`。非 POST 返回 `405`，缺少 `configEditor` 或插件 entry 返回 `503`，非法 JSON、请求体超过 64 KiB、校验或保存失败返回 `400` |

所有端点均声明 `auth: 'required'`：在 DSH `0.3+` 上由宿主 `webServer` 执行 Host/Origin 围栏与凭据准入；在 DSH `0.2.x` 上由插件门卫委托 `connection.requestRejection` 执行同等校验（认证服务不可用时 fail-closed）。鉴权失败返回 `401`（未登录）、`403`（跨站或来源拒绝）或 `503`（认证不可用），均附带 `Cache-Control: no-store`。业务层 JSON 错误响应统一为 `{ error: string }`。`/quips` 或 `/watch` 缺少非空 `session` 时返回 `{ error: "missing session parameter" }`。

启用会话日志写入时，写入器就绪、实例状态未出现 `mismatch`，且尚未尝试写入或最近一次写入成功时，`persistence.ok` 为 `true`。写入失败时记录 `lastError`，下一次成功时清空错误并恢复健康状态，`failed` 保留累计失败次数。

**SSE 帧。** 每条消息在 `data:` 行携带 JSON。碎碎念帧（quip）是运行时 entry（record 的 `data` 加 `text`、`source`、`time`）。状态帧形如 `{ state, turn }`，其中 `generating` 在同会话轮次入队时即发出（涵盖正在生成与排队等待），`done` 表示本次结束且无碎碎念帧，`rewind` 表示使该轮及后续尾注失效。碎碎念帧本身即为终态。

---

## 4. 写入器探测与兼容性

- 插件运行所需的 Node.js 版本跟随 DSH 宿主。仓库内 `scripts/` 运维脚本使用内置 zstd，需 Node.js `22.15.0` 或更高版本。
- 兼容 DeepSeek Harness `0.2.x`（从 `0.2.0-rc.1` 起）、`0.3.x` 和 `0.4.x`（从 `0.4.0-rc.1` 起），具体版本范围以 `engines.dsh` 为准。
- **写入器探测原理**：DSH 的 `appendPluginRecord` 通过 `Session` 私有方法写入，V8 私有方法品牌检查绑定到宿主加载的那份 `Session` 类定义（DSH `0.3+` 位于 `@deepseek-ai/dsh-session-store`，`0.2.x` 位于 `@deepseek-ai/dsh-session`）。插件对宿主 Session 实例调 `session.append(null)` 触发无副作用 `TypeError`，通过 `Error.prepareStackTrace` 获取宿主写入器模块 URL 并 `import()` 命中同一模块缓存；候选路径按 `@deepseek-ai/dsh-session-store` 优先、`@deepseek-ai/dsh-session` 回退解析。
- 若未来 DSH 变更 `Session` 内部结构导致探测失效，碎碎念仍可正常生成并实时展示，但不会写入会话日志；可通过 `/api/quip/v1/health` 的 `persistence` 字段诊断。
