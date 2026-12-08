/**
 * 俏皮话的素材工具：事件折叠与脱敏。
 *
 * 「素材」是喂给生成模型的一轮上下文：用户这轮的发言、助手的回复、工具调用统计与轮次时长。
 * 全部来自已提交的 `session/event` 流，不回读会话日志；工具**结果**永不进素材（最可能携带
 * 文件内容与环境输出），只有工具名与次数。
 *
 * 用户发言、回复正文、思考过程都**逐字原样**、不做任何字数截断（只去首尾空白，按脱敏开关
 * 做替换）。思考只取本轮第一条与最后一条非空的：是否带进素材由设置项 `includeReasoning`
 * 决定（渲染时决定），折叠时两条总是记下。
 */

import { COMMON_PROMPTS } from './styles.js'

/** key 只有紧邻凭据限定词才敏感，保留 cacheKey 等普通键。 */
const KEY_QUALIFIERS = new Set(['api', 'access', 'auth', 'secret', 'private', 'signing', 'encryption', 'license'])
const CREDENTIAL_WORDS = new Set(['token', 'secret', 'password', 'passwd', 'authorization', 'credential', 'cookie'])
const PATH_COMPATIBLE_CREDENTIALS = new Set(['token', 'credential'])
const CHINESE_CREDENTIAL_KEY = /^(?:密码|密钥|口令|令牌|私钥|凭据)$/
const COMPOUND_CREDENTIAL = /(?:token|secret|password|passwd|authorization|credential|cookie)$/
const METADATA_SUFFIX = /^(?:count|size|len|length|max|min|ttl|timeout|days|limit|enabled|cache|type|name|prefix|file|path|dir)$/
const LOCAL_FILE_PATH = /^(?:\.{1,2}[/\\]|~\/|[A-Za-z]:[/\\]|\/(?:home|Users|var|etc|tmp|opt|usr|root|private|srv|app|data|workspace|mnt|secrets|run)\/)/
const HTTP_HEADER_NAME = /^(?:authorization|Authorization|AUTHORIZATION|cookie|Cookie|COOKIE|(?:x|set|www|proxy|sec)(?:-[a-z]{1,16}){1,4}|(?:X|[A-Z]{2,16}|[A-Z][a-z]{1,15})(?:-(?:[A-Z]{2,16}|[A-Z][a-z]{1,15})){1,4})$/
const AUTH_MODES = new Set([
  'none', 'off', 'on', 'auto', 'enabled', 'disabled', 'required', 'optional', 'anonymous', 'public', 'private',
  'basic', 'bearer', 'digest', 'token', 'jwt', 'oauth', 'oauth2', 'oidc', 'saml', 'apikey', 'api_key', 'api-key',
  'login', 'plain', 'ntlm', 'negotiate', 'kerberos', 'mtls', 'cert', 'pam', 'ldap', 'trust', 'peer', 'ident',
  'md5', 'sha256', 'cram-md5', 'scram-sha-256', 'scram-sha-512',
])

