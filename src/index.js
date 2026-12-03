/**
 * dsh-quip（俏皮话）Host 半边。
 *
 * 职责：
 * 1. 订阅 `session/event`，按轮折叠素材（用户发言全文、各步回复全文、
 *    首尾两条思考、工具计次、轮次时长）——素材按 `redact` 配置脱敏（默认开），
 *    逐字原样不截断，工具结果永不进素材。
 * 2. `turn/end`（reason.kind 为 completed；中断类可配置）后发起一次
 *    独立的已注册模型小调用（`ctx.llm.stream`）生成一句自评。
 * 3. 生成结果进入内存（供端点与 SSE 读）和生成记录（按 500 条分文件的 JSONL）。
 *    可选写入会话日志 plugin record，供支持插件事件的统计工具读取用量，随会话 fork / 导出携带。
 * 4. 通过 `ctx.webServer.register` 开放同源端点：
 *    - GET  /api/quip/v1/health              匿名；运行态与持久化诊断
 *    - GET  /api/quip/v1/status              匿名；配置 + provider/model 目录
 *    - GET  /api/quip/v1/quips?session=<id>  当前会话的全部俏皮话 + watch 概览（JSON）
 *    - GET  /api/quip/v1/watch?session=<id>  增量订阅（SSE：quip 帧 + generating/done 状态帧）
 *    - GET  /api/quip/v1/generations         生成过程记录（列表：不带大字段，改带四个字数；
 *                                            带 `session` + `ts` 时返回该条完整记录）
 *    - POST /api/quip/v1/config              写回插件配置（configEditor）
 *
 * 持久化的硬约束（见 project-docs 方案文档「未解决的问题 ①」）：
 * `appendPluginRecord` 经 Session 的 `#appendRecord` 私有方法写入，V8 对私有
 * 方法的品牌检查绑定在**类定义**上。只有拿到宿主进程加载的那个 dsh-session
 * 模块实例，写入才会成功；npm 副本或另一 URL 的副本都抛
 * "Receiver must be an instance of class Session"。公开的 `session.append()`
 * 不可替代：它写出的事件缺 `ignorable` 标记，读回时会被白名单拒绝。
 * 本文件用「宿主 Session 方法源 URL 探测 + 候选 URL 比对」把这件事变成可诊断的。
 */

import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import {
  CUSTOM_STYLE_ID,
  DEFAULT_STYLE_ID,
  OUTPUT_LANGUAGES,
  STYLE_IDS,
  buildOutputRules,
  buildSystemPrompt,
  fallbackPoolOf,
  isSkipSentinel,
  resolveOutputLanguage,
} from './styles.js'
import {
  RECENT_CONTEXT_TURNS,
  extractRecentTurnSummaries,
  foldEvent,
  freshTurnMaterial,
  materialWorthQuip,
  renderMaterial,
  renderRecentContext,
  summarizeTurnMaterial,
} from './quip-lib.js'

// ---- 常量 ----

/** 需要的宿主服务：LLM 调用与 HTTP 路由。 */
export const inject = ['webServer', 'llm']

/** 端点统一前缀。 */
const API_PREFIX = '/api/quip/v1'
/** 插件标识（SSE/JSON 负载与日志前缀）。 */
const PLUGIN_TAG = 'dsh-quip'
/** 会话日志里的 record 类型。`plugin:` 前缀 + 全小写段语法，带 `ignorable` 标记。 */
const RECORD_TYPE = 'plugin:dsh-quip/quip'
/**
 * plugin record 的 `data` 格式版本。当前为 1。
 *
 * v1 是一次清零：此前的记录格式与全部历史数据一并作废、从会话日志清除，格式版本从 1 重新计起
 * （插件的包版本与此无关：未发布不改版本号，一直是 0.1.0）。
 * 冷读只认 `v === 1` 且结构完整的记录；清除历史时写入的 {@link PURGED_RECORD_TYPE} 占位行 type 不同，自然落选。
 *
 * 结构（与 DSH 原生 `assistant/message.data` 同构）：
 *   { v, turn, step, message, usage, request, after, plugin }
 * - step = 本轮最后一个 step/end + 1：quip 在 turn/end 后才生成，挂在最后一步之后，占一个
 *   DSH 循环永远不会走到的虚拟步，(turn, step) 不与本轮任何 assistant/message 同槽
 * - message.source.kind 说的是「谁产生了这句话」：模型生成 → model（带 provider/model）；
 *   兜底句 → 插件自有 producer kind（见 FALLBACK_SOURCE_KIND），不挂任何模型归属
 * - after = { seq, messageId, turnEndSeq }：钉回所评论的那条 assistant/message 与 turn/end
 * - plugin = { name, purpose, style, source, outcome, routeSource, durationMs, finish?, failure? }：
 *   source 标文本来源（model / fallback / no-provider），outcome 标模型调用的结局（ok / empty /
 *   timeout / aborted / error / no-provider），「调了但失败→兜底」与「没调→兜底」在日志里可分辨；
 *   finish 是结束原因（finish chunk 的 reason.kind，调过模型才写），failure 是失败码精简版
 *   { code, message, status? }（只在失败事实存在时写）。两者是 v1 之后追加的可选字段，不改版本
 */
const RECORD_FORMAT_VERSION = 1
/**
 * 清除历史 record 时写入的占位 type：内容清空，外层 seq / time 原样保留。
 * 仍是本插件命名空间下的合法 plugin record type，带 `ignorable`，任何读者都安全跳过。
 */
export const PURGED_RECORD_TYPE = 'plugin:dsh-quip/purged'
/**
 * 兜底句的 producer kind。`MessageSourceMap` 是 merge-extensible 的（session v4 起没有
 * catch-all 的 `plugin` kind），每个 producer 自有一个 kind——dsh-rewind 的 marker 用
 * `{kind:'dsh-rewind'}`，这里同理。兜底句不是模型生成的，`message.source` 不能写
 * `kind:'model'` 再挂 provider/model；用本插件的包名作 kind，不带任何模型归属字段。
 */
const FALLBACK_SOURCE_KIND = PLUGIN_TAG
/**
 * 辅助模型调用的分类标识，透传给 `llm.stream({ purpose })`（DSH 为辅助调用预留的
 * 字段，adapters 可映射到传输层元数据），同时写进 record，让下游能按用途筛选。
 */
const CALL_PURPOSE = 'dsh-quip/generate'
/** plugin record 类型语法（与 dsh-session 的 PLUGIN_RECORD_TYPE 一致）。 */
const PLUGIN_RECORD_TYPE_RE = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/
/** 生成超时配置项 `timeoutSeconds` 的默认值与合法范围（秒）。 */
const DEFAULT_TIMEOUT_SECONDS = 120
const TIMEOUT_SECONDS_MIN = 5
const TIMEOUT_SECONDS_MAX = 600

/** 把秒数夹进合法范围；不是有限数字时取默认值。 */
function clampTimeoutSeconds(value) {
  const raw = Number(value)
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
function generationTimeoutMs(conf) {
  const raw = Number(process.env.QUIP_TIMEOUT_MS)
  if (Number.isFinite(raw) && raw > 0) return raw
  return clampTimeoutSeconds(conf?.timeoutSeconds) * 1000
}
/** SSE 心跳间隔（毫秒），低于常见代理空闲超时。 */
const SSE_HEARTBEAT_MS = 25_000
/**
 * 生成过程记录：内存保留上限与单文件滚动上限（条）。
 * 磁盘上永久保留、只追加不重写：写满一个文件就换下一个，用户可在设置卡打开
 * 记录目录自行删除；内存只留最近 GEN_MEMORY_LIMIT 条供面板查询。
 */
const GEN_MEMORY_LIMIT = 500
const GEN_FILE_LIMIT = 500
/**
 * 生成过程记录目录（默认 $DSH_HOME/quip/；QUIP_DATA_DIR 可覆盖，测试用）。
 * 记录文件放在其下的 generations/ 子目录，每个文件最多 GEN_FILE_LIMIT 条。
 */
const DATA_DIR = process.env.QUIP_DATA_DIR
  ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'quip')
const GEN_DIR = join(DATA_DIR, 'generations')
/** 旧版单文件布局；首次启动时整体迁移进 GEN_DIR（不解析、不改内容）。 */
const LEGACY_GEN_FILE = join(DATA_DIR, 'generations.jsonl')
/** 文件名 = 该文件首条记录的本地时间，按名字排序即时间顺序；迁移撞名时带 -N 后缀。 */
const GEN_FILE_PREFIX = 'generations-'
const GEN_FILE_RE = /^generations-(\d{8}-\d{6})(?:-\d+)?\.jsonl$/
/** 本包版本（health 端点与日志用；与 package.json 同步）。 */
const VERSION = '0.1.0'
/**
 * 宿主（桌面客户端）版本，记进生成记录供排查：桌面壳在构建时内联版本号，并把它放进
 * Host 进程的环境变量 `DSH_CLIENT_VERSION`。源码启动 / 测试进程没有这个变量，记 null。
 */
