中文 | [English](./CONTRIBUTING.en.md) · [返回 README](./README.md)

# 参与贡献 · Contributing Guide

欢迎为 **大肥鱼碎碎念（`dsh-quip`）** 提交 Issue 或 Pull Request！无论是新增有趣的人设风格、润色提示词与兜底池，还是优化设置页体验与修复缺陷，都非常欢迎。

---

## 一、如何新增一个内置风格

所有内置风格的提示词与兜底池都以纯 Markdown 存放在 `prompts/styles/` 目录下，新增一个风格只需 **4 步**：

### 第 1 步：新建风格 Markdown 文件

在 `prompts/styles/` 下新建 `<style-id>.md`（`style-id` 使用简短的小写英文单词或连字符，如 `zen.md`、`cybercat.md`），按以下格式写好中英文人设与兜底池：

```markdown
## zh:system

第一段：说明角色身份、视角与触发时机（例如在每轮正经回复结束后用一句话说出什么）。

第二段：说明性格底色、不同场景下的反应（顺利完成、踩坑绕路、日常聊天等）。

第三段：语言与风格边界（例如中文为主、纯文字、不要加 emoji、是否允许括号动作等）。

## zh:fallbacks

- 兜底句 1
- 兜底句 2
- 兜底句 3
- 兜底句 4
- 兜底句 5
- 兜底句 6

## en:system

Paragraph 1: define the persona, perspective, and role right after each completed reply.

Paragraph 2: describe tone and reactions across clean wins, messy detours, and casual turns.

Paragraph 3: language and style boundaries (plain text only, no emojis, etc.).

## en:fallbacks

- Fallback line 1.
- Fallback line 2.
- Fallback line 3.
- Fallback line 4.
- Fallback line 5.
- Fallback line 6.
```

#### 风格写作约定
- **不要重复公共输出规则**：字数上限、禁换行、不套外层引号、基于本轮事实、素材不足时跳过等规则维护在 `prompts/common/{zh,en}.md`，系统会自动拼接在人设末尾。
- **人设分段**：每种语言至少写两段，每段占一个物理行，段间空一行。加载器会去掉空行。
- **风格边界**：内置风格统一用纯文字，中文人设必须包含原文「不要加 emoji」；吐槽或自嘲的火力只对事或对 AI 自己，绝不冒犯用户。
- **兜底池**：使用 `- ` 无序列表，每套风格的中英文各恰好 6 句，语气与该风格人设保持一致（模型失败、超时或无输出时随机抽取）。`prompts/common/{zh,en}.md` 的中性兜底池每种语言恰好保留 4 句。

### 第 2 步：在代码与文档中登记该风格

1. **[src/styles.js](./src/styles.js)**：把新的 `<style-id>` 加入 `STYLE_IDS` 数组（决定设置页下拉顺序与加载清单）。
2. **[src/client.js](./src/client.js)**：在 `DICTS.zh.styles` 与 `DICTS.en.styles` 中分别添加该风格的中英文展示名，同步更新 `/status` 未提供 `styles` 时使用的回退数组。
3. **[src/config.js](./src/config.js)**：同步更新 `style` 字段的 `.description(...)`。
4. **[README.md](./README.md)** 与 **[README.en.md](./README.en.md)**：更新「核心特色 / Highlights」的风格数量与枚举，并在风格表格中新增一行。
5. **`locale/*.json`**：更新两个 `meta.description` 中的内置人设数量。
6. **[docs/DATA-FORMAT.md](./docs/DATA-FORMAT.md)** 与 **[docs/DATA-FORMAT.en.md](./docs/DATA-FORMAT.en.md)**：更新两份文件清单中的内置风格枚举。

### 第 3 步：更新测试断言

- **[tests/host-smoke.mjs](./tests/host-smoke.mjs)**：更新按顺序匹配的 `STYLE_IDS` 断言，默认风格 `bigfish` 保持首位。每套中文系统提示词必须包含「不要加 emoji」和公共规则「不必逐字计数」。测试还固定了默认风格、大肥鱼中英文兜底池首句与长度模板占位符，校验 `/status` 返回每套兜底池，并验证空自定义提示词回退到大肥鱼的提示词和兜底池。
- **[tests/quip-lib.mjs](./tests/quip-lib.mjs)**：更新 `STYLE_IDS` 断言，两套预设对象的键必须按同样顺序匹配。测试要求人设有多个单行段落、每风格每语言恰好 6 条兜底句、中性池每语言恰好 4 条。现有断言还检查大肥鱼中英文人设名（大肥鱼 / Whale-chan）、英文输出规则与英文兜底文本。
- **[tests/client-render.mjs](./tests/client-render.mjs)**：同步 `/status` mock 的 `styles` 数组和 `stylePromptsMock` / `stylePromptsByLangMock` 中的双语提示词。为新风格添加模板或兜底池用例时，同步扩展对应 mock。

