import { loadPromptPresets, renderPromptTemplate } from './prompt-loader.js'

/** 可选输出语言：auto 跟随 DSH 界面语言，zh/en 强制指定。 */
export const OUTPUT_LANGUAGES = ['auto', 'zh', 'en']
export const DEFAULT_STYLE_ID = 'bigfish'
/** 配置枚举与设置卡下拉共用的稳定顺序。 */
export const STYLE_IDS = ['bigfish', 'playful', 'roast', 'narrator', 'calm']
export const CUSTOM_STYLE_ID = 'custom'

const presets = loadPromptPresets(STYLE_IDS)
export const COMMON_PROMPTS = presets.common
export const STYLES = presets.styles.zh
export const STYLES_EN = presets.styles.en
export const NEUTRAL_FALLBACKS = COMMON_PROMPTS.zh['neutral-fallbacks']
export const NEUTRAL_FALLBACKS_EN = COMMON_PROMPTS.en['neutral-fallbacks']
export const SKIP_SENTINEL = COMMON_PROMPTS.zh['skip-sentinel']
export const SKIP_SENTINEL_EN = COMMON_PROMPTS.en['skip-sentinel']
export const RECENT_QUIPS_PREAMBLE = COMMON_PROMPTS.zh['recent-quips-preamble']
export const RECENT_QUIPS_PREAMBLE_EN = COMMON_PROMPTS.en['recent-quips-preamble']

/**
 * 判断模型输出是否命中任一语言的「素材不足」跳过哨兵。
 * @param {unknown} text - 模型输出文本。
 * @returns {boolean}
 */
export function isSkipSentinel(text) {
  if (typeof text !== 'string') return false
  const normalized = text.replace(/\s+/g, '').replace(/[。.！!]$/, '').toLowerCase()
  return normalized === SKIP_SENTINEL || normalized === SKIP_SENTINEL_EN.replace(/\s+/g, '').toLowerCase()
}

/**
 * 解析最终生效的输出语言。
 * @param {unknown} configured - 配置值（'auto' | 'zh' | 'en'）。
 * @param {string | null} [uiLanguage] - 界面语言或系统 locale；中文识别兼容 BCP 47（`zh-CN`、`zh-Hans-CN`）
 *   与 POSIX（`zh_CN.UTF-8`）两种写法。
 * @returns {'zh' | 'en'}
 */
export function resolveOutputLanguage(configured, uiLanguage) {
  if (configured === 'zh' || configured === 'en') return configured
  return /^zh(?:[-_]|$)/i.test(typeof uiLanguage === 'string' ? uiLanguage.trim() : '') ? 'zh' : 'en'
}

/**
 * 探测宿主进程的系统 locale。会话没有在前端打开（CLI / HTTP / MCP / 后台直接运行）时拿不到
 * 任何客户端上报的界面语言，`auto` 只能靠它回退。
 * 依次读 `LC_ALL`、`LC_MESSAGES`、`LANG`：`C` / `POSIX` 及其 `.charset` 变体（如 `C.UTF-8`）
 * 不代表任何语言，视为无信号跳过；其余值去掉 `.charset` 与 `@modifier` 后返回（如 `zh_CN`）。
 * 三个变量均无有效值时回退到 `intlLocale`，未传则现取 `Intl.DateTimeFormat()` 的当前 locale；
 * 探测失败或结果不是字符串时返回空串，交由上层落回英文。
 * @param {Record<string, string | undefined> | null} [env] - 环境变量来源，默认 `process.env`。
 * @param {string} [intlLocale] - 已探测好的 Intl locale；传 `undefined` 表示需要现取。
 * @returns {string} 去掉编码与修饰符的 locale 标识；无法确定时为空串。
 */
export function detectSystemLocale(env = process.env, intlLocale) {
  for (const key of ['LC_ALL', 'LC_MESSAGES', 'LANG']) {
    const raw = env?.[key]
    if (typeof raw !== 'string') continue
    const base = raw.trim().replace(/[.@].*$/, '')
    if (base === '' || /^(?:c|posix)$/i.test(base)) continue
    return base
  }
  let resolved = intlLocale
  if (resolved === undefined) {
    try {
      resolved = Intl.DateTimeFormat().resolvedOptions().locale
    } catch {
      resolved = ''
    }
  }
  return typeof resolved === 'string' ? resolved : ''
}

/**
 * 组装保留长度占位符（`{{maxChars}}` / `{{maxWords}}`）的公共输出规则模板，供设置页实时预览。
 * @param {{ lang?: 'zh' | 'en', forceLanguage?: boolean }} [options] - 语言与是否强制输出语言。
 * @returns {string} 公共输出规则模板文本。
 */
