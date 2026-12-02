中文 | [English](./README.en.md)

# <img src="icon.png" alt="" width="48" height="48" align="absmiddle"> dsh-quip · 大肥鱼碎碎念

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

GitHub：<https://github.com/YuLaiZ/dsh-quip>

**大肥鱼碎碎念**（`dsh-quip`）是 DeepSeek Harness（DSH）的回复尾注插件：每轮 AI 回复完成后，用一次独立的已注册模型调用生成一句拟人语气的自评小字，渲染在该轮回复末尾；默认保存到本机生成记录并在重启后恢复，也可按需开启写入会话日志（`plugin record`）。这句话不进入主模型的上下文。

```
用户：帮我修一下登录页的滚动条
……（助手完成回复）……
 │ 三个文件一发改完，本鱼今天这碗白饭算没白吃          ← 碎碎念尾注，回复末尾小字
```

---

## 功能与边界

- **不占主对话上下文**：由独立模型调用生成，主模型不知道它的存在；不改写任何对话消息。
- **双语生成与多语言自定义**：默认 `auto` 跟随 DSH 界面语言（中文用中文，其余用英文；DSH 未显式设置语言偏好时使用客户端当前界面语言，取不到时回落英文）。也可选择 `zh` 或 `en` 固定输出语言；使用其他语言时，可在 `custom` 风格 + `auto` 模式下直接用目标语言写提示词（见下文）。插件界面仍跟随 DSH。
- **多种风格**：`bigfish` 大肥鱼（默认）/ `playful` 俏皮弹幕 / `roast` 毒舌自嘲 / `narrator` 旁白解说 / `calm` 冷静复盘 / `custom` 自定义提示词，各有独立系统提示词与兜底池（内置风格均为纯文字、不加 emoji）。
- **模型可选**：设置卡下拉列出全部已注册 provider / model 与思考等级；可跟随会话当前选中的模型，也可固定一个小模型专门生成。
- **本机持久与可选写会话日志**：生成结果默认保存在本机 `generations/` 记录中并在重启/冷读时恢复；在设置中开启「写入会话日志」（`writeSessionLog`）后，会同步以 `ignorable` plugin record（`plugin:dsh-quip/quip`）写入会话日志，随 fork / 导出携带并用 `after` 锚定所评论的回复。
- **完整展示**：请求层不设 `maxTokens`（避免思考模型在正文前耗尽配额），展示端也不做长度截断，长度只通过系统提示引导。
- **降级可观测**：失败或超时落到对应风格的兜底池；模型调用结局（`outcome`）与最终文本来源（`source`）分别记录，失败或被中止的半句不会展示，失败码随记录保存。
- **隐私脱敏**：素材默认将疑似密钥、token、密码替换为 `[redacted]`（可关闭；关闭后原样发给模型并明文写入生成记录）。工具结果永不进素材，只带工具名与调用次数；用户发言、回复正文与首尾两条思考过程逐字原样不截断。
- **状态驱动与细节**：等待态由 Host SSE 驱动；悬停提示走宿主 `Tooltip`；自动带上本会话最近 5 条同风格模型尾注避重；会话关闭时中止在途生成；轮次中途重载可从会话日志恢复模型并补折素材。

### 行为边界

- **不进入 DSH 官方 token 统计**：官方面板只统计 `request/header` 与 `assistant/message`；usage 始终保存在本机生成记录中，开启「写入会话日志」后也会写入 `plugin:dsh-quip/quip` record，供支持 `plugin:*` 的统计工具读取（常见统计工具默认跳过 `plugin:*`）。
- **子代理会话、空轮、素材不足均跳过**：模型按规则输出跳过哨兵时（`outcome: skip`），不展示、不兜底、不写会话日志 record。

---

## 安装

DSH 插件页「添加插件 → 安装第三方插件」，输入：

```
github:YuLaiZ/dsh-quip
```

安装后点「立即启用」，按界面提示重启。暂未发布到 npm（发布后可通过 `@yulaiz/dsh-quip` 安装）。

Web 版与桌面版各自独立安装，profile 互不相通。

---

## 使用说明

### 风格预设

| 风格 | 感觉 |
|---|---|
| `bigfish` 大肥鱼（默认） | 爱干饭又爱摸鱼的赛博蓝色鲸鱼打工人，自称「本鱼」，慵懒傲娇、网感自然，纯文字不加 emoji |
| `playful` 俏皮弹幕 | 轻松自然的内心弹幕，顺手时小小得意、遇坑时随口吐槽，纯文字不加 emoji |
| `roast` 毒舌自嘲 | 温和地损自己，火力对准自己；干得干净时不硬找茬 |
| `narrator` 旁白解说 | 第三人称冷幽默纪录片 / 赛事旁白，播报本轮人机协作 |
| `calm` 冷静复盘 | 克制的工程复盘，不复述正文结论，点出过程代价、权衡或隐忧 |
| `custom` 自定义 | 由你提供人设、视角与语气；系统自动附加公共输出规则 |

### 设置页

在 DSH 设置中打开 **大肥鱼碎碎念** 卡片，所有配置项均为 volatile，点「保存」即时生效；「恢复默认」只重置草稿，需再点保存生效：