### 第 4 步：运行检查与测试

插件运行所需的 Node.js 版本跟随 DSH 宿主。仓库的 `scripts/` 运维脚本使用 Node.js 内置的 zstd，需要 **Node.js 22.15.0 或更高版本**。安装开发依赖和运行全量测试时，请使用满足当前 `jsdom` 要求的版本（`^22.22.2 || ^24.15.0 || >=26.0.0`），先在仓库根目录安装依赖。

```bash
npm install
npm run check   # 检查 src/*.js、tests/*.mjs、scripts/*.mjs 的语法
npm test        # quip-lib、host-smoke、client-render、scripts 四组测试
```

确认 `quip-lib`、`host-smoke`、`client-render`、`scripts` 四组测试全部通过。

---

## 二、修改现有提示词、兜底池或公共模板

- **调整单个风格**：直接编辑 `prompts/styles/<id>.md` 对应段落即可。
- **调整公共输出规则或引导语**：编辑 `prompts/common/zh.md` 与 `prompts/common/en.md`。
  - 请保留必需占位符：`output-rule-length` 中的 `{{maxChars}}`（中文）/ `{{maxWords}}`（英文），以及 `output-rule-skip` 中的 `{{skipSentinel}}`。
  - 启动加载器 [src/prompt-loader.js](./src/prompt-loader.js) 会校验必填二级标题、非空兜底列表及占位符，改坏会在 `npm test` 时立即报错。

更多格式细节见 [prompts/README.md](./prompts/README.md)。

---

## 三、本地开发与独立 `dsh web` 预览

### 1. 运行自动化测试

插件运行所需的 Node.js 版本跟随 DSH 宿主。仓库的 `scripts/` 运维脚本使用 Node.js 内置的 zstd，需要 **Node.js 22.15.0 或更高版本**。安装开发依赖和运行全量测试时，请使用满足当前 `jsdom` 要求的版本（`^22.22.2 || ^24.15.0 || >=26.0.0`），先在仓库根目录安装依赖。

```bash
npm install
npm run check   # 检查 src/*.js、tests/*.mjs、scripts/*.mjs 的语法
npm test        # quip-lib、host-smoke、client-render、scripts 四组测试
```

### 2. 用隔离的 `DSH_HOME` 实测真实设置页（零污染本地数据）

修改设置页 UI（`src/client.js`）或接口后，可以用临时 `DSH_HOME` 启动独立的 `dsh web` 验证真实宿主组件（`Switch`、`Menu`、`SegmentedControl`、`SegmentedTabs`、`DisclosureRow`）渲染效果：

```bash
preview_home="$(mktemp -d)"
DSH_HOME="$preview_home" dsh plugin --profile web add "link:$PWD"
DSH_HOME="$preview_home" dsh web --no-open --port 0
```

`dsh plugin add` 会自动注册插件包。无需再手动复制插件的 `cordis.patch.yml` 到 Web Profile，否则可能覆盖插件配置，导致设置无法保存。

在浏览器中打开终端输出的 URL，进入「插件 → 大肥鱼碎碎念 → 设置」。只修改 `src/client.js` 时刷新页面即可生效。验证结束后按 Ctrl+C 停止宿主，再删除 `$preview_home` 指向的临时目录。

---

## 四、PR 提交前自检清单

- [ ] **中英文同步**：新增或修改的提示词、兜底池、UI 文案与相关文档已同步更新中英文。
- [ ] **零多余运行时依赖**：插件保持轻量与零构建，Host 端使用 Node.js 原生 ESM，Client 端保持单文件 `src/client.js` 并优先复用 DSH 宿主 `@deepseek-ai/dsh-client-ui-primitives`（保留降级实现）。
- [ ] **不破坏数据契约**：涉及配置字段、落盘结构或 HTTP/SSE 端点变更时，同步更新 [docs/DATA-FORMAT.md](./docs/DATA-FORMAT.md) 与 [docs/DATA-FORMAT.en.md](./docs/DATA-FORMAT.en.md)。
- [ ] **全量测试通过**：`npm run check && npm test` 与 `git diff --check` 全部通过。