const HOST_VERSION = typeof process.env.DSH_CLIENT_VERSION === 'string' && process.env.DSH_CLIENT_VERSION !== ''
  ? process.env.DSH_CLIENT_VERSION
  : null

// ---- 生成过程记录文件（纯函数，不依赖 ctx） ----

/** 本地时间 YYYYMMDD-HHmmss（文件名用；本地时区与用户在文件管理器里看到的一致）。 */
function generationStamp(ts) {
  const d = new Date(ts)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

/**
 * 解析一行生成记录；坏行返回 null。
 * 旧版字段归一化：raw（模型原文）/ cleaned（最终文本）合并为 text（用户最终看到的），
 * 缺 file（所属文件）时补上所在文件名。
 * @param {string} line - 一行 JSON。
 * @param {string} fileName - 所在文件名。
 * @returns {Record<string, unknown> | null}
 */
function parseGenerationLine(line, fileName) {
  let record
  try { record = JSON.parse(line) } catch { return null }
  if (record === null || typeof record !== 'object') return null
  if (typeof record.text !== 'string') {
    record.text = typeof record.cleaned === 'string' ? record.cleaned : typeof record.raw === 'string' ? record.raw : ''
  }
  delete record.raw
  delete record.cleaned
  // 死字段：请求层取消硬上限后 maxTokens 恒为 null，新记录不再写；旧记录加载时丢弃（磁盘文件不重写）
  delete record.maxTokens
  if (typeof record.file !== 'string' || record.file === '') record.file = fileName
  return record
}

/** 记录目录里的文件名，按时间升序（旧 → 新）；目录不存在时为空。 */
function listGenerationFiles() {
  let names
  try { names = readdirSync(GEN_DIR) } catch { return [] }
  return names.filter((name) => GEN_FILE_RE.test(name)).sort()
}

/**
 * 目录签名：文件名 + 大小 + mtime。用户在文件管理器里增删文件后签名会变，
 * 查询端点据此重载内存缓存，不必重启。
 */
function generationDirSignature() {
  try {
    return listGenerationFiles()
      .map((name) => {
        const stat = statSync(join(GEN_DIR, name))
        return `${name}:${stat.size}:${Math.trunc(stat.mtimeMs)}`
      })
      .join('|')
  } catch { return '' }
}

/** 解析一个生成记录文件，保留追加顺序。 */
function parseGenerationFile(text, name) {
  const out = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    const record = parseGenerationLine(line, name)
    if (record !== null) out.push(record)
  }
  return out
}

/** 不可读的生成记录文件按空文件处理。 */
function readGenerationFile(name) {
  try { return parseGenerationFile(readFileSync(join(GEN_DIR, name), 'utf8'), name) } catch { return [] }
}

/** 从磁盘加载最近 GEN_MEMORY_LIMIT 条（最近在前）：从最新文件倒着读，跨文件凑数。 */
function loadGenerations() {
  const out = []
  for (const name of listGenerationFiles().reverse()) {
    const records = readGenerationFile(name)
    for (let i = records.length - 1; i >= 0 && out.length < GEN_MEMORY_LIMIT; i--) out.push(records[i])
    if (out.length >= GEN_MEMORY_LIMIT) break
  }
  return out
}

/**
 * 旧版单文件 generations.jsonl → 迁移进 GEN_DIR，文件名取首条记录的时间
 * （首行损坏则取文件 mtime）；目标撞名时带 -N 后缀。只 rename，不解析内容。
 * @returns {boolean} 是否发生了迁移。
 */
function migrateLegacyGenerationFile() {
  if (!existsSync(LEGACY_GEN_FILE)) return false
  mkdirSync(GEN_DIR, { recursive: true })
  let stamp = null
  try {
    const firstLine = readFileSync(LEGACY_GEN_FILE, 'utf8').split('\n').find((line) => line.trim() !== '')
    const ts = firstLine === undefined ? NaN : JSON.parse(firstLine)?.ts
    if (Number.isFinite(ts)) stamp = generationStamp(ts)
  } catch { /* 首行损坏：下面退回 mtime */ }
  if (stamp === null) stamp = generationStamp(statSync(LEGACY_GEN_FILE).mtimeMs)
  let target = join(GEN_DIR, `${GEN_FILE_PREFIX}${stamp}.jsonl`)
  for (let n = 2; existsSync(target); n++) target = join(GEN_DIR, `${GEN_FILE_PREFIX}${stamp}-${n}.jsonl`)
  renameSync(LEGACY_GEN_FILE, target)
  return true
}

/**
 * 列表接口每条记录不带的大字段：点开某条时按 `session + ts` 另取全文。
 * 响应形状仍是每条一个普通对象，只是改带四个字数，面板据此提示「有全文可看」。
 */
const GENERATION_LARGE_FIELDS = ['material', 'systemPrompt', 'rawText', 'reasoningText', 'replayState']

/**
 * 一条生成记录的列表形态：去掉大字段，改带四个字数。
 * 记录不截断后一条长轮次约 60 KB，20 条的列表响应一次可达 1 MB，而面板每次展开都会拉——
 * 内存里仍是完整记录，只在出接口时裁剪。
 * @param {Record<string, unknown>} record - 完整生成记录（不被修改）。
 * @returns {Record<string, unknown>}
 */
function slimGeneration(record) {
  const slim = { ...record }
  for (const field of GENERATION_LARGE_FIELDS) delete slim[field]
  const chars = (text) => (typeof text === 'string' ? text.length : 0)
  slim.materialChars = chars(record.material)
  slim.systemPromptChars = chars(record.systemPrompt)
  slim.rawTextChars = chars(record.rawText)
  slim.reasoningTextChars = chars(record.reasoningText)
  return slim
}

// ---- 会话日志 plugin record ----

/**
 * 纯函数：从一个会话事件读回 plugin record（任何插件命名空间的）。
 * 与 dsh-session 导出的 `pluginRecordOf` 语义一致——只检查 `ignorable`
 * 标记与类型语法，不触碰任何类，因此不依赖宿主模块实例。
 * @param {{ type?: unknown, ignorable?: unknown, seq?: unknown, time?: unknown, data?: unknown } | null | undefined} event - 会话事件。
 * @returns {{ type: string, seq: unknown, time: unknown, data: unknown } | null}
 */
export function pluginRecordOf(event) {
  if (event === null || typeof event !== 'object') return null
  if (event.ignorable !== true || typeof event.type !== 'string') return null
  if (!PLUGIN_RECORD_TYPE_RE.test(event.type)) return null
  return { type: event.type, seq: event.seq, time: event.time, data: event.data }
}

/**
 * 从一条 record 取出可见文本：原生 `message.content` 里的 text 块。
 * @param {Record<string, unknown>} record - plugin record 的 data。
 * @returns {string}
 */
export function textOfRecord(record) {
  if (record === null || typeof record !== 'object') return ''
  const content = record.message?.content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      out += block.text
    }
  }
  return out
}

/**
 * 纯函数：一个会话事件是否为一条俏皮话 record——类型对、带 `ignorable`、`v` 是当前版本、
 * `turn` 是数字、`message.content` 是数组。结构不完整的（清除占位行、损坏行、未来版本）落选。
 * 不触碰任何类，不依赖宿主模块实例。
 * @param {{ type?: unknown, ignorable?: unknown, seq?: unknown, time?: unknown, data?: unknown } | null | undefined} event - 会话事件。
 * @returns {boolean}
 */
export function isCurrentQuipRecord(event) {
  if (event === null || typeof event !== 'object') return false
  if (event.type !== RECORD_TYPE || event.ignorable !== true) return false
  const data = event.data
  if (data === null || typeof data !== 'object') return false
  return data.v === RECORD_FORMAT_VERSION
    && typeof data.turn === 'number'
    && Array.isArray(data.message?.content)
}

/**
 * 列出宿主 dsh-session 模块的候选 URL，按可信度排序。
 *
 * 实测（2026-11-23）：宿主主进程里**没有** `DSH_INSTALL_DIR`——它只是 DSH 为
 * shell 工具子进程注入的变量。因此这里的候选在宿主内通常为空，只能作为
 * 有该变量时的补充；首选候选由 {@link probeHostSessionUrl} 直接探测得到。
 * 宿主安装目录下 `@deepseek-ai/dsh-session` 是真实目录（扁平打包，无 .pnpm）。
 * @returns {Array<{ label: string, url: string }>}
 */
export function candidateSessionModules() {
  const out = []
  const installDir = process.env.DSH_INSTALL_DIR
  if (typeof installDir === 'string' && installDir !== '') {
    try {
      const hostRequire = createRequire(join(installDir, 'package.json'))
      const resolved = hostRequire.resolve('@deepseek-ai/dsh-session')
      out.push({ label: 'host-resolve', url: pathToFileURL(resolved).href })
    } catch { /* 解析失败：退到直接拼路径 */ }
    const direct = join(dirname(installDir), 'dsh-session', 'lib', 'index.js')
    out.push({ label: 'host-asar', url: pathToFileURL(direct).href })
  }
  return out
}

