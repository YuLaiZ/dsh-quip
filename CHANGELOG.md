# 更新日志

本文件记录 `@yulaiz/dsh-quip`（大肥鱼碎碎念）各版本的用户可见变更，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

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

[0.1.2]: https://github.com/YuLaiZ/dsh-quip/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/YuLaiZ/dsh-quip/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/YuLaiZ/dsh-quip/releases/tag/v0.1.0