| 配置 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `style` | `bigfish` | 风格（`bigfish` / `playful` / `roast` / `narrator` / `calm` / `custom`） |
| `outputLanguage` | `auto` | `auto` 跟随 DSH 界面语言（中文→中文，其余→英文）；`zh` 强制中文；`en` 强制英文 |
| `customPrompt` | `""` | `custom` 风格的自定义提示词 |
| `followSessionModel` | `true` | 跟随会话当前选中的模型与思考等级 |
| `provider` / `model` | `auto` | 固定模型（关闭跟随时生效；`auto` = 第一个已注册） |
| `reasoningEffort` | `auto` | 思考等级（`auto` = 该模型最低档） |
| `maxChars` | `64` | 单句长度设置（范围 8–200）。中文按字数；英文按 `0.4×` 四舍五入为词数，最少 6 词；显示永不截断 |
| `temperature` | `1.2` | 生成温度（范围 0–2） |
| `timeoutSeconds` | `120` | 生成超时秒数（范围 5–600） |
| `includeInterrupted` | `false` | 被中断的轮次是否也尝试生成（基于已输出部分） |
| `includeReasoning` | `true` | 素材是否带上本轮第一条和最后一条思考过程（全文） |
| `includeRecentContext` | `false` | 素材是否带上本会话最近 3 轮的轻量前情摘要（用户/助手截断单行、工具次数与耗时，不含全文与思考，始终脱敏；默认关闭） |
| `redact` | `true` | 素材脱敏开关：疑似密钥 / token / 密码替换为 `[redacted]` |
| `writeSessionLog` | `false` | 是否将新尾注与 token 用量以 `plugin:dsh-quip/quip` 写入会话日志（默认关闭，仅存本机生成记录；开启后随 fork / 导出携带并供支持 `plugin:*` 的统计工具读取） |
| `fallback` | `true` | 失败或无输出时是否使用内置兜底池 |
| `historyPerSession` | `32` | 每会话在内存 / UI 中保留展示的最近条数（范围 4–512；不影响日志持久化） |

其中 `maxChars`、`temperature`、`fallback`、`includeInterrupted`、`historyPerSession` 收在底部的「高级选项」折叠区中。「风格」与「输出语言」下方固定展示实时提示词预览区（按已保存的长度设置渲染，保存后更新）。

### 使用中文 / 英文以外的其他语言

内置风格仅提供中文与英文两套人设；如果你希望俏皮话使用**日语、法语、韩语或其他任意语言**（或特定双语混排），可以按以下方式配置：

1. 将 **风格** 选为 **`custom`（自定义）**；
2. 将 **输出语言** 保持为 **`auto`（自动）**；
3. 在 **自定义提示词** 中用目标语言（或明确要求模型以该语言）描述人设与语气。

在 `custom` + `auto` 组合下，自动附加的公共输出规则**不会**强行覆盖你在自定义提示词中指定的语言；只有当你显式把「输出语言」切到 `zh` 或 `en` 时，输出规则才会强制要求以中文或英文输出。

### 生成记录与环境变量

展开设置卡下方的 **查看生成记录** 可查看每次生成的素材、系统提示词、原始输出、俏皮话模型自身思考、token 用量、6 段耗时明细、目标输出语言与会话日志定位坐标（提供一键复制 `zstd` + `jq` 定位命令）。记录按每 500 条一个 `.jsonl` 文件永久保存在 `$DSH_HOME/quip/generations/`，点击「打开记录文件夹」即可自行管理。

可选环境变量：
- `QUIP_TIMEOUT_MS`：覆盖设置页的生成超时（毫秒）。
- `QUIP_DATA_DIR`：覆盖生成记录父目录（其下存放 `generations/`）。

---

## 数据格式、项目结构与接口契约

项目文件清单、三类数据落盘位置、`plugin:dsh-quip/quip`（`v = 1`）会话日志契约、清除占位行与多帧 zstd 要求、`generations/` 全字段表、HTTP / SSE 诊断端点以及宿主写入器探测原理已拆分为独立参考文档：

- **[文件清单、数据格式与接口契约](./docs/DATA-FORMAT.md)**（[English](./docs/DATA-FORMAT.en.md)）

---

## 开发与测试

```bash
npm run check   # 语法检查
npm test        # quip-lib 单元测试 + host 集成冒烟（临时目录 mock dsh-session，不碰 ~/.dsh）+ client jsdom 渲染测试
```

本地软链调试：在 DSH 插件页「添加插件」填入 `link:/你的克隆目录`。桌面版修改源码后，改动 profile 目录下的 `cordis.patch.yml`（例如加一行注释）即可触发 HMR 重载，或重启 DSH。

## 致谢与声明

- 本插件为社区个人开发的非商业开源插件，与 DeepSeek 官方无从属关系。
- 插件名称、默认风格与图标中的「大肥鱼 / Whale-chan」拟人化形象灵感源自广大网友共创的 DeepSeek 社区二创文化，视觉设定参考了 [DeepSeek Whale-chan](https://github.com/Neko3000/deepseek-whalechan) 社区设定项目，特此致谢。

## License

MIT
