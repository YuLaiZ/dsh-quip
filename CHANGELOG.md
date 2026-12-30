# 更新日志

本文件记录 `@yulaiz/dsh-quip`（大肥鱼碎碎念）各版本的用户可见变更，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [0.1.7] - 2026-12-30

### 优化
- **适配 DeepSeek Harness 超椭圆主题**：为等待态小圆点、开关控件与生成记录胶囊标签补齐 `corner-shape: round`，避免在支持超椭圆的宿主环境下端部偏方。

### 兼容性
- **简化宿主版本兼容范围**：将 `engines.dsh` 简化为连续区间 `>=0.2.0-rc.1 <0.5.0-0`（同时放行此前排除的 `0.4.0` 预发布版 alpha / rc.0），并同步中英文数据格式文档与兼容性回归测试。

## [0.1.6] - 2026-12-29

### 新增
- **跟随 DSH 辅助模型模式（`modelSource: "auxiliary"`）**：模型来源升级为三选一——跟随会话模型（`session`）、跟随 DSH 0.4+「设置 → 模型 → 辅助模型」（`auxiliary`，每次生成实时读取；旧版宿主无该服务时自动回退会话模型）或指定固定模型（`fixed`）；保留旧配置 `followSessionModel` 兼容并双向同步，同时优化设置页模型区域布局。
- **新版大肥鱼图标与横幅**：更新插件图标（`icon.png`），新增设置页与双语 README 顶部横幅（`assets/quip.webp`，通过 `/api/quip/v1/banner` 提供）。

### 变更
- **设置页迁移至插件详情页配置槽位**：配置入口迁至 DSH 插件页「大肥鱼碎碎念 → 设置」标签页，并支持在切换界面语言时实时刷新设置页文案。
- **非 `calm` 风格直接展示并持久化跳过哨兵原文**：仅 `calm` 风格在模型输出跳过哨兵时静默跳过，其余风格直接展示并按模型输出持久化原文。
- **切换固定生成模型时自动重置思考等级**：在设置页切换生成模型时，统一将思考等级重置为 `auto`，避免残留不兼容的旧档位。

### 工程
- **自动化 npm 发布工作流**：新增基于 GitHub Release 的 npm 自动发布工作流（`.github/workflows/publish.yml`），发布前校验 tag 与 `package.json` 版本一致并启用 provenance 签名。

## [0.1.5] - 2026-12-28

### 兼容性
- **支持 DeepSeek Harness `0.4.x`**：更新插件的宿主版本声明，允许 DSH `0.4.0-rc.1` 及后续 `0.4.x` 版本安装和加载插件，继续支持 `0.2.x` 和 `0.3.x`。

### 文档
- 更新中英文数据格式参考中的宿主兼容范围。
- 修正中英文贡献指南中的独立 Web 调试步骤，避免重复覆盖插件配置导致设置无法保存。

## [0.1.4] - 2026-12-25

### 修复
- **修复 `outputLanguage: auto` 在无前端打开会话下回退英文的问题**：当 DSH 未显式固定界面语言偏好且会话未在前端打开（如通过 CLI / HTTP / MCP 或后台直接发起）时，改为按「显式配置 → 宿主显式偏好 → 当前会话/请求上报 → 进程级最近客户端界面语言 → 系统 locale（`LC_ALL` → `LC_MESSAGES` → `LANG` → `Intl`，兼容 POSIX 下划线格式并过滤 `C` / `POSIX` 变体与无语言前缀值）」五级优先级解析。
- **前端启动即报到与无会话切换补发**：客户端加载时（停在首页未打开任何会话或设置卡）即主动调用 `/api/quip/v1/status?uiLanguage=...` 上报当前界面语言，且在无活跃会话时切换界面语言也会补发上报；`/status` 在首个异步调用前同步更新进程级语言缓存，`/quips` 仅在会话可验证路径写入以防伪造污染。

### 文档
- 同步更新中英文 `README` 与 `docs/DATA-FORMAT` 中关于 `outputLanguage: auto` 无前端会话回退链、进程级语言缓存写入边界及启动/无会话切换主动上报的说明。

## [0.1.3] - 2026-12-15

### 安全
- **HTTP/SSE 路由双版本鉴权加固**：全部 6 条端点显式声明 `auth: 'required'`（DSH `0.3+` 由宿主 `webServer` 统一校验 Host/Origin 与凭据），并在 DSH `0.2.x` 上通过入口门卫委托 `connection.requestRejection` 拦截跨站与未认证请求（未授权返回 `401`/`403`，认证服务不可用或校验异常时 fail-closed 返回 `503`，均附带 `Cache-Control: no-store`）。

### 优化
- **同会话串行顺序生成与乱序自愈**：同一会话内的多轮碎碎念改为按轮次串行排队生成，避免并发抢跑造成的前情遗漏与顺序错乱，并加固乱序场景自愈及 `generating` 队列状态回报。

