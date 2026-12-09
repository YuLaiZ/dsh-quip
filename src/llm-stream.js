/**
 * 原样记录的字段（`failure`、`replayState`、`usage`）的安全快照：可 JSON 序列化的
 * 转成脱离原对象的普通值，序列化失败记 `"[unserializable]"`——只丢这一个字段，
 * 不让整条生成记录或会话日志 record 落不了盘。
 * @template T
 * @param {T} value - 任意值。
 * @returns {T | string | null}
 */
export function snapshotJsonValue(value) {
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
export function failureOfError(error) {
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
export function describeFailure(failure) {
  if (failure === null || typeof failure !== 'object') return ''
  const { code, message } = /** @type {any} */ (failure)
  const codeText = typeof code === 'string' ? code : ''
  const messageText = typeof message === 'string' ? message : ''
  if (codeText === '' && messageText === '') return ''
  if (codeText === '') return messageText
  return messageText === '' ? codeText : `${codeText}: ${messageText}`
}

/** `前缀（code: message）`；没有失败事实时只有前缀。 */
export function withFailure(prefix, failure) {
  const detail = describeFailure(failure)
  return detail === '' ? prefix : `${prefix} (${detail})`
}

/**
 * 会话日志 record 里的失败码精简版：`{code, message, status?}`。
 * record 是一条汇总记录，失败事实的其余字段（requestId 等）只进生成记录。
 * @param {unknown} failure - 失败事实。
 * @returns {{ code: string, message: string, status?: number }}
 */
export function failureSummaryOf(failure) {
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
 * @param {number} [startedAt] - 耗时统计基准时间戳（毫秒），默认取调用当下 `Date.now()`。
 * @returns {Promise<{
 *   rawText: string, reasoningText: string, usage: Record<string, number> | null,
 *   finishKind: string | null, failure: Record<string, unknown> | null, replayState: unknown,
 *   abortedBySignal: boolean, thrown: unknown, chunks: number,
 *   timing: { firstChunkMs: number | null, firstTextMs: number | null, streamMs: number },
 * }>}
 */
export async function collectStreamResult(stream, signal, startedAt = Date.now()) {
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
export function describeError(error) {
  if (!(error instanceof Error)) return { name: typeof error, message: String(error), stack: null }
  const frames = typeof error.stack === 'string'
    ? error.stack.split('\n').slice(1, 4).map((line) => line.trim())
    : []
  return { name: error.name, message: error.message, stack: frames.length > 0 ? frames.join(' | ') : null }
}
