/**
 * dsh-quip（大肥鱼碎碎念）Host 半边。
 *
 * 职责：
 * 1. 订阅 `session/event`，按轮折叠素材（用户发言全文、各步回复全文、
 *    首尾两条思考、工具计次、轮次时长）——素材按 `redact` 配置脱敏（默认开），
 *    正文不截断，隔离正文中的素材段落标记；工具结果永不进素材。
 * 2. `turn/end`（reason.kind 为 completed；中断类可配置）后发起一次
 *    独立的已注册模型小调用（`ctx.llm.stream`）生成一句自评。
 * 3. 生成结果进入内存（供端点与 SSE 读）和生成记录（按 500 条分文件的 JSONL）。
 *    可选写入会话日志 plugin record，供支持插件事件的统计工具读取用量，随会话 fork / 导出携带。
 * 4. 通过 `ctx.webServer.register` 开放同源端点，统一声明 `auth: 'required'` 并兼容 0.2.x `connection.requestRejection` 鉴权门卫：
 *    - GET  /api/quip/v1/banner              设置页横幅
 *    - GET  /api/quip/v1/health              运行态与持久化诊断
 *    - GET  /api/quip/v1/status              配置 + provider/model 目录
 *    - GET  /api/quip/v1/quips?session=<id>  当前会话最近 historyPerSession 条尾注 + watch 概览
 *    - GET  /api/quip/v1/watch?session=<id>  增量订阅（SSE：quip、generating、done、rewind 帧）
 *    - GET  /api/quip/v1/generations         生成过程记录（列表：不带大字段，改带四个字数；
 *                                            带 `session` + `ts` 时返回该条完整记录）
 *    - POST /api/quip/v1/config              写回插件配置（configEditor）
 *
 * 会话日志写入依赖与宿主共用同一个 Session 类定义。
 * `appendPluginRecord` 经 Session 的 `#appendRecord` 私有方法写入，V8 对私有
 * 方法的品牌检查绑定在**类定义**上。只有拿到宿主进程加载的那个 dsh-session
 * 模块实例，写入才会成功；npm 副本或另一 URL 的副本都抛
 * "Receiver must be an instance of class Session"。公开的 `session.append()`
 * 不可替代：它写出的事件缺 `ignorable` 标记，读回时会被白名单拒绝。
 * 本文件用「宿主 Session 方法源 URL 探测 + 候选 URL 比对」把这件事变成可诊断的。
 */

import { readFileSync } from 'node:fs'
import { CONFIG_DEFAULTS, currentConfig, generationTimeoutMs, validateConfigPatch } from './config.js'
import { createGenerationStore, GEN_MEMORY_LIMIT, slimGeneration } from './generation-store.js'
import { collectStreamResult, describeError, describeFailure, failureOfError, snapshotJsonValue, withFailure } from './llm-stream.js'
import { CALL_PURPOSE, PLUGIN_TAG, RECORD_TYPE, buildQuipRecord, isCurrentQuipRecord, resolveSessionWriter, textOfRecord } from './session-record.js'
import {
  CUSTOM_STYLE_ID,
  DEFAULT_STYLE_ID,
  OUTPUT_LANGUAGES,
  STYLE_IDS,
  RECENT_QUIPS_PREAMBLE,
  RECENT_QUIPS_PREAMBLE_EN,
  NEUTRAL_FALLBACKS,
  NEUTRAL_FALLBACKS_EN,
  buildOutputRules,
  buildOutputRulesTemplate,
  buildSystemPrompt,
  buildSystemPromptTemplate,
  detectSystemLocale,
  fallbackPoolOf,
  isSkipSentinel,
  resolveOutputLanguage,
} from './styles.js'
import {
  INTERRUPTED_CONTEXT_MAX_EXTRA_TURNS,
  RECENT_CONTEXT_TURNS,
  extractRecentTurnSummaries,
  foldEvent,
  freshTurnMaterial,
  isInterruptedReason,
  materialWorthQuip,
  renderMaterial,
  renderRecentContext,
  selectInterruptedContext,
  summarizeTurnMaterial,
} from './quip-lib.js'

// ---- 常量 ----

export { Config } from './config.js'
export {
  PURGED_RECORD_TYPE,
  pluginRecordOf,
  textOfRecord,
  isCurrentQuipRecord,
  candidateSessionModules,
  probeHostSessionUrl,
  resolveSessionWriter,
} from './session-record.js'

/** 需要的宿主服务：LLM 调用与 HTTP 路由。 */
export const inject = ['webServer', 'llm']

/** 端点统一前缀。 */
const API_PREFIX = '/api/quip/v1'
/** SSE 心跳间隔（毫秒），低于常见代理空闲超时。 */
const SSE_HEARTBEAT_MS = 25_000
/** 本包版本，供 health 端点与日志使用。 */
const { version: VERSION } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
/**
 * 宿主（桌面客户端）版本，记进生成记录供排查：桌面壳在构建时内联版本号，并把它放进
 * Host 进程的环境变量 `DSH_CLIENT_VERSION`。源码启动 / 测试进程没有这个变量，记 null。
 */
const HOST_VERSION = typeof process.env.DSH_CLIENT_VERSION === 'string' && process.env.DSH_CLIENT_VERSION !== ''
  ? process.env.DSH_CLIENT_VERSION
  : null

/** 进程级单调时间戳分配器（仅用于 trace.ts，确保同毫秒批量取消不撞唯一键）。 */
let lastTraceTs = 0
function nextTraceTs() {
  const now = Date.now()
  lastTraceTs = now > lastTraceTs ? now : lastTraceTs + 1
  return lastTraceTs
}

/**
 * header 形态的子代理判定：看 `origin === 'subagent'` 或 `delegationDepth > 0`
 * （header 形态随版本演进，识别不出就不过滤）。
 * 独立成函数是因为活会话（`session.header`）与冷读快照（`SessionLogSnapshot.session`
 * 本身就是 header）的携带位置不同，判定逻辑必须共用同一份。
 */
function isSubagentHeader(header) {
  if (header === null || typeof header !== 'object') return false
  if (header.origin === 'subagent') return true
  return typeof header.delegationDepth === 'number' && header.delegationDepth > 0
}

/** 子代理会话不生成：看活会话对象 header 里的 origin / delegationDepth。 */
function isSubagentSession(session) {
  return isSubagentHeader(session?.header)
}

/** 已注册 provider 列表（容错取 id）。 */
function providerIds(ctx) {
  const providers = typeof ctx.llm.listProviders === 'function' ? ctx.llm.listProviders() : []
  return (Array.isArray(providers) ? providers : [])
    .map((entry) => (entry && typeof entry === 'object' ? entry.id ?? entry.name : entry))
    .filter((id) => typeof id === 'string' && id !== '')
}

/**
 * 解析配置的 provider/model 到一次具体调用路由。
 * @returns {{ provider: string, model: string | undefined } | null} null 表示无可用 provider。
 */
function resolveRoute(ctx, providerConfig, modelConfig) {
  const ids = providerIds(ctx)
  if (ids.length === 0) return null
  let provider = ids[0]
  let model
  if (typeof modelConfig === 'string' && modelConfig !== '' && modelConfig !== 'auto') {
    if (modelConfig.includes('/')) {
      const index = modelConfig.indexOf('/')
      provider = modelConfig.slice(0, index)
      model = modelConfig.slice(index + 1)
      if (!ids.includes(provider)) return null
    } else {
      model = modelConfig
    }
  }
  if (typeof providerConfig === 'string' && providerConfig !== '' && providerConfig !== 'auto') {
    if (!ids.includes(providerConfig)) return null
    provider = providerConfig
  }
  return { provider, model: model || undefined }
}

/**
 * DSH 辅助模型「自动」模式的默认候选顺序（与 DSH 内置的 `@deepseek-ai/dsh-auxiliary-model` 默认一致）：
 * 先 DeepSeek 登录账号的 `deepseek-flash`，再 API Key 的 `deepseek-flash`。
 * DSH 配置里没有合法 `candidates` 数组时用它兜底。
 */
const AUXILIARY_CANDIDATES = [
  { provider: 'deepseek-account', model: 'deepseek-flash' },
  { provider: 'deepseek-official', model: 'deepseek-flash' },
]

/** 一个合法的精确路由 `{ provider, model }`（两者均为非空字符串）。 */
function isRoute(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && typeof value.provider === 'string' && value.provider !== ''
    && typeof value.model === 'string' && value.model !== ''
}

/**
 * 实时读取 DSH 共享的辅助模型配置（宿主「设置 → 模型 → 辅助模型」，对应 Loader 行 `auxiliary-model`）。
 * 每次生成与每次 /status 都重新读、不缓存：用户在宿主设置页改动后，下一次生成即生效，
 * 无需重装或重启插件。经 `settings.describe` 软探测读取。
 * 注意：`settings.describe()` 的 value 只投影 volatile 字段，DSH 的 `candidates` 不是 volatile，
 * 这里读不到也不读——自动模式的候选与部署顺序只有宿主知道，由 `auxiliaryModel.previewAutomatic` 判定；
 * 宿主没有该方法时才用内置的 {@link AUXILIARY_CANDIDATES} 降级。
 * - `settings` 服务缺失、`describe()` 抛错/返回非数组，或 `auxiliary-model` 的值/`model` 字段结构非法 → `ok: false`
 *   （调用方不得静默退回 `automatic`，以免把会话素材发给用户未选择的模型）；
 * - `settings.describe()` 正常但无 `auxiliary-model` 条目（或 `value === undefined` / `value.model === undefined`）→ 视作宿主默认 `automatic`。
 * @returns {{ ok: true, model: 'automatic' | { provider: string, model: string }, reasoningEffort: string | null }
 *   | { ok: false, error: string, model: null, reasoningEffort: null }}
 */
function readAuxiliaryConfig(ctx) {
  try {
    const describe = ctx.get('settings')?.describe
    if (typeof describe !== 'function') {
      return { ok: false, error: 'settings service unavailable', model: null, reasoningEffort: null }
    }
    const entries = describe.call(ctx.get('settings'), { redactSecrets: true })
    if (!Array.isArray(entries)) {
      return { ok: false, error: 'settings.describe returned non-array', model: null, reasoningEffort: null }
    }
    const entry = entries.find((item) => item?.ns === 'auxiliary-model')
    if (entry === undefined || entry.value === undefined) {
      return { ok: true, model: 'automatic', reasoningEffort: null }
    }
    const value = entry.value
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, error: 'invalid auxiliary-model setting', model: null, reasoningEffort: null }
    }
    let model
    if (value.model === undefined || value.model === 'automatic') {
      model = 'automatic'
    } else if (isRoute(value.model)) {
      model = { provider: value.model.provider, model: value.model.model }
    } else {
      return { ok: false, error: 'invalid auxiliary-model setting', model: null, reasoningEffort: null }
    }
    const reasoningEffort = typeof value.reasoningEffort === 'string' && value.reasoningEffort !== ''
      ? value.reasoningEffort
      : null
    return { ok: true, model, reasoningEffort }
  } catch (error) {
    return { ok: false, error: describeError(error).message, model: null, reasoningEffort: null }
  }
}

/**
 * 让一个不支持 `AbortSignal` 的异步调用（如 `listModels` / `isModelInCatalog` / `resolveModelInfo`）
 * 受取消或超时信号控制：信号触发时立即 reject（`AbortError`），并对原 promise 吞掉后续拒绝以避免孤儿 unhandledRejection。
 */
function raceWithSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {})
    return Promise.reject(signal.reason ?? new Error('aborted'))
  }
  const { promise: aborted, reject } = Promise.withResolvers()
  const onAbort = () => reject(signal.reason ?? new Error('aborted'))
  signal.addEventListener('abort', onAbort, { once: true })
  const wrapped = Promise.resolve(promise)
  wrapped.catch(() => {})
  return Promise.race([wrapped, aborted]).finally(() => {
    signal.removeEventListener('abort', onAbort)
  })
}

/**
 * 一个模型是否在 provider 当前公布的目录里（与 DSH 辅助模型 automatic 的判定一致）。
 * 优先 `ctx.llm.isModelInCatalog`；宿主没有该方法时降级用 `listModels` 匹配。
 * provider 的目录查询失败时原样抛出，由调用方决定跳过还是中止。
 */
async function isModelListed(ctx, provider, model, signal) {
  if (typeof ctx.llm.isModelInCatalog === 'function') {
    return Boolean(await raceWithSignal(ctx.llm.isModelInCatalog(provider, model), signal))
  }
  const models = await raceWithSignal(ctx.llm.listModels(provider), signal)
  return (Array.isArray(models) ? models : [])
    .some((entry) => (entry !== null && typeof entry === 'object' ? entry.id : entry) === model)
}

/**
 * 本地版 automatic 预览（宿主 `auxiliaryModel` 没有 `previewAutomatic` 方法时用）：
 * 按候选顺序查已拉取的目录，命中即返回；某候选的 provider 拉取失败（null）时无法判定返回 null；
 * 全部未命中返回 'primary'（与 DSH 的语义一致：回退调用方的会话模型）。
 * @param {Array<{ provider: string, model: string }>} candidates - 候选顺序。
 * @param {ReadonlyMap<string, readonly { id: string }[] | null>} catalog - provider id → 模型列表（拉取失败为 null）。
 */
function previewAutomaticLocally(candidates, catalog) {
  for (const { provider, model } of candidates) {
    const listing = catalog.get(provider)
    if (listing === undefined) continue
    if (listing === null) return null
    if (listing.some((item) => item.id === model)) return { provider, model }
  }
  return 'primary'
}

/**
 * 生成时为宿主 `previewAutomatic` 准备目录：按 `providerIds(ctx)` 逐个拉取模型列表，
 * 构建 provider id → 模型 id 列表的 Map（单个 provider 拉取失败记 null 并 warn，不拖垮其他 provider）。
 * 每次 await 前后都检查 `isCancelled()` 与 `signal?.aborted`：已取消 / 超时 / 已 dispose 的任务不再继续等待或拉取。
 * @param {() => boolean} isCancelled - 任务是否已被取消。
 * @param {string} warnPrefix - 日志前缀（PLUGIN_TAG）。
 * @param {AbortSignal} [signal] - 本次生成的取消/超时信号。
 * @returns {Promise<Map<string, Array<{ id: string }> | null> | null>} 取消或超时时为 null。
 */