/**
 * 探测宿主 Session 实例的方法定义在哪个源文件。
 * 原理：`session.append(null)` 会在 `#appendEvents` 读取 `null.length` 时抛出
 * TypeError——这发生在 `publicationEntry()` 之后、任何日志修改之前，被拒的
 * 追加不改变日志。用 `Error.prepareStackTrace` 读 CallSite 的脚本 URL 即得
 * 宿主模块的真实 URL。这是诊断「两个模块实例」的唯一进程内手段。
 * @param {object} session - 宿主 Session 实例。
 * @returns {string | null} 宿主 Session 所在源文件的 URL；探测失败为 null。
 */
export function probeHostSessionUrl(session) {
  if (session === null || typeof session !== 'object' || typeof session.append !== 'function') return null
  const previous = Error.prepareStackTrace
  try {
    Error.prepareStackTrace = (_error, sites) => sites
    try {
      session.append(null)
    } catch (error) {
      const sites = error.stack
      if (!Array.isArray(sites)) return null
      for (const site of sites) {
        let file = null
        try { file = site.getScriptNameOrSourceURL() } catch { /* 该帧无脚本信息 */ }
        if (typeof file === 'string' && file !== '' && /dsh-session/.test(file)) return file
      }
      return null
    }
    return null
  } finally {
    Error.prepareStackTrace = previous
  }
}

/**
 * 把模块 URL 规范化成可比对的形式：file URL 解码为文件路径，其余原样。
 * @param {string | null} url - 模块 URL。
 * @returns {string | null}
 */
function normalizeModuleUrl(url) {
  if (typeof url !== 'string' || url === '') return null
  try { return fileURLToPath(url) } catch { return url }
}

/**
 * 解析可用于写会话日志的 `appendPluginRecord`。
 * 逐个候选 import，记录每个候选的可用性与「是否就是宿主模块实例」的比对结果。
 * 比对依据是探测到的宿主 Session 源 URL 与候选 URL 规范化后是否同一文件。
 * @param {object} session - 宿主 Session 实例（用于探测）。
 * @returns {Promise<{ append: ((s: object, t: string, d: unknown) => unknown) | null, label: string, url: string | null, hostUrl: string | null, match: 'match' | 'mismatch' | 'unverified' | 'none', candidates: Array<Record<string, unknown>> }>}
 */
export async function resolveSessionWriter(session) {
  const hostUrl = probeHostSessionUrl(session)
  const hostNorm = normalizeModuleUrl(hostUrl)
  // 探测到的 URL 就是宿主 ESM loader 加载该模块时用的 URL：import 同一 URL 命中模块缓存，
  // 拿到的一定是宿主实例。它是首选候选，也是唯一不依赖环境变量的候选。
  const candidates = []
  if (typeof hostUrl === 'string' && hostUrl.startsWith('file:')) {
    candidates.push({ label: 'host-probed', url: hostUrl })
  }
  candidates.push(...candidateSessionModules())
  const report = []
  let chosen = null
  for (const candidate of candidates) {
    const entry = { label: candidate.label, url: candidate.url, loaded: false, hasAppend: false, error: null }
    try {
      const mod = await import(candidate.url)
      entry.loaded = true
      entry.hasAppend = typeof mod.appendPluginRecord === 'function'
      if (entry.hasAppend && chosen === null) chosen = { append: mod.appendPluginRecord, ...candidate }
    } catch (error) {
      entry.error = error instanceof Error ? error.message : String(error)
    }
    entry.sameAsHost = hostNorm === null ? null : normalizeModuleUrl(candidate.url) === hostNorm
    report.push(entry)
  }
  if (chosen === null) {
    return { append: null, label: 'none', url: null, hostUrl, match: 'none', candidates: report }
  }
  const match = hostNorm === null
    ? 'unverified'
    : (normalizeModuleUrl(chosen.url) === hostNorm ? 'match' : 'mismatch')
  return { append: chosen.append, label: chosen.label, url: chosen.url, hostUrl, match, candidates: report }
}

// ---- schemastery ----

// dsh 运行时依赖，零包声明解析；失败则无表单、用默认值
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
  followSessionModel: Schema.boolean().default(true).volatile()
    .description('跟随会话：用本会话当前选中的模型生成（含思考等级）；关闭后改用下面的 provider/model'),
  provider: Schema.string().default('auto').volatile()
    .description('固定 provider（仅 followSessionModel 关闭时生效）：auto（第一个已注册）或 provider id'),
  model: Schema.string().default('auto').volatile()
    .description('生成用的模型：auto、provider/model 或裸 model id'),
  reasoningEffort: Schema.string().default('auto').volatile()
    .description('思考等级：auto（取该模型可选的最低等级）或模型声明的具体等级 id'),
  maxChars: Schema.number().default(64).volatile().min(8).max(200)
    .description('单句长度设置。中文按字数，英文按 0.4 倍四舍五入为词数，上限最少 6 词。'),
  temperature: Schema.number().default(1.2).volatile().step(0.1).min(0).max(2)
    .description('生成温度（越高越发散）'),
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
    .description('模型调用失败时改用内置兜底池（按风格）'),
  historyPerSession: Schema.number().default(32).volatile().min(4).max(512)
    .description('每个会话在内存中保留的碎碎念条数'),
})