### 文档
- 同步更新中英文 `README` 与 `docs/DATA-FORMAT` 中的两代宿主 HTTP 认证说明，并润色 `package.json` 的双语包简介。

## [0.1.2] - 2026-12-14

### 修复
- **DSH `0.3.x` 桌面打开记录文件夹兼容**：适配 `0.3.x` 迁至 `remote.desktopFiles.{canOpen, open}` 的桌面文件打开能力（通过 Cordis 可选服务通道合法读取并支持异步就绪/撤下自动跟随），同时保留 `0.2.x` 的 `remote.session.{canOpenWorkspacePath, openWorkspacePath}` 回退。
- **插件管理页双标题与警告色徽章**：在宿主 `0.3.x` 插件管理页（`[data-plugin-config]`）配置面板内自动隐藏插件自绘标题，避免与宿主标题重复；将生成记录异常/兜底徽章的 CSS 变量优先对齐宿主真实警告色 token（`--dsw-alias-state-warn-primary` / `--dsw-alias-state-warn-tertiary`），并保留旧变量与中性色回退。

### 变更
- **DSH `0.3.x` 写入器与客户端入口适配**：会话日志写入器候选优先解析 `0.3.x` 新包 `@deepseek-ai/dsh-session-store`，并保留 `0.2.x` `@deepseek-ai/dsh-session` 回退；前端优先加载 `@deepseek-ai/dsh-client-ui-primitives/client`，失败回退包根入口。
- **版本与依赖范围声明**：`engines.dsh` 收敛为 `>=0.2.0-rc.1 <0.3.0-0 || >=0.3.0-0 <0.4.0-0`（覆盖 `0.2.x` 与 `0.3.x` 并排除未验证的 `0.4.0+`）；`peerDependencies.react` 扩展为 `^18.3.1 || ^19.3.1` 以声明 React 19 兼容。

### 文档
- 同步双语 `docs/DATA-FORMAT.md` / `docs/DATA-FORMAT.en.md` 中的 DSH 兼容范围与 `@deepseek-ai/dsh-session-store` 写入器探测说明。

## [0.1.1] - 2026-12-09

### 新增
- **中途插话区分**：同一轮内出现多次用户发言（steer 插话）时，素材按输出语言自动标注 `【中途补充】` / `[Mid-turn follow-up]`，避免与首条发言混为一谈。
- **中断轮次自动承接**：即使未开启全局「轻量前情」，当紧邻上一轮被中断且未生成尾注时，下一轮会自动补带该中断轮及之前短间隔（≤ 10 分钟、最多额外 2 轮）的轻量摘要，保持跨轮吐槽连贯。
- **长任务定性体量提示**：当单轮耗时达到阈值（≥ 10 分钟或 ≥ 1 小时）或步骤数较多（≥ 15 步）时，素材自动附加定性体量提示（不暴露原始遥测数字），引导碎碎念聚焦全局收工感与核心难点。

### 优化
- **提示词与公共输出规则**：全面优化公共规则与全部内置风格（`bigfish` / `playful` / `roast` / `narrator` / `calm`）提示词，进一步减少生硬复述正文结论、自曝未展示的内部报错及悬空指代，并强化用户视角自包含表达与长任务侧重约束。
- **思考段说明校准**：在素材的思考过程标题中补充「用户可能未展开查看」提示，降低碎碎念引用幕后推理时的语境断层。
- **文档与包元信息**：为中英文 `README` 补充项目徽章，调整 `package.json` 描述的中英文顺序。

## [0.1.0] - 2026-12-07

### 新增
- 首个公开发布版本：支持每轮回复结束后独立生成一句末尾碎碎念，不进入主对话上下文。
- 内置 5 套中英双语风格预设（`bigfish` 大肥鱼、`playful` 俏皮弹幕、`roast` 毒舌自嘲、`narrator` 旁白解说、`calm` 冷静复盘）以及 `custom` 自定义人设与兜底池。
- 支持跟随会话模型或指定固定模型与思考等级、自动/指定中英文输出、素材脱敏（`redact`）、近 5 条同风格去重与可选「轻量前情」（最近 3 轮摘要）。
- 提供热更新设置页、本机分文件生成记录（`generations/`）与诊断面板，以及可选的 `plugin:dsh-quip/quip`（`v = 1`）会话日志持久化。

[0.1.7]: https://github.com/YuLaiZ/dsh-quip/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/YuLaiZ/dsh-quip/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/YuLaiZ/dsh-quip/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/YuLaiZ/dsh-quip/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/YuLaiZ/dsh-quip/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/YuLaiZ/dsh-quip/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/YuLaiZ/dsh-quip/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/YuLaiZ/dsh-quip/releases/tag/v0.1.0