function isSensitiveKey(key, value) {
  const literal = value.replace(/^(["'`])([\s\S]*)\1$/, '$2')
  if (/^(?:true|false|yes|no|null|undefined)$/i.test(literal)) return false
  const parts = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[_-]+|\s+/)
    .map((part) => part.replace(/(key|token|secret|password|passwd|authorization|credential|cookie)s$/, '$1'))
  const suffix = parts.at(-1)
  if (METADATA_SUFFIX.test(suffix)) return false
  if (suffix === 'header' && HTTP_HEADER_NAME.test(literal)) return false
  if (/^cookies$/i.test(key) && /^\d{1,3}$/.test(literal)) return false
  if (CHINESE_CREDENTIAL_KEY.test(key)) return true
  if (suffix === 'auth') return !AUTH_MODES.has(literal.toLowerCase())
  if (suffix === 'header' && parts.includes('auth')) return true
  let credentialKey = false
  for (const [index, part] of parts.entries()) {
    if ((part === 'key' && KEY_QUALIFIERS.has(parts[index - 1]))
      || (part.endsWith('key') && KEY_QUALIFIERS.has(part.slice(0, -3)))) return true
    const credential = CREDENTIAL_WORDS.has(part) ? part : COMPOUND_CREDENTIAL.exec(part)?.[0]
    if (credential === undefined) continue
    if (suffix === 'header' || !PATH_COMPATIBLE_CREDENTIALS.has(credential)) return true
    if (credential === 'credential' || !/^\d+$/.test(literal)) credentialKey = true
  }
  return credentialKey && !LOCAL_FILE_PATH.test(literal)
}

const TITLE_CASE_WORD = /^[A-Z][a-z]+$/
const hasCredentialCharacters = (value) => /[^A-Za-z]/.test(value) || (/[a-z]/.test(value) && /[A-Z]/.test(value))

function isBasicCredential(value) {
  if (/^[a-z]+$/.test(value) || TITLE_CASE_WORD.test(value)) return false
  if (value.endsWith('=') || (value.length >= 12 && /[^A-Z]/.test(value))) return true
  // 短凭据也可能有效，例如 dTpw 解码为 u:p。
  return /^[^:\x00-\x1f\x7f]*:[^\x00-\x1f\x7f]*$/.test(Buffer.from(value, 'base64').toString('latin1'))
}

/**
 * 脱敏按 URL userinfo、凭据键值、已知凭据格式和带上下文的长串做模式匹配。
 * URL 保留用户名和 @ 后的地址；键值保留键名、分隔符及下标，替换整个匹配值。
 * 引号值支持单行闭合与反斜杠转义。裸值遇空白、标点或非 ASCII 即停止，
 * 因此无引号的多词值只处理首段，非 ASCII 开头的裸值、Markdown 表格及 YAML 多行值
 * 也可能无法识别。长十六进制与 base64 需邻接凭据词，独立的 40 位十六进制 SHA 放过；
 * 保留文件路径字段和 token / credential 键下有明确路径特征的值。替换结果可重复脱敏。
 * @param {string} text - 原文。
 * @returns {string}
 */
export function redactSecrets(text) {
  if (typeof text !== 'string' || text === '') return ''
  let out = ''
  let copied = 0
  // 同一次扫描优先匹配 URL userinfo，避免把用户名误当作凭据键并吞掉主机。
  // 非凭据键只跳过键本身，让 URL 查询串等值内部的键仍可匹配。
  const credentials = /(\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^:/@?#\s"'<>]*:)(?:\[redacted\]|[^/?#\s"'<>]*)(@)|(\b[A-Za-z0-9][A-Za-z0-9_-]*|密码|密钥|口令|令牌|私钥|凭据)([ \t]*(?:["'][ \t]*\]?[ \t]*)?[=:：][ \t]*)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|`(?:[^`\\\r\n]|\\.)*`|["'`][^\s"'`,;&|)\]}\u0080-\uFFFF]+|(?:[Bb]earer|[Bb]asic)[ \t]+(?![^\s"'`,;&|)\]}:：\u0080-\uFFFF]+[:：])[^\s"'`,;&|)\]}\u0080-\uFFFF]+|[^\s"'`,;&|)\]}\u0080-\uFFFF]+)/gi
  let match
  while ((match = credentials.exec(text)) !== null) {
    const [, userinfo, at, key, separator, value] = match
    if (userinfo !== undefined) {
      out += text.slice(copied, match.index) + userinfo + '[redacted]' + at
    } else if (isSensitiveKey(key, value)) {
      // 裸占位符的 ] 属于值本身，重跑时一并消费。
      if (value.endsWith('[redacted') && text[credentials.lastIndex] === ']') credentials.lastIndex += 1
      out += text.slice(copied, match.index) + key + separator + '[redacted]'
    } else {
      credentials.lastIndex = match.index + key.length
      continue
    }
    copied = credentials.lastIndex
  }
  out += text.slice(copied)
  return out
    .replace(/-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?-----END \1-----/g, '[redacted]')
    .replace(/\b((?:ssh-(?:rsa|dss|ed25519)|ecdsa-sha2-nistp(?:256|384|521)))[ \t]+[A-Za-z0-9+/]{16,}={0,2}/g, '$1 [redacted]')
    .replace(/\b(?:(?:(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|xox[baprs])[_-]|github_pat_)[A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{16,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*)\b/g, '[redacted]')
    .replace(/\b(Bearer[ \t]+)([A-Za-z0-9._~+/-]{8,}={0,2})(?![A-Za-z0-9._~+/=-]|[ \t]*[:：])/gi,
      (whole, scheme, value) => {
        const word = value.replace(/\.+$/, '')
        return !TITLE_CASE_WORD.test(word) && hasCredentialCharacters(word) ? scheme + '[redacted]' : whole
      })
    .replace(/\b(Basic[ \t]+)((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==))(?![A-Za-z0-9+/=])/gi,
      (whole, scheme, value) => isBasicCredential(value) ? scheme + '[redacted]' : whole)
    .replace(/(?<![\w-])((?:key|tokens?|secrets?|auth|passwords?|credentials?|apikey|sign)(?:[ \t]*[:=：][ \t]*|[ \t]+))([A-Za-z0-9+][A-Za-z0-9+/]{31,}={0,2})(?![\w+/=.-])/gi,
      (whole, context, value) => {
        if (/^tokens?\b/i.test(context) && /^\d+$/.test(value)) return whole
        if (/^[a-f0-9]{32,}$/i.test(value)) return context + '[redacted]'
        return value.length >= 40 ? context + '[redacted]' : whole
      })
}

/**
 * 从消息 content 块里提取指定类型的纯文本（默认可见正文；`'reasoning'` 取思考过程）。
 * @param {ReadonlyArray<{type: string, text?: string}> | undefined} content - 消息内容块。
 * @param {'text' | 'reasoning'} [kind] - 要提取的块类型。
 * @returns {string} 拼接文本。
 */
export function textOf(content, kind = 'text') {
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (block && block.type === kind && typeof block.text === 'string') out += block.text
  }
  return out
}

/** 一轮素材的折叠态（host 侧按 sessionId 持有，turn 结束取走）。 */
export function freshTurnMaterial() {
  return {
    turn: -1,
    /** 本轮最后一个 step 号（来自 step/end）；没有 step 事件时为 0。 */
    step: 0,
    startedAt: 0,
    /** turn/end 事件的 time；实时折叠在收到 turn/end 时记下，轮次尚未结束时为 0。 */
    endedAt: 0,
    /** 本轮真人发言全文；多条（含用户中途插话 steer）用换行连接。 */
    userText: '',
    /** 按时间顺序记录本轮每条非空真人发言，用于渲染时区分首条发言与中途补充。 */
    userMessages: [],
    /** 各步可见正文，按时间：{ step, text }。step 来自 assistant/message 的 data.step，没有则为 null。 */
    assistantSteps: [],
    /** 本轮第一条 / 最后一条 trim 后非空的思考：{ step, text }；没有则为 null。 */
    firstReasoning: null,
    lastReasoning: null,
    toolCalls: 0,
    /** 工具名 → 调用次数，按首次出现的顺序（Map 保持插入序）。 */
    toolCounts: new Map(),
    steps: 0,
    endedReason: '',
    /**
     * 本轮最后一条 assistant/message 的日志 seq 与 message.id：quip 在它之后生成，
     * record 用这两个值把每条俏皮话钉回它所评论的那条实际回复上。没有则为 null。
     */
    lastAssistantSeq: null,
    lastAssistantMessageId: null,
    /** turn/end 的日志 seq（quip 的直接前驱事件）；没有则为 null。 */
    turnEndSeq: null,
  }
}

/**
 * 把一个已提交事件折叠进素材（纯函数式追加，返回同一对象便于链式调用）。
 * 未知事件被忽略；`assistant/message` 的 interrupted 前缀同样计入（那是
 * 实际发出去的可见内容）。
 * @param {ReturnType<freshTurnMaterial>} material - 素材累积器。
 * @param {{ type: string, time?: number, data: any }} event - 会话事件。
 * @param {{ redact?: boolean }} [options] - 脱敏开关，折叠时读取，对之后折叠的事件生效；未传按开处理。
 * @returns {ReturnType<freshTurnMaterial>} 同一素材对象。
 */
export function foldEvent(material, event, options = {}) {
  if (!event || typeof event.type !== 'string') return material
  const data = event.data ?? {}
  const clean = options.redact === false ? (text) => text : redactSecrets
  switch (event.type) {
    case 'turn/start':
      material.turn = data.turn ?? material.turn
      material.startedAt = typeof event.time === 'number' ? event.time : material.startedAt
      return material
    case 'user/message': {
      // 只收真人输入；runtime-context / goal 等注入不是「用户发言」，
      // 但 steer（用户中途插话）source.kind 是 'user'，会被一并收进来，合理。
      if (data.source && data.source.kind !== 'user') return material
      const text = clean(textOf(data.content)).trim()
      if (text === '') return material
      if (Array.isArray(material.userMessages)) material.userMessages.push(text)
      material.userText = material.userText === '' ? text : material.userText + '\n' + text
      return material
    }
    case 'assistant/message': {
      material.steps += 1
      // 锚点：记下这条回复在日志里的位置与 id，quip 的 record.after 指向它
      if (Number.isSafeInteger(event.seq)) material.lastAssistantSeq = event.seq
      if (typeof data.message?.id === 'string' && data.message.id !== '') {
        material.lastAssistantMessageId = data.message.id
      }
      const step = Number.isSafeInteger(data.step) ? data.step : null
      // 正文全文原样（只去首尾空白）
      const text = clean(textOf(data.message?.content)).trim()
      if (text !== '') material.assistantSteps.push({ step, text })
      // 思考：同样按开关脱敏（它比正文更可能复述文件内容与凭据）；只记第一条与最后一条非空的
      const reasoning = clean(textOf(data.message?.content, 'reasoning')).trim()
      if (reasoning !== '') {
        const entry = { step, text: reasoning }
        // 第一条只在还没有时记；最后一条每条都覆盖
        if (material.firstReasoning === null) material.firstReasoning = entry
        material.lastReasoning = entry
      }
      return material
    }
    case 'tool/call': {
      material.toolCalls += 1
      const name = typeof data.name === 'string' ? data.name : ''
      if (name !== '') material.toolCounts.set(name, (material.toolCounts.get(name) ?? 0) + 1)
      return material
    }
    case 'step/end':
      // 记录最后一个 step 号：quip 在 turn/end 后触发，record 用它 + 1 作槽位（见 index.js）
      if (typeof data.step === 'number' && data.step > material.step) material.step = data.step
      return material
    case 'turn/end':
      material.endedReason = data.reason?.kind ?? ''
      // 耗时的终点取 turn/end 自己的 time：renderMaterial 若退回 Date.now()，
      // 会把生成前的路由查询等开销一并算进本轮对话时长
      material.endedAt = typeof event.time === 'number' ? event.time : Date.now()
      if (Number.isSafeInteger(event.seq)) material.turnEndSeq = event.seq
      return material
    default:
      return material
  }
}

/**
 * 素材是否值得生成：完全空轮（用户没说话、助手没输出、没调工具）跳过。
 * @param {ReturnType<freshTurnMaterial>} material - 折叠后的素材。
 * @returns {boolean} 值得生成。
 */
export function materialWorthQuip(material) {
  return material.userText !== '' || material.assistantSteps.length > 0
    || material.firstReasoning !== null || material.toolCalls > 0
}

const MATERIAL_INSTRUCTIONS = Object.values(COMMON_PROMPTS).flatMap((prompts) =>
  [prompts['material-closing'], prompts['recent-quips-preamble']])
const MATERIAL_HEADING = /^(?:【(?:本轮(?:用户发言|助手回复|工具使用|耗时|体量|助手思考过程)|最近几轮前情|中途补充)[】（]|\[(?:User message|Mid-turn follow-up|Assistant repl(?:y|ies)|Tools used|Turn duration|Turn scale|Assistant reasoning|Recent turn context)(?:\]| \()|-\s+(?:第\s+\d+\s*轮|Turn\s+\d+\b))/

/** 引用正文中与素材标题、前情条目或固定指令同形的行。 */
function quoteMaterialHeadings(text) {
  return text.replace(/^[^\r\n]+/gm, (line) => {
    const content = line.trimStart()
    return MATERIAL_HEADING.test(content) || MATERIAL_INSTRUCTIONS.some((instruction) => content.startsWith(instruction))
      ? '> ' + line : line
  })
}

/** 「第 N 步：正文」或「Step N: text」；没有步号时只有正文。 */
function stepLabel(step, text, lang = 'zh') {
  const body = quoteMaterialHeadings(text)
  if (step === null) return body
  return lang === 'en' ? `Step ${step}: ${body}` : `第 ${step} 步：${body}`
}

/** 轻量前情默认最多携带的前序轮数。 */
export const RECENT_CONTEXT_TURNS = 3
/** 中断轮次承接时，除紧邻中断轮外最多额外向前追溯的轮数。 */
export const INTERRUPTED_CONTEXT_MAX_EXTRA_TURNS = 2
/** 中断轮次承接向前追溯时，相邻两轮允许的最大时间间隔（10 分钟）。 */
export const INTERRUPTED_CONTEXT_MAX_GAP_MS = 10 * 60_000
/** 轻量前情每轮用户发言 / 助手回复单行摘要的最大字符数。 */
const RECENT_SUMMARY_MAX_CHARS = 100

/** 判定轮次结束原因是否属于用户中断/停止。 */
export function isInterruptedReason(reason) {
  return reason === 'aborted' || reason === 'interrupted'
}

/**
 * 压成单行并按 Unicode 码点截断，避免把代理对（emoji）截成半个字符。
 * @param {unknown} text - 原始文本。
 * @param {number} [maxChars] - 最大字符数。
 * @returns {string}
 */
function truncateOneLine(text, maxChars = RECENT_SUMMARY_MAX_CHARS) {
  if (typeof text !== 'string') return ''
  const compact = text.replace(/\s+/g, ' ').trim()
  if (compact === '') return ''
  const chars = Array.from(compact)
  if (chars.length <= maxChars) return compact
  return `${chars.slice(0, maxChars).join('')}…`
}

/**
 * 把一轮折叠完成的素材压成一条极轻量的前情摘要对象。
 * 只留用户首段截断、助手最后一步回复截断、工具次数、耗时与结束原因，不留全文与思考过程。
 * 默认开启脱敏且严格先脱敏后截断，避免跨截断边界的长密钥被劈成半截绕过长度阈值。
 * 耗时仅在 startedAt 与 endedAt 均有效且 endedAt >= startedAt 时计算，绝不退回 Date.now()。
 * @param {ReturnType<freshTurnMaterial>} material - 已折叠的轮次素材。
 * @param {{ redact?: boolean }} [options] - 脱敏开关（默认开）。
 * @returns {{ turn: number, startedAt: number, endedAt: number, userSummary: string, assistantSummary: string, toolCalls: number, durationSec: number, endedReason: string }}
 */
export function summarizeTurnMaterial(material, options = {}) {
  const clean = options.redact === false
    ? (text) => (typeof text === 'string' ? text : '')
    : redactSecrets
  const durationSec = material.startedAt > 0 && material.endedAt > 0 && material.endedAt >= material.startedAt
    ? Math.max(1, Math.round((material.endedAt - material.startedAt) / 1000))
    : 0
  let lastStep = ''
  if (Array.isArray(material.assistantSteps)) {
    for (let i = material.assistantSteps.length - 1; i >= 0; i--) {
      const candidate = material.assistantSteps[i]?.text
      if (typeof candidate === 'string' && candidate.trim() !== '') {
        lastStep = candidate
        break
      }
    }
  }
  return {
    turn: material.turn,
    startedAt: Number.isFinite(material.startedAt) && material.startedAt > 0 ? material.startedAt : 0,
    endedAt: Number.isFinite(material.endedAt) && material.endedAt > 0 ? material.endedAt : 0,
    userSummary: truncateOneLine(clean(material.userText)),
    assistantSummary: truncateOneLine(clean(lastStep)),
    toolCalls: Number.isFinite(material.toolCalls) ? material.toolCalls : 0,
    durationSec,
    endedReason: material.endedReason || 'completed',
  }
}

/**
 * 在未开启全局轻量前情时，筛选中断承接所需的历史摘要：
 * 仅当紧邻上一轮是中断轮（aborted / interrupted）时触发，必带该中断轮；
 * 再向前最多追溯 `maxExtraTurns` 轮（默认 2 轮），相邻两轮间隔 `<= maxGapMs`（默认 10 分钟）则一并纳入，否则停止。
 * @param {ReadonlyArray<ReturnType<summarizeTurnMaterial>>} summaries - 按 turn 升序排列的前序轮次摘要。
 * @param {{ maxExtraTurns?: number, maxGapMs?: number }} [options]
 * @returns {Array<ReturnType<summarizeTurnMaterial>>}
 */
export function selectInterruptedContext(summaries, options = {}) {
  if (!Array.isArray(summaries) || summaries.length === 0) return []
  const last = summaries[summaries.length - 1]
  if (!last || !isInterruptedReason(last.endedReason)) return []
  const maxExtraTurns = Number.isInteger(options.maxExtraTurns) && options.maxExtraTurns >= 0
    ? options.maxExtraTurns
    : INTERRUPTED_CONTEXT_MAX_EXTRA_TURNS
  const maxGapMs = Number.isFinite(options.maxGapMs) && options.maxGapMs >= 0
    ? options.maxGapMs
    : INTERRUPTED_CONTEXT_MAX_GAP_MS
  const selected = [last]
  for (let i = summaries.length - 2; i >= 0 && selected.length <= maxExtraTurns; i--) {
    const prev = summaries[i]
    const next = selected[0]
    if (!prev || !next) break
    const prevEnd = Number.isFinite(prev.endedAt) && prev.endedAt > 0
      ? prev.endedAt
      : (Number.isFinite(prev.startedAt) && prev.startedAt > 0 ? prev.startedAt : 0)
    const nextStart = Number.isFinite(next.startedAt) && next.startedAt > 0
      ? next.startedAt
      : (Number.isFinite(next.endedAt) && next.endedAt > 0 ? next.endedAt : 0)
    if (prevEnd <= 0 || nextStart <= 0 || nextStart < prevEnd || (nextStart - prevEnd) > maxGapMs) break
    selected.unshift(prev)
  }
  return selected
}

/**
 * 从会话日志事件流中提取 `turn < beforeTurn` 的最近若干轮轻量摘要（按 turn 升序）。
 * 用于插件重启 / 热重载后的冷恢复：顺序扫描全日志，每遇到 `turn/start(t)` 无论该轮是否为空轮、
 * 无论 `t` 是否 `< beforeTurn`，都先结算上一轮并立即从结果栈中裁掉所有 `item.turn >= t` 的条目，
 * 防止 append-only 日志里被 rewind 回滚的旧分支轮次在新分支出现空轮时复活。
 * @param {ReadonlyArray<{ type?: string, time?: number, data?: any }>} events - 会话日志事件数组。
 * @param {number} beforeTurn - 当前轮次号（仅取严格小于它的轮次）。
 * @param {number} [limit] - 最多返回多少轮（默认 RECENT_CONTEXT_TURNS）。
 * @param {{ redact?: boolean }} [options] - 折叠与摘要脱敏开关（默认开）。
 * @returns {Array<ReturnType<summarizeTurnMaterial>>}
 */
export function extractRecentTurnSummaries(events, beforeTurn, limit = RECENT_CONTEXT_TURNS, options = {}) {
  if (!Array.isArray(events) || !Number.isInteger(beforeTurn) || beforeTurn <= 0 || !Number.isInteger(limit) || limit <= 0) return []
  const redact = options.redact !== false
  const summaries = []
  let current = null
  const flush = () => {
    if (current !== null && Number.isInteger(current.turn) && current.turn >= 0 && current.turn < beforeTurn
      && materialWorthQuip(current)) {
      summaries.push(summarizeTurnMaterial(current, { redact }))
    }
    current = null
  }
  for (const event of events) {
    if (!event || typeof event.type !== 'string') continue
    if (event.type === 'turn/start') {
      flush()
      const turn = event.data?.turn
      if (Number.isInteger(turn) && turn >= 0) {
        while (summaries.length > 0 && summaries[summaries.length - 1].turn >= turn) summaries.pop()
        if (turn < beforeTurn) {
          current = freshTurnMaterial()
          foldEvent(current, event, { redact })
        }
      }
      continue
    }
    if (current === null) continue
    foldEvent(current, event, { redact })
    if (event.type === 'turn/end') {
      // 历史冷恢复时 turn/end 若缺少时间戳，不沿用 foldEvent 对实时轮次的 Date.now() 兜底，
      // 避免把历史轮次标成当前时刻、破坏相邻轮间隔与耗时计算。
      if (typeof event.time !== 'number') current.endedAt = 0
      flush()
    }
  }
  flush()
  return summaries.length > limit ? summaries.slice(-limit) : summaries
}

/**
 * 把最近几轮的轻量摘要渲染成素材开头的前情段落。
 * 明确标注「仅供把握连贯性，不要复述前情，尾注仍聚焦本轮事实」，避免模型跑题去评论旧轮。
 * @param {ReadonlyArray<ReturnType<summarizeTurnMaterial>>} summaries - 按时间升序的前序轮次摘要。
 * @param {{ lang?: 'zh' | 'en', redact?: boolean }} [options] - 语言与幂等脱敏开关（默认开）。
 * @returns {string} 渲染后的前情段落；无摘要时返回空串。
 */
export function renderRecentContext(summaries, options = {}) {
  if (!Array.isArray(summaries) || summaries.length === 0) return ''
  const lang = options.lang === 'en' ? 'en' : 'zh'
  const clean = options.redact === false ? (text) => (typeof text === 'string' ? text : '') : redactSecrets
  if (lang === 'en') {
    const lines = [COMMON_PROMPTS[lang]['recent-context-header']]
    for (const item of summaries) {
      const meta = []
      if (item.toolCalls > 0) meta.push(`${item.toolCalls} tool ${item.toolCalls === 1 ? 'call' : 'calls'}`)
      if (item.durationSec > 0) meta.push(`~${item.durationSec}s`)
      if (item.endedReason && item.endedReason !== 'completed') meta.push(`ended: ${item.endedReason}`)
      const metaPart = meta.length > 0 ? ` (${meta.join(', ')})` : ''
      const userText = clean(item.userSummary)
      const assistantText = clean(item.assistantSummary)
      const userPart = userText === '' ? 'User (no text)' : `User "${userText}"`
      const assistantPart = assistantText === '' ? 'Assistant (no text)' : `Assistant "${assistantText}"`
      lines.push(`- Turn ${item.turn}${metaPart}: ${userPart} -> ${assistantPart}`)
    }
    return lines.join('\n')
  }
  const lines = [COMMON_PROMPTS[lang]['recent-context-header']]
  for (const item of summaries) {
    const meta = []
    if (item.toolCalls > 0) meta.push(`工具 ${item.toolCalls} 次`)
    if (item.durationSec > 0) meta.push(`约 ${item.durationSec} 秒`)
    if (item.endedReason && item.endedReason !== 'completed') meta.push(`结束原因 ${item.endedReason}`)
    const metaPart = meta.length > 0 ? `（${meta.join('，')}）` : ''
    const userText = clean(item.userSummary)
    const assistantText = clean(item.assistantSummary)
    const userPart = userText === '' ? '用户（无文本）' : `用户「${userText}」`
    const assistantPart = assistantText === '' ? '助手（无文本）' : `助手「${assistantText}」`
    lines.push(`- 第 ${item.turn} 轮${metaPart}：${userPart} → ${assistantPart}`)
  }
  return lines.join('\n')
}

/** 渲染本轮用户发言：存在多条时标注中途补充，兼容直接写入 userText 的单测或调用方。 */
function renderUserMessages(material, lang = 'zh') {
  if (Array.isArray(material.userMessages) && material.userMessages.length > 1) {
    const marker = lang === 'en' ? '[Mid-turn follow-up]' : '【中途补充】'
    return material.userMessages
      .map((text, index) => (index === 0 ? quoteMaterialHeadings(text) : `${marker}\n${quoteMaterialHeadings(text)}`))
      .join('\n\n')
  }
  if (material.userText === '') {
    return lang === 'en' ? '(no text, possibly a command or attachment)' : '（无文本，可能是命令或附件触发）'
  }
  return quoteMaterialHeadings(material.userText)
}

/** 触发长任务定性提示的时长（秒）与步骤数阈值；普通短轮次不输出。 */
export const LONG_TURN_DURATION_SEC = 600
export const VERY_LONG_TURN_DURATION_SEC = 3600
export const LONG_TURN_STEPS = 15

/**
 * 为耗时较久或多步骤的长任务生成定性体量提示（不暴露原始秒数与工具计次），
 * 让包括隐藏了遥测数据的风格也能感知全局规模、避免只抠收尾细节。
 * 仅使用已落盘的 startedAt/endedAt，绝不退回 Date.now()。
 */
export function renderTurnScaleHint(material, lang = 'zh') {
  if (!material || typeof material !== 'object') return ''
  const startedAt = Number.isFinite(material.startedAt) && material.startedAt > 0 ? material.startedAt : 0
  const endedAt = Number.isFinite(material.endedAt) && material.endedAt > 0 ? material.endedAt : 0
  const durationSec = startedAt > 0 && endedAt >= startedAt
    ? Math.round((endedAt - startedAt) / 1000)
    : 0
  const steps = Number.isFinite(material.steps) ? material.steps : 0
  if (durationSec >= VERY_LONG_TURN_DURATION_SEC) {
    return lang === 'en'
      ? '[Turn scale] This was a long-running task spanning over an hour—focus on the overall wrap-up, main outcome, or biggest hurdle rather than minor last-step cleanup details.'
      : '【本轮体量】这是一轮跨度超过一小时的长任务，请侧重全局收工感、核心成果或最大难点，不要只抠最后收尾时的局部小细节。'
  }
  if (durationSec >= LONG_TURN_DURATION_SEC || steps >= LONG_TURN_STEPS) {
    return lang === 'en'
      ? '[Turn scale] This was a substantial task—focus on the overall wrap-up, main outcome, or key hurdle rather than minor last-step cleanup details.'
      : '【本轮体量】这是一轮体量较大的任务，请侧重全局收工感、核心成果或主要难点，不要只抠最后收尾时的局部小细节。'
  }
  return ''
}

/**
 * 把素材渲染成给生成模型的用户消息正文。正文不截断，引用可能与素材标题撞车的行；
 * 达到长任务阈值时的定性体量提示（【本轮体量】）不受 includeDurationAndTools 开关影响。
 * @param {ReturnType<freshTurnMaterial>} material - 折叠后的素材。
 * @param {{ includeReasoning?: boolean, includeDurationAndTools?: boolean, recentContext?: string, appendix?: string, lang?: 'zh' | 'en' }} [options] - includeReasoning：是否带上
 *   思考过程（首尾两条全文）；includeDurationAndTools：是否带本轮工具与耗时（默认带）；recentContext：可选的轻量前情段落（放在本轮素材之前）；appendix：附加在思考过程之后、
 *   固定指令行之前的补充段（如本会话最近用过的俏皮话），空串或非字符串不追加——素材始终保持「内容 → 指令」的收尾结构；lang：标签语言。
 * @returns {string} 素材正文。
 */
export function renderMaterial(material, options = {}) {
  const lang = options.lang === 'en' ? 'en' : 'zh'
  const lines = []
  if (typeof options.recentContext === 'string' && options.recentContext !== '') {
    lines.push(options.recentContext)
  }
  if (lang === 'en') {
    lines.push(`[User message]\n${renderUserMessages(material, 'en')}`)
    const reply = material.assistantSteps.length === 0
      ? '(no visible text output)'
      : material.assistantSteps.map((item) => stepLabel(item.step, item.text, 'en')).join('\n')
    lines.push(`[Assistant reply]\n${reply}`)
    if (options.includeDurationAndTools !== false) {
      const tools = material.toolCalls === 0
        ? '(none)'
        : `${material.toolCalls} total: ${[...material.toolCounts].map(([name, count]) => `${name}×${count}`).join(', ')}`
      lines.push(`[Tools used] ${tools}`)
      const endedAt = material.endedAt > 0 ? material.endedAt : Date.now()
      const seconds = material.startedAt > 0 ? Math.max(1, Math.round((endedAt - material.startedAt) / 1000)) : 0
      lines.push(`[Turn duration] ~${seconds}s, ${material.steps} model step(s), end reason: ${material.endedReason || 'completed'}`)
    }
    const scaleHintEn = renderTurnScaleHint(material, 'en')
    if (scaleHintEn !== '') lines.push(scaleHintEn)
    if (options.includeReasoning !== false) {
      const first = material.firstReasoning
      const last = material.lastReasoning
      const body = first === null
        ? '(no reasoning in this turn)'
        : (first === last ? stepLabel(first.step, first.text, 'en') : `${stepLabel(first.step, first.text, 'en')}\n${stepLabel(last.step, last.text, 'en')}`)
      lines.push(`[Assistant reasoning (the user may not have expanded this; if referencing a detour or hesitation, make it self-explanatory)]\n${body}`)
    }
    if (typeof options.appendix === 'string' && options.appendix !== '') {
      lines.push(options.appendix)
    }
    lines.push(COMMON_PROMPTS[lang]['material-closing'])
    return lines.join('\n\n')
  }
  lines.push(`【本轮用户发言】\n${renderUserMessages(material, 'zh')}`)
  const reply = material.assistantSteps.length === 0
    ? '（无可见文本输出）'
    : material.assistantSteps.map((item) => stepLabel(item.step, item.text, 'zh')).join('\n')
  lines.push(`【本轮助手回复】\n${reply}`)
  if (options.includeDurationAndTools !== false) {
    const tools = material.toolCalls === 0
      ? '（未调用工具）'
      : `共 ${material.toolCalls} 次：${[...material.toolCounts].map(([name, count]) => `${name}×${count}`).join('、')}`
    lines.push(`【本轮工具使用】${tools}`)
    // 轮次终点优先用 foldEvent 记下的 turn/end time；尚未结束（endedAt 为 0）才退回当前时刻
    const endedAt = material.endedAt > 0 ? material.endedAt : Date.now()
    const seconds = material.startedAt > 0 ? Math.max(1, Math.round((endedAt - material.startedAt) / 1000)) : 0
    lines.push(`【本轮耗时】约 ${seconds} 秒，${material.steps} 次模型步骤，结束原因 ${material.endedReason || 'completed'}`)
  }
  const scaleHintZh = renderTurnScaleHint(material, 'zh')
  if (scaleHintZh !== '') lines.push(scaleHintZh)
  if (options.includeReasoning !== false) {
    const first = material.firstReasoning
    const last = material.lastReasoning
    const body = first === null
      ? '（本轮无思考过程）'
      : (first === last ? stepLabel(first.step, first.text, 'zh') : `${stepLabel(first.step, first.text, 'zh')}\n${stepLabel(last.step, last.text, 'zh')}`)
    lines.push(`【本轮助手思考过程（用户可能未展开查看；若引用其中绕路或纠结，须说清楚让没看过程也能听懂）】\n${body}`)
  }
  if (typeof options.appendix === 'string' && options.appendix !== '') {
    lines.push(options.appendix)
  }
  lines.push(COMMON_PROMPTS[lang]['material-closing'])
  return lines.join('\n\n')
}
