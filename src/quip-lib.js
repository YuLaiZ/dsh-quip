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

/** 键值形态里，末段为 key 的键只有被这些限定词修饰才指向凭据（apiKey、SECRET_KEY、x-api-key）。 */
const KEY_QUALIFIERS = new Set(['api', 'access', 'auth', 'secret', 'private', 'signing', 'encryption', 'license'])
/** 多段键的末段是这些凭据词之一时归入对应类别：无论前面挂什么前缀都算（db_password、access_token、AUTH_TOKEN）。 */
const SENSITIVE_KEY_TAILS = new Set(['token', 'secret', 'password', 'passwd', 'authorization'])
/** 无分隔符的连写键（apikey、dbpassword、accesstoken）按这些结尾词归类，与多段形态对称处理。 */
const COMPOUND_KEY_TAILS = ['key', 'token', 'secret', 'password', 'passwd']

/**
 * 判定键名属于哪类凭据。切词方式：先把驼峰边界展开成空白，再按空白 / 下划线 / 连字符切段：
 * - 多段键看末段：本身是凭据词（token / secret / password / passwd / authorization）→ 该类别；
 *   末段是 key → key 类（是否敏感再看限定词）；其余 → 不属于凭据。
 * - 单段键：本身是裸凭据词 → 该类别；连写形态（dbpassword、accesstoken、apikey）以凭据词
 *   结尾的，去掉结尾剩下的算前缀、类别取结尾那个词——与多段的 db_password、access_token
 *   对称，否则连写形态整体漏判；不以任何凭据词结尾 → 不属于凭据。
 * 「属于哪类」与「该类是否敏感」分开：token 类要对纯整数值豁免、key 类要看限定词，
 * 这两步在 isSensitiveKey 里做。
 * @param {string} key - 键名（原样，保留大小写）。
 * @returns {{ kind: string, qualifier: string } | null} kind 为凭据类别（key / token /
 *   secret / password / authorization，passwd 归入 password）；qualifier 是 key 类的紧邻
 *   限定词（多段取倒数第二段、连写取去掉结尾词的前缀），其余类别为空串；null 表示该键不指向任何凭据类别。
 */
function credentialKind(key) {
  const parts = key
    // 驼峰边界展开成空白：accessToken、AUTH_TOKEN 与 access_token 切出同样的词段
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[\s_-]+/)
    .filter((part) => part !== '')
  const tail = parts[parts.length - 1]
  // 末段本身就是凭据词：前缀任意（db_password、access_token、refreshToken；裸词 token、
  // authorization 也是这一类），passwd 与 password 同类
  if (SENSITIVE_KEY_TAILS.has(tail)) return { kind: tail === 'passwd' ? 'password' : tail, qualifier: '' }
  if (parts.length >= 2) {
    // `限定词_key`：紧邻限定词是倒数第二段（SECRET_KEY 的 secret、x-api-key 的 api）
    if (tail === 'key') return { kind: 'key', qualifier: parts[parts.length - 2] }
    return null
  }
  // 连写形态：去掉结尾词剩下的前缀算限定词；前缀为空（键就叫 key）不算，空限定词无从判定
  for (const word of COMPOUND_KEY_TAILS) {
    if (tail.length > word.length && tail.endsWith(word)) {
      return { kind: word === 'passwd' ? 'password' : word, qualifier: tail.slice(0, tail.length - word.length) }
    }
  }
  return null
}

/**
 * 值剥掉一层首尾成对引号后是否为纯整数。只用于 token 类的整数豁免：6006、"6006"、'128'
 * 是计数或限流字段；含其它字符（负号、小数点等）不算——豁免越窄越符合宁可错杀的基调。
 * @param {string | undefined} value - 紧邻的原始值（未剥引号）。
 * @returns {boolean} 是否纯整数字面量。
 */
function isIntegerLiteral(value) {
  if (typeof value !== 'string') return false
  const first = value[0]
  const last = value[value.length - 1]
  const quoted = value.length >= 2 && (first === '"' || first === "'" || first === '`') && first === last
  return /^[0-9]+$/.test(quoted ? value.slice(1, -1) : value)
}

/**
 * 判断键值形态里的键名是否指向应脱敏的凭据。先按 credentialKind 归类，再按类别定敏感：
 * - key 类：只有被限定词（api / access / auth / secret / private / signing / encryption /
 *   license）修饰才敏感——素材里常见的 cacheKey、primaryKey、sortKey、monkey 只是普通概念；
 * - token 类：值为纯整数（可带一层首尾成对引号）时不敏感——token: 6006、cacheReadToken=5、
 *   "token": "128" 是计数字段而非凭据；其余值一律敏感（前缀任意）；
 * - secret / password / authorization 类：前缀任意即敏感，不做整数豁免——password=123456
 *   是弱密码不是计数，宁可错杀。
 * @param {string} key - 键名（原样，保留大小写）。
 * @param {string} [value] - 紧邻的原始值（未剥引号），token 类的整数豁免要看它。
 * @returns {boolean} 该键的值应按凭据脱敏。
 */
