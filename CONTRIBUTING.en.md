[中文](./CONTRIBUTING.md) | English · [Back to README](./README.en.md)

# Contributing Guide

Issues and Pull Requests for **Whale-chan Quips (`dsh-quip`)** are warmly welcome—whether you are adding a new persona style, refining prompts or fallback lines, polishing the settings UI, or fixing bugs.

---

## 1. Adding a New Built-in Style

All built-in prompts and fallback pools live as plain Markdown files under `prompts/styles/`. Adding a new style takes **4 steps**:

### Step 1: Create the style Markdown file

Create `prompts/styles/<style-id>.md` using a short lowercase identifier (e.g., `zen.md`, `cybercat.md`) with all four required `##` sections:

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

#### Prompt & Fallback Guidelines
- **Do not repeat shared output rules**: Length budget, single-line plain text formatting, factual grounding, and the skip sentinel live in `prompts/common/{zh,en}.md` and are appended automatically.
- **Paragraph spacing**: Separate persona paragraphs with blank lines for readability in GitHub and editors; the loader strips blank spacing lines before joining paragraphs for the model.
- **Tone boundaries**: Keep built-in styles plain text with no emojis. Self-roasting or teasing should target the task or the AI itself—never the user.
- **Fallback pools**: Use `- ` bullet items and provide around 6 lines per language matching the persona's voice (sampled when a model call fails, times out, or returns empty).

### Step 2: Register the style in code & docs

1. **[src/styles.js](./src/styles.js)**: Add `<style-id>` to `STYLE_IDS` (controls both loading and settings dropdown order).
2. **[src/client.js](./src/client.js)**: Add localized labels under both `DICTS.zh.styles` and `DICTS.en.styles`.
3. **[src/config.js](./src/config.js)**: Update the `.description(...)` of the `style` schema field.
4. **[README.md](./README.md)** & **[README.en.md](./README.en.md)**: Add a row to the built-in styles table.

### Step 3: Update tests

- **[tests/quip-lib.mjs](./tests/quip-lib.mjs)**: Update the `STYLE_IDS` assertion (and fallback count assertion if your pool size differs from 6).
- **[tests/client-render.mjs](./tests/client-render.mjs)**: Update mock style maps if needed.

### Step 4: Run checks & tests

```bash
npm run check
npm test
```

Ensure `quip-lib`, `host-smoke`, and `client-render` all pass.

---

## 2. Editing Existing Prompts, Fallbacks, or Common Templates

- **Edit a persona or its fallbacks**: Update `prompts/styles/<id>.md` directly.
- **Edit shared output rules or prompt scaffolding**: Update `prompts/common/zh.md` and `prompts/common/en.md`.
  - Preserve required placeholders: `{{maxChars}}` (Chinese) / `{{maxWords}}` (English) in `output-rule-length`, and `{{skipSentinel}}` in `output-rule-skip`.
  - [src/prompt-loader.js](./src/prompt-loader.js) validates required sections, non-empty bullet lists, and placeholders on startup, so malformed edits fail fast in `npm test`.

See [prompts/README.md](./prompts/README.md) for a quick format reference.

---

## 3. Local Development & Isolated `dsh web` Preview

### 1. Automated tests

```bash
npm run check   # Syntax checks across src/*.js
npm test        # Unit tests + host mock smoke tests + client jsdom render tests (never touches ~/.dsh)
```

### 2. Previewing real host UI in an isolated `DSH_HOME`

When changing the settings page (`src/client.js`) or HTTP routes, spin up a disposable `dsh web` instance so you can visually verify real DSH host primitives (`Switch`, `Menu`, `SegmentedControl`, `SegmentedTabs`, `DisclosureRow`) without touching your personal `~/.dsh`:

```bash
rm -rf /tmp/dsh-quip-dev && mkdir -p /tmp/dsh-quip-dev
DSH_HOME=/tmp/dsh-quip-dev dsh plugin --profile web add link:$(pwd)
cp ./cordis.patch.yml /tmp/dsh-quip-dev/profiles/web/cordis.patch.yml
DSH_HOME=/tmp/dsh-quip-dev dsh web --no-open --port 0
```

Open the printed URL in your browser and navigate to **Settings → Whale-chan Quips**. Changes to `src/client.js` take effect on page reload; remove `/tmp/dsh-quip-dev` when done.

---

## 4. Pull Request Checklist

- [ ] **Bilingual parity**: New or updated prompts, fallbacks, UI copy, and docs are updated in both Chinese and English.
- [ ] **Zero extra runtime dependencies & zero build step**: Keep Host modules native Node.js 22 ESM and Client in single-file `src/client.js`, preferring DSH `@deepseek-ai/dsh-client-ui-primitives` with clean fallbacks.
- [ ] **Data & API docs in sync**: If you change config fields, persisted formats, or HTTP/SSE endpoints, update [docs/DATA-FORMAT.md](./docs/DATA-FORMAT.md) and [docs/DATA-FORMAT.en.md](./docs/DATA-FORMAT.en.md).
- [ ] **Checks pass**: `npm run check && npm test` and `git diff --check` pass cleanly.
