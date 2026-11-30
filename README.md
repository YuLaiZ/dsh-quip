# <img src="icon.svg" alt="" width="48" height="48" align="absmiddle"> dsh-quip · 俏皮话

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

GitHub：<https://github.com/YuLaiZ/dsh-quip>

**俏皮话**是 DeepSeek Harness（DSH）的回复尾注插件：每轮 AI 回复完成后，用一次独立的已注册模型调用生成一句拟人语气的自评小字，渲染在该轮回复末尾，并写入会话日志持久化。这句话不进主模型的上下文。

```
用户：帮我修一下登录页的滚动条
……（助手完成回复）……
 💬 （叉腰）这波三个文件一发入魂          ← 俏皮话，回复末尾小字
```

## 功能

- **不占主对话上下文**。由独立模型调用生成，主模型不知道它的存在；不改写任何对话消息。
- **多种风格**：playful 俏皮弹幕 / roast 毒舌自嘲 / narrator 旁白解说 / calm 冷静复盘 / custom 自定义提示词，各有独立系统提示词与兜底池（内置风格均为纯文字、不加 emoji）。
- **模型可选**：设置卡下拉列出全部已注册 provider / model 与思考等级；可以跟随会话当前选中的模型，也可以固定一个小模型专门干这个。
- **写入会话日志**：以 plugin record（`plugin:dsh-quip/quip`，带 `ignorable` 标记）写入，重启后冷读恢复，随 fork / 导出携带。record 的 data 与原生 `assistant/message` 同构，并用 `after` 钉回它所评论的那条回复。
- **完整展示**：不对生成结果做长度截断。
- **降级可观测**：模型调用失败或超时时落到内置兜底池；每次生成的结局（ok / empty / timeout / aborted / error / skip / no-provider）与最终来源（model / fallback）分别记录，兜底句在日志里不冒充模型生成。按宿主流协议判定结束原因，模型失败或被中止时已收到的半句不会展示，失败码随记录保存。
- **隐私**：素材默认脱敏（密钥 / token 模式替换为 `[redacted]`，可在设置卡关闭；关闭后原样进模型并明文写入生成记录），工具结果不进提示词；用户发言、回复正文与思考过程都不做字数截断。
- **素材可配**：是否带思考过程由开关决定（带上时只取本轮第一条与最后一条思考，全文）；生成超时可配（默认 120 秒）。
- **即时生效**：配置字段全部 volatile，设置卡修改不重启插件。
- **等待态按状态驱动**：回复末尾小字的等待点由 host 经 SSE 广播的生成状态驱动，不再靠固定时间窗猜——被中断或报错的轮次、子代理会话、总开关关闭时都不会空跳。
- **悬停提示走宿主 Tooltip**：尾注明细、失败原因等悬停提示改用宿主 `Tooltip` 组件（桌面版也能弹出、键盘聚焦可达），宿主不可用时回退原生 `title`。
- **历史尾注去重**：生成素材带上本会话最近 5 条由模型生成过的尾注，让模型主动避开重复的句式与切入点。
- **会话关闭即中止**：会话关闭时中止在途生成——不写会话日志、不走兜底，生成记录仍保存（失败码 `session-disposed`）。
- **重载后恢复会话模型**：插件重载落在轮次中间时，从会话日志恢复该会话选中的模型再补折生成，路由不受重载影响。

## 安装

DSH 插件页「添加插件 → 安装第三方插件」，输入：

```
github:YuLaiZ/dsh-quip
```

安装后点「立即启用」，按界面提示重启。暂未发布到 npm。

Web 版与桌面版各自独立安装，profile 互不相通。本插件目前只在**桌面版**（0.2.2-rc.5）做过真实验证，Web 版未验证。

## 使用

### 风格

| 风格 | 感觉 |
|------|------|
| playful 俏皮弹幕（默认） | 轻松自然的内心弹幕，顺手时小小得意、遇坑时随口吐槽，纯文字不加 emoji |
| roast 毒舌自嘲 | 温和地损自己，火力对准自己；干得干净时不硬找茬 |
| narrator 旁白解说 | 第三人称冷幽默纪录片/赛事旁白，播报本轮人机协作 |
| calm 冷静复盘 | 克制的工程复盘，不复述正文结论，点出过程代价、权衡或隐忧 |
| custom 自定义 | 由你提供提示词，描述人设、视角与语气；公共输出规则自动附加在末尾 |

