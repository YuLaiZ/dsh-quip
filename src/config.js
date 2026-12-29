import { createRequire } from 'node:module'
import { CUSTOM_STYLE_ID, DEFAULT_STYLE_ID, OUTPUT_LANGUAGES, STYLE_IDS } from './styles.js'

/**
 * 生成模型的来源（三选一）：
 * - session：跟随会话当前选中的模型与思考等级；
 * - auxiliary：跟随 DSH「设置 → 模型 → 辅助模型」的默认辅助模型（仅 DSH 0.4+ 提供 auxiliaryModel 服务，
 *   旧版宿主运行此配置时安全回退到会话模型，无会话模型再回退固定模型）；
 * - fixed：使用本插件配置的固定 provider/model。
 */
export const MODEL_SOURCES = ['session', 'auxiliary', 'fixed']

/** 生成超时配置项 `timeoutSeconds` 的默认值与合法范围（秒）。 */
const DEFAULT_TIMEOUT_SECONDS = 120
const TIMEOUT_SECONDS_MIN = 5
const TIMEOUT_SECONDS_MAX = 600

/** 把秒数夹进合法范围；空串或不是有限数字时取默认值。 */
function clampTimeoutSeconds(value) {
  const raw = typeof value === 'number'
    ? value
    : (typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN)
  return Number.isFinite(raw)
    ? Math.min(TIMEOUT_SECONDS_MAX, Math.max(TIMEOUT_SECONDS_MIN, Math.round(raw)))
    : DEFAULT_TIMEOUT_SECONDS
}

/**
 * 读当前生效的生成超时（毫秒）。环境变量 `QUIP_TIMEOUT_MS` 优先（测试用短超时走到 timeout 路径），
 * 否则用配置项 `timeoutSeconds`。运行时读：配置是 volatile 的，GUI 改完即生效。
 * @param {Record<string, unknown>} [conf] - 当前配置（`currentConfig` 的结果）。
 * @returns {number}
 */
export function generationTimeoutMs(conf) {
  const raw = Number(process.env.QUIP_TIMEOUT_MS)
  if (Number.isFinite(raw) && raw > 0) return raw
  return clampTimeoutSeconds(conf?.timeoutSeconds) * 1000
}

// ---- schemastery ----

// 宿主提供的可选 peerDependency，运行时动态解析；缺失时无表单、按默认值运行
const requireDsh = createRequire(import.meta.url)
let Schema = null
try {
  const mod = requireDsh('@deepseek-ai/schemastery')
  const candidate = mod && mod.default ? mod.default : mod
  if (candidate && typeof candidate === 'function' && typeof candidate.object === 'function') {
    Schema = candidate
  }
} catch {
  /* 无表单环境：插件仍以默认配置运行 */
}