function isSensitiveKey(key, value) {
  const found = credentialKind(key)
  if (found === null) return false
  // `限定词_key`：SECRET_KEY / apiKey / x-api-key 算；cacheKey / primaryKey / sortKey 不算
  if (found.kind === 'key') return KEY_QUALIFIERS.has(found.qualifier)
  // token 类：纯整数值按计数字段放过；secret / password / authorization 一律脱敏
  return found.kind === 'token' ? !isIntegerLiteral(value) : true
}

/**
 * 脱敏：把疑似密钥 / token / 密码的片段替换为 `[redacted]` 再进素材。
 * 只做模式匹配，不尝试解码；宁可错杀。五条规则按序执行：
 * 1. 键值形态（key=value / key: value / JSON 带引号键）：用带 g 的正则手写 exec 循环逐个
 *    匹配。键经 isSensitiveKey 判为凭据键时，保留键名与原分隔符、值整段换成 `[redacted]`，
 *    复制位置推进到整段匹配之后；键不敏感时**不消费任何字符**，只把匹配起点挪到键之后，
 *    让值内部（如 URL 查询串）里的键值对仍有机会被检查——否则 https://…?api_key=… 会先被
 *    https 当键、整段 URL 当值吃掉，api_key 再也轮不到匹配。值的结束字符是空白、三种引号、
 *    `,` `;` `&` `|` `)` `]` `}` 与全部非 ASCII（中文正文、全角标点原样保留）。值按四种
 *    形态从左到右尝试：带引号的整串（双引号 / 单引号 / 反引号，单行内闭合，支持反斜杠
 *    转义，如 "abc\"def"）→ 以引号开头但同一行没有闭合的（开引号连同其后的裸值，被截断
 *    的 JSON 行不能整段放行）→ Bearer/Basic 方案 + 凭据 → 裸值（到第一个结束字符为止）。
 *    已知局限：
 *    - 无引号的值到第一个结束字符为止，其后的内容原样保留（含空格的值只抹第一段）；
 *    - 值以非 ASCII 字符开头的键值对没有可匹配的值，整对原样（password=密码123 不抹）
 *      ——这是让非 ASCII 充当结束字符、换来中文正文不被吞的代价；
 *    - 只看单行：跨多行的值（闭合引号在后续行、YAML 的 `|` / `>` 块标量）只处理第一行
 *      （`|` 本身是结束字符，整对原样保留），其余行原样；引号转义只认反斜杠；
 *    - 裸值以引号结尾但开头无引号时，尾引号不随值抹掉（它更像外壳）；
 *    - Markdown 表格 `| token | abc |`、加粗键名 `**token**: abc`、全角冒号不是键值形态，
 *      不处理；
 *    - 纯整数值的 token 类键不抹（按计数字段放过，见 isSensitiveKey）。
 * 2. 带前缀的 token：两/三字母前缀后必须紧跟 `_` 或 `-`（sk-、ghp_、xoxb-…），AKIA 后恰
 *    16 位大写字母数字，AIza 形态同前缀——要求分隔符是为了放过 skill-management、pkce-…
 *    这类以 sk/pk 开头的普通单词。
 * 3. `Bearer <凭据>`（凭据 ≥16 位）：HTTP 头里最常见的凭据形态，方案词保留。
 * 4. 长十六进制串（≥32 位）：可能是普通哈希 / 摘要，宁可错杀——普通哈希也会被抹掉。
 * 5. 长 base64 形态（连续 ≥40 位，可带 `=` 补位）且同一串里至少含一个数字：随机 base64
 *    不含数字的概率可忽略，而绝大多数文件路径不含数字，这个前瞻用来放过
 *    `/Users/…/deepseek-harness` 这类长路径。已知局限：含数字的长路径仍会被抹。
 * 幂等：`[redacted]` 本身不再命中任何规则，对已脱敏文本重复执行结果不变。
 * @param {string} text - 原文。
 * @returns {string} 脱敏后的文本；非字符串或空串返回 `''`。
 */