### 设置页

设置页的「俏皮话」卡片：

| 配置 | 默认 | 说明 |
|------|------|------|
| enabled | true | 总开关 |
| style | playful | 风格（playful / roast / narrator / calm / custom） |
| customPrompt | '' | custom 风格的自定义提示词 |
| followSessionModel | true | 跟随会话当前选中的模型（含思考等级） |
| provider / model | auto | 固定模型，关闭跟随时生效；auto = 第一个已注册 |
| reasoningEffort | auto | 思考等级；auto = 该模型最低档 |
| maxChars | 64 | 写进系统提示的字数上限（「不超过 N 字」）；请求层不设 maxTokens，显示也永不截断 |
| temperature | 1.2 | 生成温度 |
| timeoutSeconds | 120 | 生成超时（秒），范围 5–600；超时后走兜底 |
| includeInterrupted | false | 被中断的轮次是否也生成 |
| includeReasoning | true | 素材是否带上本轮第一条和最后一条思考（全文，不截断）；关闭可省输入 token |
| redact | true | 素材脱敏：疑似密钥 / token / 密码替换为 [redacted]；关闭后原样进模型并明文写入生成记录 |
| fallback | true | 失败时用内置兜底池 |
| historyPerSession | 32 | 每个会话只保留最近这么多条小字，超出的最早小字停止显示；会话日志与生成记录不受影响。调大后需重新打开会话才会读回更多。范围 4–512 |

上表全部配置项都在设置卡上可改，其中 `maxChars` / `temperature` / `fallback` / `includeInterrupted` / `historyPerSession` 收在卡片底部默认折叠的「高级选项」里。

「风格」下拉的正下方固定展示当前风格的提示词区，两种风格同一款布局（标签在上、说明在中、通栏内容块在下）：内置风格（playful / roast / narrator / calm）只读展示其系统提示词，按已保存的「单句字数上限」渲染、保存后更新；选「custom 自定义」时同一位置变为可编辑的自定义提示词输入框（初始 8 行，可拖拽调整，不能为空），并在其下方只读展示系统会自动附加在末尾的公共输出规则。

修改后点保存即时生效。保存按钮旁的「恢复默认」把整张卡的全部配置重置为默认值，只改草稿、需再点保存才生效。

### 生成记录

设置卡下方的「查看生成记录」：列表列为 时间（宽面板 `MM-dd HH:mm`、窄面板只留 `HH:mm`）/ 轮次 / 会话（id 前 8 位）/ 文件 / 来源 / 文本 / 用量，窄面板（≤640px）下轮次、会话、模型三列隐藏。点开某条展示素材（按脱敏开关）、系统提示词（默认折叠、排在最后）、输出原文（与展示文本相同时不再重复显示）、俏皮话模型自己的思考、token 用量（记录 `usage` 里的全部字段）、耗时明细、结局、结束原因与失败码、实际路由与思考等级、模型窗口、宿主与插件版本；非 ok 的结局带警告徽章。面板每次展开都重新查询，标题行的「刷新记录」可手动刷新（加载失败时即重试）；列表只带各正文的字数，点开某条时才取完整记录并缓存。记录按 500 条一个文件永久保存在 `$DSH_HOME/quip/generations/`（文件名为该文件首条记录的本地时间），是插件自有数据，不随 fork / 导出，也不再自动清理——面板上的「打开记录文件夹」可直接在系统文件管理器里打开该目录，删除文件即删除历史；面板只查最近 500 条，目录里增删文件后再次打开面板即同步。

每条记录行显示所属文件名；展开后列出它在会话日志里的坐标——轮次、`seq`、虚拟步 `step`、`message.id`、所评论回复的 `seq`——并提供「复制定位命令」按钮（一条 `zstd` + `jq` 命令，按 `seq` 直接命中会话文件里那一行）。