export function buildOutputRulesTemplate(options) {
  const common = COMMON_PROMPTS[options?.lang === 'en' ? 'en' : 'zh']
  const format = options?.forceLanguage === true ? 'output-rule-format-force-language' : 'output-rule-format'
  return [
    common['output-rules-header'],
    common['output-rule-length'],
    common['output-rule-facts'],
    common[format],
    renderPromptTemplate(common['output-rule-skip'], { skipSentinel: common['skip-sentinel'] }),
  ].join('\n')
}

/**
 * 组装所有风格共享的公共输出规则（纯通道/事实/字数/哨兵约束）。
 * @param {{ maxChars?: number, lang?: 'zh' | 'en', forceLanguage?: boolean }} [options] - 输出约束；
 *   forceLanguage 仅在显式锁定输出语言（zh / en）且使用 custom 风格时开启，auto 模式下尊重用户人设本身的语言。
 * @returns {string} 公共输出规则文本。
 */
export function buildOutputRules(options) {
  const raw = options?.maxChars
  const numeric = typeof raw === 'number'
    ? raw
    : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN)
  const maxChars = Math.max(8, Math.min(200, Number.isFinite(numeric) ? Math.round(numeric) : 64))
  const maxWords = Math.max(6, Math.min(80, Math.round(maxChars * 0.4)))
  return renderPromptTemplate(buildOutputRulesTemplate(options), { maxChars, maxWords })
}

/**
 * 组装保留长度占位符的内置风格系统提示词模板，供设置页实时预览。
 * @param {string} styleId - 内置风格 id。
 * @param {{ lang?: 'zh' | 'en', forceLanguage?: boolean }} [options] - 语言约束。
 * @returns {string}
 */
export function buildSystemPromptTemplate(styleId, options) {
  const lang = options?.lang === 'en' ? 'en' : 'zh'
  const dict = lang === 'en' ? STYLES_EN : STYLES
  const preset = Object.hasOwn(dict, styleId) ? dict[styleId] : dict[DEFAULT_STYLE_ID]
  return [
    preset.system.join('\n'),
    '',
    buildOutputRulesTemplate({ lang, forceLanguage: options?.forceLanguage === true }),
  ].join('\n')
}

/**
 * 组装完整的系统提示词。
 * @param {string} styleId - 风格 id（STYLES 之一或 custom）。
 * @param {string} customPrompt - custom 风格的用户提示词。
 * @param {{ maxChars?: number, lang?: 'zh' | 'en', forceLanguage?: boolean }} [options] - 输出约束。
 * @returns {string} 完整 system prompt；custom 缺提示词时回退默认风格（bigfish）人设。
 */
export function buildSystemPrompt(styleId, customPrompt, options) {
  const lang = options?.lang === 'en' ? 'en' : 'zh'
  const dict = lang === 'en' ? STYLES_EN : STYLES
  const defaultPreset = dict[DEFAULT_STYLE_ID]
  const persona = styleId === CUSTOM_STYLE_ID
    ? (typeof customPrompt === 'string' && customPrompt.trim() !== ''
      ? customPrompt.trim()
      : defaultPreset.system.join('\n'))
    : (Object.hasOwn(dict, styleId) ? dict[styleId] : defaultPreset).system.join('\n')
  return [
    persona,
    '',
    buildOutputRules({ maxChars: options?.maxChars, lang, forceLanguage: options?.forceLanguage === true }),
  ].join('\n')
}

export function parseCustomFallbacks(input) {
  const lines = typeof input === 'string' ? input.split(/\r?\n/) : Array.isArray(input) ? input : []
  return lines.filter((line) => typeof line === 'string').map((line) => line.trim()).filter(Boolean)
}

/** 取内置风格或自定义兜底池，缺省时使用对应语言的中性池。 */
export function fallbackPoolOf(styleId, lang = 'zh', customFallbacks = '') {
  const dict = lang === 'en' ? STYLES_EN : STYLES
  const neutral = lang === 'en' ? NEUTRAL_FALLBACKS_EN : NEUTRAL_FALLBACKS
  if (styleId === CUSTOM_STYLE_ID) {
    const custom = parseCustomFallbacks(customFallbacks)
    return custom.length > 0 ? custom : neutral
  }
  const preset = Object.prototype.hasOwnProperty.call(dict, styleId) ? dict[styleId] : null
  return preset && Array.isArray(preset.fallbacks) && preset.fallbacks.length > 0
    ? preset.fallbacks
    : neutral
}
