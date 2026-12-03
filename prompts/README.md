# 提示词与兜底池 / Prompts & Fallback Pools

本目录以纯 Markdown 管理全部公共提示词、中性兜底与内置风格预设，便于直接阅读、审阅与维护。完整贡献与新增风格步骤见 [CONTRIBUTING.md](../CONTRIBUTING.md)（[English](../CONTRIBUTING.en.md)）。

## 目录结构 / Layout

- `common/zh.md`、`common/en.md`：所有风格共享的公共输出规则、跳过哨兵、中性兜底池、历史去重引导语、轻量前情提示与素材收尾指令。
- `styles/<id>.md`：各内置风格的独立文件，包含该风格的中英文人设提示词与各自兜底池。

## 格式约定 / Format Rules

1. **二级标题分段**：每个段落用 `## <section-name>` 开头；禁止重名或空段。
2. **人设段落（`zh:system` / `en:system`）**：用空行分隔各段以方便 Markdown 预览，加载器会自动忽略排版空行并将各非空行拼装为系统提示词。
3. **兜底池列表（`zh:fallbacks` / `en:fallbacks` / `neutral-fallbacks`）**：每条独占一行且以 `- ` 开头，每池至少包含 1 句。
4. **公共模板占位符**：
   - `output-rule-length`：中文必须包含 `{{maxChars}}`，英文必须包含 `{{maxWords}}`。
   - `output-rule-skip`：中英文均必须包含 `{{skipSentinel}}`。

## 新增内置风格速查 / Adding a Style

1. 在 `prompts/styles/` 下新建 `<id>.md`，包含 `zh:system`、`zh:fallbacks`、`en:system`、`en:fallbacks` 四段。
2. 在 [src/styles.js](../src/styles.js) 的 `STYLE_IDS` 中登记 `<id>`。
3. 在 [src/client.js](../src/client.js) 的 `DICTS.zh.styles` 与 `DICTS.en.styles` 中添加双语展示名，并同步 [src/config.js](../src/config.js) 描述及双语 README。
4. 更新 [tests/quip-lib.mjs](../tests/quip-lib.mjs) 并运行 `npm run check && npm test`。