/** 配置 schema：全部 volatile（GUI 改动即时生效，不重启 entry）。 */
export const Config = Schema === null ? undefined : Schema.object({
  enabled: Schema.boolean().default(true).volatile().description('总开关：关闭后不再生成新的碎碎念'),
  style: Schema.union(STYLE_IDS.concat([CUSTOM_STYLE_ID])).default(DEFAULT_STYLE_ID).volatile()
    .description('风格：bigfish 大肥鱼 / playful 俏皮弹幕 / roast 毒舌自嘲 / narrator 旁白解说 / calm 冷静复盘 / custom 自定义'),
  outputLanguage: Schema.union(OUTPUT_LANGUAGES).default('auto').volatile()
    .description('输出语言：auto 跟随 DSH 界面语言（中文用中文，其余用英文）/ zh 强制中文 / en 强制英文'),
  customPrompt: Schema.string().default('').volatile().role('textarea')
    .description('custom 风格的自定义提示词（描述人设、视角与语气；输出规则会自动附加在末尾）'),
  customFallbacks: Schema.string().default('').volatile().role('textarea')
    .description('custom 风格失败时使用的兜底句，每行一句；留空使用中性兜底池'),
  // Schema 默认值必须是空串而不是 'session'：老用户配置文件里只有 followSessionModel: false 而没有
  // modelSource 时，若此处默认 'session'，Schemastery 会把缺省的 modelSource 填成 'session'，
  // 从而静默覆盖老配置（老用户明明关了跟随会话却被改成跟随）。空串表示「未设置，由
  // followSessionModel 推导」；CONFIG_DEFAULTS 再把它规范化为 'session'。
  modelSource: Schema.union(['', ...MODEL_SOURCES]).default('').volatile()
    .description('生成模型来源：session 跟随会话模型 / auxiliary 跟随 DSH 辅助模型（需 DSH 0.4+，旧版回退会话模型）/ fixed 固定模型；留空时按 followSessionModel 推导'),
  followSessionModel: Schema.boolean().default(true).volatile()
    .description('兼容字段：等价于 modelSource 为 session（开启）或 fixed（关闭）；以 modelSource 为准，两者同时写入时自动同步'),
  provider: Schema.string().default('auto').volatile()
    .description('固定 provider（仅 modelSource 为 fixed 时生效）：auto（第一个已注册）或 provider id'),
  model: Schema.string().default('auto').volatile()
    .description('固定模式生成用的模型：auto、provider/model 或裸 model id'),
  reasoningEffort: Schema.string().default('auto').volatile()
    .description('固定模式的思考等级：auto（取该模型可选的最低等级）或模型声明的具体等级 id'),
  maxChars: Schema.number().default(64).volatile().min(8).max(200).step(1)
    .description('单句长度设置。中文按字数，英文按 0.4 倍四舍五入为词数，上限最少 6 词。'),
  temperature: Schema.number().default(1.2).volatile().step(0.1).min(0).max(2)
    .description('控制说话的随机和脑洞程度：越低越稳重克制，越高越跳脱爱整活（过高可能跑偏）。范围 0–2，步长 0.1。'),
  timeoutSeconds: Schema.number().default(DEFAULT_TIMEOUT_SECONDS).volatile()
    .min(TIMEOUT_SECONDS_MIN).max(TIMEOUT_SECONDS_MAX).step(5)
    .description('生成超时（秒）：超过后按超时处理并走兜底，范围 5–600'),
  includeInterrupted: Schema.boolean().default(false).volatile()
    .description('被中断的轮次也尝试生成（素材为已输出的部分）'),
  includeReasoning: Schema.boolean().default(true).volatile()
    .description('素材带上本轮第一个和最近一个思考（全文）；关闭可省输入 token'),
  includeRecentContext: Schema.boolean().default(false).volatile()
    .description('素材带上本会话最近 3 轮的轻量前情摘要（不含全文与思考，始终脱敏）；默认关闭'),
  redact: Schema.boolean().default(true).volatile()
    .description('素材脱敏：把疑似密钥 / token / 密码替换为 [redacted] 后再发给模型；关闭后密钥会原样进模型，也会明文写进生成记录'),
  writeSessionLog: Schema.boolean().default(false).volatile()
    .description('将后续生成的碎碎念和 token 用量写入会话日志，供支持 plugin:* 的统计工具读取'),
  fallback: Schema.boolean().default(true).volatile()
    .description('模型调用失败时从所选风格的兜底池取一句'),
  historyPerSession: Schema.number().default(32).volatile().min(4).max(512).step(1)
    .description('单个会话最多显示最近的碎碎念条数（不影响已保存记录）'),
})

/**
 * 读一个 volatile 或普通配置字段。
 * schemastery 的 volatile 字段在 config 上是带 `get()` 的盒子；无 schema
 * 环境下 config 是普通对象，字段可能缺省。
 * @template T
 * @param {Record<string, unknown>} config - 插件配置。
 * @param {string} key - 字段名。
 * @param {T} fallback - 缺省值。
 * @returns {T}
 */
export function readConfig(config, key, fallback) {
  const value = config?.[key]
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      const inner = value.get()
      return (inner === undefined || inner === null) ? fallback : inner
    } catch {
      return fallback
    }
  }
  return value === undefined || value === null ? fallback : value
}

/** 非布尔值按该字段的默认值处理，兼容无 Schema 的运行环境。 */
function readBoolean(config, key, fallback) {
  const value = readConfig(config, key, fallback)
  return typeof value === 'boolean' ? value : fallback
}

/** 当前生效配置的快照。 */
export function currentConfig(config) {
  const rawLang = readConfig(config, 'outputLanguage', 'auto')
  const outputLanguage = OUTPUT_LANGUAGES.includes(rawLang) ? rawLang : 'auto'
  // modelSource 优先；非法或未设置（老配置只有 followSessionModel）时由兼容字段推导
  const rawSource = readConfig(config, 'modelSource', '')
  const modelSource = MODEL_SOURCES.includes(rawSource)
    ? rawSource
    : (readBoolean(config, 'followSessionModel', true) ? 'session' : 'fixed')
  return {
    enabled: readBoolean(config, 'enabled', true),
    style: readConfig(config, 'style', DEFAULT_STYLE_ID),
    outputLanguage,
    customPrompt: readConfig(config, 'customPrompt', ''),
    customFallbacks: readConfig(config, 'customFallbacks', ''),
    modelSource,
    // 兼容字段与 modelSource 保持同步：true 当且仅当跟随会话
    followSessionModel: modelSource === 'session',
    provider: readConfig(config, 'provider', 'auto'),
    model: readConfig(config, 'model', 'auto'),
    reasoningEffort: readConfig(config, 'reasoningEffort', 'auto'),
    maxChars: readConfig(config, 'maxChars', 64),
    temperature: readConfig(config, 'temperature', 1.2),
    timeoutSeconds: clampTimeoutSeconds(readConfig(config, 'timeoutSeconds', DEFAULT_TIMEOUT_SECONDS)),
    includeInterrupted: readBoolean(config, 'includeInterrupted', false),
    includeReasoning: readBoolean(config, 'includeReasoning', true),
    includeRecentContext: readBoolean(config, 'includeRecentContext', false),
    // 只有显式 false 才关脱敏：缺省、null、无法识别的值都按「开」处理，宁可多脱
    redact: readBoolean(config, 'redact', true),
    writeSessionLog: readBoolean(config, 'writeSessionLog', false),
    fallback: readBoolean(config, 'fallback', true),
    historyPerSession: readConfig(config, 'historyPerSession', 32),
  }
}