// ---- 工具函数 ----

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
function readConfig(config, key, fallback) {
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

/** 当前生效配置的快照。 */
function currentConfig(config) {
  const rawLang = readConfig(config, 'outputLanguage', 'auto')
  const outputLanguage = OUTPUT_LANGUAGES.includes(rawLang) ? rawLang : 'auto'
  return {
    enabled: readConfig(config, 'enabled', true),
    style: readConfig(config, 'style', DEFAULT_STYLE_ID),
    outputLanguage,
    customPrompt: readConfig(config, 'customPrompt', ''),
    followSessionModel: readConfig(config, 'followSessionModel', true),
    provider: readConfig(config, 'provider', 'auto'),
    model: readConfig(config, 'model', 'auto'),
    reasoningEffort: readConfig(config, 'reasoningEffort', 'auto'),
    maxChars: readConfig(config, 'maxChars', 64),
    temperature: readConfig(config, 'temperature', 1.2),
    timeoutSeconds: clampTimeoutSeconds(readConfig(config, 'timeoutSeconds', DEFAULT_TIMEOUT_SECONDS)),
    includeInterrupted: readConfig(config, 'includeInterrupted', false),
    includeReasoning: readConfig(config, 'includeReasoning', true),
    includeRecentContext: readConfig(config, 'includeRecentContext', false) === true,
    // 只有显式 false 才关脱敏：缺省、null、无法识别的值都按「开」处理，宁可多脱
    redact: readConfig(config, 'redact', true) !== false,
    writeSessionLog: readConfig(config, 'writeSessionLog', false) === true,
    fallback: readConfig(config, 'fallback', true),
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
const CONFIG_DEFAULTS = Config === undefined ? undefined : (() => {
  const raw = Config({})
  const defaults = {}
  for (const key of Object.keys(raw)) {
    const box = raw[key]
    defaults[key] = box !== null && typeof box === 'object' && typeof box.get === 'function' ? box.get() : box
  }
  return defaults
})()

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

/** 发送一个 JSON 响应。 */
function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(payload)
}

/** 读取请求体的 JSON（限制 64 KiB）。 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 64 * 1024) {
        reject(new Error('body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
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
 * 原样记录的字段（`failure`、`replayState`、`usage`）的安全快照：可 JSON 序列化的
 * 转成脱离原对象的普通值，序列化失败记 `"[unserializable]"`——只丢这一个字段，
 * 不让整条生成记录或会话日志 record 落不了盘。
 * @template T
 * @param {T} value - 任意值。
 * @returns {T | string | null}
 */
function snapshotJsonValue(value) {
  if (value === null || value === undefined) return value ?? null
  try {
    const text = JSON.stringify(value)
    return text === undefined ? null : JSON.parse(text)
  } catch {
    return '[unserializable]'
  }
}

/**
 * 从 finish 的 `reason` 取失败事实：`reason.failure` 原样；没有则 null。
 * @param {unknown} reason - finish chunk 的 `reason`（对象 `{kind, failure?}`）。
 * @returns {Record<string, unknown> | null}
 */
function failureOfReason(reason) {
  if (reason === null || typeof reason !== 'object') return null
  const failure = /** @type {any} */ (reason).failure
  return failure !== null && failure !== undefined && typeof failure === 'object'
    ? /** @type {any} */ (failure)
    : null
}

/**
 * 从一个抛出的值取失败事实：宿主的 `LlmError` 自带 `failure`（`{code, message, …}`），
 * 直接用；其余异常折成 `{code: <error.name>, message: <error.message>}`。
 * @param {unknown} error - 抛出的值。
 * @returns {{ code: string, message: string }}
 */
function failureOfError(error) {
  const source = error !== null && typeof error === 'object' ? /** @type {any} */ (error) : null
  const own = source?.failure
  if (own !== null && own !== undefined && typeof own === 'object'
    && typeof own.code === 'string' && typeof own.message === 'string') {
    return own
  }
  if (error instanceof Error) return { code: error.name, message: error.message }
  const message = source?.message
  if (typeof message === 'string') {
    const code = source.code
    return { code: typeof code === 'string' && code !== '' ? code : 'UNKNOWN', message }
  }
  return { code: typeof error, message: String(error) }
}

/**
 * 失败事实的可读文本：`code: message`；没有失败事实时为空串。
 * @param {unknown} failure - 失败事实（`{code, message, …}`）。
 * @returns {string}
 */
function describeFailure(failure) {
  if (failure === null || typeof failure !== 'object') return ''
  const { code, message } = /** @type {any} */ (failure)
  const codeText = typeof code === 'string' ? code : ''
  const messageText = typeof message === 'string' ? message : ''
  if (codeText === '' && messageText === '') return ''
  if (codeText === '') return messageText
  return messageText === '' ? codeText : `${codeText}: ${messageText}`
}

/** `前缀（code: message）`；没有失败事实时只有前缀。 */
function withFailure(prefix, failure) {
  const detail = describeFailure(failure)
  return detail === '' ? prefix : `${prefix} (${detail})`
}

/**
 * 会话日志 record 里的失败码精简版：`{code, message, status?}`。
 * record 是一条汇总记录，失败事实的其余字段（requestId 等）只进生成记录。
 * @param {unknown} failure - 失败事实。
 * @returns {{ code: string, message: string, status?: number }}
 */
function failureSummaryOf(failure) {
  const full = failureOfError(failure)
  const status = failure !== null && typeof failure === 'object' ? /** @type {any} */ (failure).status : undefined
  return Number.isFinite(status)
    ? { code: full.code, message: full.message, status }
    : { code: full.code, message: full.message }
}

/**
 * 消费一次 llm.stream 调用，收集模型这次调用的全部输出与终态。
 * 契约见 dsh-llm `StreamChunk`（`src/types.ts`）：
 * - `text-delta` / `reasoning-delta`：正文与思考的增量，字段都是 `text`；
 * - `usage`：用量；适配器保证它先于 finish、之后不再有 chunk；
 * - `finish`：终态。`reason` 是**对象** `{kind, failure?}`，`kind` ∈ stop / tool-calls /
 *   max-tokens / aborted / error；aborted 与 error 必带 `failure`（`{code, message, status?}`）。
 *   适配器抛出的异常由宿主 LlmRuntime 规范化成 error / aborted 的 finish，而不是顶层
 *   `chunk.error`，也不是字符串 `reason`——插件声明支持的宿主范围内从不存在字符串协议。
 *
 * 结束形态必须原样带出去，结局由调用方判定：把 `error` / `aborted` 当成正常结束，
 * 半句话就会被展示并永久写进只追加的会话日志。
 *
 * signal 中止必须能**打破等待**：只在收到下一个 chunk 后检查 `signal.aborted`
 * 是不够的——模型流在超时后可能永远不再产出，`for await` 会无限挂起，超时
 * 形同虚设。这里把 `iterator.next()` 与 abort 事件 race，中止时立即退出并标记
 * `abortedBySignal`；此时 finish 与之后的 usage 都拿不到，照实记 null。
 *
 * 本函数不抛出：迭代本身抛出时，已收到的文本、用量与耗时照常返回，异常放在 `thrown`。
 * @param {AsyncIterable<Record<string, unknown>>} stream - `ctx.llm.stream` 返回的 chunk 流。
 * @param {AbortSignal | undefined} signal - 插件自己的超时信号。
 * @returns {Promise<{
 *   rawText: string, reasoningText: string, usage: Record<string, number> | null,
 *   finishKind: string | null, failure: Record<string, unknown> | null, replayState: unknown,
 *   abortedBySignal: boolean, thrown: unknown, chunks: number,
 *   timing: { firstChunkMs: number | null, firstTextMs: number | null, streamMs: number },
 * }>}
 */
async function collectStreamResult(stream, signal) {
  const startedAt = Date.now()
  let rawText = ''
  let reasoningText = ''
  let usage = null
  let finishKind = null
  let failure = null
  let replayState = null
  let abortedBySignal = false
  let thrown = null
  let chunks = 0
  let firstChunkMs = null
  let firstTextMs = null
  const iterator = stream[Symbol.asyncIterator]()
  let onAbort = null
  const abortRace = new Promise((resolve) => {
    if (signal === undefined || signal === null) return
    onAbort = () => resolve({ aborted: true })
    if (signal.aborted) { onAbort(); return }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    for (;;) {
      const next = await Promise.race([iterator.next(), abortRace])
      if (next === undefined || typeof next !== 'object') break
      if (next.aborted === true) { abortedBySignal = true; break }
      if (next.done) break
      const chunk = next.value
      if (!chunk || typeof chunk !== 'object') continue
      chunks += 1
      if (firstChunkMs === null) firstChunkMs = Date.now() - startedAt
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        if (firstTextMs === null) firstTextMs = Date.now() - startedAt
        rawText += chunk.text
        continue
      }
      if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
        reasoningText += chunk.text
        continue
      }
      // 用量原样留引用（最后一个 usage chunk），调用方写记录时做安全快照。不再逐字段挑选：
      // provider 多报的字段同样是这次调用的真实用量，要记全
      if (chunk.type === 'usage' && chunk.usage && typeof chunk.usage === 'object') {
        usage = chunk.usage
        continue
      }
      if (chunk.type === 'finish') {
        const reason = chunk.reason
        if (reason !== null && typeof reason === 'object' && typeof /** @type {any} */ (reason).kind === 'string') {
          finishKind = /** @type {any} */ (reason).kind
          failure = failureOfReason(reason)
        } else if (typeof reason === 'string') {
          // 防御：声明支持的宿主范围内没有字符串协议，只为不让旧形状静默变成「没有 finish」
          finishKind = reason
          failure = failureOfError(chunk.error ?? new Error(`model stream finished with reason "${reason}"`))
        }
        if (chunk.replayState !== undefined && chunk.replayState !== null) replayState = chunk.replayState
        break
      }
    }
  } catch (error) {
    // 迭代本身抛出（宿主已把适配器异常规范化成 finish，这里只是防御）：已收到的内容照记
    thrown = error
    failure = failureOfError(error)
  } finally {
    if (onAbort !== null && signal !== undefined && signal !== null) signal.removeEventListener('abort', onAbort)
    // 让生成器执行自己的清理（关闭底层请求等）。不 await：对一个正挂在 await 上的
    // async generator，return() 会排队到那个 await 之后，等它就等于没超时。
    try {
      const returned = iterator.return?.()
      if (returned !== undefined && typeof returned.catch === 'function') returned.catch(() => {})
    } catch { /* 迭代器已关闭 */ }
  }
  return {
    rawText,
    reasoningText,
    usage,
    finishKind,
    failure,
    replayState,
    abortedBySignal,
    thrown,
    chunks,
    timing: { firstChunkMs, firstTextMs, streamMs: Date.now() - startedAt },
  }
}

/** 错误对象的可读文本（带栈的前三帧，便于在 health 里看到真实失败位置）。 */
function describeError(error) {
  if (!(error instanceof Error)) return { name: typeof error, message: String(error), stack: null }
  const frames = typeof error.stack === 'string'
    ? error.stack.split('\n').slice(1, 4).map((line) => line.trim())
    : []
  return { name: error.name, message: error.message, stack: frames.length > 0 ? frames.join(' | ') : null }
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

  function outputLanguageOf(configured, clientLanguage) {
    if (configured !== 'auto') return configured
    const preference = readHostLocalePreference()
    return resolveOutputLanguage(configured, preference ?? clientLanguage)
  }
  /**
   * 冷读判定过的「是否子代理会话」，按会话索引。`/quips` 的 `watch.subagent` 只在缓存
   * miss 那一次能从快照拿到 header——之后缓存命中、活会话表里又没有该会话（已离开活
   * 会话表但俏皮话缓存还在）时，若无这张表判定就会翻转成 false，前端据此给子代理会话
   * 建了 SSE。活会话存在时永远以活会话 header 为准；session/disposed 时一并清掉。
   */
  const subagentBySession = new Map()
  /** 进行中的生成任务（防同轮重复）。 */
  const generating = new Set()
  /**
   * 在途生成的中止器，按会话索引：Map<sessionId, Map<token, entry>>，token 形如
   * `${sessionId}:${turn}`，entry = { controller, turn, quipPushed }（quipPushed 由
   * pushQuip 之后置真，索引里存的是同一个对象）。session/disposed 时逐个 abort——
   * 会话没了，在途生成既不该再往它的会话日志写 record，也不该再走兜底；已推出
   * quip 帧的条目不再补 done。
   * 超时中止不走这个索引（timer 自己 abort，`timedOut` 先置真），与关闭中止可区分。
   */
  const abortsInFlight = new Map()
  /**
   * 生成过程记录（内存，最近在前）：启动从磁盘加载最近 GEN_MEMORY_LIMIT 条，
   * 查询端点发现目录变化（用户增删文件）时重载。磁盘上按文件永久保留。
   */
  let generations = []
  /** 上次加载时的目录签名；与现状不一致就重载。 */
  let generationSignature = ''
  /** 当前写入文件 { name, count }；首次写入时从目录恢复。 */
  let generationSink = null
  /** 会话日志写入器：首次需要时解析并缓存。 */
  let writerPromise = null
  // 旧版单文件先整体搬进记录目录（只 rename），再加载；迁移失败不阻塞，旧文件原样保留
  let migratedLegacy = false
  try {
    migratedLegacy = migrateLegacyGenerationFile()
  } catch (error) {
    ctx.logger.warn(`${PLUGIN_TAG}: legacy generation log not migrated (%s): %s`,
      describeError(error).name, describeError(error).message)
  }
  generations = loadGenerations()
  generationSignature = generationDirSignature()
  ctx.logger.info(`${PLUGIN_TAG}: loaded ${generations.length} generation records from ${listGenerationFiles().length} file(s)${migratedLegacy ? ' (legacy file migrated)' : ''}`)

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
    /** 最近一次失败的错误。 */
    lastError: null,
  }

  /** 当前写入文件：接着目录里最新的文件写（不足 GEN_FILE_LIMIT 条），否则下一条新建。 */
  function resolveGenerationSink() {
    const latest = listGenerationFiles().at(-1)
    if (latest !== undefined) {
      const count = readGenerationFile(latest).length
      if (count < GEN_FILE_LIMIT) return { name: latest, count }
    }
    return { name: null, count: GEN_FILE_LIMIT }
  }

  /**
   * 追加一条生成记录：写进当前文件，写满就换一个新文件（文件名 = 这条记录的时间）。
   * 磁盘只追加、不重写；内存只留最近 GEN_MEMORY_LIMIT 条。
   * 落盘失败必须可见——它和会话日志写入失败一样，是「用户要的数据没写进去」。
   * @param {Record<string, unknown>} record - 完整生成过程；写入前补上 file（所属文件名）。
   */
  function recordGeneration(record) {
    try {
      mkdirSync(GEN_DIR, { recursive: true })
      generationSink ??= resolveGenerationSink()
      if (generationSink.name === null || generationSink.count >= GEN_FILE_LIMIT) {
        generationSink = { name: `${GEN_FILE_PREFIX}${generationStamp(record.ts)}.jsonl`, count: 0 }
      }
      record.file = generationSink.name
      appendFileSync(join(GEN_DIR, generationSink.name), `${JSON.stringify(record)}\n`)
      generationSink.count += 1
      generations.unshift(record)
      if (generations.length > GEN_MEMORY_LIMIT) generations.length = GEN_MEMORY_LIMIT
      generationSignature = generationDirSignature()
    } catch (error) {
      ctx.logger.warn(`${PLUGIN_TAG}: generation log append failed (%s): %s`,
        describeError(error).name, describeError(error).message)
    }
  }

  /** 目录变了（用户在文件管理器里增删文件）就从磁盘重载内存缓存；写入游标一并重解析。 */
  function reconcileGenerations() {
    const signature = generationDirSignature()
    if (signature === generationSignature) return
    generations = loadGenerations()
    generationSignature = signature
    generationSink = null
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
   * @returns {Promise<number | null>} record 在会话日志里的 seq（定位到那一行的坐标）；写入器缺失或失败为 null。
   */
  async function persistQuip(session, record, timing = null) {
    const writeStartedAt = Date.now()
    try {
      const writer = await ensureWriter(session)
      if (writer.append === null) {
        persistence.failed += 1
        persistence.lastError = { name: 'NO_WRITER', message: 'no dsh-session module available', stack: null }
        return null
      }
      try {
        const seq = writer.append(session, RECORD_TYPE, record)
        persistence.appended += 1
        return typeof seq === 'number' ? seq : null
      } catch (error) {
        persistence.failed += 1
        persistence.lastError = describeError(error)
        ctx.logger.warn(`${PLUGIN_TAG}: plugin record append failed (%s: %s) — quip kept in memory only: %s`,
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
    return Math.max(4, Math.round(currentConfig(config).historyPerSession) || 32)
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
    list.push(entry)
    const limit = historyLimit()
    // 截断实际发生才标记：没截过就说明缓存从未缺过条目，补读没有依据也不必要
    if (list.length > limit) {
      while (list.length > limit) list.shift()
      incompleteSessions.add(sessionId)
    }
    broadcast(sessionId, entry)
    ctx.logger.debug(`${PLUGIN_TAG}: session %s turn %s quip "%s"`, sessionId, record.turn, entry.text)
  }

  /** 生成记录到 v1 会话记录，实时渲染与本机历史恢复都使用此形状。 */
  function quipRecord(trace) {
    return {
      v: RECORD_FORMAT_VERSION,
      turn: trace.turn,
      step: trace.step,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: trace.text }],
        source: trace.source === 'model'
          ? {
            kind: 'model',
            ...(trace.provider == null ? {} : { provider: trace.provider }),
            ...(trace.model == null ? {} : { model: trace.model }),
          }
          : { kind: FALLBACK_SOURCE_KIND },
        id: trace.messageId,
      },
      usage: trace.usage,
      request: {
        provider: trace.provider,
        model: trace.model,
        ...(trace.reasoningEffort == null ? {} : { reasoningEffort: trace.reasoningEffort }),
        temperature: trace.temperature,
      },
      after: { seq: trace.afterSeq, messageId: trace.afterMessageId, turnEndSeq: trace.turnEndSeq },
      plugin: {
        name: PLUGIN_TAG,
        purpose: CALL_PURPOSE,
        style: trace.style,
        source: trace.source,
        outcome: trace.outcome,
        routeSource: trace.routeSource,
        durationMs: trace.durationMs,
        // 无 provider 时未发起调用。发起过但没收到 finish chunk 时记 null。
        ...(trace.provider == null ? {} : { finish: trace.finishKind }),
        ...(trace.failure == null ? {} : { failure: failureSummaryOf(trace.failure) }),
      },
    }
  }
  /**
   * 从会话日志恢复一个会话的俏皮话（冷读：readSession 扫 plugin record）。
   * 顺带带回快照携带的会话 header（宿主的 `SessionLogSnapshot.session` 本身就是克隆的
   * header；拿不到时为 undefined）——`/quips` 的 `watch.subagent` 只在缓存 miss 真读了
   * 日志时顺手用它，绝不为了判断子代理额外读一次日志。
   * @returns {Promise<{ quips: Array<Record<string, unknown>>, header: unknown }>} 恢复的列表（可能为空）与快照 header。
   */
  async function restoreFromLog(sessionId) {
    const sessionQuery = ctx.get('sessionQuery')
    if (sessionQuery === undefined || typeof sessionQuery.readSession !== 'function') {
      return { quips: [], header: undefined }
    }
    try {
      const snapshot = await sessionQuery.readSession(sessionId)
      const events = Array.isArray(snapshot?.events) ? snapshot.events : []
      const restored = []
      for (const event of events) {
        // 结构不完整的落选：清除占位行、损坏行、未来版本
        if (!isCurrentQuipRecord(event)) continue
        const entry = quipEntry(event.data, event.time)
        if (entry.text !== '') restored.push(entry)
      }
      return { quips: restored, header: snapshot?.session }
    } catch (error) {
      ctx.logger.debug(`${PLUGIN_TAG}: restore from log failed: %s`, describeError(error).message)
      return { quips: [], header: undefined }
    }
  }

  /** 从独立生成记录恢复关闭会话写入时产生的尾注，最多多读一条判断是否还有历史。 */
  async function restoreLocalQuips(sessionId, header) {
    const byTurn = new Map()
    const limit = historyLimit() + 1
    for (const name of listGenerationFiles().reverse()) {
      let records
      const path = join(GEN_DIR, name)
      try {
        if (statSync(path).mtimeMs < header?.createdAt) continue
        records = parseGenerationFile(await readFile(path, 'utf8'), name)
      } catch { continue }
      for (let index = records.length - 1; index >= 0 && byTurn.size < limit; index--) {
        const trace = records[index]
        if (trace.writeSessionLog !== false || trace.session !== sessionId || trace.messageId == null || byTurn.has(trace.turn)) continue
        byTurn.set(trace.turn, quipEntry(quipRecord(trace), trace.ts + trace.durationMs))
      }
      if (byTurn.size >= limit) break
    }
    return [...byTurn.values()].reverse()
  }

  /** 按轮去重后保留展示顺序。会话记录和实时条目优先于独立生成记录。 */
  function mergeQuips(...lists) {
    const byTurn = new Map()
    for (const list of lists) {
      for (const entry of list) byTurn.set(entry.turn, entry)
    }
    return [...byTurn.values()].sort((left, right) => (left.time - right.time) || (left.turn - right.turn))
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

  /** 记录一轮完成的轻量摘要：先裁掉 `>= summary.turn` 的失效条目再追加，与 turn/start 清理构成双保险。 */
  function recordTurnSummary(sessionId, summary) {
    if (!summary || !Number.isInteger(summary.turn) || summary.turn < 0) return
    pruneTurnSummariesFrom(sessionId, summary.turn)
    const list = recentTurnSummaries.get(sessionId) ?? []
    list.push(summary)
    if (list.length > RECENT_SUMMARY_CACHE_LIMIT) list.splice(0, list.length - RECENT_SUMMARY_CACHE_LIMIT)
    recentTurnSummaries.set(sessionId, list)
  }

  /**
   * 取某会话当前轮次之前的最近 RECENT_CONTEXT_TURNS 条轻量前情摘要。
   * 仅在 `includeRecentContext` 开启时调用；内存不足且未冷读过时从会话日志补齐一次。
   * 冷读返回前若会话已 dispose（`isAborted()` 为真），直接放弃且不回写缓存，防止内存泄漏。
   * @param {string} sessionId - 会话 id。
   * @param {number} currentTurn - 当前轮次号。
   * @param {() => boolean} [isAborted] - 返回会话是否已在途关闭的探测函数。
   * @returns {Promise<Array<ReturnType<typeof summarizeTurnMaterial>>>}
   */
  async function recentSessionContext(sessionId, currentTurn, isAborted) {
    if (!Number.isInteger(currentTurn) || currentTurn <= 0) return []
    const expected = Math.min(Math.max(0, currentTurn - 1), RECENT_CONTEXT_TURNS)
    const existing = (recentTurnSummaries.get(sessionId) ?? []).filter((item) => item.turn < currentTurn)
    if (expected > 0 && !recentContextHydrated.has(sessionId) && existing.length < expected) {
      const sessionQuery = ctx.get('sessionQuery')
      if (sessionQuery !== undefined && typeof sessionQuery.readSession === 'function') {
        try {
          const snapshot = await sessionQuery.readSession(sessionId)
          if (isAborted?.() === true) return []
          const events = Array.isArray(snapshot?.events) ? snapshot.events : []
          const recovered = extractRecentTurnSummaries(events, currentTurn, RECENT_CONTEXT_TURNS, { redact: true })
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
      .slice(-RECENT_CONTEXT_TURNS)
  }

  /**
   * 历史去重段落的引导语（发给生成模型看）：连续几轮一个腔调很乏味，先把用过的摆出来。
   */
  const RECENT_QUIPS_PREAMBLE = '下面是本会话最近几轮已经用过的尾注，请换个切入点、句式和用词，不要与它们相似：'
  const RECENT_QUIPS_PREAMBLE_EN = 'Recent quips used in earlier turns of this session—pick a fresh angle, phrasing, and wording instead of repeating them:'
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
      const { quips: sessionQuips, header } = await restoreFromLog(sessionId)
      list = mergeQuips(await restoreLocalQuips(sessionId, header), sessionQuips)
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

  /**
   * 某会话此刻正在生成的 turn 列表（升序）。`generating` 的元素形如
   * `${sessionId}:${turn}`；会话 id 里也可能带冒号，按完整前缀切再解析数字。
   * @param {string} sessionId - 会话 id。
   * @returns {number[]}
   */
  function generatingTurnsOf(sessionId) {
    const prefix = `${sessionId}:`
    const turns = []
    for (const token of generating) {
      if (!token.startsWith(prefix)) continue
      const turn = Number(token.slice(prefix.length))
      if (Number.isFinite(turn)) turns.push(turn)
    }
    return turns.sort((a, b) => a - b)
  }

  /** 兜底池抽取。 */
  function fallbackQuip(styleId, lang = 'zh') {
    const pool = fallbackPoolOf(styleId, lang)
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
  function modelMetaOf(provider, model) {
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
    }
    return pending
  }

  /**
   * 决定本次调用传给 llm.stream 的 reasoningEffort。
   * `auto` = 该模型声明等级里最低的一个（efforts 按 adapter 从低到高排列；俏皮话不需要深思考）；
   * 其余按配置原样透传，由 adapter 校验。模型无等级信息时不传，走 provider 默认。
   * @returns {Promise<string | undefined>}
   */
  async function resolveReasoningEffort(route, configured) {
    if (route === null || typeof route.model !== 'string' || route.model === '') return undefined
    const meta = await modelMetaOf(route.provider, route.model)
    const efforts = meta?.efforts ?? []
    if (efforts.length === 0) return undefined
    if (typeof configured !== 'string' || configured === '' || configured === 'auto') return efforts[0].id
    return configured
  }

  /**
   * 生成一句俏皮话（fire-and-forget；所有异常吞掉并按配置降级）。
   * 每次尝试（含跳过与失败）都会记入生成过程记录。
   *
   * SSE 状态帧契约（与 client 侧约定）：进入时广播 `{ state: 'generating', turn }`；
   * 结束时若这次尝试**没有**推出 quip 帧（跳过、空输出且无兜底、失败且无兜底、被中止…）
   * 广播 `{ state: 'done', turn }`，推了 quip 帧则不再发 done。
   *
   * 会话关闭中止：session/disposed 会 abort 在途生成。被关闭中止的尝试结局沿用
   * `aborted`、失败码 `session-disposed`，不走兜底、不写会话日志（会话已关闭），
   * 生成过程记录照常落盘，并在关闭处理里同步补发 done 帧（已推出 quip 帧的除外，
   * 见 disposed 监听）。与超时中止（outcome `timeout`、失败码无、照常兜底）可区分。
   *
   * 已接受的毫秒级窗口：session/disposed 恰好落在「流已 resolve、续体还在排队」时，
   * disposedAbort 虽已置真，但这次尝试的代码已走过判定分支，会照常走 ok 路径、把
   * record 写进已关闭会话的日志。接受它：那条俏皮话在用户重新打开会话时反而能看到，
   * 无害，不值得为这个竞态加锁或回滚已写内容。
   *
   * @param {object} session - 宿主 Session 实例（用于写 plugin record）。
   * @param {import('./quip-lib.js').TurnMaterial} material - 本轮素材。
   */
  async function generate(session, material) {
    const sessionId = session.id
    const token = `${sessionId}:${material.turn}`
    if (generating.has(token)) return
    const conf = currentConfig(config)
    const effectiveLang = outputLanguageOf(conf.outputLanguage, sessionUiLanguages.get(sessionId))
    generating.add(token)
    // 状态帧：开跑先声明 generating；结束时若没推 quip 帧则补 done（见 finally）。
    // 没有订阅者时 broadcast 是空操作，发帧本身不花什么。
    broadcast(sessionId, { state: 'generating', turn: material.turn })
    const startedAt = Date.now()
    const timeoutMs = generationTimeoutMs(conf)
    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
    // 会话关闭也能中止在途生成：把 controller 按会话登记进 abortsInFlight，
    // session/disposed 时逐个 abort。关闭中止与超时中止必须可区分——超时路径先把
    // timedOut 置真再 abort，这里的 abort 监听据此判定本次中止的来源。
    let disposedAbort = false
    controller.signal.addEventListener('abort', () => {
      if (!timedOut) disposedAbort = true
    }, { once: true })
    // inFlight 是索引里的同一个对象：pushQuip 之后quipPushed 置真，session/disposed
    // 据此跳过已推出 quip 帧的生成（quip 帧本身就是终态，再补 done 就重复了）
    const inFlight = { controller, turn: material.turn, quipPushed: false }
    let sessionControllers = abortsInFlight.get(sessionId)
    if (sessionControllers === undefined) {
      sessionControllers = new Map()
      abortsInFlight.set(sessionId, sessionControllers)
    }
    sessionControllers.set(token, inFlight)
    // 跟随会话：会话当前选中的模型就是用户眼前看到的模型，用它生成口径一致；
    // 会话还没记录过选择时才回落到配置的 provider/model。
    const sessionSelection = conf.followSessionModel ? sessionModels.get(sessionId) : undefined
    const route = sessionSelection !== undefined
      ? { provider: sessionSelection.provider, model: sessionSelection.model }
      : resolveRoute(ctx, conf.provider, conf.model)
    // 思考等级：跟随会话时用会话选的等级；否则 auto 取模型可选的最低等级
    const reasoningEffort = sessionSelection?.reasoningEffort !== undefined
      ? sessionSelection.reasoningEffort
      : await resolveReasoningEffort(route, conf.reasoningEffort)
    /** 解析 auto 之前的等级：配置值，或跟随会话时会话选的等级（未指定则 null）。 */
    const configuredReasoningEffort = sessionSelection !== undefined
      ? (sessionSelection.reasoningEffort ?? null)
      : conf.reasoningEffort
    // 该模型公布的等级、窗口与默认输出上限（resolveReasoningEffort 已查过同一份，这里走缓存）
    const modelMeta = route !== null && typeof route.model === 'string' && route.model !== ''
      ? await modelMetaOf(route.provider, route.model)
      : null
    /** 路由与思考等级解析完成的时刻（相对发起时刻）：之后的耗时都算模型的。 */
    const routeMs = Date.now() - startedAt
    // custom 风格若未填写有效提示词（例如直接改配置文件留空），显式回退到默认风格并如实记录风格，
    // 避免提示词走了默认风格而日志/去重仍写着 custom。
    const emptyCustomPrompt = conf.style === CUSTOM_STYLE_ID
      && (typeof conf.customPrompt !== 'string' || conf.customPrompt.trim() === '')
    if (emptyCustomPrompt) {
      ctx.logger.warn(`${PLUGIN_TAG}: style is "custom" but customPrompt is empty; falling back to "${DEFAULT_STYLE_ID}"`)
    }
    const effectiveStyle = emptyCustomPrompt ? DEFAULT_STYLE_ID : conf.style
    // 轻量前情（可选，默认关闭）：仅在开启时拉取本会话最近 3 轮的脱敏简短摘要，置于本轮素材之前。
    const recentSummaries = conf.includeRecentContext
      ? await recentSessionContext(sessionId, material.turn, () => disposedAbort)
      : []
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
      recentContext: recentContextText,
      lang: effectiveLang,
      appendix: recentQuips.length > 0 ? `${recentPreamble}\n${recentQuips.join('\n')}` : '',
    })
    /** 会话日志写入的 promise：拿到 seq 后回填 trace.recordSeq，再落生成记录。 */
    let persisted = null
    /** 生成过程记录（成功与失败都记；恢复查看器用）。不设字数限制：要大要全。 */
    const trace = {
      ts: startedAt,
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
      /** 路由来源：session（跟随会话选择）/ config（回落到固定配置）。 */
      routeSource: sessionSelection !== undefined ? 'session' : 'config',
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
       * 耗时明细（毫秒）。除 rebuildMs / persistMs 是各自操作自身的耗时外，都相对发起时刻 ts：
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
    try {
      let text = ''
      let source = 'fallback'
      if (disposedAbort) {
        // 会话已关闭，流还没起就中止：结局沿用 aborted，失败码 session-disposed。
        // text 恒空且不走兜底（见下），也就不会往已关闭的会话日志写 record。
        trace.outcome = 'aborted'
        trace.failure = { code: 'session-disposed', message: 'session disposed during generation' }
        trace.error = withFailure('generation aborted', trace.failure)
      } else if (route !== null) {
        try {
          const streamStartedAt = Date.now()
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
            // 长度约束只靠系统提示（曾经硬编码 128，带思考的模型思考没结束就被截断）。
            temperature: conf.temperature,
            signal: controller.signal,
            sessionId,
          }), controller.signal)
          // 流内的耗时相对流发起时刻；换算成相对 trace.ts（发起时刻），各项才能直接对照
          const streamOffsetMs = streamStartedAt - startedAt
          const relative = (ms) => (ms === null ? null : streamOffsetMs + ms)
          trace.usage = snapshotJsonValue(result.usage)
          trace.rawText = result.rawText
          trace.reasoningText = result.reasoningText
          trace.chunks = result.chunks
          trace.timing.firstChunkMs = relative(result.timing.firstChunkMs)
          trace.timing.firstTextMs = relative(result.timing.firstTextMs)
          trace.timing.streamMs = relative(result.timing.streamMs)
          trace.finishKind = result.finishKind
          trace.failure = snapshotJsonValue(result.failure)
          trace.replayState = snapshotJsonValue(result.replayState)
          // 模型原文只去首尾空白：用户要求看到的就是模型真实输出的内容，不再剥引号、不再截首行
          const modelText = result.rawText.trim()
          if (result.abortedBySignal) {
            if (disposedAbort) {
              // 会话关闭触发的中止（不是超时）：已收到的部分输出同样不展示
              trace.outcome = 'aborted'
              trace.failure = { code: 'session-disposed', message: 'session disposed during generation' }
              trace.error = withFailure('generation aborted', trace.failure)
            } else {
              // 插件自己的超时信号先打断：finish 与之后的 usage 都拿不到，照实记 null
              trace.outcome = 'timeout'
              trace.error = `generation exceeded ${timeoutMs} ms`
            }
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
            // 模型自己判定素材不足：尊重它，不用兜底池；哨兵原文留在 text 里供面板查看。
            trace.outcome = 'skip'
            trace.source = 'skip'
            trace.text = modelText
            return
          } else if (modelText !== '') {
            // 正常停 / tool-calls / max-tokens / 流没有 finish 就结束（宿主自己的组装器也按 stop 对待）：
            // 有文本就是 ok，原样展示。max-tokens 实际碰不到——请求不传上限，尾注约 30 token。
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
      } else {
        trace.outcome = 'no-provider'
        trace.source = 'no-provider'
        trace.error = 'no registered llm provider'
      }
      // 会话已关闭时不再兜底：用户已经看不到这个会话，写一条兜底 record 进已关闭的
      // 会话日志没有意义。其余失败路径照旧兜底，不丢轮。
      if (text === '' && conf.fallback && !disposedAbort) {
        text = fallbackQuip(effectiveStyle, effectiveLang)
        source = route === null ? 'no-provider' : 'fallback'
      }
      if (text !== '') {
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
        const record = quipRecord(trace)
        pushQuip(sessionId, record)
        // quip 帧已在 pushQuip 里同步广播给订阅者：从这一刻起这次尝试有了终态帧，
        // session/disposed 不再为它补 done（索引里是同一个 inFlight 对象，直接可见）
        inFlight.quipPushed = true
        if (conf.writeSessionLog) persisted = persistQuip(session, record, trace.timing)
      }
    } finally {
      if (trace.durationMs === 0) trace.durationMs = Date.now() - startedAt
      trace.timedOut = timedOut
      // 等 record 真正落进会话日志、拿到 seq 再记生成过程：面板靠 recordSeq 定位到会话文件的那一行。
      // persistQuip 自己吞错并返回 null，这里的 await 只会等到「成功 seq」或「null」。
      if (persisted !== null) trace.recordSeq = await persisted
      recordGeneration(trace)
      clearTimeout(timer)
      generating.delete(token)
      // 从在途索引摘除（session/disposed 已清掉整个会话的条目时这里是空操作；
      // 再核对一次引用，避免误删同会话新一代任务刚建的索引）
      sessionControllers.delete(token)
      if (sessionControllers.size === 0 && abortsInFlight.get(sessionId) === sessionControllers) {
        abortsInFlight.delete(sessionId)
      }
      // 状态帧：这次尝试没有推出 quip 帧（跳过、空输出且无兜底、失败且无兜底、被中止…）
      // 就补一帧 done，前端的「生成中」徽标才有着落；推了 quip 帧本身就是终态，不再发 done
      if (!inFlight.quipPushed) broadcast(sessionId, { state: 'done', turn: material.turn })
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
    if (typeof sessionId !== 'string' || isSubagentSession(session)) return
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
      // Rewind / 分支回退防护：新轮次开始即裁掉缓存中 >= 该轮次的旧摘要，即使新轮次为空轮也不会复活旧分支
      if (Number.isInteger(material.turn) && material.turn >= 0) pruneTurnSummariesFrom(sessionId, material.turn)
      folding.set(sessionId, material)
      return
    }
    if (type === 'turn/end') {
      const material = folding.get(sessionId)
      if (material === undefined) {
        // 内存里没有这一轮的素材：插件在轮次中途重载 / 重启过（folding 被清空）。
        // 从会话日志把这轮的事件补折回来，否则这一轮的俏皮话就丢了。
        void rebuildMaterialFromLog(session, event.data?.turn).then((rebuilt) => {
          if (rebuilt !== null) finishTurn(session, rebuilt, event)
        })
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
    const interrupted = reason === 'aborted' || reason === 'interrupted'
    if (reason !== 'completed' && !(interrupted && conf.includeInterrupted)) {
      done()
      return
    }
    if (!materialWorthQuip(material)) {
      done()
      return
    }
    void generate(session, material)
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
   * @param {unknown} turn - 本轮轮次号。
   * @returns {Promise<import('./quip-lib.js').TurnMaterial | null>} 补折后的素材；日志不可读或找不到本轮时为 null。
   */
  async function rebuildMaterialFromLog(session, turn) {
    if (!Number.isInteger(turn)) return null
    const sessionQuery = ctx.get('sessionQuery')
    if (sessionQuery === undefined || typeof sessionQuery.readSession !== 'function') return null
    const rebuildStartedAt = Date.now()
    try {
      const snapshot = await sessionQuery.readSession(session.id)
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
      // 轮次中途重载补折已读过会话日志：若前情开关开启且尚未冷读，顺手复用同一份 events 预热缓存，避免二次读盘
      if (currentConfig(config).includeRecentContext && !recentContextHydrated.has(session.id)) {
        const recovered = extractRecentTurnSummaries(events, turn, RECENT_CONTEXT_TURNS, { redact: true })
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
    // 先中止该会话所有在途生成：会话没了，在途尝试不该再往它的会话日志写 record，
    // 也不该再走兜底（用户已经看不到这个会话）。这里同步补发 done 帧——此刻订阅者
    // 还在，能收到；各次生成自己的 finally 之后也会广播 done，但那时订阅者已被清掉，
    // 天然不会重复。已经推出 quip 帧的尝试不再补（quip 帧就是终态，与 generate 自己
    // 的 finally 同一口径）。abort 的同步监听会把该次生成标成关闭中止（失败码
    // session-disposed）。
    const controllers = abortsInFlight.get(sessionId)
    if (controllers !== undefined) {
      for (const { controller, turn, quipPushed } of controllers.values()) {
        controller.abort()
        if (!quipPushed) broadcast(sessionId, { state: 'done', turn })
      }
      abortsInFlight.delete(sessionId)
    }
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

    // 路由注册必须挂 ctx.effect：entry 重载（dispose 旧 ctx）时先撤销旧路由，
    // 新实例重新注册；否则 webServer 报 duplicate exact route 且新实例激活失败。
    const routeDisposers = []
    const addRoute = (route) => {
      routeDisposers.push(webServer.register(route))
    }

    // health 与 status 匿名：它们只暴露运行态与配置目录，不含用户数据；
    // 进程外（curl、诊断脚本）必须能读到持久化诊断，否则失败又会不可见。
    addRoute({
      kind: 'exact',
      path: `${API_PREFIX}/health`,
      auth: 'anonymous',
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
              && persistence.instanceMatch !== 'mismatch' && persistence.failed === 0),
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
        }
        const conf = currentConfig(config)
        const limit = historyLimit()
        let list = quips.get(sessionId)
        if (list === undefined || (list.length < limit && incompleteSessions.has(sessionId))) {
          const { quips: sessionQuips, header } = await restoreFromLog(sessionId)
          if (header !== undefined) {
            subagentBySession.set(sessionId, isSubagentHeader(header))
            // 冷会话有可验证的 header 即可保存语言，优先保留期间已收到的活会话上报。
            if (reportsLanguage && !sessionUiLanguages.has(sessionId)) {
              sessionUiLanguages.set(sessionId, uiLanguage)
            }
          }
          const localQuips = await restoreLocalQuips(sessionId, header ?? opened?.header)
          list = mergeQuips(localQuips, sessionQuips, quips.get(sessionId) ?? [])
          incompleteSessions.delete(sessionId)
        }
        if (list.length > limit) {
          list = list.slice(-limit)
          incompleteSessions.add(sessionId)
        }
        quips.set(sessionId, list)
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
        reconcileGenerations()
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
      auth: 'anonymous',
      handler: async (req, res) => {
        const conf = currentConfig(config)
        const providers = []
        for (const id of providerIds(ctx)) {
          const entry = { id, models: [] }
          try {
            const models = await ctx.llm.listModels(id)
            const ids = (Array.isArray(models) ? models : [])
              .map((item) => (item && typeof item === 'object' ? { id: item.id ?? item.model ?? item.name, name: item.name } : { id: item, name: undefined }))
              .filter((item) => typeof item.id === 'string' && item.id !== '')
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
          } catch { /* 单个 provider 失败不拖垮整个目录 */ }
          providers.push(entry)
        }
        /**
         * 记录目录的真实路径：面板「打开记录文件夹」把它交给宿主在系统文件管理器里打开。
         * 必须 realpath——宿主要求路径解析后与传入值一致，符号链接会被拒；目录不可用时为 null（按钮禁用）。
         */
        let dataDir = null
        try {
          mkdirSync(GEN_DIR, { recursive: true })
          dataDir = realpathSync(GEN_DIR)
        } catch { /* 目录不可用：面板按钮禁用 */ }
        /**
         * 每个内置风格的完整系统提示词（key = 风格 id）。值与 generate() 的口径一致：
         * `buildSystemPrompt(id, '', { maxChars: conf.maxChars, lang })`——customPrompt 传空串
         * 是因为内置风格不用它；maxChars 取当前生效配置，改配置后再次请求值即跟着变。
         * 不含 custom：它的提示词就是用户在设置卡里编辑的 customPrompt 本身，没有预设可展示。
         * 每次请求现算、不缓存：配置是 volatile 的，缓存会把旧的字数上限展示给用户。
         * client 把它渲染成设置卡风格行正下方的只读文本块。
         */
        const reqUiLanguage = paramOf(req, 'uiLanguage')
        const autoLanguage = outputLanguageOf('auto', reqUiLanguage)
        const promptLang = conf.outputLanguage === 'auto' ? autoLanguage : conf.outputLanguage
        const stylePrompts = {}
        const stylePromptsByLang = { zh: {}, en: {} }
        for (const id of STYLE_IDS) {
          stylePromptsByLang.zh[id] = buildSystemPrompt(id, '', { maxChars: conf.maxChars, lang: 'zh' })
          stylePromptsByLang.en[id] = buildSystemPrompt(id, '', { maxChars: conf.maxChars, lang: 'en' })
          stylePrompts[id] = stylePromptsByLang[promptLang][id]
        }
        const outputRulesByLang = {
          zh: buildOutputRules({ maxChars: conf.maxChars, lang: 'zh', forceLanguage: true }),
          en: buildOutputRules({ maxChars: conf.maxChars, lang: 'en', forceLanguage: true }),
        }
        const outputRulesAutoByLang = {
          zh: buildOutputRules({ maxChars: conf.maxChars, lang: 'zh', forceLanguage: false }),
          en: buildOutputRules({ maxChars: conf.maxChars, lang: 'en', forceLanguage: false }),
        }
        const outputRules = conf.outputLanguage === 'auto'
          ? outputRulesAutoByLang[autoLanguage]
          : outputRulesByLang[conf.outputLanguage]
        sendJson(res, 200, {
          config: conf,
          providers,
          styles: STYLE_IDS.concat([CUSTOM_STYLE_ID]),
          outputLanguages: OUTPUT_LANGUAGES,
          autoLanguage,
          stylePrompts,
          stylePromptsByLang,
          outputRules,
          outputRulesByLang,
          outputRulesAutoByLang,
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
          const allowed = ['enabled', 'style', 'outputLanguage', 'customPrompt', 'followSessionModel', 'provider', 'model', 'reasoningEffort', 'maxChars', 'temperature', 'timeoutSeconds', 'includeInterrupted', 'includeReasoning', 'includeRecentContext', 'redact', 'writeSessionLog', 'fallback', 'historyPerSession']
          const next = {}
          for (const key of allowed) {
            if (Object.prototype.hasOwnProperty.call(patch, key)) next[key] = patch[key]
          }
          if (Object.keys(next).length === 0) {
            sendJson(res, 400, { error: 'no recognized fields' })
            return
          }
          if ('outputLanguage' in next && !OUTPUT_LANGUAGES.includes(next.outputLanguage)) {
            sendJson(res, 400, { error: `outputLanguage must be one of: ${OUTPUT_LANGUAGES.join(', ')}` })
            return
          }
          if ('includeRecentContext' in next && typeof next.includeRecentContext !== 'boolean') {
            sendJson(res, 400, { error: 'includeRecentContext must be a boolean' })
            return
          }
          if ('writeSessionLog' in next && typeof next.writeSessionLog !== 'boolean') {
            sendJson(res, 400, { error: 'writeSessionLog must be a boolean' })
            return
          }
          // custom 风格不允许保存空提示词：否则运行时只能静默回退成其他风格，导致配置与行为不一致
          const cur = currentConfig(config)
          const effectiveStyle = 'style' in next ? next.style : cur.style
          const effectiveCustomPrompt = 'customPrompt' in next ? next.customPrompt : cur.customPrompt
          if (effectiveStyle === CUSTOM_STYLE_ID
            && (typeof effectiveCustomPrompt !== 'string' || effectiveCustomPrompt.trim() === '')) {
            sendJson(res, 400, { error: 'customPrompt must not be empty when style is custom' })
            return
          }
          // 超时秒数必须是数字并落在合法范围内（设置卡已夹过，这里是接口自己的兜底）
          if ('timeoutSeconds' in next) {
            if (typeof next.timeoutSeconds !== 'number' || !Number.isFinite(next.timeoutSeconds)) {
              sendJson(res, 400, { error: 'timeoutSeconds must be a number' })
              return
            }
            next.timeoutSeconds = clampTimeoutSeconds(next.timeoutSeconds)
          }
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
