# <img src="icon.png" alt="" width="36" height="36" align="absmiddle"> 大肥鱼碎碎念 · dsh-quip

[![Awesome DSH Plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com/p/YuLaiZ/dsh-quip/) [![dshfind](https://dshfind.com/api/badge/YuLaiZ/dsh-quip?lang=zh)](https://dshfind.com/zh/plugins/YuLaiZ/dsh-quip?ref=badge) [![npm version](https://img.shields.io/npm/v/@yulaiz/dsh-quip)](https://www.npmjs.com/package/@yulaiz/dsh-quip) [![npm downloads](https://img.shields.io/npm/dm/@yulaiz/dsh-quip)](https://www.npmjs.com/package/@yulaiz/dsh-quip) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

简体中文 · [English](./README.en.md) · [GitHub](https://github.com/YuLaiZ/dsh-quip)

![机器人得意地宣布完成，大肥鱼却偷偷指向身后的废稿堆和逃跑的 Bug](assets/quip.webp)

> 「他说一遍就过了。那他身后那堆废稿……本鱼写的？」

**AI 用「已修复」三个字，略过了整件事里最精彩的部分。**

比如它是怎么修好一个 Bug，顺手又生了俩的。

**大肥鱼碎碎念**（`dsh-quip`）给 DSH 的每轮回复留了个小尾巴。AI 交完作业，插件就单独调用一次模型，让大肥鱼在底下嘀咕一句。修得漂亮，功劳归本鱼。折腾了一下午，晚饭谁管？

这些话只说给你听，**不进主对话上下文**。给它留点面子。

![日常对话末尾的大肥鱼碎碎念效果](docs/images/quip-chat.png)

<details>
<summary>更多对话效果截图（技术答疑 / 代码检索）</summary>

![技术答疑末尾的大肥鱼碎碎念效果](docs/images/quip-qa.png)

![代码搜索末尾的大肥鱼碎碎念效果](docs/images/quip-code-search.png)

</details>

---

## 核心特色

- **默认「大肥鱼」人设，多种风格随心切**：内置 `bigfish` 大肥鱼（默认）、`playful` 俏皮弹幕、`roast` 毒舌自嘲、`narrator` 旁白解说、`calm` 冷静复盘 5 套风格，也支持 `custom` 自由定制人设；内置风格均为干净纯文字，不乱加 emoji。
- **不打扰正经对话**：每句碎碎念由独立的模型调用生成，主模型完全不知道它的存在，也不改写任何对话消息。
- **模型与语言自由选**：可以跟随当前会话的模型、跟随 DSH 的辅助模型（DSH 0.4+「设置 → 模型 → 辅助模型」），或单独指定一个小模型专门负责碎碎念；默认 `auto` 跟随 DSH 界面语言输出中/英文（无前端会话时回退最近客户端语言与系统 locale），也支持强制指定语言，或在 `custom` 模式下使用任意其他语言。
- **越聊越自然，不爱车轱辘话**：自动参考本会话最近 5 条同风格碎碎念避重，还能按需开启「轻量前情」让跨轮吐槽更连贯；提示词设置长度软上限，异常长的展示文本会以省略号收尾，生成记录保留完整输出。
- **默认注重隐私**：送给碎碎念模型的素材默认对疑似密钥、token、密码做 `[redacted]` 脱敏（可关闭），且工具返回的详细结果永不进入素材，只保留工具名与调用次数。
- **稳妥持久化，过程全透明**：默认保存到本机生成记录，重启或重载会话自动恢复；按需开启「写入会话日志」后，还会以 `ignorable` plugin record 随会话 fork / 导出携带。失败或超时会优雅降级到对应风格的兜底句，且每次生成的素材、提示词、耗时与 token 用量都可在设置页展开查看。

### 行为边界

- **不计入 DSH 官方 token 面板**：官方面板只统计主对话消息；碎碎念的 token 用量始终记录在本机生成记录中，开启「写入会话日志」后也会同步写入 `plugin:dsh-quip/quip` record，供支持 `plugin:*` 的统计工具读取。
- **安静不抢戏**：子代理会话与空轮次安静跳过；模型判定本轮没啥好说的（`outcome: skip`）时不会用预设兜底句硬凑——`calm` 风格保持静默留白且不写入会话日志，其余风格直接展示跳过哨兵原文（`（这轮不说了）` / `(skipping this turn)`）并按配置落盘。

### 素材脱敏

开启 `redact` 时，按模式匹配连接串和 URL 内嵌密码、凭据词位于非末段的键名、复数和中文凭据键，以及带下标的赋值。规则也覆盖常见前缀的凭据、认证值和密钥块，以及紧邻凭据词的长十六进制或 Base64 串。`auth` / `*_auth`（常见认证方案名如 `none`、`basic`、`login` 除外）与凭据类 `*_header` 的凭据值（规范 HTTP 头名如 `Set-Cookie`、`x-api-key`、`WWW-Authenticate` 除外），以及密码、密钥等强凭据键下以 `/` 开头的值同样会脱敏。规则保留文件路径字段、token 或 credential 字段中具有明确路径特征的值、独立的 40 位十六进制 SHA 和 token 纯整数计数，也保留独立的 Basic / Bearer 普通纯小写词和首字母大写词。

匹配过程不解码，也不解析原始格式。无引号的多词值可能只脱敏首段，非 ASCII 开头的裸值、Markdown 表格和多行 YAML 可能漏检；白名单之外的认证方案名或目录可能被多抹，纯字母的头名形态令牌及值内含冒号的特殊 `Basic` / `Bearer` 组合属于模式匹配的已知边界。

---

## 安装

在 DSH 插件页点击 **「添加插件 → 安装第三方插件」**，输入：

```
@yulaiz/dsh-quip
```

安装后点击 **「立即启用」**，按界面提示重启即可。也可以直接从 GitHub 源码安装（`github:YuLaiZ/dsh-quip`）。

> Web 版与桌面版各自独立安装，profile 互不相通。

---

## 使用说明

### 风格预设

| 风格 | 感觉 |
|---|---|
| `bigfish` 大肥鱼（默认） | 爱干饭又爱摸鱼的赛博蓝色鲸鱼打工人，自称「本鱼」，慵懒傲娇、网感自然 |
| `playful` 俏皮弹幕 | 轻松自然的内心弹幕，顺手时小小得意、遇坑时随口吐槽 |
| `roast` 毒舌自嘲 | 温和地损自己，火力只对准自己；干得干净时不硬找茬 |
| `narrator` 旁白解说 | 第三人称冷幽默纪录片 / 赛事旁白，播报本轮人机协作 |
| `calm` 冷静复盘 | 克制的工程复盘，不复述正文结论，点出过程代价、权衡或隐忧 |
| `custom` 自定义 | 由你提供人设、视角与语气（支持自定义兜底池）；系统自动在末尾附加公共输出规则 |

### 设置页

在 DSH 插件页打开 **大肥鱼碎碎念 → 设置** 标签页，所有配置项均支持热更新，点「保存」即时生效；「恢复默认」只重置草稿，需再点保存生效：

<details>
<summary>预览设置页截图（人设与表达 / 模型与隐私）</summary>

![设置页：总开关与人设表达](docs/images/settings-persona.png)

![设置页：模型生成与素材隐私](docs/images/settings-model-privacy.png)

</details>

| 配置 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `style` | `bigfish` | 风格（`bigfish` / `playful` / `roast` / `narrator` / `calm` / `custom`） |
| `outputLanguage` | `auto` | `auto` 跟随 DSH 界面语言（中文→中文，其余→英文）；无显式宿主偏好且会话未在前端打开（如 CLI / HTTP / MCP）时，依次回退到最近一次客户端界面语言与系统 locale（中文→中文，其余→英文）；`zh` 强制中文；`en` 强制英文 |
| `customPrompt` | `""` | `custom` 风格的自定义提示词 |
| `customFallbacks` | `""` | `custom` 风格的自定义兜底池（每行一句；留空时自动回退对应语言的默认中性兜底池） |
| `fallback` | `true` | 失败或无输出时是否使用所选风格的兜底池 |
| `maxChars` | `64` | 单句长度设置（范围 8–200），修改后会实时更新上方提示词预览。中文按字数；英文按 `0.4×` 四舍五入为词数，最少 6 词；异常长的展示文本另有上限 |
| `modelSource` | `session` | 生成模型来源：`session` 跟随会话当前选中的模型与思考等级 / `auxiliary` 跟随 DSH「设置 → 模型 → 辅助模型」的默认辅助模型与推理等级（需 DSH 0.4+，每次生成实时读取；自动模式默认优先使用 DeepSeek 账号 / API Key 的 `deepseek-flash`，可能跨提供方发送本轮对话素材并产生费用；旧版宿主运行此配置时回退会话模型） / `fixed` 使用下方的固定 `provider` / `model` |
| `followSessionModel` | `true` | 兼容字段，等价于 `modelSource` 为 `session`（`true`）或 `fixed`（`false`）；两者同时写入时以 `modelSource` 为准并自动同步 |
| `provider` / `model` | `auto` | 固定模型（仅 `modelSource` 为 `fixed` 时生效；`auto` = 第一个已注册） |
| `reasoningEffort` | `auto` | 固定模式的思考等级（`auto` = 该模型最低档）；跟随辅助时由 DSH 辅助模型配置决定 |
| `includeReasoning` | `true` | 素材是否带上本轮第一条和最后一条思考过程（全文） |
| `includeRecentContext` | `false` | 素材是否带上本会话最近 3 轮的轻量前情摘要（用户/助手截断单行、工具次数与耗时，不含全文与思考，始终脱敏；默认关闭） |
| `redact` | `true` | 素材脱敏开关：疑似密钥 / token / 密码替换为 `[redacted]` |
| `temperature` | `1.2` | 生成温度（范围 0–2）：越低越稳重克制，越高越跳脱爱整活 |
| `timeoutSeconds` | `120` | 生成超时秒数（范围 5–600） |
| `includeInterrupted` | `false` | 被中断的轮次是否也尝试生成（基于已输出部分） |
| `writeSessionLog` | `false` | 是否将新生成的碎碎念与 token 用量以 `plugin:dsh-quip/quip` 写入会话日志（默认关闭，仅存本机生成记录；开启后随 fork / 导出携带并供支持 `plugin:*` 的统计工具读取） |
| `historyPerSession` | `32` | 单个会话最多显示最近的碎碎念条数（范围 4–512；不影响已保存记录） |

设置页按 **总开关 / 人设与表达 / 模型与生成 / 素材与隐私 / 高级选项** 分组卡片呈现：其中 `temperature`、`timeoutSeconds`、`includeInterrupted`、`writeSessionLog`、`historyPerSession` 收在默认折叠的「高级选项」中；「风格」与「输出语言」下方通过「提示词 / 兜底池」标签页实时预览或编辑当前风格的提示词与兜底句。

「模型与生成」顶部的 **生成模型来源** 是三选一分段控件（跟随会话 / 跟随辅助 / 固定模型；宿主不支持 DSH 辅助模型时不显示「跟随辅助」）。选「跟随辅助」时只显示一行说明：辅助模型与推理等级在 DSH「设置 → 模型 → 辅助模型」里配置，每次生成由 Host 实时读取，切换离开再回到设置页会自动重新读取状态。

### 使用中文 / 英文以外的其他语言

内置风格提供中文与英文两套人设；如果你希望碎碎念使用**日语、法语、韩语或其他任意语言**（或特定双语混排），可以这样配置：

1. 将 **风格** 选为 **`custom`（自定义）**；
2. 将 **输出语言** 保持为 **`auto`（自动）**；
3. 在 **自定义提示词** 中用目标语言（或明确要求模型以该语言）描述人设与语气。

在 `custom` + `auto` 组合下，自动附加的公共输出规则**不会**覆盖你在自定义提示词中指定的语言；只有当你显式把「输出语言」切到 `zh` 或 `en` 时，输出规则才会强制要求以中文或英文输出。

### 生成记录与环境变量

展开设置卡下方的 **查看生成记录** 可查看每次生成的素材、系统提示词、原始输出、碎碎念模型自身思考、token 用量、6 段耗时明细、目标输出语言与会话日志定位坐标（提供一键复制 `zstd` + `jq` 定位命令）。记录按每 500 条一个 `.jsonl` 文件永久保存在 `$DSH_HOME/quip/generations/`，点击「打开记录文件夹」即可自行管理。

可选环境变量：
- `QUIP_TIMEOUT_MS`：覆盖设置页的生成超时（毫秒）。
- `QUIP_DATA_DIR`：覆盖生成记录父目录（其下存放 `generations/`）。

---

## 数据格式、项目结构与接口契约

项目文件清单、三类数据落盘位置、`plugin:dsh-quip/quip`（`v = 1`）会话日志契约、清除占位行与多帧 zstd 要求、`generations/` 全字段表、HTTP / SSE 诊断端点以及宿主写入器探测原理见独立参考文档：

- **[文件清单、数据格式与接口契约](./docs/DATA-FORMAT.md)**（[English](./docs/DATA-FORMAT.en.md)）

`GET /api/quip/v1/health` 与 `GET /api/quip/v1/status` 和其余插件端点一样，均声明 `auth: 'required'`：DSH `0.3+` 由宿主 `webServer` 统一校验 Host/Origin 与凭据，DSH `0.2.x` 则由插件入口门卫委托 `connection.requestRejection` 拦截跨站与未认证请求（未授权返回 `401`/`403`，认证服务不可用返回 `503`）。

---

## 开发与测试

插件运行所需的 Node.js 版本跟随 DSH 宿主。仓库的 `scripts/` 运维脚本使用 Node.js 内置的 zstd，需要 **Node.js 22.15.0 或更高版本**。安装开发依赖和运行全量测试时，请使用满足当前 `jsdom` 要求的版本（`^22.22.2 || ^24.15.0 || >=26.0.0`）。在仓库根目录运行以下命令。

```bash
npm install
npm run check   # 检查 src/*.js、tests/*.mjs、scripts/*.mjs 的语法
npm test        # quip-lib、host-smoke、client-render、scripts
```

本地软链调试：在 DSH 插件页「添加插件」填入 `link:/你的克隆目录`。桌面版修改源码后，改动 profile 目录下的 `cordis.patch.yml`（例如加一行注释）即可触发 HMR 重载，或重启 DSH。

## 参与贡献

欢迎提交 PR 贡献新风格、润色提示词或兜底池，以及优化设置页与修复问题！所有内置风格的提示词、兜底池与公共规则均以纯 Markdown 存放在 `prompts/` 目录中。

- 完整贡献流程与**新增内置风格指南**：见 **[CONTRIBUTING.md](./CONTRIBUTING.md)**（[English](./CONTRIBUTING.en.md)）
- 提示词 Markdown 格式速查：见 **[prompts/README.md](./prompts/README.md)**

## 致谢与声明

- 本插件为社区个人开发的非商业开源插件，与 DeepSeek 官方无从属关系。
- 插件名称、默认风格、图标与横幅中的「大肥鱼 / Whale-chan」拟人化形象灵感源自广大网友共创的 DeepSeek 社区二创文化，视觉设定参考了 [DeepSeek Whale-chan](https://github.com/Neko3000/deepseek-whalechan) 社区设定项目，特此致谢。

## License

[MIT 许可证](./LICENSE)仅适用于本仓库的源代码与文档。
`icon.png` 与 `assets/` 中的大肥鱼（Whale-chan）二创美术素材不在 MIT 授权范围内，仅供社区非商业使用，商用或二次分发须遵循上游角色设定与版权说明。