环境变量（可选）：`QUIP_TIMEOUT_MS` 优先生效，覆盖设置页的生成超时（默认 120 秒），日常请用设置页的「生成超时（秒）」；`QUIP_DATA_DIR` 覆盖记录目录的父目录（记录文件在其下的 `generations/` 子目录）。

## 工作原理

- **事件驱动**：host 侧订阅 `session/event`，在 `turn/end`（`reason.kind === 'completed'`）后发起一次 `llm.stream` 调用（`purpose: 'dsh-quip/generate'`，超时默认 120 秒，可配置）；client 渲染在 `conversation.chat.turnTail`，用 SSE 接收增量，断开时降级为 8 秒轮询。会话关闭（`session/disposed`）时中止该会话的在途生成——不写会话日志、不兜底，仍记生成记录（失败码 `session-disposed`）。
- **文本不做二次加工**：模型输出只去首尾空白，不剥包裹引号、不截首行——回复末尾看到的就是模型真实输出的那句；模型失败时的兜底句来自内置兜底池。两者在记录与 record 里用 `source` 区分（`model` / `fallback`）。
- **长度只靠系统提示约束**：请求层不设 maxTokens。带思考的模型会把思考算进输出配额，硬上限曾在正文出来前把生成截断；系统提示写死「不超过 N 字、思考过程不进正文」。
- **写入会话日志**：`appendPluginRecord(session, 'plugin:dsh-quip/quip', data)`。data 顶层为 `{v, turn, step, message, usage, request, after, plugin}`：`turn` / `step` / `message` / `usage` / `request` 与原生 `assistant/message.data` 同构，`step` 取本轮最后一步 + 1（占一个主对话永远不会走到的虚拟步，不与同轮回复同槽）；`after` 记录本轮最后一条 `assistant/message` 的日志 `seq` 与 `message.id`；`plugin` 是插件元数据（风格、文本来源 `source`、调用结局 `outcome`、路由来源、耗时，可选的结束原因 `finish` 与失败码 `failure`）。格式版本 `v` 为 1；读回时 `v`、`message.content`、`after` 三者齐备才认，其余一律跳过。
- **结束判定**：按宿主流协议的结束原因判定结局，失败先于「素材不足」哨兵；被中止或出错时已收到的文本不展示，原文留在生成记录里。
- **素材不截断**：用户发言与各步回复正文逐字原样；思考只取本轮第一条与最后一条；工具按名称计次。
- **写入器怎么拿到**：DSH 的 `appendPluginRecord` 经 Session 的私有方法写入，V8 对私有方法的品牌检查绑定在类定义上——必须拿到宿主进程加载的那个 `dsh-session` 模块实例，npm 副本或另一 URL 的副本都会抛 `Receiver must be an instance of class Session`。插件对宿主 Session 实例调 `session.append(null)`，让它在内部抛出一个不改变日志的 TypeError，用 `Error.prepareStackTrace` 读出该方法的源文件 URL，再 `import()` 同一 URL 命中模块缓存。

## 兼容性

- 最低要求 DeepSeek Harness `0.2.0-rc.1`（以 `engines.dsh` 为准）；在桌面版 0.2.2-rc.5 验证通过。
- 持久化依赖「从宿主会话实例反查模块 URL」这一非公开手段。DSH 若改变 Session 内部结构，探测会失效——此时俏皮话仍能生成和显示，只是不写入会话日志；`/api/quip/v1/health` 的 `persistence.instanceMatch` 会显示 `unverified` 或 `mismatch`。
- `appendPluginRecord` 被官方定位为实验包专用，格式迁移时 best-effort 保留。

## 行为边界

- **不进入 DSH 官方的 token 统计**。官方面板只读 `request/header` 与 `assistant/message`，第三方独立调用没有对应的记账事件类型。usage 已随 plugin record 写进会话日志，但官方面板与 dsh-context / dsh-ws-recency 等统计插件都不会读它。
- 子代理会话不生成。
- 空轮（无用户文本、无助手输出、无工具调用）跳过。
- 模型判定素材不足时跳过（`outcome: skip`），不写 record。

## 诊断

