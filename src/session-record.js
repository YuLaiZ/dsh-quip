import { createRequire } from 'node:module'
import { join, dirname } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { failureSummaryOf } from './llm-stream.js'

/** 插件标识（SSE/JSON 负载与日志前缀）。 */
export const PLUGIN_TAG = 'dsh-quip'
/** 会话日志里的 record 类型。`plugin:` 前缀 + 全小写段语法，带 `ignorable` 标记。 */
export const RECORD_TYPE = 'plugin:dsh-quip/quip'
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
 * - message.source.kind 说的是「谁产生了这句话」：模型生成（含直接展示的跳过哨兵）→ model（带 provider/model）；
 *   兜底句 → 插件自有 producer kind（见 FALLBACK_SOURCE_KIND），不挂任何模型归属
 * - after = { seq, messageId, turnEndSeq }：钉回所评论的那条 assistant/message 与 turn/end
 * - plugin = { name, purpose, style, source, outcome, routeSource, durationMs, finish?, failure? }：
 *   source 标文本来源（model / skip / fallback / no-provider），outcome 标模型调用的结局（ok / skip / empty /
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
export const CALL_PURPOSE = 'dsh-quip/generate'
/** plugin record 类型语法（与 dsh-session 的 PLUGIN_RECORD_TYPE 一致）。 */
const PLUGIN_RECORD_TYPE_RE = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/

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
 * 列出宿主会话模块的候选 URL，按可信度排序、按 URL 去重（同一文件只收一次）。
 *
 * DSH 0.2.3-alpha.3+ 已把 `Session` 类与 `appendPluginRecord` 迁到
 * `@deepseek-ai/dsh-session-store`，`@deepseek-ai/dsh-session` 退为纯定义库、
 * 不再导出 `appendPluginRecord`。因此新包候选排在旧包之前：0.3+ 命中新包；
 * 0.2.x 环境解析不到新包，自然落到旧包候选，两代布局同时兼容。
 * 实测（2026-11-23）：宿主主进程里**没有** `DSH_INSTALL_DIR`——它只是 DSH 为
 * shell 工具子进程注入的变量。因此这里的候选在宿主内通常为空，只能作为
 * 有该变量时的补充；首选候选由 {@link probeHostSessionUrl} 直接探测得到。
 * 宿主安装目录下 `@deepseek-ai/dsh-session(-store)` 曾实测为真实目录（扁平打包，
 * 无 .pnpm）；打包若改为链接式布局，`require.resolve` 仍按 realpath 命中，直拼
 * 候选保留链接路径，两者 URL 不同、各自可用。
 * @returns {Array<{ label: string, url: string }>}
 */
export function candidateSessionModules() {
  const installDir = process.env.DSH_INSTALL_DIR
  if (typeof installDir !== 'string' || installDir === '') return []
  const out = []
  const seen = new Set()
  const push = (label, url) => {
    if (seen.has(url)) return
    seen.add(url)
    out.push({ label, url })
  }
  let hostRequire = null
  try { hostRequire = createRequire(join(installDir, 'package.json')) } catch { /* 退到直接拼路径 */ }
  const scopeDir = dirname(installDir)
  // 每个包先经 require.resolve（realpath，最可信），再退到直接拼路径；同一包的
  // 两个候选解析到同一文件时去重，只保留 resolve 版本。
  const packages = [
    { name: '@deepseek-ai/dsh-session-store', dir: 'dsh-session-store', resolveLabel: 'host-store-resolve', asarLabel: 'host-store-asar' },
    { name: '@deepseek-ai/dsh-session', dir: 'dsh-session', resolveLabel: 'host-resolve', asarLabel: 'host-asar' },
  ]
  for (const { name, dir, resolveLabel, asarLabel } of packages) {
    if (hostRequire !== null) try {
      push(resolveLabel, pathToFileURL(hostRequire.resolve(name)).href)
    } catch { /* 解析失败：退到直接拼路径 */ }
    push(asarLabel, pathToFileURL(join(scopeDir, dir, 'lib', 'index.js')).href)
  }
  return out
}

/**
 * 探测宿主 Session 实例的方法定义在哪个源文件。
 * 原理：`session.append(null)` 会在 `#appendEvents` 读取 `null.length` 时抛出
 * TypeError——这发生在 `publicationEntry()` 之后、任何日志修改之前，被拒的
 * 追加不改变日志。用 `Error.prepareStackTrace` 读 CallSite 的脚本 URL 即得
 * 宿主模块的真实 URL。这是诊断「两个模块实例」的唯一进程内手段。
 * 脚本匹配用 `/dsh-session/` 子串：它同时覆盖 0.3+ 的
 * `@deepseek-ai/dsh-session-store`（`Session` 类与 `appendPluginRecord` 的现居地）
 * 与 0.2.x 的 `@deepseek-ai/dsh-session`，不必按宿主版本放宽正则。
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
 * 候选顺序：探测到的宿主模块（`host-probed`）优先，其后是 {@link candidateSessionModules}
 * 的 0.3+ 新包与 0.2.x 旧包候选。逐个候选 import：没有导出 `appendPluginRecord` 的
 * （如 0.3.x 的空壳 `@deepseek-ai/dsh-session`）或 import 失败的都平滑跳过，
 * 直到命中真实导出，首个命中的胜出。
 * 每个候选记录可用性与「是否就是宿主模块实例」的比对结果；比对依据是探测到的
 * 宿主 Session 源 URL 与候选 URL 规范化后是否同一文件（探测不到时为 `unverified`），
 * 完整报告保留在 `candidates` 里供 health 端点诊断。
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

/** 生成记录到 v1 会话记录，实时渲染与本机历史恢复都使用此形状。 */
export function buildQuipRecord(trace) {
  return {
    v: RECORD_FORMAT_VERSION,
    turn: trace.turn,
    step: trace.step,
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: trace.text }],
      source: (trace.source === 'model' || trace.source === 'skip')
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