export function redactSecrets(text) {
  if (typeof text !== 'string' || text === '') return ''
  // 1) 键值形态：手写 exec 循环而不是 replace 回调。回调写法里键不敏感时只能原样返回整段
  //    匹配，lastIndex 却已越过值，值内部的键值对就永远轮不到匹配；循环写法把「要不要
  //    替换」和「从哪里继续找」分开决定。值的四个分支按序尝试：带引号整串（反斜杠转义
  //    不提前闭合）→ 以引号开头但同一行没有闭合的（开引号连同其后的裸值，被截断的
  //    JSON 行 "token": "abc 不能整段放行）→ Bearer/Basic 方案 + 凭据 → 裸值；裸值与
  //    凭据都不吃结束字符——它们是
  //    「值到此为止」的信号，逗号、中文紧贴的正文才不会被吞，且每个分支至少匹配一个字符，
  //    不存在空匹配死循环。
  let out = ''
  let copied = 0
  // 在函数内新建正则：带 g 的正则跨调用共享 lastIndex，复用会把上一次调用停的位置带进来
  const keyValue = /\b([A-Za-z0-9][A-Za-z0-9_-]*)([ \t]*["']?[ \t]*[=:][ \t]*)("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\\n]|\\.)*`|["'`][^\s"'`,;&|)\]}\u0080-\uFFFF]+|(?:[Bb]earer|[Bb]asic)[ \t]+[^\s"'`,;&|)\]}\u0080-\uFFFF]+|[^\s"'`,;&|)\]}\u0080-\uFFFF]+)/g
  let match
  while ((match = keyValue.exec(text)) !== null) {
    const key = match[1]
    if (isSensitiveKey(key, match[3])) {
      // 占位符 [redacted] 自带裸值的结束字符 ]：对已脱敏文本重跑一遍时值只剩 [redacted，
      // 紧跟的 ] 是占位符的一部分。此刻若照常停在 ] 之前，原样的 ] 会被再拼进结果（输出
      // 多出一个 ]，幂等破坏）；把 ] 一并划入本段消费，输出与替换等价且幂等。
      if (match[3].endsWith('[redacted') && text[keyValue.lastIndex] === ']') keyValue.lastIndex += 1
      // 键敏感：之前的原文照抄，键与分隔符保留，值整段换成占位符；复制位置过整段匹配
      out += text.slice(copied, match.index) + key + match[2] + '[redacted]'
      copied = keyValue.lastIndex
    } else {
      // 键不敏感：一个字符都不消费，只跳过键本身继续找。键内部没有 \b 会命中的边界，
      // 不会重复匹配；值内部（如 URL 查询串）的键值对仍有机会被后面的迭代检查
      keyValue.lastIndex = match.index + key.length
    }
  }
  out += text.slice(copied)
  return out
    // 2) 带前缀的 token：前缀后必须有 _ 或 -，放过 skill-… / pkce-… 这类普通词
    .replace(/\b(?:(?:sk|pk|rk|ghp|gho|ghu|ghs|xox[baprs])[_-][A-Za-z0-9_\-]{16,}|AKIA[A-Z0-9]{16}|AIza[A-Za-z0-9_\-]{16,})\b/g, '[redacted]')
    // 3) Bearer <凭据>：方案词保留，凭据抹掉
    .replace(/\bBearer\s+[A-Za-z0-9._\-]{16,}/gi, 'Bearer [redacted]')
    // 4) 长十六进制（>=32）
    .replace(/\b[a-fA-F0-9]{32,}\b/g, '[redacted]')
    // 5) 长 base64 形态（>=40）且至少含一个数字：放过绝大多数不含数字的文件路径。
    //    结尾不用 \b：= 补位不是单词字符，\b 在补位之后永远不成立，会把补位回溯残留
    .replace(/\b(?=[A-Za-z0-9+/]*[0-9])[A-Za-z0-9+/]{40,}={0,2}(?![A-Za-z0-9+/])/g, '[redacted]')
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

/** 「第 N 步：正文」或「Step N: text」；没有步号时只有正文。 */
function stepLabel(step, text, lang = 'zh') {
  if (step === null) return text
  return lang === 'en' ? `Step ${step}: ${text}` : `第 ${step} 步：${text}`
}

/** 轻量前情默认最多携带的前序轮数。 */
export const RECENT_CONTEXT_TURNS = 3
/** 轻量前情每轮用户发言 / 助手回复单行摘要的最大字符数。 */
const RECENT_SUMMARY_MAX_CHARS = 100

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
 * @returns {{ turn: number, userSummary: string, assistantSummary: string, toolCalls: number, durationSec: number, endedReason: string }}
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
    userSummary: truncateOneLine(clean(material.userText)),
    assistantSummary: truncateOneLine(clean(lastStep)),
    toolCalls: Number.isFinite(material.toolCalls) ? material.toolCalls : 0,
    durationSec,
    endedReason: material.endedReason || 'completed',
  }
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
    if (event.type === 'turn/end') flush()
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
    const lines = ['[Recent turn context (for continuity only—do not recap prior turns; focus the quip on this turn\'s facts)]']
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
  const lines = ['【最近几轮前情（仅供把握连贯性，不要复述前情，尾注仍聚焦本轮事实）】']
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

/**
 * 把素材渲染成给生成模型的用户消息正文。各段逐字原样，不做任何截断。
 * @param {ReturnType<freshTurnMaterial>} material - 折叠后的素材。
 * @param {{ includeReasoning?: boolean, recentContext?: string, appendix?: string, lang?: 'zh' | 'en' }} [options] - includeReasoning：是否带上
 *   思考过程（首尾两条全文）；recentContext：可选的轻量前情段落（放在本轮素材之前）；appendix：附加在思考过程之后、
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
    lines.push(`[User message]\n${material.userText === '' ? '(no text, possibly a command or attachment)' : material.userText}`)
    const reply = material.assistantSteps.length === 0
      ? '(no visible text output)'
      : material.assistantSteps.map((item) => stepLabel(item.step, item.text, 'en')).join('\n')
    lines.push(`[Assistant reply]\n${reply}`)
    const tools = material.toolCalls === 0
      ? '(none)'
      : `${material.toolCalls} total: ${[...material.toolCounts].map(([name, count]) => `${name}×${count}`).join(', ')}`
    lines.push(`[Tools used] ${tools}`)
    const endedAt = material.endedAt > 0 ? material.endedAt : Date.now()
    const seconds = material.startedAt > 0 ? Math.max(1, Math.round((endedAt - material.startedAt) / 1000)) : 0
    lines.push(`[Turn duration] ~${seconds}s, ${material.steps} model step(s), end reason: ${material.endedReason || 'completed'}`)
    if (options.includeReasoning !== false) {
      const first = material.firstReasoning
      const last = material.lastReasoning
      const body = first === null
        ? '(no reasoning in this turn)'
        : (first === last ? stepLabel(first.step, first.text, 'en') : `${stepLabel(first.step, first.text, 'en')}\n${stepLabel(last.step, last.text, 'en')}`)
      lines.push(`[Assistant reasoning (internal hesitations, detours, and self-corrections; available as reference)]\n${body}`)
    }
    if (typeof options.appendix === 'string' && options.appendix !== '') {
      lines.push(options.appendix)
    }
    lines.push('Based on the material above, follow the system instructions and output the final line.')
    return lines.join('\n\n')
  }
  lines.push(`【本轮用户发言】\n${material.userText === '' ? '（无文本，可能是命令或附件触发）' : material.userText}`)
  const reply = material.assistantSteps.length === 0
    ? '（无可见文本输出）'
    : material.assistantSteps.map((item) => stepLabel(item.step, item.text, 'zh')).join('\n')
  lines.push(`【本轮助手回复】\n${reply}`)
  const tools = material.toolCalls === 0
    ? '（未调用工具）'
    : `共 ${material.toolCalls} 次：${[...material.toolCounts].map(([name, count]) => `${name}×${count}`).join('、')}`
  lines.push(`【本轮工具使用】${tools}`)
  // 轮次终点优先用 foldEvent 记下的 turn/end time；尚未结束（endedAt 为 0）才退回当前时刻
  const endedAt = material.endedAt > 0 ? material.endedAt : Date.now()
  const seconds = material.startedAt > 0 ? Math.max(1, Math.round((endedAt - material.startedAt) / 1000)) : 0
  lines.push(`【本轮耗时】约 ${seconds} 秒，${material.steps} 次模型步骤，结束原因 ${material.endedReason || 'completed'}`)
  if (options.includeReasoning !== false) {
    const first = material.firstReasoning
    const last = material.lastReasoning
    const body = first === null
      ? '（本轮无思考过程）'
      : (first === last ? stepLabel(first.step, first.text, 'zh') : `${stepLabel(first.step, first.text, 'zh')}\n${stepLabel(last.step, last.text, 'zh')}`)
    lines.push(`【本轮助手思考过程（模型内心的犹豫、绕路与自我纠正；可作为素材引用）】\n${body}`)
  }
  if (typeof options.appendix === 'string' && options.appendix !== '') {
    lines.push(options.appendix)
  }
  lines.push('请依据以上素材，按系统指令输出最终文本。')
  return lines.join('\n\n')
}