| 端点 | 认证 | 用途 |
|------|------|------|
| `GET /api/quip/v1/health` | 匿名 | 版本、持久化诊断（写入器来源、实例比对、宿主/写入器 URL、成功/失败计数、最近错误） |
| `GET /api/quip/v1/status` | 匿名 | 当前配置 + provider/model 目录 + 各内置风格的完整提示词（`stylePrompts`，每次请求现算） + 自定义风格的公共输出规则（`outputRules`，每次请求现算） + 全部配置字段的默认值（`defaults`，直接来自配置 schema） + 记录目录真实路径（`dataDir`） |
| `GET /api/quip/v1/quips?session=<id>` | 需认证 | 某会话全部俏皮话（内存 miss 时从会话日志冷读），响应 `{ quips, watch: { enabled, subagent, includeInterrupted, generating } }` |
| `GET /api/quip/v1/watch?session=<id>` | 需认证 | SSE 增量推送；帧分两种——俏皮话帧 `{ turn, text, time, source, … }` 与状态帧 `{ state: 'generating' \| 'done', turn }` |
| `GET /api/quip/v1/generations?limit=` | 需认证 | 最近生成过程记录的列表（上限 500；不带素材等大字段，改带字数；每次先比对记录目录）。带 `session` 与 `ts` 时返回该条完整记录 |
| `POST /api/quip/v1/config` | 需认证 | 写回配置 |

`persistence.writerLabel` 为 `host-probed`、`instanceMatch` 为 `match` 即写入器正常；刚启动尚未生成过俏皮话时两者为 `pending`，不是故障。

## 当前状态

生成、渲染、会话日志写入三项已在真实 DSH 桌面版验证通过；设置卡、生成记录面板与回复末尾的小字在 dsh web 真实渲染验证并按截图迭代过。新记录带会话日志坐标，生成记录面板可定位到会话文件里的那一行；生成记录按 500 条一个文件永久保留，可在设置卡打开目录自行管理。结束判定已对齐宿主流协议；生成记录不截断并记录耗时明细与失败码。新的设置卡控件与面板详情已在真实桌面界面查看确认显示正常；保存与缓存交互由 jsdom 渲染测试覆盖。等待态、悬停 Tooltip、高级选项、面板的新列与折叠、历史去重、会话关闭中止尚未在真实桌面版验证。插件尚未发布到 npm，版本号保持 0.1.0。

## 开发

```
src/index.js     Host：事件折叠、llm.stream 调用、会话日志写入器探测、冷读恢复、SSE/HTTP 端点、生成记录、configEditor 写回、生成状态广播、历史尾注去重、会话关闭中止、重载后恢复会话模型
src/styles.js    风格预设（系统提示词 + 兜底池）
src/quip-lib.js  素材折叠（用户发言与各步回复全文、首尾两条思考、工具计次）、脱敏（可关）、素材渲染
src/client.js    Client：turnTail 渲染、SSE 订阅与状态驱动等待态、宿主 Tooltip、设置卡（含高级选项折叠）+ 生成记录面板（含定位命令、轮次 / 会话列）
tests/           quip-lib 单元测试（脱敏规则的必须脱敏 / 必须原样 / 幂等）、host 集成测试（真实走一遍写入器解析；覆盖状态帧、watch、历史去重、会话关闭中止、重载后恢复会话模型）、client jsdom 渲染测试（等待态各场景、Tooltip 的回退与桩两条路径、高级选项、面板新列与折叠）
scripts/         purge-legacy-records.mjs：清除历史俏皮话记录的一次性迁移工具（写回时保持多帧结构）
                 repair-zstd-frames.mjs：修复被压成单帧的会话日志，恢复 DSH 可读的帧结构
                 restore-workspace-membership.mjs：把掉出工作区账本的会话挂回列表
```

```bash
npm run check   # 语法检查
npm test        # host 测试用临时目录里的假 dsh-session 包，不碰 ~/.dsh
```

克隆后用插件页「添加插件」填 `link:/你的克隆目录` 做软链安装。桌面版改源码后需要一次 profile 重新组合才能生效：改动 profile 的 `~/.dsh/profiles/desktop/cordis.patch.yml`（哪怕只加一行注释）即触发 HMR 重载；或者重启 DSH。

## License

MIT