async function buildProviderCatalog(ctx, isCancelled, warnPrefix, signal) {
  const stopped = () => isCancelled() || Boolean(signal?.aborted)
  const catalog = new Map()
  for (const id of providerIds(ctx)) {
    if (stopped()) return null
    try {
      const models = await raceWithSignal(ctx.llm.listModels(id), signal)
      if (stopped()) return null
      catalog.set(id, (Array.isArray(models) ? models : [])
        .map((item) => (item !== null && typeof item === 'object' ? item.id : item))
        .filter((modelId) => typeof modelId === 'string' && modelId !== '')
        .map((modelId) => ({ id: modelId })))
    } catch (error) {
      if (stopped()) return null
      ctx.logger.warn(`${warnPrefix}: provider %s catalog fetch failed (%s): %s`,
        id, describeError(error).name, describeError(error).message)
      catalog.set(id, null)
    }
  }
  return catalog
}

/** 发送一个 JSON 响应。 */
function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(payload)
}

function validTurn(turn) {
  return Number.isInteger(turn) && turn >= 0
}

/** 保留有效分支上的回退起点，按轮号升序排列。 */
export function recordRewind(branch, turn, event) {
  while (branch.rewinds.at(-1)?.turn >= turn) branch.rewinds.pop()
  branch.rewinds.push({ turn, time: event.time, seq: event.seq })
}

function followsRewinds(branch, turn, time, seq) {
  const rewind = branch?.rewinds.findLast((start) => start.turn <= turn)
  if (rewind === undefined) return true
  if (Number.isSafeInteger(seq) && Number.isSafeInteger(rewind.seq)) return seq >= rewind.seq
  return !Number.isFinite(time) || !Number.isFinite(rewind.time) || time >= rewind.time
}

/** 读取请求体的 JSON（限制 64 KiB）。 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    const maxSize = 64 * 1024
    let size = 0
    req.on('data', (chunk) => {
      if (size > maxSize) return
      size += chunk.length
      if (size > maxSize) {
        chunks.length = 0
        reject(new Error('body too large'))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (size > maxSize) return
      if (chunks.length === 0) return resolve({})
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        reject(new Error('invalid json body'))
      }
    })
    req.on('error', reject)
  })
}

/**
 * 插件主体。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 宿主上下文。
 * @param {Record<string, unknown>} config - 插件配置。
 */