/**
 * 全部配置字段的默认值（/status 的 defaults 字段，设置卡「恢复默认」用）。
 * 来源必须是 Schema 本身：Config({}) 按定义返回各字段，volatile 字段是带
 * get() 的盒子，解出即为 Schema 里 .default(...) 写的值——不在前端或 host
 * 另抄一份常量表，Schema 改默认值时接口自动跟上、不会漂移。
 * 模块加载时算一次即可：默认值不随运行时配置变化。
 * 无 schema 环境下为 undefined，JSON 序列化后响应自然不带该字段，
 * client 据此不渲染「恢复默认」按钮。
 */
export const CONFIG_DEFAULTS = Config === undefined ? undefined : (() => {
  const raw = Config({})
  const defaults = {}
  for (const key of Object.keys(raw)) {
    const box = raw[key]
    defaults[key] = box !== null && typeof box === 'object' && typeof box.get === 'function' ? box.get() : box
  }
  // Schema 里 modelSource 的默认值是空串（防止老配置被静默覆盖，见其注释）；
  // 对外暴露的默认值规范化为 'session'，与 followSessionModel: true 一致，设置页「恢复默认」据此重置。
  if (defaults.modelSource === '') defaults.modelSource = 'session'
  return defaults
})()

const CONFIG_ENUMS = {
  style: [...STYLE_IDS, CUSTOM_STYLE_ID],
  outputLanguage: OUTPUT_LANGUAGES,
  modelSource: MODEL_SOURCES,
}
const CONFIG_STRINGS = ['customPrompt', 'customFallbacks', 'provider', 'model', 'reasoningEffort']
const CONFIG_BOOLEANS = [
  'enabled', 'followSessionModel', 'includeInterrupted', 'includeReasoning',
  'includeRecentContext', 'redact', 'writeSessionLog', 'fallback',
]
const CONFIG_RANGES = {
  maxChars: [8, 200, 1],
  temperature: [0, 2, 0.1],
  timeoutSeconds: [TIMEOUT_SECONDS_MIN, TIMEOUT_SECONDS_MAX, 5],
  historyPerSession: [4, 512, 1],
}

export function validateConfigPatch(patch, config) {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('invalid config payload')
  }
  const next = {}
  for (const [key, values] of Object.entries(CONFIG_ENUMS)) {
    if (!Object.hasOwn(patch, key)) continue
    if (!values.includes(patch[key])) throw new Error(`${key} must be one of: ${values.join(', ')}`)
    next[key] = patch[key]
  }
  for (const [keys, type] of [[CONFIG_STRINGS, 'string'], [CONFIG_BOOLEANS, 'boolean']]) {
    for (const key of keys) {
      if (!Object.hasOwn(patch, key)) continue
      if (typeof patch[key] !== type) throw new Error(`${key} must be a ${type}`)
      next[key] = patch[key]
    }
  }
  for (const [key, [min, max, step]] of Object.entries(CONFIG_RANGES)) {
    if (!Object.hasOwn(patch, key)) continue
    const value = patch[key]
    if (!Number.isFinite(value)) throw new Error(`${key} must be a number`)
    if (value < min || value > max) throw new Error(`${key} must be between ${min} and ${max}`)
    const steps = value / step
    if (Math.abs(steps - Math.round(steps)) > 1e-9) throw new Error(`${key} must use a step of ${step}`)
    next[key] = value
  }
  if (Object.keys(next).length === 0) throw new Error('no recognized fields')
  // modelSource 与兼容字段 followSessionModel 双向同步；两者同时传入且矛盾时以 modelSource 为准。
  if ('modelSource' in next) {
    next.followSessionModel = next.modelSource === 'session'
  } else if ('followSessionModel' in next) {
    next.modelSource = next.followSessionModel ? 'session' : 'fixed'
  }
  // custom 风格不允许保存空提示词：否则运行时只能静默回退成其他风格，导致配置与行为不一致
  const cur = currentConfig(config)
  const effectiveStyle = 'style' in next ? next.style : cur.style
  const effectiveCustomPrompt = 'customPrompt' in next ? next.customPrompt : cur.customPrompt
  if (effectiveStyle === CUSTOM_STYLE_ID
    && (typeof effectiveCustomPrompt !== 'string' || effectiveCustomPrompt.trim() === '')) {
    throw new Error('customPrompt must not be empty when style is custom')
  }
  return next
}