export function apply(ctx, config) {
  /** @type {Map<string, Array<Record<string, unknown>>>} 每会话俏皮话（内存缓存；持久层真相源是会话日志 plugin record）。 */
  const quips = new Map()
  /**
   * @type {Set<string>} 内存缓存可能不完整的会话。上限管的是「展示多少条」、内存只是
   * 缓存，会话日志里永远是全量——这个集合是「这份缓存可能缺条目」的标记，两种来源：
   * 1. 截断实际发生（pushQuip 追加后、/quips 的冷读与命中裁剪）：丢掉的只是缓存里
   *    最旧的条目，之后条数不足（典型是上限调大）时回日志补齐；
   * 2. pushQuip 在缓存 miss 时新建空列表（插件重启后老会话没打开过就迎来了新一轮
   *    生成）：这份缓存没经过冷读，可能缺历史上的全部条目。
   * 清除：`/quips` 冷读完成且没有再截断（此刻缓存就是日志的全量或在上限内的完整投影）、
   * 补读完成后没有再截断；`session/disposed` 与缓存一并清掉。从未被标记的会话条数
   * 不足就是日志里本来就少，不为此重读日志。
   */
  const incompleteSessions = new Set()
  /** @type {Map<string, import('./quip-lib.js').TurnMaterial>} 进行中一轮的素材折叠器。 */
  const folding = new Map()
  /** 每会话轻量前情摘要缓存上限：留出余量，防止相邻轮并发生成时把在途轮次所需的前情挤出。 */
  const RECENT_SUMMARY_CACHE_LIMIT = RECENT_CONTEXT_TURNS + 4
  /** @type {Map<string, Array<ReturnType<typeof summarizeTurnMaterial>>>} 每会话最近几轮的轻量摘要（按 turn 升序，始终脱敏）。 */
  const recentTurnSummaries = new Map()
  /** @type {Set<string>} 已尝试过会话日志冷读补齐前情摘要的会话（避免重复读盘）。 */
  const recentContextHydrated = new Set()
  /** @type {Map<string, Set<import('node:http').ServerResponse>>} 每会话 SSE 订阅者。 */
  const watchers = new Map()
  /**
   * @type {Map<string, { provider: string, model: string, reasoningEffort?: string }>}
   * 每会话当前选中的模型（跟随 `model/selection` 事件维护）。会话切模型时用户看到的是
   * 哪个模型，俏皮话就用哪个——这样口径一致，也避免插件固定用一个可能没额度的模型。
   */
  const sessionModels = new Map()
  /** DSH 未显式设置语言偏好时，使用本会话客户端上报的界面语言。 */
  const sessionUiLanguages = new Map()
  /**
   * @type {'zh' | 'en' | null} 进程级最近一次经校验的客户端界面语言。会话没有在前端打开（CLI / HTTP /
   * MCP / 后台直接运行）时 `sessionUiLanguages` 里没有它，`auto` 据此回退而不是直接落英文。
   * 只在 `/quips` 确认会话可验证、或 `/status` 带合法 `uiLanguage` 时写入，伪造的会话不会污染它。
   */
  let lastClientUiLanguage = null

  function readHostLocalePreference() {
    try {
      const entries = ctx.get('settings')?.describe?.({ redactSecrets: true })
      if (!Array.isArray(entries)) return null
      const pref = entries.find((entry) => entry?.ns === 'locale')?.value?.preference
      if (typeof pref !== 'string') return null
      const trimmed = pref.trim()
      if (trimmed === '' || /^(auto|system)$/i.test(trimmed)) return null
      return trimmed
    } catch {
      return null
    }
  }

  /**
   * `auto` 的解析优先级：显式配置 → 宿主 `locale.preference`（非 auto / system / 空白）→ 本会话客户端
   * 上报 → 进程级最近一次客户端界面语言 → 系统 locale（`LC_ALL` / `LC_MESSAGES` / `LANG` / Intl）。
   * 非中文最终仍兜底英文。
   * @param {unknown} configured - 配置值（'auto' | 'zh' | 'en'）。
   * @param {string | undefined} [clientLanguage] - 本会话客户端上报的界面语言（`sessionUiLanguages` 或本次请求的 `uiLanguage`）。
   * @returns {'zh' | 'en'}
   */
  function outputLanguageOf(configured, clientLanguage) {
    if (configured === 'zh' || configured === 'en') return configured
    const preference = readHostLocalePreference()
    if (preference !== null) return resolveOutputLanguage('auto', preference)
    if (clientLanguage === 'zh' || clientLanguage === 'en') return clientLanguage
    if (lastClientUiLanguage !== null) return lastClientUiLanguage
    return resolveOutputLanguage('auto', detectSystemLocale())
  }
  /**
   * 冷读判定过的「是否子代理会话」，按会话索引。`/quips` 的 `watch.subagent` 只在缓存
   * miss 那一次能从快照拿到 header——之后缓存命中、活会话表里又没有该会话（已离开活
   * 会话表但俏皮话缓存还在）时，若无这张表判定就会翻转成 false，前端据此给子代理会话
   * 建了 SSE。活会话存在时永远以活会话 header 为准；session/disposed 时一并清掉。
   */
  const subagentBySession = new Map()
  /** 各活会话已观察到的最高轮号与有效分支回退起点。 */
  const liveBranches = new Map()
  /** 关闭按实例标记，依赖宿主 prepare() 每次新建 Session 实例的契约。升级宿主时需复核。 */
  const disposedSessions = new WeakSet()
  /** 在途任务按会话和轮次索引（含运行中与排队中），退场时用任务引用核对归属。 */
  const abortsInFlight = new Map()
  /** 会话级串行生成队列，保证同会话按 turn 升序执行。 */
  const sessionQueues = new Map()
  /** 进行中的异步日志补折（轮次中途重载），防止高轮次抢跑并承接回退取消。 */
  const pendingRebuilds = new Map()
  const generationStore = createGenerationStore(ctx)
  /** 会话日志写入器：首次需要时解析并缓存。 */
  let writerPromise = null

  /**
   * 会话日志写入的可观测状态。持久化失败曾被 debug 级日志静默吞掉，
   * 这里显式计数并把最近一次错误经 health 端点暴露出来。
   */
  const persistence = {
    /** 写入器解析结果：none / pending / 已解析的候选 label。 */
    writerLabel: 'pending',
    /** 候选模块 URL 与宿主 Session 源 URL 的比对：match / mismatch / unverified / none / pending。 */
    instanceMatch: 'pending',
    /** 探测到的宿主 Session 源 URL（诊断用）。 */
    hostSessionUrl: null,
    /** 选中的模块 URL（诊断用）。 */
    writerUrl: null,
    /** 每个候选的加载报告（诊断用）。 */
    candidates: [],
    /** 成功写入会话日志的 record 条数。 */
    appended: 0,
    /** 写入失败次数。 */
    failed: 0,
    /** 最近一次写入失败的错误，成功后清空。 */
    lastError: null,
  }

  /**
   * 首次调用时解析会话日志写入器并缓存；之后直接复用。
   * @param {object} session - 宿主 Session 实例。
   */
  function ensureWriter(session) {
    if (writerPromise === null) {
      writerPromise = resolveSessionWriter(session).then((result) => {
        persistence.writerLabel = result.label
        persistence.instanceMatch = result.match
        persistence.hostSessionUrl = result.hostUrl
        persistence.writerUrl = result.url
        persistence.candidates = result.candidates
        if (result.append === null) {
          ctx.logger.warn(`${PLUGIN_TAG}: no dsh-session writer available — quips stay in memory only`)
        } else if (result.match === 'mismatch') {
          ctx.logger.warn(`${PLUGIN_TAG}: dsh-session module instance mismatch — writer=%s host=%s; appends will fail`,
            result.url, result.hostUrl)
        } else {
          ctx.logger.info(`${PLUGIN_TAG}: session writer resolved (%s, %s)`, result.label, result.match)
        }
        return result
      })
    }
    return writerPromise
  }

  /**
   * 写会话日志 plugin record（持久层真相源）。
   * record 携带 token usage：任何遍历会话事件的统计工具都能取到。
   * 失败不抛：计数 + 记录 + warn，俏皮话本身已进内存与 SSE。
   * @param {object} session - 宿主 Session 实例。
   * @param {Record<string, unknown>} record - 要写进会话日志的 record data。
   * @param {{ persistMs?: number | null }} [timing] - 传入时把这次写入自身的耗时写进 `persistMs`（生成记录的耗时明细）。
   * @param {() => boolean} isCancelled - 会话关闭或轮次回退后取消尚未执行的写入。
   * @returns {Promise<number | null>} record 在会话日志里的 seq（定位到那一行的坐标）；写入器缺失或失败为 null。
   */
  async function persistQuip(session, record, timing, isCancelled) {
    const writeStartedAt = Date.now()
    try {
      const writer = await ensureWriter(session)
      if (isCancelled()) return null
      if (writer.append === null) {
        persistence.failed += 1
        persistence.lastError = { name: 'NO_WRITER', message: 'no dsh-session module available', stack: null }
        return null
      }
      try {
        const seq = writer.append(session, RECORD_TYPE, record)
        persistence.appended += 1
        persistence.lastError = null
        return typeof seq === 'number' ? seq : null
      } catch (error) {
        persistence.failed += 1
        persistence.lastError = describeError(error)
        ctx.logger.warn(`${PLUGIN_TAG}: plugin record append failed (%s: %s): %s`,
          persistence.lastError.name, persistence.lastError.message, persistence.lastError.stack ?? '')
        return null
      }
    } finally {
      // 成功、失败、写入器缺失都算「写过」；没调用它（没写会话日志）才是 null
      if (timing !== null) timing.persistMs = Date.now() - writeStartedAt
    }
  }

  /**
   * 「每会话保留条数」的运行时取值：内存追加（pushQuip）与冷读恢复（/quips 缓存 miss）
   * 共用这一个读法——配置缺省或不可解析时落回 32，下限 4。两种来源读到的列表长度
   * 口径必须一致，否则重开一个会话看到的条数会随读写路径不同而跳动。
   */
  function historyLimit() {
    const raw = currentConfig(config).historyPerSession
    const numeric = typeof raw === 'number'
      ? raw
      : (typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN)
    return Math.max(4, Math.min(512, Number.isFinite(numeric) ? Math.round(numeric) : 32))
  }

  /** 运行时条目补上渲染所需的直接字段和时间。 */
  function quipEntry(record, time) {
    return {
      ...record,
      text: textOfRecord(record),
      source: record.plugin?.source ?? null,
      time,
    }
  }

  /** 更新显示缓存和 SSE。新建或裁剪过的缓存可由 /quips 按展示上限补读。 */
  function pushQuip(sessionId, record) {
    const entry = quipEntry(record, Date.now())
    let list = quips.get(sessionId)
    if (list === undefined) {
      // 缓存 miss（重启后老会话没打开过就生成）：新建空列表——这份缓存没经过冷读，
      // 只有本次与之后的条目，标记为可能不完整，等 `/quips` 打开会话时回日志补齐
      list = []
      quips.set(sessionId, list)
      incompleteSessions.add(sessionId)
    }
    if (list.length === 0 || list.at(-1).turn < record.turn) {
      list.push(entry)
    } else {
      let inserted = false
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].turn === entry.turn) {
          list[i] = entry
          inserted = true
          break
        }
        if (list[i].turn < entry.turn) {
          list.splice(i + 1, 0, entry)
          inserted = true
          break
        }
      }
      if (!inserted) list.unshift(entry)
    }
    const limit = historyLimit()
    // 截断实际发生才标记：没截过就说明缓存从未缺过条目，补读没有依据也不必要
    if (list.length > limit) {
      while (list.length > limit) list.shift()
      incompleteSessions.add(sessionId)
    }
    broadcast(sessionId, entry)
    ctx.logger.debug(`${PLUGIN_TAG}: session %s turn %s quip "%s"`, sessionId, record.turn, entry.text)
  }

  /**
   * 从会话日志恢复一个会话的俏皮话（冷读：readSession 扫 plugin record）。
   * 顺带带回快照携带的会话 header（宿主的 `SessionLogSnapshot.session` 本身就是克隆的
   * header；拿不到时为 undefined）——`/quips` 的 `watch.subagent` 只在缓存 miss 真读了
   * 日志时顺手用它，绝不为了判断子代理额外读一次日志。
   */
  async function restoreFromLog(sessionId) {
    const sessionQuery = ctx.get('sessionQuery')
    if (sessionQuery === undefined || typeof sessionQuery.readSession !== 'function') {
      return { quips: [], header: undefined, branch: null }
    }
    try {
      const snapshot = await sessionQuery.readSession(sessionId)
      const events = Array.isArray(snapshot?.events) ? snapshot.events : []
      const restored = new Map()
      let highestQuipTurn = -1
      const branch = { maxTurn: -1, rewinds: [], starts: new Map() }
      for (const event of events) {
        const turn = event?.data?.turn
        if (event?.type === 'turn/start' && validTurn(turn)) {
          if (turn <= Math.max(branch.maxTurn, highestQuipTurn)) {
            recordRewind(branch, turn, event)
            for (const previous of branch.starts.keys()) {
              if (previous >= turn) branch.starts.delete(previous)
            }
            for (const previous of restored.keys()) {
              if (previous >= turn) restored.delete(previous)
            }
            highestQuipTurn = turn - 1
          }
          branch.maxTurn = turn
          branch.starts.set(turn, event)
          continue
        }
        // 结构不完整的落选：清除占位行、损坏行、未来版本。
        if (!isCurrentQuipRecord(event)) continue
        if (branch.rewinds.length > 0 && turn > branch.maxTurn) continue
        if (!followsRewinds(branch, turn, event.time, event.data.after?.turnEndSeq)) continue
        const entry = quipEntry(event.data, event.time)
        if (entry.text !== '') {
          restored.set(turn, entry)
          highestQuipTurn = Math.max(highestQuipTurn, turn)
        }
      }
      return { quips: [...restored.values()], header: snapshot?.session, branch }
    } catch (error) {
      ctx.logger.debug(`${PLUGIN_TAG}: restore from log failed: %s`, describeError(error).message)
      return { quips: [], header: undefined, branch: null }
    }
  }

  /** 恢复未成功写入会话日志的尾注，过滤旧分支后再按轮去重和计数。 */
  async function restoreLocalQuips(sessionId, header, branch) {
    const limit = historyLimit() + 1
    const traces = await generationStore.loadLocalQuips(sessionId, header?.createdAt, limit, (trace) => {
      const live = liveBranches.get(sessionId)
      const maxTurn = Math.max(branch?.maxTurn ?? -1, live?.maxTurn ?? -1)
      if (branch?.rewinds.length > 0 && trace.turn > maxTurn) return false
      if (live?.rewinds.length > 0 && trace.turn > live.maxTurn) return false
      if (!followsRewinds(live, trace.turn, trace.ts, trace.turnEndSeq)) return false
      if (!followsRewinds(branch, trace.turn, trace.ts, trace.turnEndSeq)) return false
      const start = branch?.starts.get(trace.turn)
      if (Number.isFinite(start?.time) && Number.isFinite(trace.ts) && trace.ts < start.time) return false
      return !Number.isSafeInteger(trace.turnEndSeq) || !Number.isSafeInteger(start?.seq)
        || trace.turnEndSeq >= start.seq
    })
    return traces.map((trace) => quipEntry(buildQuipRecord(trace), trace.ts + trace.durationMs))
  }

  /** 补读期间若有实时回退，已从磁盘取出的旧条目也要作废。 */
  function filterRewoundQuips(sessionId, list) {
    const branch = liveBranches.get(sessionId)
    if (!branch?.rewinds.length) return list
    return list.filter((entry) => entry.turn <= branch.maxTurn
      && followsRewinds(branch, entry.turn, entry.time, entry.after?.turnEndSeq))
  }

  /** 按轮去重后保留展示顺序。会话记录和实时条目优先于独立生成记录。 */
  function mergeQuips(...lists) {
    const byTurn = new Map()
    for (const list of lists) {
      for (const entry of list) byTurn.set(entry.turn, entry)
    }
    return [...byTurn.values()].sort((left, right) => (left.turn - right.turn) || (left.time - right.time))
  }

  /**
   * 清理某会话 `turn >= fromTurn` 的失效摘要（用于 rewind / 分支回退）。
   * 在 `turn/start` 立即执行：即使回退后的新轮次是空轮，旧分支的轮次也不会复活。
   */
  function pruneTurnSummariesFrom(sessionId, fromTurn) {
    if (!Number.isInteger(fromTurn) || fromTurn < 0) return
    const list = recentTurnSummaries.get(sessionId)
    if (list === undefined) return
    const kept = list.filter((item) => item.turn < fromTurn)
    if (kept.length === 0) recentTurnSummaries.delete(sessionId)
    else if (kept.length !== list.length) recentTurnSummaries.set(sessionId, kept)
  }

  /**
   * 将一组摘要与会话现有缓存按 turn 合并、升序排序并截留最近 RECENT_SUMMARY_CACHE_LIMIT 条。
   * `preferExisting` 为 true 时（冷读合并），内存中已有的实时摘要优先于冷读结果。
   */
  function mergeTurnSummaries(sessionId, incoming, { preferExisting = false } = {}) {
    const existing = recentTurnSummaries.get(sessionId) ?? []
    const byTurn = new Map()
    const first = preferExisting ? incoming : existing
    const second = preferExisting ? existing : incoming
    for (const item of first) {
      if (item && Number.isInteger(item.turn) && item.turn >= 0) byTurn.set(item.turn, item)
    }
    for (const item of second) {
      if (item && Number.isInteger(item.turn) && item.turn >= 0) byTurn.set(item.turn, item)
    }
    const merged = [...byTurn.values()].sort((a, b) => a.turn - b.turn)
    if (merged.length === 0) return
    recentTurnSummaries.set(sessionId, merged.length > RECENT_SUMMARY_CACHE_LIMIT
      ? merged.slice(-RECENT_SUMMARY_CACHE_LIMIT)
      : merged)
  }

  /** 记录一轮完成的轻量摘要：按 turn 去重并升序保留，不再裁掉更高轮次摘要。 */
  function recordTurnSummary(sessionId, summary) {
    if (!summary || !Number.isInteger(summary.turn) || summary.turn < 0) return
    mergeTurnSummaries(sessionId, [summary], { preferExisting: false })
  }

  /**
   * 取某会话当前轮次之前的最近若干条轻量前情摘要（默认 `RECENT_CONTEXT_TURNS` 条）。
   * 供全局轻量前情与中断轮次承接共用；内存不足且未冷读过时从会话日志补齐一次。
   * 冷读返回前若会话已 dispose（`isAborted()` 为真），直接放弃且不回写缓存，防止内存泄漏。
   * @param {string} sessionId - 会话 id。
   * @param {number} currentTurn - 当前轮次号。
   * @param {() => boolean} [isAborted] - 返回会话是否已在途关闭的探测函数。
   * @param {number} [limit] - 最多返回的前序轮数。
   * @returns {Promise<Array<ReturnType<typeof summarizeTurnMaterial>>>}
   */
  async function recentSessionContext(sessionId, currentTurn, isAborted, limit = RECENT_CONTEXT_TURNS) {
    if (!Number.isInteger(currentTurn) || currentTurn <= 0) return []
    const take = Number.isInteger(limit) && limit > 0 ? limit : RECENT_CONTEXT_TURNS
    const expected = Math.min(Math.max(0, currentTurn - 1), take)
    const existing = (recentTurnSummaries.get(sessionId) ?? []).filter((item) => item.turn < currentTurn)
    if (expected > 0 && !recentContextHydrated.has(sessionId) && existing.length < expected) {
      const sessionQuery = ctx.get('sessionQuery')
      if (sessionQuery !== undefined && typeof sessionQuery.readSession === 'function') {
        try {
          const snapshot = await sessionQuery.readSession(sessionId)
          if (isAborted?.() === true) return []
          const events = Array.isArray(snapshot?.events) ? snapshot.events : []
          const recovered = extractRecentTurnSummaries(events, currentTurn, Math.max(RECENT_CONTEXT_TURNS, take), { redact: true })
          recentContextHydrated.add(sessionId)
          if (recovered.length > 0) mergeTurnSummaries(sessionId, recovered, { preferExisting: true })
        } catch (error) {
          ctx.logger.debug(`${PLUGIN_TAG}: hydrate recent context failed: %s`, describeError(error).message)
        }
      } else {
        recentContextHydrated.add(sessionId)
      }
    }
    return (recentTurnSummaries.get(sessionId) ?? [])
      .filter((item) => item.turn < currentTurn)
      .slice(-take)
  }

  /**
   * 历史去重的条数：再多素材明显变长、模型容易分心，再少防不住近几轮的重复。
   */
  const RECENT_QUIPS_LIMIT = 5

  /**
   * 本会话最近由模型生成的尾注（时间倒序，最多 {@link RECENT_QUIPS_LIMIT} 条，每条压成一行）。
   * 只认 `source === 'model'`：兜底句来自固定的内置池，进了历史等于把池子里大半句子
   * 「禁」掉；跳过与空文本用户没看到过，不算「用过」。按当前风格过滤，避免切换风格后
   * 旧风格的句子污染新风格的语感；只在会话内取，不跨会话。
   * 内存里没有该会话（插件重载 / 重启后的第一轮）时从日志冷读补，保证重载后的
   * 第一轮也能带上历史；恢复失败或没有日志就当没有历史（首轮自然没有这一段）。
   * 这里只读不写回缓存：缓存条目的恢复与淘汰仍归 `/quips` 端点管。
   * @param {string} sessionId - 会话 id。
   * @param {string} [styleId] - 当前生效的风格 id；传入时跳过明确属于其他风格的条目。
   * @returns {Promise<string[]>} 倒序的历史文本列表（可能为空）。
   */
  async function recentSessionQuips(sessionId, styleId) {
    let list = quips.get(sessionId)
    if (list === undefined) {
      const { quips: sessionQuips, header, branch } = await restoreFromLog(sessionId)
      list = filterRewoundQuips(sessionId, mergeQuips(await restoreLocalQuips(sessionId, header, branch), sessionQuips))
    }
    const filterByStyle = typeof styleId === 'string' && styleId !== ''
    const texts = []
    for (let i = list.length - 1; i >= 0 && texts.length < RECENT_QUIPS_LIMIT; i--) {
      const entry = list[i]
      if (entry?.source !== 'model' || typeof entry.text !== 'string' || entry.text === '') continue
      if (filterByStyle) {
        const entryStyle = entry.plugin?.style ?? entry.style
        if (typeof entryStyle === 'string' && entryStyle !== '' && entryStyle !== styleId) continue
      }
      // 哨兵句不是真正展示过的俏皮话，防御性排除
      if (isSkipSentinel(entry.text)) continue
      texts.push(entry.text.replace(/\s+/g, ' ').trim())
    }
    return texts
  }

  /** 向一个会话的全部 SSE 订阅者推送一条事件。 */
  function broadcast(sessionId, entry) {
    const set = watchers.get(sessionId)
    if (set === undefined || set.size === 0) return
    const frame = `data: ${JSON.stringify(entry)}\n\n`
    for (const res of set) {
      try {
        res.write(frame)
      } catch {
        set.delete(res)
      }
    }
  }

  /** 某会话此刻正在生成的 turn 列表（升序）。 */
  function generatingTurnsOf(sessionId) {
    return [...(abortsInFlight.get(sessionId)?.keys() ?? [])].sort((a, b) => a - b)
  }

  /** 裁掉旧分支，取消受影响的补折与在途/排队任务，并通知已订阅的客户端。 */
  function rewindSessionQuips(sessionId, turn, event) {
    const branch = liveBranches.get(sessionId) ?? { maxTurn: turn, rewinds: [] }
    recordRewind(branch, turn, event)
    branch.maxTurn = turn
    liveBranches.set(sessionId, branch)
    const list = quips.get(sessionId)
    if (list !== undefined) quips.set(sessionId, list.filter((entry) => entry.turn < turn))
    const rebuilds = pendingRebuilds.get(sessionId)
    if (rebuilds !== undefined) {
      for (const item of rebuilds) {
        if (item.turn >= turn) item.cancelled = true
      }
    }
    const controllers = abortsInFlight.get(sessionId)
    if (controllers !== undefined) {
      const toCancel = [...controllers.entries()]
        .filter(([pendingTurn]) => pendingTurn >= turn)
        .sort(([a], [b]) => a - b)
      for (const [pendingTurn, task] of toCancel) {
        controllers.delete(pendingTurn)
        task.cancel('turn-rewound')
      }
      if (controllers.size === 0) abortsInFlight.delete(sessionId)
    }
    broadcast(sessionId, { state: 'rewind', turn })
  }

  /** 兜底池抽取。 */
  function fallbackQuip(styleId, lang, customFallbacks) {
    const pool = fallbackPoolOf(styleId, lang, customFallbacks)
    return pool[Math.floor(Math.random() * pool.length)]
  }

  /** @type {Map<string, Promise<{ efforts: Array<{ id: string, name: string }>, defaultEffort: string | undefined } | null>>} 模型元数据缓存（插件重载即清空）。 */
  const modelMetaCache = new Map()

  /**
   * 取一个精确模型的元数据（`resolveModelInfo` 的结果里本插件用得上的部分）。
   *
   * **必须用 `resolveModelInfo`，不能用 `resolveModel`**：后者在 LlmRuntime 上是基类
   * 占位实现，永远返回不带 `reasoning` 的 `{provider, id, name}`；只有
   * `resolveModelInfo` 会经 `registration(provider).adapter.resolveModel` 走到真正的
   * adapter，拿到声明过的思考等级。DSH 自己的模型选择器用的也是前者。
   * 没有 model id（provider 默认模型）、宿主无此方法或查询失败时返回 null。
   * @returns {Promise<{ efforts: Array<{ id: string, name: string }>, defaultEffort: string | undefined, contextWindow?: number, defaultMaxTokens?: number } | null>}
   */
  function modelMetaOf(provider, model, signal) {
    if (signal?.aborted) return Promise.resolve(null)
    const key = `${provider}/${model}`
    let pending = modelMetaCache.get(key)
    if (pending === undefined) {
      pending = (async () => {
        const resolve = typeof ctx.llm.resolveModelInfo === 'function'
          ? ctx.llm.resolveModelInfo.bind(ctx.llm)
          : null
        if (resolve === null) return null
        try {
          const info = await resolve(provider, model)
          if (info === null || typeof info !== 'object' || Array.isArray(info)) return null
          const reasoning = Array.isArray(info?.reasoning?.efforts) ? info.reasoning : null
          const contextWindow = info?.context?.contextWindow
          return {
            efforts: reasoning === null
              ? []
              : reasoning.efforts
                .filter((effort) => effort !== null && typeof effort === 'object' && typeof effort.id === 'string')
                .map((effort) => ({ id: effort.id, name: typeof effort.name === 'string' ? effort.name : effort.id })),
            defaultEffort: typeof reasoning?.defaultEffort === 'string' ? reasoning.defaultEffort : undefined,
            // provider 公布的模型窗口、不传上限时适配器代用的输出上限；未公布时省略这两个键
            ...(Number.isFinite(contextWindow) ? { contextWindow } : {}),
            ...(Number.isFinite(info?.defaultMaxTokens) ? { defaultMaxTokens: info.defaultMaxTokens } : {}),
          }
        } catch {
          return null
        }
      })()
      modelMetaCache.set(key, pending)
      void pending.then((meta) => {
        if (meta === null && modelMetaCache.get(key) === pending) modelMetaCache.delete(key)
      })
    }
    if (!signal) return pending
    return raceWithSignal(pending, signal).catch(() => {
      if (modelMetaCache.get(key) === pending) modelMetaCache.delete(key)
      return null
    })
  }

  /**
   * 决定本次调用传给 llm.stream 的 reasoningEffort。
   * `auto` = 该模型声明等级里最低的一个（efforts 按 adapter 从低到高排列；俏皮话不需要深思考）；
   * 其余按配置原样透传，由 adapter 校验。模型无等级信息时不传，走 provider 默认。
   * @returns {string | undefined}
   */
  function resolveReasoningEffort(meta, configured) {
    const efforts = meta?.efforts ?? []
    if (efforts.length === 0) return undefined
    if (typeof configured !== 'string' || configured === '' || configured === 'auto') return efforts[0].id
    return configured
  }

  /**
 * 跟随 DSH 辅助模型时的路由解析（每次生成都实时读 DSH 配置，不缓存）。
 * - 宿主有 `auxiliaryModel` 服务（DSH 0.4+）：DSH 配置了固定 `{ provider, model }` 就直接用；
 *   `automatic` 或未配置时，按 providerIds 拉一次各 provider 的模型目录交给宿主 `previewAutomatic(catalog)` 判定
 *   （候选顺序与部署配置只有宿主知道）：返回合法路由即采用；返回 `'primary'`（候选全部未命中）回落当前会话模型，
 *   再无则回落固定模型；返回 null（候选 provider 目录拉取失败，无法判定）或判定抛错时 warn 并同样安全回落。
 *   单个 provider 目录拉取失败只 warn、不拖垮其他 provider。宿主没有 `previewAutomatic` 时（防御性降级）
 *   按内置 AUXILIARY_CANDIDATES 顺序用 `isModelInCatalog` 查询，单个候选抛错只 warn 并继续下一个。
 * - 宿主无服务（DSH 0.2 / 0.3 运行新配置）：安全回落会话模型，无会话模型再回落固定模型，不做目录查询，
 *   `routeSource` 仍记 auxiliary（排查时能看出处于跟随辅助模式；实际路由看 provider/model）。
 * 每次异步查询后都检查 `isCancelled()` 与 `signal?.aborted`：已取消 / 超时 / 已 dispose 的任务不再继续解析。
 * @param {() => boolean} isCancelled - 任务是否已被取消（轮次回退、会话关闭）。
 * @param {AbortSignal} [signal] - 本次生成的取消/超时信号。
 * @returns {Promise<{ route: { provider: string, model: string } | null, configuredModel: 'automatic' | { provider: string, model: string } | null,
 *   configuredEffort: string | null, fallbackSelection: { provider: string, model: string, reasoningEffort?: string } | undefined,
 *   configError: string | null }>}
 *   `fallbackSelection` 仅在 automatic 全未命中、回落到会话模型时带值（供沿用会话的思考等级）。
 */
  async function resolveAuxiliaryRoute(conf, taskSelection, isCancelled, signal) {
    const stopped = () => isCancelled() || Boolean(signal?.aborted)
    const result = {
      route: null,
      configuredModel: 'automatic',
      configuredEffort: null,
      fallbackSelection: undefined,
      configError: null,
    }
    const fallbackToSession = () => {
      if (taskSelection !== undefined) {
        result.route = { provider: taskSelection.provider, model: taskSelection.model }
        result.fallbackSelection = taskSelection
      } else {
        result.route = resolveRoute(ctx, conf.provider, conf.model)
      }
    }
    const service = ctx.get('auxiliaryModel')
    if (service === undefined || service === null) {
      // 旧版宿主没有辅助模型服务：不读取 auxiliary-model 设置（与同步的取消路径口径一致），
      // 按会话模型 / 固定模型安全回落，configuredEffort 为 null
      fallbackToSession()
      return result
    }
    const auxiliary = readAuxiliaryConfig(ctx)
    if (!auxiliary.ok) {
      // 读取辅助模型配置失败：停止模型调用，绝不静默落回 automatic（避免跨提供方发送素材）
      ctx.logger.warn(`${PLUGIN_TAG}: failed to read auxiliary-model setting (%s); skipping model call`, auxiliary.error)
      result.configuredModel = null
      result.configuredEffort = null
      result.configError = auxiliary.error
      return result
    }
    result.configuredModel = auxiliary.model
    result.configuredEffort = auxiliary.reasoningEffort
    if (typeof auxiliary.model === 'object') {
      result.route = { provider: auxiliary.model.provider, model: auxiliary.model.model }
      return result
    }
    if (typeof service.previewAutomatic === 'function') {
      // 与 DSH 辅助模型一致：目录交给宿主判定（candidates 不在 settings 里，只有宿主知道部署顺序）
      const catalog = await buildProviderCatalog(ctx, isCancelled, PLUGIN_TAG, signal)
      if (catalog === null) return result
      let verdict = null
      try {
        verdict = service.previewAutomatic(catalog)
      } catch (error) {
        ctx.logger.warn(`${PLUGIN_TAG}: auxiliary previewAutomatic failed (%s): %s; falling back`,
          describeError(error).name, describeError(error).message)
      }
      if (stopped()) return result
      if (isRoute(verdict)) {
        result.route = { provider: verdict.provider, model: verdict.model }
        return result
      }
      if (verdict !== 'primary') {
        ctx.logger.warn(`${PLUGIN_TAG}: auxiliary automatic could not be resolved (a candidate provider's catalog failed to load); falling back`)
      }
      fallbackToSession()
      return result
    }
    // 宿主没有 previewAutomatic（防御性降级）：按内置默认候选顺序查目录，单个候选抛错只 warn 并继续下一个
    for (const { provider, model } of AUXILIARY_CANDIDATES) {
      if (stopped()) return result
      try {
        if (await isModelListed(ctx, provider, model, signal)) {
          result.route = { provider, model }
          return result
        }
      } catch (error) {
        if (stopped()) return result
        ctx.logger.warn(`${PLUGIN_TAG}: auxiliary candidate %s/%s catalog lookup failed (%s): %s; trying the next candidate`,
          provider, model, describeError(error).name, describeError(error).message)
      }
    }
    if (stopped()) return result
    fallbackToSession()
    return result
  }

  /**
   * 一次生成的路由与思考等级解析（按 `modelSource` 分支）。
 * - session：沿用入队时刻快照的会话选择（含思考等级），会话还没记录过选择时回落固定模型；
 * - fixed：固定 provider/model，`auto` 等级取该模型最低档；
 * - auxiliary：见 {@link resolveAuxiliaryRoute}。思考等级：DSH 显式指定 → 目标模型支持才传，不支持则 warn 并走默认
 *   （模型元数据查不到或没有等级列表时同样不传，不强行塞一个可能被 adapter 拒绝的值）；DSH 为「默认」→ 不传，
 *   走模型 / 适配器默认；automatic 全未命中回落到会话模型且 DSH 未指定等级时沿用会话等级。
 * @returns {Promise<{ route: { provider: string, model: string | undefined } | null, routeSource: 'session' | 'config' | 'auxiliary',
 *   sessionSelection: object | undefined, configuredReasoningEffort: string | null, reasoningEffort: string | undefined, modelMeta: object | null,
 *   routeError: string | null }>}
 */
  async function resolveGenerationRoute(conf, taskSelection, isCancelled, signal) {
    const stopped = () => isCancelled() || Boolean(signal?.aborted)
    const metaOf = async (route) => {
      if (route === null || typeof route.model !== 'string' || route.model === '' || stopped()) return null
      return await modelMetaOf(route.provider, route.model, signal)
    }
    if (conf.modelSource === 'session') {
      const route = taskSelection !== undefined
        ? { provider: taskSelection.provider, model: taskSelection.model }
        : resolveRoute(ctx, conf.provider, conf.model)
      const modelMeta = await metaOf(route)
      return {
        route,
        // 会话还没记录过选择、回落到固定配置时仍记 config，保持既有日志契约
        routeSource: taskSelection !== undefined ? 'session' : 'config',
        sessionSelection: taskSelection,
        configuredReasoningEffort: taskSelection !== undefined ? (taskSelection.reasoningEffort ?? null) : conf.reasoningEffort,
        reasoningEffort: taskSelection?.reasoningEffort ?? resolveReasoningEffort(modelMeta, conf.reasoningEffort),
        modelMeta,
        routeError: null,
      }
    }
    if (conf.modelSource === 'auxiliary') {
      const auxiliary = await resolveAuxiliaryRoute(conf, taskSelection, isCancelled, signal)
      if (stopped() || auxiliary.configError !== null) {
        // 目录查询期间被取消/超时，或读取辅助模型配置失败：不再查模型元数据，也不对「等级是否支持」做判定
        return {
          route: auxiliary.route,
          routeSource: 'auxiliary',
          sessionSelection: undefined,
          configuredReasoningEffort: auxiliary.configuredEffort,
          reasoningEffort: undefined,
          modelMeta: null,
          routeError: auxiliary.configError,
        }
      }
      const modelMeta = await metaOf(auxiliary.route)
      let reasoningEffort
      if (!stopped() && auxiliary.configuredEffort !== null) {
        const supported = (modelMeta?.efforts ?? []).some((effort) => effort.id === auxiliary.configuredEffort)
        if (supported) {
          reasoningEffort = auxiliary.configuredEffort
        } else {
          ctx.logger.warn(`${PLUGIN_TAG}: auxiliary reasoning effort "%s" is not offered by %s/%s; using the model default instead`,
            auxiliary.configuredEffort, auxiliary.route?.provider ?? '(none)', auxiliary.route?.model ?? '(none)')
        }
      } else if (auxiliary.fallbackSelection !== undefined) {
        reasoningEffort = auxiliary.fallbackSelection.reasoningEffort
      }
      return {
        route: auxiliary.route,
        routeSource: 'auxiliary',
        sessionSelection: undefined,
        configuredReasoningEffort: auxiliary.configuredEffort,
        reasoningEffort,
        modelMeta,
        routeError: null,
      }
    }
    const route = resolveRoute(ctx, conf.provider, conf.model)
    const modelMeta = await metaOf(route)
    return {
      route,
      routeSource: 'config',
      sessionSelection: undefined,
      configuredReasoningEffort: conf.reasoningEffort,
      reasoningEffort: resolveReasoningEffort(modelMeta, conf.reasoningEffort),
      modelMeta,
      routeError: null,
    }
  }

  /**
   * /status 的 `auxiliary` 字段：宿主是否有 `auxiliaryModel` 服务（`available`），以及当前 DSH 辅助模型配置
   * （`mode` / `configuredModel` / `configuredEffort`）与 automatic 的解析预览（`resolved`）。
   * 复用本次 /status 已拉取的 providers 目录（provider 拉取失败记 null），不额外联系 provider。
   * 预览优先调用宿主 `previewAutomatic(catalog)`；宿主没有该方法时按内置 AUXILIARY_CANDIDATES 本地匹配。
   * 设置页当前只用 `available` 决定是否提供「跟随辅助」；`mode` / `configuredModel` / `configuredEffort` / `resolved`
   * 保留给接口消费者与测试，页面不展示。
   * @param {ReadonlyMap<string, readonly { id: string }[] | null>} catalog - provider id → 模型列表（拉取失败为 null）。
   */
  function auxiliaryStatus(catalog) {
    const service = ctx.get('auxiliaryModel')
    if (service === undefined || service === null) return { available: false }
    const auxiliary = readAuxiliaryConfig(ctx)
    if (!auxiliary.ok) {
      return {
        available: true,
        mode: null,
        configuredModel: null,
        configuredEffort: null,
        resolved: null,
      }
    }
    const configuredModel = auxiliary.model
    let resolved
    if (typeof configuredModel === 'object') {
      resolved = { provider: configuredModel.provider, model: configuredModel.model }
    } else if (typeof service.previewAutomatic === 'function') {
      try {
        resolved = service.previewAutomatic(catalog)
      } catch {
        resolved = null
      }
    } else {
      resolved = previewAutomaticLocally(AUXILIARY_CANDIDATES, catalog)
    }
    return {
      available: true,
      mode: typeof configuredModel === 'object' ? 'fixed' : 'automatic',
      configuredModel,
      configuredEffort: auxiliary.reasoningEffort,
      /** `{ provider, model }`（已解析出的辅助模型）/ 'primary'（自动模式全部未命中，回退会话模型）/ null（有 provider 目录拉取失败，暂无法判定）。 */
      resolved: resolved ?? null,
    }
  }

  function resolveEffectiveStyle(conf, { warn = false } = {}) {
    // custom 风格若未填写有效提示词（例如直接改配置文件留空），显式回退到默认风格并如实记录风格，
    // 避免提示词走了默认风格而日志/去重仍写着 custom。
    const emptyCustomPrompt = conf.style === CUSTOM_STYLE_ID
      && (typeof conf.customPrompt !== 'string' || conf.customPrompt.trim() === '')
    if (emptyCustomPrompt && warn) {
      ctx.logger.warn(`${PLUGIN_TAG}: style is "custom" but customPrompt is empty; falling back to "${DEFAULT_STYLE_ID}"`)
    }
    return emptyCustomPrompt ? DEFAULT_STYLE_ID : conf.style
  }

  /**
   * 构造一条完整的生成过程记录基础对象（运行路径与排队取消路径共用）。
   * 不设字数限制，所有诊断键与配置快照由单一入口生成。
   */
  function createBaseTrace({
    sessionId,
    material,
    ts,
    conf,
    effectiveStyle,
    effectiveLang,
    route,
    reasoningEffort,
    configuredReasoningEffort,
    modelMeta,
    sessionSelection,
    routeSource,
    routeMs,
    timeoutMs,
    materialText,
    systemPrompt,
  }) {
    return {
      ts,
      session: sessionId,
      turn: material.turn,
      // 会话日志定位坐标。step / messageId 在写 record 前确定；recordSeq 由 appendPluginRecord
      // 的返回值回填（写入失败则为 null）。有 recordSeq 就能在会话文件里按 seq 直接命中那一行；
      // 没有（写入失败）时仍可按 turn 找——每轮只写一条 record。
      step: null,
      messageId: null,
      recordSeq: null,
      afterSeq: material.lastAssistantSeq,
      afterMessageId: material.lastAssistantMessageId,
      turnEndSeq: material.turnEndSeq,
      style: effectiveStyle,
      outputLanguage: conf.outputLanguage,
      effectiveLanguage: effectiveLang,
      // 对齐 DSH request/header.header.config（LlmCallConfig）
      provider: route?.provider ?? null,
      model: route?.model ?? null,
      reasoningEffort: reasoningEffort ?? null,
      configuredReasoningEffort,
      /** 该模型公布的思考等级（从低到高）与 provider 默认等级；查不到为 null。 */
      effortsOffered: modelMeta?.efforts.map((effort) => effort.id) ?? null,
      providerDefaultEffort: modelMeta?.defaultEffort ?? null,
      // provider 公布的模型窗口、不传上限时适配器代用的输出上限；未公布则省略这两个键
      ...(modelMeta?.contextWindow === undefined ? {} : { modelContextWindow: modelMeta.contextWindow }),
      ...(modelMeta?.defaultMaxTokens === undefined ? {} : { modelDefaultMaxTokens: modelMeta.defaultMaxTokens }),
      temperature: conf.temperature,
      // 辅助调用分类
      purpose: CALL_PURPOSE,
      /**
       * 路由来源（配置的来源模式）：session（跟随会话选择）/ config（固定模型）/ auxiliary（跟随 DSH 辅助模型，
       * 含 automatic 未命中回落与旧宿主无服务时的回退——排查时据此看出处于跟随辅助模式，实际路由看 provider/model）。
       */
      routeSource: routeSource ?? (sessionSelection !== undefined ? 'session' : 'config'),
      // 发给模型的用户消息全文（不截断）
      material: materialText,
      systemPrompt,
      /**
       * 用户最终看到的那句话，与写进会话日志的 message.content[0].text 完全相同：
       * 模型生成 → 模型原文（仅去首尾空白，不剥引号、不截首行）；兜底 → 兜底池抽出的那句。
       * 谁产生的看 source；模型失败且未开兜底时为空串，原因看 error。
       */
      text: '',
      /** 俏皮话输出原文（trim 之前）：失败时它就是「收到但未展示」的那段文本。 */
      rawText: '',
      /** 俏皮话模型写这句话时自己的思考全文；provider 不转发思考增量则为空串。 */
      reasoningText: '',
      /** 所属记录文件名（recordGeneration 写入前填上；面板据此告诉用户去哪删）。 */
      file: null,
      /** 模型调用的结局：ok / timeout / aborted / error / skip / no-provider。 */
      outcome: 'error',
      /** 最终文本的来源：model / fallback / no-provider / skip。 */
      source: 'error',
      /** 这次调用的用量，provider 报什么记什么（含 reasoningTokens 等可选字段）；没调通为 null。 */
      usage: null,
      /**
       * 结束原因（finish chunk 的 `reason.kind`：stop / tool-calls / max-tokens / aborted / error）。
       * 流没有 finish 就结束、或被插件自己的超时信号先打断时为 null——与 `outcome` 分开记，
       * 「撞上限后被展示的半句」和「正常停」在记录里可区分。
       */
      finishKind: null,
      /** 失败事实原样（`{code, message, status?, …}`）：aborted / error 的 finish 必带；其余为 null。 */
      failure: null,
      /** finish 上的 provider 回放元数据（响应 id、原生结束原因等），原样；没有则 null。 */
      replayState: null,
      /**
       * 耗时明细（毫秒）。除 rebuildMs / persistMs 是各自操作自身的耗时外，都相对发起时刻 startedAt：
       * routeMs 路由解析完成、firstChunkMs 首个 chunk、firstTextMs 首个正文增量、streamMs 流结束。
       * 没有发生的时刻为 null。
       */
      timing: {
        routeMs,
        /** 补折素材时读会话日志的耗时；非补折路径的素材没有这个属性，记 null。 */
        rebuildMs: Number.isFinite(material.rebuildMs) ? material.rebuildMs : null,
        firstChunkMs: null,
        firstTextMs: null,
        streamMs: null,
        persistMs: null,
      },
      /** 收到的 chunk 总数。 */
      chunks: 0,
      /** 是否插件自己的超时信号打断了流；timeoutMs 是本次生效的阈值。 */
      timedOut: false,
      timeoutMs,
      /** 本轮 turn/end 的 reason.kind（completed / aborted / interrupted / error …）。 */
      turnReason: material.endedReason === '' ? null : material.endedReason,
      // 影响生成、素材与兜底的配置快照
      maxChars: conf.maxChars,
      includeReasoning: conf.includeReasoning,
      includeRecentContext: conf.includeRecentContext,
      fallbackEnabled: conf.fallback,
      writeSessionLog: conf.writeSessionLog,
      redacted: conf.redact,
      pluginVersion: VERSION,
      hostVersion: HOST_VERSION,
      durationMs: 0,
      error: null,
    }
  }

  /**
   * 唯一的在途占位清理入口：按双引用核对后再摘除，并在未推出 quip 帧时补发 done。
   * 回退或关闭可能已摘除旧任务并启动新一代，旧任务不能清理新占位或补发 done。
   */
  function releaseInFlight(sessionId, sessionControllers, task) {
    if (abortsInFlight.get(sessionId) === sessionControllers && sessionControllers.get(task.turn) === task) {
      sessionControllers.delete(task.turn)
      if (sessionControllers.size === 0) abortsInFlight.delete(sessionId)
      if (!task.quipPushed) broadcast(sessionId, { state: 'done', turn: task.turn })
    }
  }

  /**
   * 同步记录排队中任务被取消的轻量生成记录（不触发任何异步 IO，不走兜底，不写会话日志）。
   */
  function recordQueuedCancellation(task, code) {
    const sessionId = task.session.id
    const conf = currentConfig(config)
    const effectiveStyle = resolveEffectiveStyle(conf)
    const effectiveLang = outputLanguageOf(conf.outputLanguage, sessionUiLanguages.get(sessionId))
    // 同步路径不做异步目录查询（不等待 provider），只记「此刻会用的路由」：
    // - session：入队时快照的会话模型，无则固定模型；
    // - fixed：固定模型；
    // - auxiliary：只认 DSH 配置里的固定 { provider, model }；automatic 或旧宿主无服务时回落会话模型，
    //   再回落固定模型。routeSource 一律记 auxiliary——排查时能看出取消发生在跟随辅助模式下。
    const snapshot = { route: null, routeSource: 'config', sessionSelection: undefined, configuredReasoningEffort: conf.reasoningEffort }
    const selection = task.sessionSelection
    const sessionRoute = selection !== undefined ? { provider: selection.provider, model: selection.model } : null
    const sessionEffort = selection !== undefined ? (selection.reasoningEffort ?? null) : conf.reasoningEffort
    const fixedRoute = () => resolveRoute(ctx, conf.provider, conf.model)
    if (conf.modelSource === 'session') {
      // 会话还没记录过选择、回落到固定配置时仍记 config（与 resolveGenerationRoute 的契约一致）
      snapshot.routeSource = selection !== undefined ? 'session' : 'config'
      snapshot.sessionSelection = selection
      snapshot.route = sessionRoute ?? fixedRoute()
      snapshot.configuredReasoningEffort = sessionEffort
    } else if (conf.modelSource === 'auxiliary') {
      snapshot.routeSource = 'auxiliary'
      const service = ctx.get('auxiliaryModel')
      // 旧宿主无服务时不读取 auxiliary-model 设置（与异步路径口径一致）：直接回落，等级记 null
      const auxiliary = service === undefined || service === null ? null : readAuxiliaryConfig(ctx)
      if (auxiliary !== null && !auxiliary.ok) {
        snapshot.route = null
        snapshot.configuredReasoningEffort = null
      } else if (auxiliary !== null && typeof auxiliary.model === 'object') {
        snapshot.route = { provider: auxiliary.model.provider, model: auxiliary.model.model }
        snapshot.configuredReasoningEffort = auxiliary.reasoningEffort
      } else {
        // automatic 或旧宿主无服务：回落会话模型，再回落固定模型。configuredReasoningEffort 与运行时口径一致——
        // 记 DSH 辅助模型配置的等级（未指定或无服务为 null），不记回落模型的等级
        snapshot.route = sessionRoute ?? fixedRoute()
        snapshot.configuredReasoningEffort = auxiliary?.reasoningEffort ?? null
      }
    } else {
      snapshot.route = fixedRoute()
    }
    const trace = createBaseTrace({
      sessionId,
      material: task.material,
      ts: nextTraceTs(),
      conf,
      effectiveStyle,
      effectiveLang,
      route: snapshot.route,
      reasoningEffort: undefined,
      configuredReasoningEffort: snapshot.configuredReasoningEffort,
      modelMeta: null,
      sessionSelection: snapshot.sessionSelection,
      routeSource: snapshot.routeSource,
      routeMs: null,
      timeoutMs: generationTimeoutMs(conf),
      materialText: '',
      systemPrompt: '',
    })
    trace.outcome = 'aborted'
    trace.source = 'error'
    trace.durationMs = 0
    trace.timedOut = false
    trace.failure = {
      code,
      message: code === 'session-disposed'
        ? 'session disposed during generation'
        : 'turn rewound during generation',
    }
    trace.error = withFailure('generation aborted', trace.failure)
    generationStore.record(trace)
  }

  /** 返回当前阻挡指定轮次的最小轮次进行中补折；无阻挡返回 null。 */
  function earliestBlockingRebuild(sessionId, turn) {
    const rebuilds = pendingRebuilds.get(sessionId)
    if (rebuilds === undefined || rebuilds.size === 0) return null
    let earliest = null
    for (const item of rebuilds) {
      if (!item.cancelled && item.turn < turn && (earliest === null || item.turn < earliest.turn)) {
        earliest = item
      }
    }
    return earliest
  }

  /** 唤醒（或启动）会话队列调度循环。 */
  function wakeSessionQueue(sessionId) {
    const queue = sessionQueues.get(sessionId)
    if (queue !== undefined && !queue.disposed) void drainSessionQueue(sessionId, queue)
  }

  /**
   * 按会话严格按 turn 升序串行执行生成任务；不同会话完全独立并行。
   * 仅当队列未失效、表项仍为当前队列且已清空时才删表项，隔离同 sessionId 关闭后重开。
   */
  async function drainSessionQueue(sessionId, queue) {
    if (queue.draining || queue.disposed) return
    queue.draining = true
    try {
      while (!queue.disposed) {
        const next = queue.pending[0]
        if (next === undefined) break
        const blockingRebuild = earliestBlockingRebuild(sessionId, next.turn)
        if (blockingRebuild !== null) {
          await blockingRebuild.promise
          continue
        }
        queue.pending.shift()
        if (next.state !== 'queued' || disposedSessions.has(next.session)) continue
        queue.running = next
        try {
          await runGenerationTask(next, sessionId)
        } finally {
          if (queue.running === next) queue.running = null
        }
      }
    } finally {
      queue.draining = false
      if (!queue.disposed && sessionQueues.get(sessionId) === queue
        && queue.pending.length === 0 && queue.running === null) {
        sessionQueues.delete(sessionId)
      }
    }
  }

  /**
   * 将本轮生成任务按 turn 升序加入会话串行队列，入队即登记在途并广播 generating，
   * 避免前端在短兜底窗期间发生等待点闪烁；同会话内等待前序轮次彻底收尾后再启动调用。
   *
   * @param {object} session - 宿主 Session 实例（用于写 plugin record）。
   * @param {import('./quip-lib.js').TurnMaterial} material - 本轮素材。
   */
  function enqueueGeneration(session, material) {
    const sessionId = session.id
    const turn = material.turn
    if (disposedSessions.has(session)) return
    const previous = abortsInFlight.get(sessionId)?.get(turn)
    if (previous !== undefined) {
      if (previous.startedAt === material.startedAt && previous.turnEndSeq === material.turnEndSeq) return
      rewindSessionQuips(sessionId, turn, { time: material.startedAt })
    }
    const rawSelection = sessionModels.get(sessionId)
    const sessionSelection = rawSelection ? { ...rawSelection } : undefined
    let queue = sessionQueues.get(sessionId)
    if (queue === undefined) {
      queue = { pending: [], running: null, draining: false, disposed: false }
      sessionQueues.set(sessionId, queue)
    }
    let sessionControllers = abortsInFlight.get(sessionId)
    if (sessionControllers === undefined) {
      sessionControllers = new Map()
      abortsInFlight.set(sessionId, sessionControllers)
    }
    const task = {
      session,
      material,
      turn,
      startedAt: material.startedAt,
      turnEndSeq: material.turnEndSeq,
      sessionSelection,
      sessionControllers,
      state: 'queued',
      quipPushed: false,
      cancellation: null,
      abortRunning: null,
      cancel(code) {
        if (task.state !== 'queued' && task.state !== 'running') return
        const prevState = task.state
        task.state = 'cancelled'
        task.cancellation = code
        if (prevState === 'queued') {
          const idx = queue.pending.indexOf(task)
          if (idx !== -1) queue.pending.splice(idx, 1)
          recordQueuedCancellation(task, code)
        } else {
          task.abortRunning?.()
        }
      },
    }
    sessionControllers.set(turn, task)
    if (queue.pending.length === 0 || queue.pending.at(-1).turn < turn) {
      queue.pending.push(task)
    } else {
      let insertAt = queue.pending.length
      while (insertAt > 0 && queue.pending[insertAt - 1].turn > turn) insertAt -= 1
      queue.pending.splice(insertAt, 0, task)
    }
    broadcast(sessionId, { state: 'generating', turn })
    void drainSessionQueue(sessionId, queue)
  }

  /**
   * 执行单个已出队的俏皮话生成任务（所有异常吞掉并按配置降级）。
   * 排队时间不扣减超时额度、不计入各耗时指标；完整收尾后再释放队列给下一轮。
   */
  async function runGenerationTask(task, sessionId) {
    const { session, material, turn } = task
    task.state = 'running'
    // 真实时钟专用于耗时统计（永不为负）；单调 traceTs 专用于记录唯一键
    const startedAt = Date.now()
    const traceTs = nextTraceTs()
    const conf = currentConfig(config)
    if (!conf.enabled) {
      releaseInFlight(sessionId, task.sessionControllers, task)
      task.state = 'finished'
      return
    }
    const effectiveLang = outputLanguageOf(conf.outputLanguage, sessionUiLanguages.get(sessionId))
    const timeoutMs = generationTimeoutMs(conf)
    const controller = new AbortController()
    let timedOut = false
    const isCancelled = () => task.cancellation !== null || disposedSessions.has(session)
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
    task.abortRunning = () => {
      controller.abort()
      clearTimeout(timer)
    }
    // 跟随会话：使用入队时刻快照的模型选择，避免后续轮次切模型污染排在前面的旧轮次；
    // 会话还没记录过选择时才回落到配置的 provider/model。固定模型与跟随 DSH 辅助模型见 resolveGenerationRoute。
    const {
      route, routeSource, sessionSelection, configuredReasoningEffort, reasoningEffort, modelMeta, routeError,
    } = await resolveGenerationRoute(conf, task.sessionSelection, isCancelled, controller.signal)
    /** 路由与思考等级解析完成的时刻（相对发起时刻）：之后的耗时都算模型的。 */
    const routeMs = Date.now() - startedAt
    const effectiveStyle = resolveEffectiveStyle(conf, { warn: true })
    // 轻量前情：开启全局开关时取本会话最近 3 轮摘要；
    // 关闭时仅在内存已观察到紧邻上一轮（turn - 1）被中断且未出尾注（!includeInterrupted）时，
    // 自动带上该中断轮及之前相邻间隔 <= 10 分钟的最多 2 轮摘要（纯重启且开关关闭时不额外读盘）。
    let recentSummaries = []
    if (conf.includeRecentContext) {
      recentSummaries = await recentSessionContext(sessionId, material.turn, isCancelled)
    } else if (!conf.includeInterrupted && Number.isInteger(material.turn) && material.turn > 0) {
      const prior = (recentTurnSummaries.get(sessionId) ?? []).filter((item) => item.turn < material.turn)
      const latest = prior.at(-1)
      if (latest && latest.turn === material.turn - 1 && isInterruptedReason(latest.endedReason)) {
        const needed = INTERRUPTED_CONTEXT_MAX_EXTRA_TURNS + 1
        const candidates = prior.length < needed && material.turn > 1 && !recentContextHydrated.has(sessionId)
          ? await recentSessionContext(sessionId, material.turn, isCancelled, needed)
          : prior.slice(-needed)
        recentSummaries = selectInterruptedContext(candidates)
      }
    }
    const recentContextText = recentSummaries.length > 0
      ? renderRecentContext(recentSummaries, { lang: effectiveLang, redact: true })
      : ''
    // 历史去重：本会话最近用过的尾注作为素材的附加段，排在固定指令行之前（素材保持
    // 「内容 → 指令」的结构）。冷读（内存 miss）发生在路由耗时记完之后，routeMs 口径不变；
    // 没有历史（首轮 / 无日志）就不追加这一段。
    const recentQuips = await recentSessionQuips(sessionId, effectiveStyle)
    const recentPreamble = effectiveLang === 'en' ? RECENT_QUIPS_PREAMBLE_EN : RECENT_QUIPS_PREAMBLE
    const forceCustomLanguage = effectiveStyle === CUSTOM_STYLE_ID
      && (conf.outputLanguage === 'zh' || conf.outputLanguage === 'en')
    const systemPrompt = buildSystemPrompt(effectiveStyle, conf.customPrompt, {
      maxChars: conf.maxChars,
      lang: effectiveLang,
      forceLanguage: forceCustomLanguage,
    })
    const materialText = renderMaterial(material, {
      includeReasoning: conf.includeReasoning,
      includeDurationAndTools: effectiveStyle !== 'bigfish',
      recentContext: recentContextText,
      lang: effectiveLang,
      appendix: recentQuips.length > 0 ? `${recentPreamble}\n${recentQuips.join('\n')}` : '',
    })
    /** 会话日志写入的 promise：拿到 seq 后回填 trace.recordSeq，再落生成记录。 */
    let persisted = null
    /** 生成过程记录（成功与失败都记；恢复查看器用）。不设字数限制：要大要全。 */
    const trace = createBaseTrace({
      sessionId,
      material,
      ts: traceTs,
      conf,
      effectiveStyle,
      effectiveLang,
      route,
      reasoningEffort,
      configuredReasoningEffort,
      modelMeta,
      sessionSelection,
      routeSource,
      routeMs,
      timeoutMs,
      materialText,
      systemPrompt,
    })
    const recordCancellation = () => {
      const code = task.cancellation ?? 'session-disposed'
      trace.outcome = 'aborted'
      trace.failure = { code, message: code === 'session-disposed'
        ? 'session disposed during generation' : 'turn rewound during generation' }
      trace.error = withFailure('generation aborted', trace.failure)
    }
    try {
      let text = ''
      let source = 'fallback'
      if (isCancelled()) {
        recordCancellation()
      } else if (timedOut) {
        trace.outcome = 'timeout'
        trace.error = `generation exceeded ${timeoutMs} ms`
      } else if (route !== null) {
        try {
          const result = await collectStreamResult(ctx.llm.stream({
            provider: route.provider,
            model: route.model,
            ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
            purpose: CALL_PURPOSE,
            system: systemPrompt,
            messages: [{
              role: 'user',
              content: [{ type: 'text', text: materialText }],
            }],
            // 不传 maxTokens：GenerateOptions 里它可选，省略即走路由默认值。
            // 生成长度由提示词引导，避免硬截断带思考的模型。
            temperature: conf.temperature,
            signal: controller.signal,
            sessionId,
          }), controller.signal, startedAt)
          // 直接以真实出队时刻 startedAt 为单点基准统计流内耗时，避免两次 Date.now() 采样漂移
          trace.usage = snapshotJsonValue(result.usage)
          trace.rawText = result.rawText
          trace.reasoningText = result.reasoningText
          trace.chunks = result.chunks
          trace.timing.firstChunkMs = result.timing.firstChunkMs
          trace.timing.firstTextMs = result.timing.firstTextMs
          trace.timing.streamMs = result.timing.streamMs
          trace.finishKind = result.finishKind
          trace.failure = snapshotJsonValue(result.failure)
          trace.replayState = snapshotJsonValue(result.replayState)
          const modelText = result.rawText.trim()
          if (isCancelled()) {
            recordCancellation()
          } else if (result.abortedBySignal) {
            trace.outcome = 'timeout'
            trace.error = `generation exceeded ${timeoutMs} ms`
          } else if (result.finishKind === 'aborted') {
            // 宿主侧中止（不是插件超时）：已收到的部分输出不展示
            trace.outcome = 'aborted'
            trace.error = withFailure('generation aborted', result.failure)
          } else if (result.finishKind === 'error' || result.thrown !== null) {
            // 失败先于 skip 哨兵与文本：error 时即使已有半句、甚至文本里带哨兵，也记失败、不展示。
            // 曾把这种流当成正常结束，半句俏皮话被展示并永久写进只追加的会话日志。
            trace.outcome = 'error'
            trace.error = result.thrown === null
              ? (describeFailure(result.failure) || 'model stream finished with reason "error"')
              : describeError(result.thrown).message
            // 失败必须在默认日志级别可见：额度耗尽/鉴权失败时用户需要知道为什么只剩兜底句
            ctx.logger.warn(`${PLUGIN_TAG}: generation failed (%s): %s`,
              result.failure?.code ?? describeError(result.thrown).name, trace.error)
          } else if (isSkipSentinel(modelText)) {
            // 模型自己判定素材不足：不触发兜底池；哨兵原文留在 trace.text 里供面板查看。
            // calm 风格保持静默留白、不落会话日志；其余风格直接展示哨兵原文并按配置落盘。
            trace.outcome = 'skip'
            trace.source = 'skip'
            trace.text = modelText
            if (effectiveStyle === 'calm') return
            text = modelText
            source = 'skip'
          } else if (modelText !== '') {
            // 正常停 / tool-calls / max-tokens / 流没有 finish 就结束（宿主自己的组装器也按 stop 对待）：
            text = modelText
            source = 'model'
            trace.outcome = 'ok'
          } else {
            // 流正常结束但没有任何可用文本：额度耗尽、鉴权失败、被上游内容策略
            // 拦截等都会长这样。曾把它记成 ok，导致真实失败在生成记录里完全不可见。
            trace.outcome = 'empty'
            trace.error = `model returned no text (finish=${result.finishKind ?? 'none'}, usage=${result.usage === null ? 'none' : JSON.stringify(result.usage)})`
            ctx.logger.warn(`${PLUGIN_TAG}: %s/%s returned no text (finish=%s)`,
              route.provider, route.model ?? '(default)', result.finishKind ?? 'none')
          }
        } catch (error) {
          // 连流都没建立（`ctx.llm.stream` 同步抛出等）：一个 chunk 都没有，失败事实取自异常
          trace.failure = snapshotJsonValue(failureOfError(error))
          trace.outcome = 'error'
          trace.error = describeError(error).message
          ctx.logger.warn(`${PLUGIN_TAG}: generation failed (%s): %s`, describeError(error).name, trace.error)
        }
      } else if (routeError !== null) {
        trace.outcome = 'error'
        trace.failure = { code: 'auxiliary-config-error', message: routeError }
        trace.error = withFailure('failed to read auxiliary-model setting', trace.failure)
      } else {
        trace.outcome = 'no-provider'
        trace.source = 'no-provider'
        trace.error = 'no registered llm provider'
      }
      if (isCancelled() || trace.failure?.code === 'session-disposed') return
      if (text === '' && conf.fallback) {
        text = fallbackQuip(effectiveStyle, effectiveLang, conf.customFallbacks)
        source = trace.outcome === 'no-provider' ? 'no-provider' : 'fallback'
      }
      if (text !== '') {
        // 只限制异常长的展示文本；rawText 保留完整模型输出。
        const displayLimit = Math.max(400, Math.min(800, Number(conf.maxChars) * 4 || 0))
        if (text.length > displayLimit) {
          const characters = Array.from(text)
          if (characters.length > displayLimit) text = characters.slice(0, displayLimit - 1).join('').trimEnd() + '…'
        }
        trace.source = source
        trace.text = text
        trace.durationMs = Date.now() - startedAt
        // 写进会话日志的 record：**按 DSH 原生 assistant/message 的形状组织**，
        // 这样任何读会话事件的工具（不限于某个具体的统计器）用同一套逻辑就能解析，
        // 不必为插件记录写专用分支。字段与原生语义一一对应：
        //   turn / step      原生同名字段。step = 本轮最后一个 step/end + 1：quip 在 turn/end
        //                   后才生成，挂在最后一步之后；用下一步的号占位，(turn, step) 就不会
        //                   与本轮任何 assistant/message 同槽——按 token-usage 的
        //                   sessionID:turn:step:attempt 合成 ID 也不撞（它的 attempt 自己从
        //                   llm/retry-started 数，quip 的虚拟步没有 retry 事件 → 0）
        //   message          原生消息体：role/content/source/id。source.kind 说的是「谁产生了
        //                   这句话」：模型生成的才是 model（带 provider/model）；兜底句由本插件
        //                   从内置池抽出，kind 用插件自有的 producer kind，不挂模型归属
        //   usage            TokenUsage 四桶，原样透传（兜底时是那次失败调用的真实用量）
        //   request          原生 request/header.header.config 的等价物（路由与采样参数；
        //                   不设 maxTokens，与请求一致）
        //   after            这条俏皮话评论的是哪条实际回复：本轮最后一条 assistant/message
        //                   的日志 seq 与 message.id，以及 turn/end 的 seq（quip 的直接前驱）
        //   plugin           插件自有元数据，不与原生字段重名。source 区分文本来自模型还是
        //                   兜底池；outcome 记录模型调用本身的结局，让「调了但失败→兜底」
        //                   和「没调→兜底」在日志里可区分
        const quipStep = material.step + 1
        const messageId = `quip-${sessionId}-${material.turn}-${quipStep}-${Date.now().toString(36)}`
        trace.step = quipStep
        trace.messageId = messageId
        const record = buildQuipRecord(trace)
        pushQuip(sessionId, record)
        // quip 帧已在 pushQuip 里同步广播给订阅者：从这一刻起这次尝试有了终态帧，
        // session/disposed 不再为它补 done（索引里是同一个 task 对象，直接可见）
        task.quipPushed = true
        if (conf.writeSessionLog) persisted = persistQuip(session, record, trace.timing, isCancelled)
      }
    } finally {
      if (trace.durationMs === 0) trace.durationMs = Date.now() - startedAt
      trace.timedOut = timedOut
      // 等 record 真正落进会话日志、拿到 seq 再记生成过程：面板靠 recordSeq 定位到会话文件的那一行。
      // persistQuip 自己吞错并返回 null，这里的 await 只会等到「成功 seq」或「null」。
      if (persisted !== null) trace.recordSeq = await persisted
      generationStore.record(trace)
      clearTimeout(timer)
      releaseInFlight(sessionId, task.sessionControllers, task)
      if (task.state === 'running') task.state = 'finished'
    }
  }

  /**
   * 从 `request/header` 事件读实际发出的路由（用户切模型后，真正的选择会在下个请求头里落定）。
   * @returns {{ provider: string, model: string, reasoningEffort?: string } | null}
   */
  function selectionOfHeader(header) {
    const config = header?.config
    if (config === null || typeof config !== 'object') return null
    if (typeof config.provider !== 'string' || config.provider === '') return null
    if (typeof config.model !== 'string' || config.model === '') return null
    return {
      provider: config.provider,
      model: config.model,
      ...(typeof config.reasoningEffort === 'string' && config.reasoningEffort !== ''
        ? { reasoningEffort: config.reasoningEffort }
        : {}),
    }
  }

  /**
   * 从一个会话事件解析会话模型选择：`model/selection`（用户主动切换）与
   * `request/header`（实际请求路由，含 adapter 默认值）。解析不出为 null。
   * 实时订阅与日志补折（重载后恢复会话模型）共用这一段，两处口径必须一致。
   * @param {{ type?: unknown, data?: any }} event - 会话事件。
   * @returns {{ provider: string, model: string, reasoningEffort?: string } | null}
   */
  function selectionFromEvent(event) {
    const type = event?.type
    if (type === 'model/selection') {
      const data = event?.data
      if (data !== null && typeof data === 'object'
        && typeof data.provider === 'string' && data.provider !== ''
        && typeof data.model === 'string' && data.model !== '') {
        return {
          provider: data.provider,
          model: data.model,
          ...(typeof data.reasoningEffort === 'string' && data.reasoningEffort !== ''
            ? { reasoningEffort: data.reasoningEffort }
            : {}),
        }
      }
      return null
    }
    if (type === 'request/header') return selectionOfHeader(event?.data?.header)
    return null
  }

  // ---- 事件折叠与触发 ----
  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id
    if (typeof sessionId !== 'string' || disposedSessions.has(session) || isSubagentSession(session)) return
    const type = event?.type

    // 模型跟随：`model/selection` 是用户主动切换，`request/header` 是实际请求路由（含 adapter 默认值）
    if (type === 'model/selection' || type === 'request/header') {
      const selection = selectionFromEvent(event)
      if (selection !== null) sessionModels.set(sessionId, selection)
      return
    }

    if (type !== 'turn/start' && type !== 'turn/end'
      && type !== 'user/message' && type !== 'assistant/message' && type !== 'tool/call'
      && type !== 'step/end') return

    if (type === 'turn/start') {
      const material = freshTurnMaterial()
      material.turn = event.data?.turn ?? -1
      material.startedAt = typeof event.time === 'number' ? event.time : Date.now()
      if (validTurn(material.turn)) {
        const turn = material.turn
        const branch = liveBranches.get(sessionId) ?? { maxTurn: -1, rewinds: [] }
        const list = quips.get(sessionId)
        const controllers = abortsInFlight.get(sessionId)
        const rebuilds = pendingRebuilds.get(sessionId)
        if (turn <= branch.maxTurn || list?.some((entry) => entry.turn >= turn)
          || [...(controllers?.keys() ?? [])].some((pendingTurn) => pendingTurn >= turn)
          || [...(rebuilds ?? [])].some((item) => !item.cancelled && item.turn >= turn)) {
          rewindSessionQuips(sessionId, turn, { time: material.startedAt, seq: event.seq })
        } else {
          branch.maxTurn = turn
          liveBranches.set(sessionId, branch)
        }
        pruneTurnSummariesFrom(sessionId, turn)
      }
      folding.set(sessionId, material)
      return
    }
    if (type === 'turn/end') {
      const material = folding.get(sessionId)
      if (material !== undefined && validTurn(event.data?.turn) && material.turn !== event.data.turn) return
      if (material === undefined) {
        // 内存里没有这一轮的素材：插件在轮次中途重载 / 重启过（folding 被清空）。
        // 从会话日志把这轮的事件补折回来，否则这一轮的俏皮话就丢了。
        const turn = event.data?.turn
        if (!validTurn(turn)) {
          void rebuildMaterialFromLog(session, event).then((rebuilt) => {
            if (rebuilt !== null) finishTurn(session, rebuilt, event)
          })
          return
        }
        let set = pendingRebuilds.get(sessionId)
        if (set === undefined) {
          set = new Set()
          pendingRebuilds.set(sessionId, set)
        }
        const item = { turn, promise: null, cancelled: false }
        set.add(item)
        item.promise = (async () => {
          try {
            const rebuilt = await rebuildMaterialFromLog(session, event)
            if (rebuilt !== null && !item.cancelled) finishTurn(session, rebuilt, event)
          } catch {
            /* rebuildMaterialFromLog 自身已吞错，这里只防御 */
          } finally {
            set.delete(item)
            // 双引用核对：防止旧会话补折晚归时误删同 sessionId 新会话刚创建的 set
            if (set.size === 0 && pendingRebuilds.get(sessionId) === set) {
              pendingRebuilds.delete(sessionId)
            }
            if (!item.cancelled && !disposedSessions.has(session)) wakeSessionQueue(sessionId)
          }
        })()
        return
      }
      folding.delete(sessionId)
      finishTurn(session, material, event)
      return
    }
    const material = folding.get(sessionId)
    // 脱敏开关在折叠时读取，对之后折叠的事件生效
    if (material !== undefined) foldEvent(material, event, { redact: currentConfig(config).redact })
  })

  /**
   * 轮次收尾：折进 turn/end、按配置与结束原因决定是否生成。
   * 决定不生成的各分支（总开关关闭、结束原因不参与、素材为空轮）都广播
   * `{ state: 'done', turn }` 状态帧——见函数内的 done 助手。
   *
   * @param {object} session - 宿主 Session 实例。
   * @param {import('./quip-lib.js').TurnMaterial} material - 本轮素材（实时折叠或从日志补折）。
   * @param {{ type: string, seq?: number, time?: number, data?: any }} event - 本轮的 turn/end 事件。
   */
  function finishTurn(session, material, event) {
    if (disposedSessions.has(session)
      || !followsRewinds(liveBranches.get(session.id), material.turn, event.time, event.seq)) return
    // 结束原因与 turn/end 的 seq（record.after 的直接前驱锚点）都由 foldEvent 记
    foldEvent(material, event, { redact: currentConfig(config).redact })
    // 始终记下轻量摘要（脱敏版），不依赖总开关或前情开关：会话中途开启轻量前情时立即可用
    if (Number.isInteger(material.turn) && material.turn >= 0 && materialWorthQuip(material)) {
      recordTurnSummary(session.id, summarizeTurnMaterial(material, { redact: true }))
    }
    const reason = event.data?.reason?.kind ?? 'completed'
    const conf = currentConfig(config)
    // 决定不生成的每个出口都补一帧 done：前端的「生成中」徽标不能停在半路。
    // 前端可能还没连上 watch、收不到也不要紧——它有自己的短兜底，这里不做持久化。
    const done = () => broadcast(session.id, { state: 'done', turn: material.turn })
    if (!conf.enabled) {
      done()
      return
    }
    const interrupted = isInterruptedReason(reason)
    if (reason !== 'completed' && !(interrupted && conf.includeInterrupted)) {
      done()
      return
    }
    if (!materialWorthQuip(material)) {
      done()
      return
    }
    enqueueGeneration(session, material)
  }

  /**
   * 从会话日志补折一轮素材：找到本轮的 turn/start，把本轮范围内（本轮 turn/start 之后、
   * 下一个 turn/start 之前）的事件重新 foldEvent 一遍。上一轮的 quip record 等 plugin
   * 事件会被 foldEvent 忽略。
   *
   * 范围右边界用「下一个 turn/start」而不是本轮的 turn/end：这个范围天然含本轮的
   * turn/end（若已持久化），且不依赖它先落盘。读会话日志与下一轮开始之间存在竞态，
   * 快照里可能已经有下一轮的事件，折过边界会让下一轮的 turn/start 覆盖
   * material.turn 与 startedAt、下一轮的发言与回复折进本轮素材、下一轮的 turn/end
   * 覆盖结束原因与 turnEndSeq——生成记录与写进会话日志的 record 就指错了轮。
   * turn/end 之后、下一个 turn/start 之前只有 foldEvent 会忽略的事件（plugin
   * record 等），所以停在这里与「折到本轮 turn/end」等价；本轮 turn/end 尚未
   * 持久化时，结束原因与 turnEndSeq 由调用方 finishTurn 用实时的 turn/end 事件补上。
   * @param {object} session - 宿主 Session 实例。
   * @param {{ seq?: number, time?: number, data?: any }} endEvent - 实时收到的轮次结束事件。
   * @returns {Promise<import('./quip-lib.js').TurnMaterial | null>} 补折后的素材；日志不可读或找不到本轮时为 null。
   */
  async function rebuildMaterialFromLog(session, endEvent) {
    const turn = endEvent.data?.turn
    if (!validTurn(turn)) return null
    const sessionQuery = ctx.get('sessionQuery')
    if (sessionQuery === undefined || typeof sessionQuery.readSession !== 'function') return null
    const rebuildStartedAt = Date.now()
    try {
      const snapshot = await sessionQuery.readSession(session.id)
      if (disposedSessions.has(session)
        || !followsRewinds(liveBranches.get(session.id), turn, endEvent.time, endEvent.seq)) return null
      const events = Array.isArray(snapshot?.events) ? snapshot.events : []
      // 顺手恢复会话模型选择（仅当内存里还没有）：插件在轮次中途重载后，第一轮若开启
      // 跟随会话模型，用的是用户之前选的模型，而不是落到默认值。内存里已有说明是实时
      // 事件记的，以实时为准，日志不覆盖。倒序扫，取日志里最后一个能解析出的选择。
      if (!sessionModels.has(session.id)) {
        for (let i = events.length - 1; i >= 0; i--) {
          const selection = selectionFromEvent(events[i])
          if (selection !== null) {
            sessionModels.set(session.id, selection)
            break
          }
        }
      }
      let start = -1
      for (let i = events.length - 1; i >= 0; i--) {
        if (events[i]?.type === 'turn/start' && events[i]?.data?.turn === turn) { start = i; break }
      }
      if (start < 0) return null
      // 轮次中途重载补折已读过会话日志：复用同一份 events 无条件预热前情缓存（零额外 IO），
      // 既服务全局轻量前情开关，也保证关闭开关时中途重载仍能承接紧邻中断轮。
      if (!recentContextHydrated.has(session.id)) {
        const recovered = extractRecentTurnSummaries(events, turn, Math.max(RECENT_CONTEXT_TURNS, INTERRUPTED_CONTEXT_MAX_EXTRA_TURNS + 1), { redact: true })
        recentContextHydrated.add(session.id)
        if (recovered.length > 0) mergeTurnSummaries(session.id, recovered, { preferExisting: true })
      }
      const material = freshTurnMaterial()
      // 实际折进素材的事件数：边界提前跳出后与「start 到末尾」的长度不再相等，日志要记真实的
      let folded = 0
      for (let i = start; i < events.length; i++) {
        const event = events[i]
        // 右边界拦在折叠之前：越界的 turn/start（下一轮已开始）不能折进素材——
        // foldEvent 会用它覆盖 material.turn 与 startedAt，折完再停也拦不住轮次号
        // 已经指到下一轮
        if (i > start && event?.type === 'turn/start') break
        foldEvent(material, event, { redact: currentConfig(config).redact })
        folded += 1
      }
      // 读会话日志的耗时挂在素材上，带进生成记录的 timing.rebuildMs（实时折叠的素材没有这个属性）
      material.rebuildMs = Date.now() - rebuildStartedAt
      ctx.logger.info(`${PLUGIN_TAG}: material for turn ${turn} rebuilt from session log (${folded} events)`)
      return material
    } catch (error) {
      ctx.logger.warn(`${PLUGIN_TAG}: material rebuild for turn ${turn} failed (%s): %s`,
        describeError(error).name, describeError(error).message)
      return null
    }
  }

  // 清理会话状态（Session 离开注册表时）
  ctx.on('session/disposed', (session) => {
    const sessionId = session?.id
    if (typeof sessionId !== 'string') return
    disposedSessions.add(session)
    const queue = sessionQueues.get(sessionId)
    if (queue !== undefined) {
      queue.disposed = true
      queue.pending.length = 0
      sessionQueues.delete(sessionId)
    }
    const rebuilds = pendingRebuilds.get(sessionId)
    if (rebuilds !== undefined) {
      for (const item of rebuilds) item.cancelled = true
      pendingRebuilds.delete(sessionId)
    }
    // 先摘掉索引、按轮次升序取消并落盘，再清各类缓存（取消记录依赖 sessionUiLanguages / sessionModels）。
    const controllers = abortsInFlight.get(sessionId)
    abortsInFlight.delete(sessionId)
    const toCancel = [...(controllers?.entries() ?? [])].sort(([a], [b]) => a - b)
    for (const [turn, task] of toCancel) {
      task.cancel('session-disposed')
      if (!task.quipPushed) broadcast(sessionId, { state: 'done', turn })
    }
    liveBranches.delete(sessionId)
    folding.delete(sessionId)
    recentTurnSummaries.delete(sessionId)
    recentContextHydrated.delete(sessionId)
    quips.delete(sessionId)
    // 「缓存可能不完整」的标记跟着缓存一起清：会话重新冷读后重新判定
    incompleteSessions.delete(sessionId)
    sessionModels.delete(sessionId)
    sessionUiLanguages.delete(sessionId)
    // 冷读判定的子代理标记一并清掉：会话关闭后下次查询重新冷读重新判定
    subagentBySession.delete(sessionId)
    const set = watchers.get(sessionId)
    if (set !== undefined) {
      for (const res of set) {
        try {
          res.end()
        } catch { /* 连接已断 */ }
      }
      watchers.delete(sessionId)
    }
  })

  // ---- HTTP 端点 ----
  const webServer = ctx.get('webServer')
  if (webServer !== undefined) {
    /** 请求的查询参数（URL 畸形时为空）。 */
    const queryOf = (req) => {
      try {
        return new URL(req.url ?? '/', 'http://127.0.0.1').searchParams
      } catch {
        return new URLSearchParams()
      }
    }

    /** 从查询串取一个非空字符串参数；没有则为 null。 */
    const paramOf = (req, name) => {
      const value = queryOf(req).get(name)
      return typeof value === 'string' && value !== '' ? value : null
    }

    /** 从查询串取 session 参数。 */
    const sessionParam = (req) => paramOf(req, 'session')

    /**
     * 兼容 DSH 0.2.x 与 0.3.x 的路由鉴权门卫：
     * - 0.3.x（0.2.3-alpha.1+）：宿主 webServer 先执行 auth: 'required' 准入并传入存活 peer，直接放行；
     * - 0.2.x（0.2.0-rc.1 ~ 0.2.2-rc.5）：无 peer，必须委托 connection.requestRejection 校验；
     *   connection 缺失或校验抛错时 fail-closed 返回 503。
     */
    const rejectUnauthenticated = (req, res, peer) => {
      if (peer !== undefined) return false
      const rejectUnavailable = () => {
        res.writeHead(503, { 'Cache-Control': 'no-store' })
        res.end('authentication unavailable')
        return true
      }
      const conn = ctx.get('connection')
      if (conn === undefined) return rejectUnavailable()
      if (typeof conn.requestRejection !== 'function') return false
      let rejection
      try {
        rejection = conn.requestRejection(req)
      } catch {
        return rejectUnavailable()
      }
      if (rejection === undefined) return false
      res.writeHead(rejection, { 'Cache-Control': 'no-store' })
      res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
      return true
    }

    // 路由注册必须挂 ctx.effect：entry 重载（dispose 旧 ctx）时先撤销旧路由，
    // 新实例重新注册；否则 webServer 报 duplicate exact route 且新实例激活失败。
    const routeDisposers = []
    const addRoute = (route) => {
      const { handler, ...rest } = route
      routeDisposers.push(webServer.register({
        ...rest,
        auth: 'required',
        handler: (req, res, peer) => {
          if (rejectUnauthenticated(req, res, peer)) return
          return handler(req, res, peer)
        },
      }))
    }

    addRoute({
      kind: 'exact',
      path: `${API_PREFIX}/banner`,
      handler: (req, res) => {
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' })
        let banner
        try {
          banner = readFileSync(new URL('../assets/quip.webp', import.meta.url))
        } catch {
          return sendJson(res, 404, { error: 'banner not found' })
        }
        res.writeHead(200, { 'Content-Type': 'image/webp', 'Cache-Control': 'private, max-age=3600' })
        res.end(banner)
      },
    })

    addRoute({
      kind: 'exact',
      path: `${API_PREFIX}/health`,
      handler: (_req, res) => {
        const writeEnabled = currentConfig(config).writeSessionLog
        sendJson(res, 200, {
          ok: true,
          name: PLUGIN_TAG,
          version: VERSION,
          persistence: {
            ...persistence,
            enabled: writeEnabled,
            ok: !writeEnabled || (persistence.writerLabel !== 'none' && persistence.writerLabel !== 'pending'
              && persistence.instanceMatch !== 'mismatch' && persistence.lastError === null),
          },
        })
      },
    })

    // GET /quips 响应契约（与 client 侧约定）：{ quips: [...] } 不变，外加 watch 概览——
    //   { enabled, subagent, includeInterrupted, generating }
    // enabled / includeInterrupted 是当前配置；subagent 是该会话是否子代理会话，判定
    // 优先级为：活会话 header → 冷读判定表（读到快照 header 时写入，此后保持判定稳定，
    // 不会在活会话离开后翻转成 false）→ false。绝不为判断子代理额外读一次日志。
    // generating 是此刻正在生成的 turn 列表（升序）。
    //
    // 列表的语义：上限（historyPerSession）管的是「展示多少条」，内存列表只是缓存，
    // 缓存不存在或可能缺历史且条数不足时，从会话日志与独立生成记录补齐。
    // 补读期间可有新的尾注推入缓存，合并时优先使用这些实时条目。
    addRoute({
      kind: 'exact',
      path: `${API_PREFIX}/quips`,
      handler: async (req, res) => {
        const sessionId = sessionParam(req)
        if (sessionId === null) {
          sendJson(res, 400, { error: 'missing session parameter' })
          return
        }
        const uiLanguage = paramOf(req, 'uiLanguage')
        const reportsLanguage = uiLanguage === 'zh' || uiLanguage === 'en'
        const opened = ctx.get('sessions')?.get(sessionId)
        if (reportsLanguage && (opened !== undefined || subagentBySession.has(sessionId))) {
          sessionUiLanguages.set(sessionId, uiLanguage)
          lastClientUiLanguage = uiLanguage
        }
        const conf = currentConfig(config)
        const limit = historyLimit()
        let list = quips.get(sessionId)
        if (list === undefined || (list.length < limit && incompleteSessions.has(sessionId))) {
          const { quips: sessionQuips, header, branch } = await restoreFromLog(sessionId)
          if (header !== undefined && (opened === undefined || !disposedSessions.has(opened))) {
            subagentBySession.set(sessionId, isSubagentHeader(header))
            // 冷会话有可验证的 header 即可保存语言，优先保留期间已收到的活会话上报。
            if (reportsLanguage && !sessionUiLanguages.has(sessionId)) {
              sessionUiLanguages.set(sessionId, uiLanguage)
              lastClientUiLanguage = uiLanguage
            }
          }
          const localQuips = await restoreLocalQuips(sessionId, header ?? opened?.header, branch)
          list = filterRewoundQuips(sessionId, mergeQuips(localQuips, sessionQuips, quips.get(sessionId) ?? []))
          if (opened === undefined || !disposedSessions.has(opened)) incompleteSessions.delete(sessionId)
        }
        if (list.length > limit) {
          list = list.slice(-limit)
          if (opened === undefined || !disposedSessions.has(opened)) incompleteSessions.add(sessionId)
        }
        if (opened === undefined || !disposedSessions.has(opened)) quips.set(sessionId, list)
        const live = ctx.get('sessions')?.get(sessionId)
        sendJson(res, 200, {
          quips: list,
          watch: {
            enabled: conf.enabled,
            subagent: live !== undefined
              ? isSubagentSession(live)
              : (subagentBySession.get(sessionId) ?? false),
            includeInterrupted: conf.includeInterrupted,
            generating: generatingTurnsOf(sessionId),
          },
        })
      },
    })

    addRoute({
      kind: 'exact',
      path: `${API_PREFIX}/generations`,
      handler: (req, res) => {
        // 用户可能刚在文件管理器里删了记录文件：目录一变就重载，面板不必等重启
        const generations = generationStore.recent()
        const sessionId = sessionParam(req)
        // 单条全文：`session + ts` 是记录的唯一键（面板已有的行键）。点开某条时才取，列表不带大字段
        const ts = paramOf(req, 'ts')
        if (sessionId !== null && ts !== null) {
          const full = generations.find((entry) => entry.session === sessionId && String(entry.ts) === ts)
          sendJson(res, 200, { generations: full === undefined ? [] : [full] })
          return
        }
        let limit = 20
        const requested = Number(queryOf(req).get('limit'))
        if (Number.isFinite(requested) && requested > 0) limit = Math.min(GEN_MEMORY_LIMIT, Math.round(requested))
        const records = (sessionId === null
          ? generations
          : generations.filter((entry) => entry.session === sessionId)).slice(0, limit)
        sendJson(res, 200, { generations: records.map(slimGeneration) })
      },
    })

    // SSE 帧契约（与 client 侧约定）：
    // - quip 帧 { turn, text, time, source, … }：原有形状，不变；
    // - 状态帧 { state: 'generating', turn }：生成开跑即发；
    //   { state: 'done', turn }：这次尝试没有推出 quip 帧时补发（跳过、空输出且无兜底、
    //   失败且无兜底、被中止，以及 finishTurn 决定不生成的各分支）。推了 quip 帧就
    //   不再发 done——quip 帧本身就是终态。前端可能还没连上、收不到状态帧也不要紧，
    //   它有自己的短兜底，这里不为此做持久化。
    addRoute({
      kind: 'exact',
      path: `${API_PREFIX}/watch`,
      handler: (req, res) => {
        const sessionId = sessionParam(req)
        if (sessionId === null) {
          sendJson(res, 400, { error: 'missing session parameter' })
          return
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          connection: 'keep-alive',
        })
        res.write('retry: 3000\n\n')
        let set = watchers.get(sessionId)
        if (set === undefined) {
          set = new Set()
          watchers.set(sessionId, set)
        }
        set.add(res)
        req.on('close', () => {
          set.delete(res)
          if (set.size === 0) watchers.delete(sessionId)
        })
      },
    })

    addRoute({
      kind: 'exact',
      path: `${API_PREFIX}/status`,
      handler: async (req, res) => {
        // 必须在首个 await 之前同步更新：避免慢 provider 拖延上报生效，或先发晚归的旧请求覆盖新语言
        const reqUiLanguage = paramOf(req, 'uiLanguage')
        if (reqUiLanguage === 'zh' || reqUiLanguage === 'en') lastClientUiLanguage = reqUiLanguage
        const conf = currentConfig(config)
        const providers = []
        /**
         * 本次 /status 拉取的 provider 目录（provider id → 模型 id 列表；拉取失败为 null），
         * 供下方 auxiliary.automatic 预览复用，不再为预览额外请求 provider。
         * 注意区分「拉取失败」（null，预览无法判定）与「空目录」（[]，该候选不命中）。
         */
        const catalog = new Map()
        for (const id of providerIds(ctx)) {
          const entry = { id, models: [] }
          try {
            const models = await ctx.llm.listModels(id)
            const ids = (Array.isArray(models) ? models : [])
              .map((item) => (item && typeof item === 'object' ? { id: item.id ?? item.model ?? item.name, name: item.name } : { id: item, name: undefined }))
              .filter((item) => typeof item.id === 'string' && item.id !== '')
            catalog.set(id, ids.map(({ id: modelId }) => ({ id: modelId })))
            // 每个模型附带可选思考等级（设置卡下拉用）；单个模型查不到不影响其他
            entry.models = await Promise.all(ids.map(async ({ id: modelId, name }) => {
              const meta = await modelMetaOf(id, modelId)
              return {
                id: modelId,
                name: typeof name === 'string' && name !== '' ? name : modelId,
                efforts: meta?.efforts ?? [],
                defaultEffort: meta?.defaultEffort,
              }
            }))
          } catch {
            // 单个 provider 失败不拖垮整个目录；目录里记 null，辅助模型预览据此报「暂无法解析」而不是误判为未命中
            catalog.set(id, null)
          }
          providers.push(entry)
        }
        const dataDir = generationStore.directory()
        /**
         * 每个内置风格的完整系统提示词（key = 风格 id）。值与 generate() 的口径一致：
         * `buildSystemPrompt(id, '', { maxChars: conf.maxChars, lang })`——customPrompt 传空串
         * 是因为内置风格不用它；maxChars 取当前生效配置，改配置后再次请求值即跟着变。
         * 不含 custom：它的提示词就是用户在设置卡里编辑的 customPrompt 本身，没有预设可展示。
         * 每次请求现算、不缓存：配置是 volatile 的，缓存会把旧的字数上限展示给用户。
         * client 把它渲染成设置卡风格行正下方的只读文本块。
         */
        const autoLanguage = outputLanguageOf('auto', reqUiLanguage)
        const promptLang = conf.outputLanguage === 'auto' ? autoLanguage : conf.outputLanguage
        const stylePromptsByLang = { zh: {}, en: {} }
        const stylePromptTemplatesByLang = { zh: {}, en: {} }
        const styleFallbacksByLang = { zh: {}, en: {} }
        for (const id of STYLE_IDS) {
          stylePromptsByLang.zh[id] = buildSystemPrompt(id, '', { maxChars: conf.maxChars, lang: 'zh' })
          stylePromptsByLang.en[id] = buildSystemPrompt(id, '', { maxChars: conf.maxChars, lang: 'en' })
          stylePromptTemplatesByLang.zh[id] = buildSystemPromptTemplate(id, { lang: 'zh' })
          stylePromptTemplatesByLang.en[id] = buildSystemPromptTemplate(id, { lang: 'en' })
          styleFallbacksByLang.zh[id] = fallbackPoolOf(id, 'zh')
          styleFallbacksByLang.en[id] = fallbackPoolOf(id, 'en')
        }
        const neutralFallbacksByLang = { zh: NEUTRAL_FALLBACKS, en: NEUTRAL_FALLBACKS_EN }
        const outputRulesByLang = {
          zh: buildOutputRules({ maxChars: conf.maxChars, lang: 'zh', forceLanguage: true }),
          en: buildOutputRules({ maxChars: conf.maxChars, lang: 'en', forceLanguage: true }),
        }
        const outputRulesAutoByLang = {
          zh: buildOutputRules({ maxChars: conf.maxChars, lang: 'zh', forceLanguage: false }),
          en: buildOutputRules({ maxChars: conf.maxChars, lang: 'en', forceLanguage: false }),
        }
        const outputRuleTemplatesByLang = {
          zh: buildOutputRulesTemplate({ lang: 'zh', forceLanguage: true }),
          en: buildOutputRulesTemplate({ lang: 'en', forceLanguage: true }),
        }
        const outputRuleTemplatesAutoByLang = {
          zh: buildOutputRulesTemplate({ lang: 'zh', forceLanguage: false }),
          en: buildOutputRulesTemplate({ lang: 'en', forceLanguage: false }),
        }
        const outputRules = conf.outputLanguage === 'auto'
          ? outputRulesAutoByLang[autoLanguage]
          : outputRulesByLang[conf.outputLanguage]
        sendJson(res, 200, {
          config: conf,
          providers,
          // 宿主是否支持 DSH 辅助模型，以及当前辅助模型配置与 automatic 的解析预览（设置页「跟随辅助」用）
          auxiliary: auxiliaryStatus(catalog),
          styles: STYLE_IDS.concat([CUSTOM_STYLE_ID]),
          outputLanguages: OUTPUT_LANGUAGES,
          autoLanguage,
          stylePrompts: stylePromptsByLang[promptLang],
          stylePromptsByLang,
          stylePromptTemplatesByLang,
          styleFallbacks: styleFallbacksByLang[promptLang],
          styleFallbacksByLang,
          neutralFallbacks: neutralFallbacksByLang[promptLang],
          neutralFallbacksByLang,
          outputRules,
          outputRulesByLang,
          outputRulesAutoByLang,
          outputRuleTemplatesByLang,
          outputRuleTemplatesAutoByLang,
          // 全部配置字段的默认值（CONFIG_DEFAULTS，见其注释）：设置卡「恢复默认」
          // 一键把草稿重置成这份数据，只改草稿不写回
          defaults: CONFIG_DEFAULTS,
          sessions: quips.size,
          /** 已跟踪到模型选择的会话（followSessionModel 开启时，生成就用这里的模型）。 */
          sessionModels: Object.fromEntries(sessionModels),
          dataDir,
        })
      },
    })

    addRoute({
      kind: 'exact',
      path: `${API_PREFIX}/config`,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          sendJson(res, 405, { error: 'method not allowed' })
          return
        }
        const entry = ctx.fiber?.entry
        const editor = ctx.get('configEditor')
        if (entry === undefined || editor === undefined) {
          sendJson(res, 503, { error: 'configuration cannot be saved in this profile' })
          return
        }
        try {
          const body = await readJsonBody(req)
          const patch = body && typeof body === 'object' && body.config && typeof body.config === 'object'
            ? body.config
            : body
          const next = validateConfigPatch(patch, config)
          await editor.edit(entry, (current) => ({ ...current, ...next }))
          sendJson(res, 200, { config: currentConfig(config) })
        } catch (error) {
          sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) })
        }
      },
    })

    ctx.effect(() => () => {
      for (const dispose of routeDisposers) {
        try {
          dispose?.()
        } catch { /* 注册已失效 */ }
      }
    }, `${PLUGIN_TAG}: http routes`)
  }

  // ---- SSE 心跳（单一 interval，随插件卸载清理） ----
  ctx.effect(() => {
    const timer = setInterval(() => {
      for (const set of watchers.values()) {
        for (const res of set) {
          try {
            res.write(': ping\n\n')
          } catch { /* 写失败由 close 回调清理 */ }
        }
      }
    }, SSE_HEARTBEAT_MS)
    return () => {
      clearInterval(timer)
      for (const set of watchers.values()) {
        for (const res of set) {
          try {
            res.end()
          } catch { /* 连接已断 */ }
        }
      }
      watchers.clear()
    }
  }, `${PLUGIN_TAG}: sse heartbeat`)

  ctx.logger.info(`${PLUGIN_TAG}: host half active v%s (providers=%s)`, VERSION, providerIds(ctx).join(',') || 'none')
}
