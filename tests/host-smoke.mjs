/**
 * host 半边的 mock 集成冒烟（不进发布包）。
 *
 * 与旧版的区别：会话日志写入器不再是桩。测试在临时目录里放一个**假的
 * dsh-session 包**，让 `candidateSessionModules → resolveSessionWriter` 真实
 * 走一遍解析与 import；假包的 `appendPluginRecord` 可切换为抛品牌检查错误，
 * 用来验证「写入失败必须可见」这条路径——这正是旧测试全绿而真实写入
 * 三次失败的原因。文件末尾另有 0.3.x 布局夹具：`dsh-session-store` 承载
 * `Session` 与 `appendPluginRecord`，`dsh-session` 退为纯定义库。
 *
 * 夹具使用已安装宿主的对象形状 finish（`reason: { kind, failure? }`）——
 * 宿主协议里不存在字符串 reason 与 chunk 顶层 error 字段。
 */
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import semver from 'semver'
import { MODEL_SOURCES, currentConfig, validateConfigPatch } from '../src/config.js'
import { NEUTRAL_FALLBACKS, NEUTRAL_FALLBACKS_EN, SKIP_SENTINEL, STYLE_IDS, buildOutputRules, buildSystemPrompt, fallbackPoolOf, isSkipSentinel } from '../src/styles.js'

process.on('unhandledRejection', (err) => { throw err })

const { version: packageVersion, engines } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

// 与 DSH 加载插件时的预发布版本匹配规则保持一致。
{
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'))
  assert.equal(lock.packages[''].engines.dsh, engines.dsh, 'package-lock.json 的 engines.dsh 应与 package.json 一致')
  const supports = version => semver.satisfies(version, engines.dsh, { includePrerelease: true })
  for (const version of ['0.2.0-rc.1', '0.2.2-rc.5', '0.2.2', '0.3.0-alpha.1', '0.3.0-rc.5', '0.3.1', '0.4.0-alpha.3', '0.4.0-rc.0', '0.4.0-rc.1', '0.4.0', '0.4.1-alpha.1', '0.4.1']) {
    assert.ok(supports(version), `应支持 DSH ${version}`)
  }
  for (const version of ['0.2.0-rc.0', '0.5.0-alpha.1', '0.5.0']) {
    assert.ok(!supports(version), `应排除 DSH ${version}`)
  }
}

// ---- 临时目录：假 dsh-session 包 + 生成记录目录 ----
const root = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-quip-test-')))
process.once('exit', () => rmSync(root, { recursive: true, force: true }))
const dataDir = join(root, 'data')
// 复刻真实布局：<root>/node_modules/@deepseek-ai/{dsh, dsh-session}，DSH_INSTALL_DIR 指向前者。
// createRequire 从 dsh/package.json 解析 '@deepseek-ai/dsh-session' 时向上能找到同级目录。
const scopeDir = join(root, 'node_modules', '@deepseek-ai')
const fakeSessionDir = join(scopeDir, 'dsh-session')
mkdirSync(join(fakeSessionDir, 'lib'), { recursive: true })
writeFileSync(join(fakeSessionDir, 'package.json'), JSON.stringify({
  name: '@deepseek-ai/dsh-session', type: 'module', main: 'lib/index.js',
  exports: { '.': './lib/index.js' },
}))
writeFileSync(join(fakeSessionDir, 'lib', 'index.js'), [
  'export const calls = []',
  'export const state = { mode: "ok" }',
  'export class Session { append(events) { return events.length } }',
  'export function appendPluginRecord(session, type, data) {',
  '  calls.push({ session, type, data })',
  '  if (state.mode === "brand") throw new TypeError("Receiver must be an instance of class Session")',
  '  // 与宿主一致：返回记录的日志 seq（调用次数），插件回填到生成记录里用于定位',
  '  return calls.length',
  '}',
].join('\n'))
process.env.DSH_INSTALL_DIR = join(scopeDir, 'dsh')
process.env.QUIP_TIMEOUT_MS = '150'
// 生成记录模块在初始化时读取数据目录。
process.env.QUIP_DATA_DIR = dataDir
const {
  apply, pluginRecordOf, isCurrentQuipRecord, textOfRecord, PURGED_RECORD_TYPE,
  candidateSessionModules, probeHostSessionUrl, resolveSessionWriter, recordRewind, Config,
} = await import('../src/index.js')
const fakeSession = await import(pathToFileURL(join(fakeSessionDir, 'lib', 'index.js')).href)

// ---- mock ctx ----
const routes = new Map()
const listeners = []
const disposers = []
const warnings = []
let configEditorAvailable = true
let providers = [{ id: 'deepseek', name: 'DeepSeek' }]
let generatedCalls = []
let streamMode = 'ok'
/** gatedFinish 流模式的放行闸：resolve 之前流停在 finish 之前（构造「quip 帧即将推出」的精确时机）。 */
let finishGate = null
let finishGateResolve = null
let onStreamStart = null
/** 可选流行为覆盖：(options) => AsyncIterable；测试用完须还原为 null。 */
let streamOverride = null
/** 按 sessionId 拦截 readSession：(id) => Promise<snapshot> | Promise；测试用完须删除。 */
const pendingSessionReads = new Map()
/** 活会话表（ctx.get('sessions') 的替身）：/quips 的 watch.subagent 优先查这里。 */
const liveSessions = new Map()
/** readSession 调用计数：证明「不为判断子代理读日志」。 */
let sessionQueryReads = 0
const rewindLogFixtures = new Map()
/** POST /config 走到的编辑函数（fn(current) 的返回值），验证写回路径。 */
const configEdits = []
let localePreference = 'zh'
let settingsDescribeThrows = false
/** DSH 0.4 辅助模型配置行（settings.describe 里 ns 为 auxiliary-model 的 value）；undefined = 宿主没有这一行（旧版宿主）。 */
let auxiliarySettingsValue = undefined
let applyConfigEdits = false
let mockConnection = {}

let displayOutput = ''
const okStream = (text) => (async function* () {
  for (const piece of text.match(/./gu) ?? []) {
    yield { type: 'text-delta', index: 0, text: piece }
  }
  yield { type: 'usage', usage: { inputTokens: 321, outputTokens: 12, totalTokens: 333 } }
  yield { type: 'finish', reason: { kind: 'stop' } }
})()

const ctx = {
  llm: {
    listProviders: () => providers,
    listModels: async () => [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }],
    // 精确模型元数据：声明从低到高的思考等级（与真实 adapter 的 efforts 排列一致）。
    // 注意宿主里必须用 resolveModelInfo——resolveModel 是基类占位，永远不带 reasoning。
    resolveModelInfo: async (provider, model) => ({
      provider, id: model, name: model,
      ...(model === 'deepseek-reasoner' ? {
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }], defaultEffort: 'max' },
        // provider 公布的窗口与不传上限时适配器代用的输出上限（生成记录的条件字段）
        context: { contextWindow: 128000 },
        defaultMaxTokens: 8192,
      } : {}),
    }),
    stream: (options) => {
      generatedCalls.push(options)
      onStreamStart?.(options)
      if (streamOverride !== null) return streamOverride(options)
      if (streamMode === 'hang') {
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '半句' }
          await new Promise(() => {}) // 永不结束，等 signal 中止
        })()
      }
      if (streamMode === 'fail') {
        // 失败写在 finish chunk 上（宿主会把适配器异常规范化成 finish，不抛给消费者）
        return (async function* () {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'provider down', code: 'PROVIDER_ERROR' } } }
        })()
      }
      if (streamMode === 'empty') {
        // 额度耗尽这类失败的真实形态：流正常结束、零文本、usage 全 0、不抛异常
        return (async function* () {
          yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      if (streamMode === 'finishError') {
        // 失败写在 finish chunk 上（adapter 规范化错误），不抛异常
        return (async function* () {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'insufficient quota', code: 'ACCOUNT_QUOTA_EXCEEDED', status: 429 } } }
        })()
      }
      if (streamMode === 'display') return okStream(displayOutput)
      if (streamMode === 'action') return okStream(SKIP_SENTINEL + '只是引用，活已经干完了')
      if (streamMode === 'quoted') return okStream('"把引号也当成我的一部分"')
      if (streamMode === 'errorPartial') {
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '半句还没说完' }
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'insufficient quota', code: 'ACCOUNT_QUOTA_EXCEEDED', status: 429 } } }
        })()
      }
      if (streamMode === 'abortedPartial') {
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '半句还没说完' }
          yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'cancelled', code: 'ABORTED' } } }
        })()
      }
      if (streamMode === 'maxTokensPartial') {
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '撞上限的半句' }
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
        })()
      }
      if (streamMode === 'errorEmpty') {
        return (async function* () {
          yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 } }
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'bad key', code: 'INVALID_CREDENTIAL', status: 401 } } }
        })()
      }
      if (streamMode === 'noFinishEmpty') {
        // usage 后流直接结束，没有 finish chunk
        return (async function* () {
          yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 0 } }
        })()
      }
      if (streamMode === 'noFinishText') {
        // 有文本但流直接结束，没有 finish chunk
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '没有终态的一句' }
        })()
      }
      if (streamMode === 'skipOnError') {
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: SKIP_SENTINEL }
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'down', code: 'PROVIDER_ERROR' } } }
        })()
      }
      if (streamMode === 'skipOnStop') {
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: SKIP_SENTINEL }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      if (streamMode === 'skipEn') {
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '(skipping this turn)' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      if (streamMode === 'reasoning') {
        return (async function* () {
          yield { type: 'reasoning-delta', index: 0, text: '先想想' }
          yield { type: 'text-delta', index: 0, text: '（叉腰）想好了' }
          yield { type: 'usage', usage: { inputTokens: 9, outputTokens: 7, reasoningTokens: 3, cachedTokens: 11 } }
          yield { type: 'finish', reason: { kind: 'stop' }, replayState: { response: { id: 'resp_1' } } }
        })()
      }
      if (streamMode === 'throwsLlmError') {
        // 迭代中途抛出带 failure 的异常（宿主 LlmError 的形状）
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '半句' }
          throw Object.assign(new Error('stream closed'), { failure: { message: 'stream closed', code: 'STREAM_CLOSED' } })
        })()
      }
      if (streamMode === 'throwsPlain') {
        return (async function* () {
          throw new Error('boom')
        })()
      }
      if (streamMode === 'gatedFinish') {
        // 正文先到，finish 由测试放行；测试再通过 SSE 写入钩子观察终态。
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '闸门后的一句' }
          await finishGate
          yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      return okStream('（叉腰）这波我自己都觉得很可以')
    },
  },
  logger: { info: () => {}, debug: () => {}, warn: (...args) => warnings.push(args), error: () => {} },
  on: (name, listener) => {
    listeners.push({ name, listener })
    return () => {}
  },
  effect: (setup) => {
    const dispose = setup()
    disposers.push(dispose)
    return dispose
  },
  get: (name) => {
    if (name === 'webServer') {
      return {
        register: (route) => {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      }
    }
    if (name === 'sessionQuery') {
      // 冷读与「轮次中途重载后的素材补折」共用：按会话 id 给不同夹具；
      // 计数用于证明 /quips 的 watch.subagent 不为判断子代理额外读日志
      return {
        readSession: async (id) => {
          sessionQueryReads += 1
          if (pendingSessionReads.has(id)) {
            const hook = pendingSessionReads.get(id)
            if (typeof hook === 'function') return await hook(id)
            await hook
          }
          return logFixtureOf(id)
        },
      }
    }
    if (name === 'sessions') {
      // 活会话表（内存会话服务）：get 返回带 header 的活会话对象
      return { get: (id) => liveSessions.get(id) }
    }
    if (name === 'configEditor' && configEditorAvailable) {
      // /config 写回：edit 收到 entry 与 fn(current)，fn 的返回值就是新配置
      return { edit: async (_entry, fn) => {
        const edited = fn(config)
        configEdits.push(edited)
        if (applyConfigEdits) Object.assign(config, edited)
      } }
    }
    if (name === 'settings') {
      return {
        describe: () => {
          if (settingsDescribeThrows) throw new Error('settings service unavailable')
          return [
            { ns: 'locale', value: { preference: localePreference } },
            ...(auxiliarySettingsValue === undefined ? [] : [{ ns: 'auxiliary-model', value: auxiliarySettingsValue }]),
          ]
        },
      }
    }
    if (name === 'connection') return mockConnection
    return undefined
  },
  fiber: { entry: { options: { id: 'quip' } } },
}

// 冷读用的会话日志。结构完整的当前格式应恢复；其他插件的 record、损坏行、缺 ignorable、
// 未来版本、清除历史的占位行全部落选。
const currentRecord = (turn, step, kind, text, pluginExtra = {}) => ({
  v: 1, turn, step,
  message: {
    role: 'assistant', content: [{ type: 'text', text }],
    source: kind === 'model' ? { kind, provider: 'p', model: 'm' } : { kind },
    id: `quip-x-${turn}-${step}`,
  },
  usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 },
  request: { provider: 'p', model: 'm', temperature: 1.2 },
  after: { seq: 1, messageId: 'a', turnEndSeq: 2 },
  plugin: { name: 'dsh-quip', source: kind === 'model' ? 'model' : 'fallback', outcome: 'ok', ...pluginExtra },
})
const rewindEvents = []
const coldLogEvents = [
  { type: 'turn/start', seq: 1, time: 1, data: { turn: 1 } },
  { type: 'plugin:other/x', seq: 2, time: 2, ignorable: true, data: {} },
  { type: 'plugin:dsh-quip/quip', seq: 3, time: 3, ignorable: true, data: { broken: true } },
  { type: 'plugin:dsh-quip/quip', seq: 4, time: 4, data: currentRecord(9, 1, 'model', '没有 ignorable 标记，不算 record') },
  { type: 'plugin:dsh-quip/quip', seq: 5, time: 5, ignorable: true, data: { ...currentRecord(10, 1, 'model', '未来版本'), v: 99 } },
  // 清除历史时写入的占位行：内容清空、seq 保留
  { type: 'plugin:dsh-quip/purged', seq: 6, time: 6, ignorable: true, data: {} },
  // 当前格式 ×2：模型句 + 兜底句
  { type: 'plugin:dsh-quip/quip', seq: 7, time: 7000, ignorable: true, data: currentRecord(5, 6, 'model', '当前格式的模型句') },
  { type: 'plugin:dsh-quip/quip', seq: 8, time: 8000, ignorable: true, data: currentRecord(7, 1, 'dsh-quip', '当前格式的兜底句', { outcome: 'timeout' }) },
]

// 流程 9 的夹具：补折用的一轮日志，故意不含 turn/end（模拟尚未持久化）
const rebuildEvents = [
  { type: 'turn/start', seq: 20, time: Date.now() - 3000, data: { turn: 5 } },
  { type: 'user/message', seq: 21, time: Date.now() - 3000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '补折轮次的用户发言' }] } },
  { type: 'assistant/message', seq: 28, time: Date.now() - 1000, data: { turn: 5, step: 1, message: { id: 'asst-rebuild', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: '补折轮次的回复' }] } } },
  { type: 'step/end', seq: 28.5, time: Date.now() - 900, data: { turn: 5, step: 3 } },
]

// 流程 10 补折场景的夹具：另一条会话日志，两条各带思考与正文的回复 + 一次工具调用，
// 同样故意不含 turn/end（模拟尚未持久化）。两条非空思考 → 素材里首尾各一行。
const rebuildEvents2 = [
  { type: 'turn/start', seq: 300, time: Date.now() - 2000, data: { turn: 80 } },
  { type: 'assistant/message', seq: 301, time: Date.now() - 1500, data: { turn: 80, step: 1, message: { id: 'asst-rebuild2-a', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'reasoning', text: '补折2第一步的思考' }, { type: 'text', text: '补折2第一步的正文' }] } } },
  { type: 'tool/call', seq: 302, time: Date.now() - 1200, data: { name: 'grep' } },
  { type: 'assistant/message', seq: 303, time: Date.now() - 1000, data: { turn: 80, step: 2, message: { id: 'asst-rebuild2-b', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'reasoning', text: '补折2第二步的思考' }, { type: 'text', text: '补折2第二步的正文' }] } } },
  { type: 'step/end', seq: 304, time: Date.now() - 900, data: { turn: 80, step: 2 } },
]

// 流程 9b 的快照已有目标轮（turn 7）的 turn/end，随后是下一轮（turn 8）。
// 补折包含已落盘的目标轮结束事件，并在下一轮 turn/start 前停止。
const rebuildEvents3 = [
  { type: 'turn/start', seq: 401, time: Date.now() - 2000, data: { turn: 7 } },
  { type: 'user/message', seq: 402, time: Date.now() - 1800, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '目标轮发言' }] } },
  { type: 'assistant/message', seq: 403, time: Date.now() - 1500, data: { turn: 7, step: 1, message: { id: 'asst-target', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: '目标轮回复' }] } } },
  { type: 'turn/end', seq: 404, time: Date.now() - 1200, data: { turn: 7, reason: { kind: 'completed' } } },
  { type: 'turn/start', seq: 405, time: Date.now() - 900, data: { turn: 8 } },
  { type: 'user/message', seq: 406, time: Date.now() - 700, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '下一轮发言' }] } },
  { type: 'assistant/message', seq: 407, time: Date.now() - 500, data: { turn: 8, step: 1, message: { id: 'asst-next', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: '下一轮回复' }] } } },
  { type: 'turn/end', seq: 408, time: Date.now() - 300, data: { turn: 8, reason: { kind: 'completed' } } },
]

// 流程 9c 的快照缺少目标轮（turn 7）的 turn/end，仍包含下一轮（turn 8）。
// 补折同样以接下来的 turn/start 为右边界，收尾信息由实时 turn/end 补齐。
const rebuildEvents4 = [
  { type: 'turn/start', seq: 501, time: Date.now() - 2000, data: { turn: 7 } },
  { type: 'user/message', seq: 502, time: Date.now() - 1800, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '未结束轮发言' }] } },
  { type: 'assistant/message', seq: 503, time: Date.now() - 1500, data: { turn: 7, step: 1, message: { id: 'asst-open', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: '未结束轮回复' }] } } },
  { type: 'turn/start', seq: 504, time: Date.now() - 900, data: { turn: 8 } },
  { type: 'user/message', seq: 505, time: Date.now() - 700, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '越界轮发言' }] } },
  { type: 'assistant/message', seq: 506, time: Date.now() - 500, data: { turn: 8, step: 1, message: { id: 'asst-over', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: '越界轮回复' }] } } },
  { type: 'turn/end', seq: 508, time: Date.now() - 300, data: { turn: 8, reason: { kind: 'completed' } } },
]

// 历史去重夹具：1 条兜底句 + 6 条模型句，时间递增。去重段落只该带最近 5 条模型句
// （倒序），最旧的模型句出窗，兜底句永不进历史。
const dedupeEvents = [
  { type: 'plugin:dsh-quip/quip', seq: 601, time: 1000, ignorable: true, data: currentRecord(40, 1, 'dsh-quip', '去重兜底句不要进历史', { outcome: 'timeout' }) },
  ...Array.from({ length: 6 }, (_, i) => ({
    type: 'plugin:dsh-quip/quip', seq: 610 + i, time: 2000 + i * 100, ignorable: true,
    data: currentRecord(41 + i, 1, 'model', `去重模型句${'一二三四五六'[i]}`),
  })),
]

// 重载恢复夹具：2 条模型句 + 1 条兜底句。内存清空（模拟重载）后的第一轮，
// 从这份日志把历史补回来；兜底句仍然不进。
const reloadEvents = [
  { type: 'plugin:dsh-quip/quip', seq: 701, time: 100, ignorable: true, data: currentRecord(60, 1, 'model', '重载历史模型句甲') },
  { type: 'plugin:dsh-quip/quip', seq: 702, time: 200, ignorable: true, data: currentRecord(61, 1, 'model', '重载历史模型句乙') },
  { type: 'plugin:dsh-quip/quip', seq: 703, time: 300, ignorable: true, data: currentRecord(62, 1, 'dsh-quip', '重载兜底句不进历史', { outcome: 'empty' }) },
]

// 冷读截断夹具：6 条完整 record，轮次与时间都递增（日志顺序旧 → 新）。
// historyPerSession 设为 4 时冷读应只保留最新的 4 条（turn 303–306）；
// 两个会话 id 指向同一份日志，各自冷读一次（读过的会话进缓存，上限不会再生效）。
const capEvents = Array.from({ length: 6 }, (_, i) => ({
  type: 'plugin:dsh-quip/quip', seq: 801 + i, time: 100 + i, ignorable: true,
  data: currentRecord(301 + i, 1, 'model', `冷读截断句${i + 1}`),
}))

// 恢复会话模型夹具：turn 250 的完整一轮 + 两个模型选择事件——request/header 在前、
// model/selection 在后，取日志里最后一个能解析出的（即 model/selection 这条）。
const modelRestoreEvents = [
  { type: 'turn/start', seq: 801, time: Date.now() - 5000, data: { turn: 250 } },
  { type: 'user/message', seq: 802, time: Date.now() - 4500, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '恢复会话模型轮的发言' }] } },
  { type: 'assistant/message', seq: 803, time: Date.now() - 4000, data: { turn: 250, step: 1, message: { id: 'asst-restore', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: '恢复会话模型轮的回复' }] } } },
  { type: 'request/header', seq: 804, time: Date.now() - 3500, data: { header: { config: { provider: 'p-restore-header', model: 'm-restore-header' } } } },
  { type: 'model/selection', seq: 805, time: Date.now() - 3000, data: { provider: 'p-restore-select', model: 'm-restore-select', reasoningEffort: 'high' } },
]

// 实时优先夹具：turn 251 的一轮 + 日志里的 request/header。内存里已有实时事件记下的
// 选择时，补折不得用这份日志覆盖它。
const modelLiveEvents = [
  { type: 'turn/start', seq: 851, time: Date.now() - 3000, data: { turn: 251 } },
  { type: 'user/message', seq: 852, time: Date.now() - 2500, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '实时优先轮的发言' }] } },
  { type: 'assistant/message', seq: 853, time: Date.now() - 2000, data: { turn: 251, step: 1, message: { id: 'asst-live', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: '实时优先轮的回复' }] } } },
  { type: 'request/header', seq: 854, time: Date.now() - 1500, data: { header: { config: { provider: 'p-log-header', model: 'm-log-header', reasoningEffort: 'low' } } } },
]

/** 各夹具会话的日志快照：readSession 按 id 分发；带 session 字段的快照模拟宿主克隆的会话 header。 */
/** volatile 夹具的快照 header：测试中途可改，用来验证 dispose 后冷读重新判定（表已清）。 */
let volatileSubagentHeader = { origin: 'subagent', delegationDepth: 1 }
function logFixtureOf(id) {
  if (rewindLogFixtures.has(id)) return rewindLogFixtures.get(id)
  if (id === 'session-rewind-quips') return { events: rewindEvents }
  if (id === 'session-fresh' || id.startsWith('session-regression-') || id.startsWith('session-aux-')) return { events: [] }
  if (id === 'session-lang-auto') return { events: [], session: { origin: null, delegationDepth: 0 } }
  // 不在活会话表、但冷读能拿到有效 header 的会话：/quips 凭 header 接受其语言上报
  if (id === 'session-lang-cold-report') return { events: [], session: { origin: null, delegationDepth: 0 } }
  if (id === 'session-dedupe') return { events: dedupeEvents }
  if (id === 'session-reload') return { events: reloadEvents }
  // 主流程历史先于实时轮 1。格式兼容夹具单独用于冷读和切换日志写入的会话。
  // 快照包含已写入的实时 record，补读时可以与现有缓存合并。
  if (id === 'session-test-1' || id === 'session-write-toggle') {
    return {
      events: [
        ...(id === 'session-test-1'
          ? [{ type: 'plugin:dsh-quip/quip', seq: 0, time: 7000, ignorable: true, data: currentRecord(0, 1, 'model', '主流程的历史尾注') }]
          : coldLogEvents),
        ...fakeSession.calls
          .filter((call) => call.session?.id === id)
          .map((call, index) => ({ type: 'plugin:dsh-quip/quip', seq: 900 + index, time: 9000 + index, ignorable: true, data: call.data })),
      ],
    }
  }
  // 冷读截断的两个会话共用同一份 6 条日志：一个在上限 4 下读、一个在上限 6 下读
  if (id === 'session-cold-cap4' || id === 'session-cold-cap6') return { events: capEvents }
  // 补读夹具：日志 = 静态 6 条 + 本会话实时追加写进假写入器的 record——贴近真实宿主
  // （实时俏皮话同样落进会话日志），补读能把它们一起读回。
  // session-keep-restart 专门模拟「重启后老会话没打开过就生成」：缓存由 pushQuip 新建
  if (id === 'session-keep-live' || id === 'session-keep-restart') {
    return {
      events: [
        ...capEvents,
        ...fakeSession.calls
          .filter((call) => call.session?.id === id)
          .map((call, index) => ({ type: 'plugin:dsh-quip/quip', seq: 950 + index, time: 500 + index, ignorable: true, data: call.data })),
      ],
    }
  }
  // 补读顺序断言与 dispose 清标记各用一份同样的 6 条日志
  if (id === 'session-keep-readback' || id === 'session-keep-dispose') return { events: capEvents }
  // 快照带子代理 header、但没有活会话：watch.subagent 走快照 header 也该为 true
  if (id === 'session-cold-header') return { events: coldLogEvents, session: { origin: 'subagent', delegationDepth: 1 } }
  if (id === 'session-sub-volatile') {
    return volatileSubagentHeader === null
      ? { events: coldLogEvents }
      : { events: coldLogEvents, session: volatileSubagentHeader }
  }
  if (id === 'session-model-restore') return { events: modelRestoreEvents }
  if (id === 'session-model-live') return { events: modelLiveEvents }
  if (id === 'session-recent-cold') {
    const base = Date.now() - 60_000
    return {
      events: [1, 2, 3, 4].flatMap((turn) => ([
        { type: 'turn/start', seq: turn * 10, time: base + turn * 5000, data: { turn } },
        { type: 'user/message', seq: turn * 10 + 1, time: base + turn * 5000 + 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: `冷恢复用户轮${turn}` }] } },
        { type: 'tool/call', seq: turn * 10 + 2, time: base + turn * 5000 + 500, data: { name: 'read_file' } },
        { type: 'assistant/message', seq: turn * 10 + 3, time: base + turn * 5000 + 2000, data: { turn, step: 1, message: { id: `rc-${turn}`, source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: `冷恢复助手轮${turn}` }] } } },
        { type: 'turn/end', seq: turn * 10 + 4, time: base + turn * 5000 + 3000, data: { turn, reason: { kind: 'completed' } } },
      ])),
    }
  }
  if (id === 'session-recent-rebuild') {
    const base = Date.now() - 30_000
    return {
      events: [
        { type: 'turn/start', seq: 10, time: base, data: { turn: 1 } },
        { type: 'user/message', seq: 11, time: base + 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '补折前情轮1用户' }] } },
        { type: 'assistant/message', seq: 12, time: base + 1000, data: { turn: 1, step: 1, message: { id: 'rr-1', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: '补折前情轮1助手' }] } } },
        { type: 'turn/end', seq: 13, time: base + 2000, data: { turn: 1, reason: { kind: 'completed' } } },
        { type: 'turn/start', seq: 20, time: base + 5000, data: { turn: 2 } },
        { type: 'user/message', seq: 21, time: base + 5100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '补折前情轮2用户' }] } },
        { type: 'assistant/message', seq: 22, time: base + 6000, data: { turn: 2, step: 1, message: { id: 'rr-2', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: '补折前情轮2助手' }] } } },
        { type: 'turn/end', seq: 23, time: base + 7000, data: { turn: 2, reason: { kind: 'completed' } } },
        { type: 'turn/start', seq: 30, time: base + 10000, data: { turn: 3 } },
        { type: 'user/message', seq: 31, time: base + 10100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '补折本轮3用户' }] } },
        { type: 'assistant/message', seq: 32, time: base + 11000, data: { turn: 3, step: 1, message: { id: 'rr-3', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: '补折本轮3助手' }] } } },
      ],
    }
  }
  if (id === 'session-abort-rebuild') {
    const base = Date.now() - 120_000
    return {
      events: [
        { type: 'turn/start', seq: 10, time: base, data: { turn: 1 } },
        { type: 'user/message', seq: 11, time: base + 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '重载前轮1正常' }] } },
        { type: 'assistant/message', seq: 12, time: base + 1000, data: { turn: 1, step: 1, message: { id: 'ar-1', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: '重载前轮1回复' }] } } },
        { type: 'turn/end', seq: 13, time: base + 2000, data: { turn: 1, reason: { kind: 'completed' } } },
        { type: 'turn/start', seq: 20, time: base + 30_000, data: { turn: 2 } },
        { type: 'user/message', seq: 21, time: base + 30_100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '重载前轮2被停' }] } },
        { type: 'assistant/message', seq: 22, time: base + 31_000, data: { turn: 2, step: 1, message: { id: 'ar-2', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: '重载前轮2半截' }] } } },
        { type: 'turn/end', seq: 23, time: base + 32_000, data: { turn: 2, reason: { kind: 'aborted' } } },
        { type: 'turn/start', seq: 30, time: base + 60_000, data: { turn: 3 } },
        { type: 'user/message', seq: 31, time: base + 60_100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '重载后轮3纠偏' }] } },
        { type: 'assistant/message', seq: 32, time: base + 61_000, data: { turn: 3, step: 1, message: { id: 'ar-3', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: '重载后轮3回复' }] } } },
      ],
    }
  }
  return {
    events: id === 'session-rebuild' ? rebuildEvents
      : id === 'session-rebuild2' ? rebuildEvents2
      : id === 'session-rebuild3' ? rebuildEvents3
      : id === 'session-rebuild4' ? rebuildEvents4
      : coldLogEvents,
  }
}

const config = {
  enabled: true, style: 'playful', customPrompt: '', followSessionModel: false, provider: 'auto', model: 'auto', reasoningEffort: 'auto',
  maxChars: 40, temperature: 1.2, includeInterrupted: false, includeReasoning: true, fallback: true, historyPerSession: 32,
  writeSessionLog: true,
}

// ---- 纯函数单元测试 ----
{
  assert.equal(pluginRecordOf({ type: 'plugin:a/b', ignorable: true, data: {} })?.type, 'plugin:a/b')
  assert.equal(pluginRecordOf({ type: 'plugin:a/b', data: {} }), null, 'missing ignorable → not a record')
  assert.equal(pluginRecordOf({ type: 'turn/end', ignorable: true }), null, 'non-plugin type → not a record')
  assert.equal(pluginRecordOf(null), null)
}
// 纯函数：record 判定与文本提取（不依赖宿主模块实例）
{
  const current = { type: 'plugin:dsh-quip/quip', ignorable: true, data: currentRecord(1, 2, 'model', '当前格式') }
  assert.equal(isCurrentQuipRecord(current), true)
  assert.equal(textOfRecord(current.data), '当前格式')
  // 结构不完整 / 非当前版本 / 占位行都落选
  assert.equal(isCurrentQuipRecord({ ...current, data: { ...current.data, v: 99 } }), false, 'future version is not current')
  assert.equal(isCurrentQuipRecord({ type: PURGED_RECORD_TYPE, ignorable: true, data: {} }), false, 'purged placeholder is not a quip')
  assert.equal(PURGED_RECORD_TYPE, 'plugin:dsh-quip/purged')
  assert.equal(isCurrentQuipRecord({ ...current, ignorable: undefined }), false)
  assert.equal(isCurrentQuipRecord({ ...current, data: { ...current.data, turn: undefined } }), false)
  assert.equal(isCurrentQuipRecord({ ...current, data: { ...current.data, message: { content: 'not-an-array' } } }), false)
  assert.equal(isCurrentQuipRecord(null), false)
  // textOfRecord 只读 message.content 的 text 块
  assert.equal(textOfRecord({ text: '扁平文本' }), '', 'flat text field is not read')
  assert.equal(textOfRecord({ message: { content: [{ type: 'tool-call' }, { type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } }), 'ab')
  const candidates = candidateSessionModules()
  assert.ok(candidates.length >= 1, 'DSH_INSTALL_DIR yields at least one candidate')
  assert.ok(candidates.some((c) => c.label === 'host-resolve'), 'first candidate uses standard resolution')
  assert.ok(candidates.every((c) => c.url.startsWith('file:')), 'candidates are file URLs')
  // 探测：没有 append 方法的对象返回 null
  assert.equal(probeHostSessionUrl({}), null)
  assert.equal(probeHostSessionUrl(null), null)
}

// ---- 记录目录预置：旧版单文件 + 一个已满 500 条的文件 ----
// 旧版单文件：首条 ts 取 2024-06-01 12:00:00 本地时间，迁移后应命名为 generations-20240601-120000.jsonl；
// 用旧字段 cleaned（最终文本）验证加载时的字段归一化。
const LEGACY_TS = new Date(2024, 5, 1, 12, 0, 0).getTime()
mkdirSync(dataDir, { recursive: true })
writeFileSync(join(dataDir, 'generations.jsonl'),
  JSON.stringify({ ts: LEGACY_TS, session: 'session-legacy', turn: 90001, raw: 'ignored', cleaned: '旧格式的最终文本', source: 'model', maxTokens: 128 }) + '\n')
// 已满的文件：名字要排在迁移文件之后（= 目录里最新），这样下一条记录才会另起新文件
const PREFILL_NAME = 'generations-20250101-000000.jsonl'
mkdirSync(join(dataDir, 'generations'), { recursive: true })
writeFileSync(join(dataDir, 'generations', PREFILL_NAME),
  Array.from({ length: 500 }, (_, i) => JSON.stringify({ ts: LEGACY_TS + 100000 + i, session: 'session-prefill', turn: 10000 + i, text: 'prefill ' + i, file: PREFILL_NAME })).join('\n') + '\n')

// 记录真实心跳句柄，卸载测试核对 clearInterval 收到的是同一个句柄。
const setIntervalNormally = globalThis.setInterval
let heartbeat
try {
  globalThis.setInterval = (...args) => {
    heartbeat = setIntervalNormally(...args)
    return heartbeat
  }
  apply(ctx, config)
} finally {
  globalThis.setInterval = setIntervalNormally
}

// ---- helpers ----
function makeRes() {
  const res = {
    statusCode: 0, headers: {}, body: '', events: [],
    writeHead(status, headers) { this.statusCode = status; this.headers = headers },
    end(payload) { this.ended = true; this.body = payload ?? '' },
    write(frame) { this.events.push(frame) },
  }
  return res
}
const session = { id: 'session-test-1', header: { origin: null, delegationDepth: 0 } }
const emit = (event, sess = session) => {
  for (const { name, listener } of listeners) {
    if (name === 'session/event') listener(sess, event)
  }
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const drain = () => new Promise((resolve) => setImmediate(resolve))

/** 取某轮的完整生成记录：列表里按 turn 找到它的 ts，再按 session + ts 取全文。 */
const fullTraceOf = async (turn, sessionId = 'session-test-1') => {
  const list = makeRes()
  await routes.get('/api/quip/v1/generations').handler({ url: '/api/quip/v1/generations?limit=100' }, list)
  const slim = JSON.parse(list.body).generations.find((entry) => entry.turn === turn && entry.session === sessionId)
  if (!slim) return undefined
  const full = makeRes()
  await routes.get('/api/quip/v1/generations').handler({ url: `/api/quip/v1/generations?session=${encodeURIComponent(sessionId)}&ts=${slim.ts}` }, full)
  return JSON.parse(full.body).generations[0]
}

/** 发一个 POST /config（带 JSON body），返回 { status, body }。 */
const postConfig = async (payload) => {
  const res = makeRes()
  const body = Buffer.from(JSON.stringify(payload))
  const req = {
    method: 'POST',
    url: '/api/quip/v1/config',
    on(event, fn) {
      // body 分片异步喂给 readJsonBody：先 data 后 end
      if (event === 'data') setTimeout(() => fn(body), 0)
      if (event === 'end') setTimeout(fn, 2)
    },
  }
  await routes.get('/api/quip/v1/config').handler(req, res)
  return { status: res.statusCode, body: res.body }
}

for (const temperature of [0.3, 0.7, 1.1]) {
  assert.deepEqual(validateConfigPatch({ temperature }, config), { temperature })
  const before = configEdits.length
  const result = await postConfig({ config: { temperature } })
  assert.equal(result.status, 200, result.body)
  assert.equal(configEdits.length, before + 1)
  assert.equal(configEdits.at(-1).temperature, temperature)
}

// ---- POST /config 拒绝非对象配置 ----
{
  const before = configEdits.length
  for (const payload of [null, [], 'enabled', 42, { config: [] }]) {
    const result = await postConfig(payload)
    assert.equal(result.status, 400)
    assert.deepEqual(JSON.parse(result.body), { error: 'invalid config payload' })
  }
  assert.equal(configEdits.length, before, 'invalid payloads never reach the config editor')
}

// ---- 流程 1：正常生成 + 写入成功 ----
emit({ type: 'turn/start', time: Date.now() - 4000, data: { turn: 1 }, seq: 1 })
emit({ type: 'user/message', time: Date.now() - 4000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我修一下登录页' }] }, seq: 2 })
emit({ type: 'assistant/message', time: Date.now() - 2000, data: { turn: 1, step: 1, message: { id: 'asst-msg-1', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [
  { type: 'reasoning', text: '先看 CSS：滚动条颜色被覆盖了……等等，也可能是容器高度；查一下再改。' },
  { type: 'text', text: '已修复滚动条并回归。' },
] } }, seq: 3 })
emit({ type: 'tool/call', time: Date.now() - 3000, data: { name: 'edit' }, seq: 4 })
emit({ type: 'step/end', time: Date.now() - 2500, data: { turn: 1, step: 1 }, seq: 4.1 })
emit({ type: 'step/end', time: Date.now() - 2400, data: { turn: 1, step: 2 }, seq: 4.2 })
emit({ type: 'turn/end', time: Date.now(), data: { turn: 1, reason: { kind: 'completed' } }, seq: 5 })
await wait(120)

assert.equal(generatedCalls.length, 1, 'exactly one llm call')
assert.ok(generatedCalls[0].system.includes('内心弹幕'), 'system prompt uses playful style')
assert.ok(generatedCalls[0].messages[0].content[0].text.includes('帮我修一下登录页'), 'material carries user text')
// 思考过程进素材：模型内心的犹豫与绕路是自评最贴切的依据
assert.ok(generatedCalls[0].messages[0].content[0].text.includes('也可能是容器高度'), 'material carries reasoning')
assert.ok(generatedCalls[0].messages[0].content[0].text.includes('思考过程'), 'reasoning section is labelled')
assert.ok(generatedCalls[0].system.includes('中间过程或思考'), 'system prompt points at the reasoning')
assert.equal(generatedCalls[0].provider, 'deepseek', 'auto resolves first provider')
assert.equal(generatedCalls[0].sessionId, 'session-test-1')
// 辅助调用的分类必须显式传出；请求层**不设 maxTokens**（长度只靠系统提示约束，
// 硬上限会把带思考的模型在正文出来前截断）；auto 路由无精确 model 时思考等级不传（走 provider 默认）
assert.equal(generatedCalls[0].purpose, 'dsh-quip/generate')
assert.equal(generatedCalls[0].maxTokens, undefined, 'no hard maxTokens on the request')
assert.equal('maxTokens' in generatedCalls[0], false, 'maxTokens is not even present on the request')
assert.ok(generatedCalls[0].system.includes('不超过 40 个字'), 'system prompt carries the hard char limit from maxChars')
assert.ok(generatedCalls[0].system.includes('只输出最终展示文本本身，不写思考过程'), 'system prompt keeps reasoning out of the answer')
assert.equal(generatedCalls[0].reasoningEffort, undefined, 'no effort without an exact model')

// 会话日志写入：解析到的写入器来自假包（host-resolve 候选）
assert.equal(fakeSession.calls.length, 1, 'appendPluginRecord called once through resolved writer')
assert.equal(fakeSession.calls[0].session, session, 'writer receives the host session object')
assert.equal(fakeSession.calls[0].type, 'plugin:dsh-quip/quip')
assert.equal(fakeSession.calls[0].data.turn, 1)
assert.deepEqual(fakeSession.calls[0].data.usage, { inputTokens: 321, outputTokens: 12, totalTokens: 333 })
// record 顶层字段集：与 DSH 原生 assistant/message 同构，外加 after 锚点与 plugin 元数据
{
  const data = fakeSession.calls[0].data
  assert.deepEqual(
    Object.keys(data).sort(),
    ['after', 'message', 'plugin', 'request', 'step', 'turn', 'usage', 'v'].sort(),
    'record data mirrors the native assistant/message shape plus the after anchor',
  )
  assert.equal(data.v, 1, 'record format v1')
  // turn/step：quip 挂在本轮最后一步之后——step = 最后一个 step/end（2）+ 1，
  // 占一个主对话永远不会用到的虚拟步，(1, 3) 与本轮任何 assistant/message 都不同槽
  assert.equal(data.turn, 1)
  assert.equal(data.step, 3, 'step is the last step/end of the turn + 1')
  // 没有 attempt。DSH 原生事件没这个字段，quip 不重试；token-usage 的 attempt 是它自己数出来的
  assert.equal('attempt' in data, false, 'no attempt field: DSH has none, quip never retries')
  assert.ok(data.message.id.includes('-1-3-'), 'message id embeds the quip step: ' + data.message.id)
  // message：原生消息体（role/content/source/id）。模型生成 → kind=model 且带 provider/model
  assert.equal(data.message.role, 'assistant')
  assert.deepEqual(data.message.content, [{ type: 'text', text: '（叉腰）这波我自己都觉得很可以' }])
  assert.equal(data.message.source.kind, 'model')
  assert.equal(data.message.source.provider, 'deepseek')
  assert.ok(typeof data.message.id === 'string' && data.message.id !== '', 'message carries an id')
  // usage：原生 TokenUsage
  assert.deepEqual(data.usage, { inputTokens: 321, outputTokens: 12, totalTokens: 333 })
  // request：原生 request/header.header.config 等价物；不设 maxTokens（与请求一致）
  assert.equal(data.request.provider, 'deepseek')
  assert.equal(data.request.temperature, 1.2)
  assert.equal('maxTokens' in data.request, false, 'request carries no maxTokens: length is a prompt constraint')
  // after：这条俏皮话评论的是 seq 3 的那条 assistant/message（id asst-msg-1），直接前驱是 seq 5 的 turn/end
  assert.deepEqual(data.after, { seq: 3, messageId: 'asst-msg-1', turnEndSeq: 5 }, 'after anchors the quip to the reply it comments on')
  // plugin：插件自有元数据，不与原生字段重名
  assert.equal(data.plugin.name, 'dsh-quip')
  assert.equal(data.plugin.purpose, 'dsh-quip/generate')
  assert.equal(data.plugin.source, 'model', 'text came from the model')
  assert.equal(data.plugin.outcome, 'ok', 'model call succeeded')
  assert.equal(data.plugin.routeSource, 'config')
  assert.ok(Number.isFinite(data.plugin.durationMs) && data.plugin.durationMs >= 0)
  // text / provider 不再挂在顶层（它们在 message.content / message.source 里）
  assert.equal('text' in data, false, 'text lives under message.content, not at top level')
  assert.equal('provider' in data, false, 'provider lives under message.source, not at top level')
  assert.equal('model' in data, false, 'model lives under message.source, not at top level')
  assert.equal('session' in data, false, 'no redundant session field')
  assert.equal('ts' in data, false, 'no redundant ts field')
}

// quips 端点。session-test-1 的缓存是 pushQuip 在缓存 miss 时新建的（实时追加路径、
// 没经过冷读），被标记为「可能不完整」：首次 /quips 命中后条数不足会先补读日志再返回
// 全量——这正是「内存中不够也要从文件中读取」的行为，端点返回的是补齐后的列表
{
  const res = makeRes()
  await routes.get('/api/quip/v1/quips').handler({ url: '/api/quip/v1/quips?session=session-test-1' }, res)
  const body = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(body.quips.map((entry) => entry.turn), [0, 1], 'the refill merges log history with the live quip')
  const live = body.quips.find((entry) => entry.turn === 1)
  assert.ok(live, 'the live quip survives the refill')
  assert.equal(live.text, '（叉腰）这波我自己都觉得很可以')
  assert.equal(live.source, 'model')
  // 运行时 entry 在 record 上补 time（刚生成时由插件填），供 client 悬停显示
  assert.ok(Number.isFinite(live.time), 'runtime entry carries time')
  assert.equal('ts' in live, false, 'runtime entry does not carry legacy ts')
}

// health：写入器已解析、实例比对（探测不到宿主 URL 时为 unverified）、appended 计数
{
  const res = makeRes()
  await routes.get('/api/quip/v1/health').handler({}, res)
  const body = JSON.parse(res.body)
  assert.equal(res.statusCode, 200)
  assert.equal(body.persistence.appended, 1)
  assert.equal(body.persistence.failed, 0)
  assert.equal(body.persistence.writerLabel, 'host-resolve', 'writer resolved via standard resolution candidate')
  // require.resolve 返回 realpath（macOS 上 /var → /private/var）；宿主 ESM loader 同样 realpath，
  // 这正是 host-resolve 候选比直接拼路径更可能命中宿主模块缓存的原因。
  assert.equal(body.persistence.writerUrl, pathToFileURL(realpathSync(join(fakeSessionDir, 'lib', 'index.js'))).href)
  assert.equal(body.persistence.instanceMatch, 'unverified', 'mock session exposes no dsh-session source URL')
  assert.equal(body.persistence.ok, true)
  assert.ok(Array.isArray(body.persistence.candidates) && body.persistence.candidates.length >= 1)
}

// generations 端点：列表瘦身（大字段换成四个字数），点开某条时才按 session + ts 取全文
{
  const res = makeRes()
  await routes.get('/api/quip/v1/generations').handler({ url: '/api/quip/v1/generations?limit=10' }, res)
  const body = JSON.parse(res.body)
  const record = body.generations[0]
  assert.equal(record.source, 'model')
  assert.equal(record.text, '（叉腰）这波我自己都觉得很可以')
  assert.equal('raw' in record, false, 'one text field only')
  // 列表不带五个大字段，改带四个字数
  for (const field of ['material', 'systemPrompt', 'rawText', 'reasoningText', 'replayState']) {
    assert.equal(field in record, false, `list drops the large field ${field}`)
  }
  assert.ok(record.materialChars > 0, 'materialChars hints at the full text')
  assert.ok(record.systemPromptChars > 0, 'systemPromptChars hints at the full prompt')
  assert.equal(record.rawTextChars, record.text.length, 'model output has no surrounding whitespace → raw length equals the shown text')
  assert.equal(record.reasoningTextChars, 0, 'no reasoning chunks this turn')
  // 单条全文：session + ts 定位；ts 查不到时给空数组
  const t1 = await fullTraceOf(1)
  assert.ok(t1, 'full trace of turn 1 retrievable via session + ts')
  assert.ok(t1.material.includes('帮我修一下登录页'), 'full trace carries the material')
  assert.ok(t1.systemPrompt.includes('内心弹幕'), 'full trace carries the system prompt')
  {
    const miss = makeRes()
    await routes.get('/api/quip/v1/generations').handler({ url: '/api/quip/v1/generations?session=session-test-1&ts=1' }, miss)
    assert.deepEqual(JSON.parse(miss.body).generations, [], 'an unknown ts yields an empty list')
  }
  // —— 流程 1 的完整生成记录：新增 trace 字段逐项核对 ——
  assert.equal(t1.rawText, '（叉腰）这波我自己都觉得很可以', 'rawText is the pre-trim model output')
  assert.equal(t1.reasoningText, '', 'no reasoning chunks → empty string')
  assert.equal(typeof t1.timing, 'object')
  assert.deepEqual(Object.keys(t1.timing).sort(), ['firstChunkMs', 'firstTextMs', 'persistMs', 'rebuildMs', 'routeMs', 'streamMs'], 'timing always carries all six keys')
  assert.equal(t1.timing.rebuildMs, null, 'live folding does not rebuild from the session log')
  assert.equal(typeof t1.timing.persistMs, 'number', 'the session log was written')
  assert.equal(typeof t1.timing.firstTextMs, 'number', 'text chunks arrived')
  assert.equal(t1.chunks, t1.text.length + 2, 'okStream yields one chunk per char, plus usage and finish')
  assert.equal(t1.timedOut, false, 'a fast turn does not trip the timeout')
  assert.equal(t1.timeoutMs, 150, 'QUIP_TIMEOUT_MS is the effective threshold')
  assert.equal(t1.turnReason, 'completed', 'the turn/end reason is recorded')
  assert.equal(t1.configuredReasoningEffort, 'auto', 'the pre-resolution configured effort is recorded')
  assert.equal(t1.reasoningEffort, null, 'auto routing without an exact model resolves no effort')
  assert.equal(t1.effortsOffered, null, 'no exact model → no declared efforts')
  assert.equal(t1.providerDefaultEffort, null, 'no exact model → no provider default effort')
  assert.equal('modelContextWindow' in t1, false, 'no model metadata → the key does not exist')
  assert.equal(t1.maxChars, 40, 'maxChars snapshot')
  assert.equal(t1.includeReasoning, true, 'includeReasoning snapshot')
  assert.equal(t1.fallbackEnabled, true, 'fallbackEnabled mirrors the fallback config')
  assert.equal(t1.redacted, true, 'redacted mirrors the redact config')
  assert.equal(t1.pluginVersion, packageVersion)
  assert.equal(t1.hostVersion, process.env.DSH_CLIENT_VERSION ?? null, 'hostVersion comes from DSH_CLIENT_VERSION, else null')
  assert.equal('maxTokens' in t1, false, 'maxTokens is a dead field: new records never carry it')
}

// 冷读恢复：只认当前格式（v === 1 且带 message.content）
{
  const res = makeRes()
  await routes.get('/api/quip/v1/quips').handler({ url: '/api/quip/v1/quips?session=session-cold-1' }, res)
  const body = JSON.parse(res.body)
  // 夹具里 7 条 plugin:dsh-quip/* 只有 2 条结构完整；purged 占位行、broken、非 ignorable、
  // 未来版本（v99）全部跳过
  assert.equal(body.quips.length, 2, 'only structurally complete records restored')
  assert.equal(body.quips[0].text, '当前格式的模型句')
  assert.equal(body.quips[0].source, 'model')
  assert.equal(body.quips[1].text, '当前格式的兜底句')
  assert.equal(body.quips[1].source, 'fallback')
  assert.equal(body.quips[1].message.source.kind, 'dsh-quip', 'fallback keeps its producer kind through cold read')
  assert.deepEqual(body.quips[1].after, { seq: 1, messageId: 'a', turnEndSeq: 2 }, 'after anchor survives cold read')
  assert.equal(body.quips[1].time, 8000, 'time comes from the outer event envelope')
}

// 冷读截断：/quips 缓存 miss 恢复出列表后按「每会话保留条数」截掉开头的旧条目，
// 与内存追加（pushQuip）共用同一个上限取法——重开长会话不再先看到全量历史
{
  // 上限 4：6 条日志只留最新的 4 条（turn 303–306），开头两条（301/302）被截掉
  config.historyPerSession = 4
  const res = makeRes()
  await routes.get('/api/quip/v1/quips').handler({ url: '/api/quip/v1/quips?session=session-cold-cap4' }, res)
  const body = JSON.parse(res.body)
  assert.equal(body.quips.length, 4, 'cold read truncates to the kept-per-session limit')
  assert.deepEqual(body.quips.map((entry) => entry.turn), [303, 304, 305, 306], 'cold read keeps the newest entries, oldest dropped')

  // 上限 6：6 条全在（上限不小于日志条数时不截）
  config.historyPerSession = 6
  const res6 = makeRes()
  await routes.get('/api/quip/v1/quips').handler({ url: '/api/quip/v1/quips?session=session-cold-cap6' }, res6)
  assert.equal(JSON.parse(res6.body).quips.length, 6, 'a limit at or above the log size keeps every entry')
  config.historyPerSession = 32
  // 默认 32 不截断：上面的 session-cold-1 夹具只有 2 条完整记录，全量恢复（复用其断言）
}

// status 返回配置 + 每个模型的思考等级元数据（设置卡下拉用）
// defaults 的测试基准：Schema 里每个字段的 .default(...) 值（与 currentConfig
// 的兜底值一一对应）。host 不另抄常量表，接口数据直接来自 Config({})；
// 这里先锁死 Config({}) 的行为本身，再断言接口字段
// modelSource 的 Schema 默认是空串（老配置只有 followSessionModel: false 时不被静默覆盖成 session），
// /status 的 defaults 再把它规范化为 'session'（见下方 statusDefaults）。
const schemaDefaults = {
  enabled: true, style: 'bigfish', outputLanguage: 'auto', customPrompt: '', customFallbacks: '', modelSource: '', followSessionModel: true,
  provider: 'auto', model: 'auto', reasoningEffort: 'auto',
  maxChars: 64, temperature: 1.2, timeoutSeconds: 120,
  includeInterrupted: false, includeReasoning: true, includeRecentContext: false, redact: true,
  fallback: true, historyPerSession: 32, writeSessionLog: false,
}
/** /status 下发的 defaults：与 schemaDefaults 仅 modelSource 不同（规范化为 session）。 */
const statusDefaults = { ...schemaDefaults, modelSource: 'session' }
{
  const raw = Config({})
  assert.ok(raw !== null && typeof raw === 'object', 'Config({}) returns the per-field default object')
  assert.deepEqual(Object.keys(raw).sort(), Object.keys(schemaDefaults).sort(), 'Config({}) exposes every schema field (no extra, none missing)')
  for (const [key, want] of Object.entries(schemaDefaults)) {
    const box = raw[key]
    const got = box !== null && typeof box === 'object' && typeof box.get === 'function' ? box.get() : box
    assert.equal(got, want, `Config({}).${key} resolves to the schema default (${JSON.stringify(want)})`)
  }
  // 配置向后兼容：老配置文件只有 followSessionModel: false、没有 modelSource——经 Schema 解析后 modelSource
  // 必须仍是空串（不被默认值覆盖），currentConfig 再据此推导为 fixed；true 时推导为 session
  const legacyOff = Config({ followSessionModel: false })
  assert.equal(legacyOff.modelSource.get(), '', 'a legacy config without modelSource is not silently filled with a default')
  assert.equal(currentConfig(legacyOff).modelSource, 'fixed', 'legacy followSessionModel: false derives modelSource fixed')
  assert.equal(currentConfig(legacyOff).followSessionModel, false)
  const legacyOn = Config({ followSessionModel: true })
  assert.equal(currentConfig(legacyOn).modelSource, 'session', 'legacy followSessionModel: true derives modelSource session')
  assert.equal(currentConfig(legacyOn).followSessionModel, true)
  // 显式 modelSource 优先于兼容字段；非法值按兼容字段推导
  assert.equal(currentConfig(Config({ modelSource: 'auxiliary', followSessionModel: true })).modelSource, 'auxiliary')
  assert.equal(currentConfig(Config({ modelSource: 'auxiliary', followSessionModel: true })).followSessionModel, false, 'followSessionModel stays in sync with modelSource')
  assert.throws(() => Config({ modelSource: 'bogus' }), 'the schema rejects a modelSource outside the enum')
  assert.equal(currentConfig({ modelSource: 'bogus', followSessionModel: false }).modelSource, 'fixed', 'an invalid modelSource (no-schema env) falls back to the legacy field')
  // 无 Schema 环境的普通对象配置同样推导
  assert.equal(currentConfig({ followSessionModel: false }).modelSource, 'fixed')
  assert.equal(currentConfig({}).modelSource, 'session')
  assert.equal(currentConfig({ modelSource: 'auxiliary' }).followSessionModel, false)
}
{
  const res = makeRes()
  await routes.get('/api/quip/v1/status').handler({}, res)
  const body = JSON.parse(res.body)
  assert.equal(body.providers.length, 1)
  assert.deepEqual(body.providers[0].models.map((m) => m.id), ['deepseek-chat', 'deepseek-reasoner'])
  assert.deepEqual(body.providers[0].models[0].efforts, [], 'model without reasoning declares no efforts')
  assert.deepEqual(body.providers[0].models[1].efforts.map((e) => e.id), ['low', 'high', 'max'])
  assert.equal(body.providers[0].models[1].defaultEffort, 'max')
  assert.equal(body.config.style, 'playful')
  assert.equal(body.config.reasoningEffort, 'auto')
  // 当前测试配置是老形态（只有 followSessionModel: false）：status 同步下发推导后的 modelSource 与同步后的兼容字段
  assert.equal(body.config.modelSource, 'fixed', 'status config derives modelSource from the legacy field')
  assert.equal(body.config.followSessionModel, false, 'status config keeps the legacy field in sync')
  // defaults：全部配置字段的默认值，设置卡「恢复默认」的数据来源
  // 存在性断言先行：字段缺失时让消息可见，而不是在 undefined 上抛 TypeError
  assert.ok(body.defaults !== null && typeof body.defaults === 'object', 'status carries defaults for the restore action')
  assert.deepEqual(body.defaults, statusDefaults, 'status defaults equal the schema defaults field by field (modelSource normalized to session)')
  // stylePrompts：恰好 4 个内置风格、不含 custom，值与 generate() 的系统提示词同口径
  // 存在性断言先行：字段缺失时让消息可见，而不是在 Object.keys(undefined) 上抛 TypeError
  assert.ok(body.stylePrompts !== null && typeof body.stylePrompts === 'object', 'status carries stylePrompts')
  assert.deepEqual(Object.keys(body.stylePrompts).sort(), [...STYLE_IDS].sort(), 'stylePrompts covers exactly the built-in styles')
  assert.equal('custom' in body.stylePrompts, false, 'stylePrompts excludes custom: its prompt is the user-edited config itself')
  assert.equal(body.outputRules, buildOutputRules({ maxChars: body.config.maxChars }), 'status carries outputRules rendered at the current maxChars')
  assert.deepEqual(body.outputLanguages, ['auto', 'zh', 'en'], 'status carries supported outputLanguages')
  assert.equal(body.autoLanguage, 'zh', 'status exposes resolved autoLanguage')
  assert.ok(body.stylePromptsByLang?.zh && body.stylePromptsByLang?.en, 'status carries bilingual stylePromptsByLang')
  assert.equal(body.outputRulesByLang?.en, buildOutputRules({ maxChars: body.config.maxChars, lang: 'en', forceLanguage: true }), 'status carries forced English outputRulesByLang')
  assert.equal(body.outputRulesByLang?.zh, buildOutputRules({ maxChars: body.config.maxChars, lang: 'zh', forceLanguage: true }), 'status carries forced Chinese outputRulesByLang')
  assert.equal(body.outputRulesAutoByLang?.en, buildOutputRules({ maxChars: body.config.maxChars, lang: 'en', forceLanguage: false }), 'status carries non-forced English outputRulesAutoByLang')
  assert.equal(body.outputRulesAutoByLang?.zh, buildOutputRules({ maxChars: body.config.maxChars, lang: 'zh', forceLanguage: false }), 'status carries non-forced Chinese outputRulesAutoByLang')
  // 口径要对「误带用户提示词」敏感：内置风格的提示词必须以空 customPrompt 组装，
  // 即便配置里的 customPrompt 是非空的用户文案也不得混进去
  config.customPrompt = '用户自定义提示词XYZ'
  try {
    const resUser = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, resUser)
    const bodyUser = JSON.parse(resUser.body)
    for (const id of STYLE_IDS) {
      assert.equal(bodyUser.stylePrompts[id], buildSystemPrompt(id, '', { maxChars: bodyUser.config.maxChars }), `stylePrompts[${id}] equals the assembled system prompt at the current maxChars`)
      assert.ok(!bodyUser.stylePrompts[id].includes('用户自定义提示词XYZ'), `stylePrompts[${id}] never embeds the user's custom prompt`)
    }
  } finally {
    config.customPrompt = ''
  }
  // 字数上限改配置后再次请求，提示词与 outputRules 跟着变（现算不缓存，配置是 volatile 的）
  config.maxChars = 72
  {
    const res72 = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, res72)
    const body72 = JSON.parse(res72.body)
    assert.equal(body72.stylePrompts.playful, buildSystemPrompt('playful', '', { maxChars: 72 }), 'stylePrompts recompute against the new maxChars on the next request')
    assert.equal(body72.outputRules, buildOutputRules({ maxChars: 72 }), 'outputRules recomputes against the new maxChars on the next request')
    // defaults 与当前配置无关：config.maxChars 已改成 72，defaults 仍是 schema 的 64
    assert.deepEqual(body72.defaults, statusDefaults, 'defaults stay at the schema defaults while the config changes')
  }
  // 换一个字段再验一遍：timeoutSeconds 改过之后 defaults.timeoutSeconds 仍为 schema 默认
  config.timeoutSeconds = 300
  {
    const resTimeout = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, resTimeout)
    const bodyTimeout = JSON.parse(resTimeout.body)
    assert.equal(bodyTimeout.config.timeoutSeconds, 300, 'the changed timeout is visible in status config')
    assert.equal(bodyTimeout.defaults.timeoutSeconds, 120, 'defaults.timeoutSeconds stays at the schema default after the config change')
  }
  delete config.timeoutSeconds
  config.maxChars = 40

  // POST /config 校验：style 为 custom 时 customPrompt 不能为空或纯空白
  const editsBeforeCustom = configEdits.length
  const rEmpty = await postConfig({ style: 'custom', customPrompt: '' })
  assert.equal(rEmpty.status, 400, 'POST /config rejects custom style with empty customPrompt')
  assert.ok(JSON.parse(rEmpty.body).error.includes('customPrompt'), '400 error mentions customPrompt')
  const rBlank = await postConfig({ style: 'custom', customPrompt: '   \n\t ' })
  assert.equal(rBlank.status, 400, 'POST /config rejects custom style with whitespace-only customPrompt')
  assert.equal(configEdits.length, editsBeforeCustom, 'rejected custom config does not call configEditor')
  const rValidCustom = await postConfig({ style: 'custom', customPrompt: '用第三人称旁白播报' })
  assert.equal(rValidCustom.status, 200, 'POST /config accepts custom style with non-empty customPrompt')
  assert.equal(configEdits.length, editsBeforeCustom + 1, 'valid custom config commits via configEditor')
}

// ---- 所有插件端点都显式要求宿主认证 ----
assert.deepEqual([...routes.keys()].sort(), ['banner', 'config', 'generations', 'health', 'quips', 'status', 'watch']
  .map((endpoint) => '/api/quip/v1/' + endpoint))
for (const [path, route] of routes) {
  assert.equal(route.auth, 'required', `${path} requires host authentication`)
}

{
  const route = routes.get('/api/quip/v1/banner')
  const res = makeRes()
  await route.handler({ method: 'GET' }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers['Content-Type'], 'image/webp')
  assert.deepEqual(res.body, readFileSync(new URL('../assets/quip.webp', import.meta.url)))
  const post = makeRes()
  await route.handler({ method: 'POST' }, post)
  assert.equal(post.statusCode, 405)
}

// ---- 流程 2：品牌检查失败必须可见 ----
const warningsBeforeBrandFailure = warnings.length
fakeSession.state.mode = 'brand'
emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 2 }, seq: 6 })
emit({ type: 'user/message', time: Date.now() - 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '再检查下' }] }, seq: 7 })
emit({ type: 'assistant/message', time: Date.now(), data: { message: { content: [{ type: 'text', text: '检查完毕' }] } }, seq: 8 })
emit({ type: 'turn/end', time: Date.now(), data: { turn: 2, reason: { kind: 'completed' } }, seq: 9 })
await wait(120)

assert.ok(warnings.slice(warningsBeforeBrandFailure).some(([format, name, message]) =>
  format.includes('plugin record append failed') && name === 'TypeError' && message.includes('Receiver must be an instance')))
assert.equal(fakeSession.calls.length, 2, 'second append attempted (not short-circuited)')
{
  const res = makeRes()
  await routes.get('/api/quip/v1/health').handler({}, res)
  const body = JSON.parse(res.body)
  assert.equal(body.persistence.appended, 1)
  assert.equal(body.persistence.failed, 1, 'brand-check failure counted')
  assert.equal(body.persistence.lastError.name, 'TypeError')
  assert.equal(body.persistence.lastError.message, 'Receiver must be an instance of class Session')
  assert.equal(body.persistence.ok, false, 'health reports not ok after a failed append')
}
// 俏皮话本身仍在内存里（SSE/端点可读），不因持久化失败丢句。
// 历史轮和此前生成的尾注也仍在缓存中。
{
  const res = makeRes()
  await routes.get('/api/quip/v1/quips').handler({ url: '/api/quip/v1/quips?session=session-test-1' }, res)
  assert.deepEqual(JSON.parse(res.body).quips.map((quip) => quip.turn), [0, 1, 2])
}
fakeSession.state.mode = 'ok'

// 写入失败也算「调用过写会话日志」：persistMs 是非负数字，而不是 null
{
  const t2 = await fullTraceOf(2)
  assert.ok(t2, 'turn 2 traced')
  assert.equal(typeof t2.timing.persistMs, 'number', 'persistMs counts even a failed session-log append')
}

// ---- 流程 3：SSE 推送 ----
{
  const res = makeRes()
  const req = { url: '/api/quip/v1/watch?session=session-test-1', on: () => {} }
  routes.get('/api/quip/v1/watch').handler(req, res)
  assert.ok(res.events[0].startsWith('retry:'))
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 3 }, seq: 10 })
  emit({ type: 'user/message', time: Date.now() - 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第三轮' }] }, seq: 11 })
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 3, reason: { kind: 'completed' } }, seq: 12 })
  await wait(120)
  const frames = res.events.filter((frame) => frame.startsWith('data: '))
  // 状态帧契约：开跑 generating → 推出 quip 帧；推了 quip 帧就不再发 done
  assert.equal(frames.length, 2, 'generating frame then the quip frame for turn 3')
  assert.deepEqual(JSON.parse(frames[0].slice(6)), { state: 'generating', turn: 3 }, 'the generating frame opens the turn')
  const quipFrame = JSON.parse(frames[1].slice(6))
  assert.equal(quipFrame.turn, 3)
  assert.ok(typeof quipFrame.text === 'string' && quipFrame.text !== '', 'the quip frame carries the shown text')
  assert.equal(frames.some((frame) => JSON.parse(frame.slice(6)).state === 'done'), false, 'no done frame follows a pushed quip frame')

  // 第 3 轮恢复正常写入后，健康状态恢复，累计失败次数仍保留。
  const health = makeRes()
  await routes.get('/api/quip/v1/health').handler({}, health)
  const { persistence } = JSON.parse(health.body)
  assert.equal(persistence.appended, 2)
  assert.equal(persistence.failed, 1)
  assert.equal(persistence.lastError, null)
  assert.equal(persistence.ok, true, 'health recovers after the next successful append')
}

// ---- 流程 4：开关关闭、error 轮次、子代理 ----
const before = generatedCalls.length
config.enabled = false
emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 4 }, seq: 13 })
emit({ type: 'turn/end', time: Date.now(), data: { turn: 4, reason: { kind: 'completed' } }, seq: 14 })
await wait(30)
config.enabled = true
emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 5 }, seq: 15 })
emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'x' }] }, seq: 16 })
emit({ type: 'turn/end', time: Date.now(), data: { turn: 5, reason: { kind: 'error' } }, seq: 17 })
await wait(30)
const sub = { id: 'child-1', header: { origin: 'subagent', delegationDepth: 1 } }
for (const { name, listener } of listeners) {
  if (name === 'session/event') {
    listener(sub, { type: 'turn/start', data: { turn: 1 }, seq: 1 })
    listener(sub, { type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'x' }] }, seq: 2 })
    listener(sub, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } }, seq: 3 })
  }
}
await wait(30)
assert.equal(generatedCalls.length, before, 'disabled / error / subagent turns do not generate')

// ---- 流程 5：LLM 失败 → 兜底池 ----
streamMode = 'fail'
emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 6 }, seq: 18 })
emit({ type: 'user/message', time: Date.now() - 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第六轮' }] }, seq: 19 })
emit({ type: 'turn/end', time: Date.now(), data: { turn: 6, reason: { kind: 'completed' } }, seq: 20 })
await wait(120)
{
  const res = makeRes()
  await routes.get('/api/quip/v1/quips').handler({ url: '/api/quip/v1/quips?session=session-test-1' }, res)
  const t6 = JSON.parse(res.body).quips.find((entry) => entry.turn === 6)
  assert.equal(t6?.source, 'fallback', 'fallback quip after llm failure')
}
{
  // 兜底句写进日志时的形状：必须和「模型真的生成了」在字段上可区分
  const rec6 = fakeSession.calls.map((c) => c.data).find((d) => d?.turn === 6)
  assert.ok(rec6, 'turn 6 record was appended')
  assert.deepEqual(rec6.message.source, { kind: 'dsh-quip' }, 'fallback line carries the plugin producer kind — no model attribution')
  assert.equal(rec6.plugin.source, 'fallback', 'plugin.source marks the text as fallback')
  assert.equal(rec6.plugin.outcome, 'error', 'plugin.outcome keeps why the model call fell back')
  assert.equal(rec6.usage, null, 'fail stream yields no usage chunk → usage is null, not fabricated')
  assert.equal(rec6.request.provider, 'deepseek', 'request still records the route that was attempted')
  assert.equal(rec6.plugin.finish, 'error', 'finish kind is recorded even when the stream failed')
  assert.deepEqual(rec6.plugin.failure, { code: 'PROVIDER_ERROR', message: 'provider down' }, 'failure summary mirrors the finish failure')
  // 本轮没有 assistant/message：锚点 seq/id 为 null，但 turn/end 的 seq（直接前驱）仍有
  assert.deepEqual(rec6.after, { seq: null, messageId: null, turnEndSeq: 20 }, 'no assistant reply this turn → anchor seq null, turnEndSeq still set')
}

// ---- 流程 6：超时必须被记录为 timeout，而不是混成 fallback ----
streamMode = 'hang'
emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 7 }, seq: 21 })
emit({ type: 'user/message', time: Date.now() - 1000, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第七轮' }] }, seq: 22 })
emit({ type: 'turn/end', time: Date.now(), data: { turn: 7, reason: { kind: 'completed' } }, seq: 23 })
await wait(500) // > QUIP_TIMEOUT_MS(150) + 余量
{
  const res = makeRes()
  await routes.get('/api/quip/v1/generations').handler({ url: '/api/quip/v1/generations?limit=5' }, res)
  const t7 = JSON.parse(res.body).generations.find((entry) => entry.turn === 7)
  assert.ok(t7, 'turn 7 traced')
  assert.equal(t7.outcome, 'timeout', 'model-call outcome records the timeout')
  assert.equal(t7.source, 'fallback', 'fallback still supplies a line after timeout')
  assert.match(t7.error, /exceeded 150 ms/)
  // 中途被中止的部分输出不再单独保留：text 就是用户最终看到的那句（兜底句），原因看 error
  assert.notEqual(t7.text, '半句', 'partial output is not what the user saw')
  assert.ok(t7.text !== '', 'fallback text is the final text')
  // 插件自己的超时信号先打断：finish 没拿到，失败事实也不存在
  assert.equal(t7.finishKind, null, 'timeout aborts before any finish chunk arrives')
  assert.equal(t7.failure, null, 'timeout carries no failure fact')
  // 超时的完整记录：timedOut / rawText / timing 细节只在全文里可读
  const full7 = await fullTraceOf(7)
  assert.ok(full7, 'turn 7 full trace retrievable via session + ts')
  assert.equal(full7.timedOut, true, 'the plugin timeout signal fired')
  assert.equal(full7.timeoutMs, 150, 'timeoutMs records the effective threshold')
  assert.equal(full7.rawText, '半句', 'rawText keeps the received-but-never-shown partial text')
  assert.equal(typeof full7.timing.firstTextMs, 'number', 'the partial text arrived before the abort')
  // setTimeout（单调时钟）与 Date.now()（墙钟）在毫秒边界可能差 1-2ms，留少量容差避免 CI 偶发抖动
  assert.ok(
    full7.timing.streamMs >= 135,
    `streamMs (${full7.timing.streamMs} ms) covers the timeout window (150 ms)`,
  )
}
// 超时后仍按 fallback 配置给出一句，不丢轮
{
  const res = makeRes()
  await routes.get('/api/quip/v1/quips').handler({ url: '/api/quip/v1/quips?session=session-test-1' }, res)
  const t7 = JSON.parse(res.body).quips.find((entry) => entry.turn === 7)
  assert.equal(t7?.source, 'fallback')
}

// ---- 流程 7：思考等级解析 ----
{
  streamMode = 'ok'
  config.provider = 'deepseek'
  config.model = 'deepseek-reasoner'
  const before7 = generatedCalls.length
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 8 }, seq: 24 })
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第八轮' }] }, seq: 25 })
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 8, reason: { kind: 'completed' } }, seq: 26 })
  await wait(120)
  // auto → efforts[0]（最低），而不是 provider 侧可能很高的 defaultEffort(max)
  assert.equal(generatedCalls[before7].reasoningEffort, 'low', 'auto picks the lowest declared effort')
  assert.equal(generatedCalls[before7].model, 'deepseek-reasoner')
  const rec8 = fakeSession.calls.at(-1).data
  assert.equal(rec8.turn, 8)
  // 新结构：路由在 request，归属在 message.source
  assert.equal(rec8.request.reasoningEffort, 'low')
  assert.equal(rec8.message.source.provider, 'deepseek')
  assert.equal(rec8.message.source.model, 'deepseek-reasoner')
  // 生成记录带模型元数据与等级解析的两端：配置值（解析前）与实际生效值（解析后）
  {
    const res = makeRes()
    await routes.get('/api/quip/v1/generations').handler({ url: '/api/quip/v1/generations?limit=50' }, res)
    const t8 = JSON.parse(res.body).generations.find((entry) => entry.turn === 8)
    assert.ok(t8, 'turn 8 traced')
    assert.equal(t8.configuredReasoningEffort, 'auto', 'the configured value is recorded before resolution')
    assert.equal(t8.reasoningEffort, 'low', 'auto resolves to the lowest declared effort')
    assert.deepEqual(t8.effortsOffered, ['low', 'high', 'max'], 'the declared efforts are recorded low to high')
    assert.equal(t8.providerDefaultEffort, 'max', 'the provider default effort is recorded')
    assert.equal(t8.modelContextWindow, 128000, 'contextWindow from resolveModelInfo lands in the trace')
    assert.equal(t8.modelDefaultMaxTokens, 8192, 'defaultMaxTokens from resolveModelInfo lands in the trace')
  }
  config.reasoningEffort = 'high'
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 9 }, seq: 27 })
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第九轮' }] }, seq: 28 })
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 9, reason: { kind: 'completed' } }, seq: 29 })
  await wait(120)
  assert.equal(generatedCalls[before7 + 1].reasoningEffort, 'high', 'explicit effort is passed through')
  {
    const res = makeRes()
    await routes.get('/api/quip/v1/generations').handler({ url: '/api/quip/v1/generations?limit=50' }, res)
    const t9 = JSON.parse(res.body).generations.find((entry) => entry.turn === 9)
    assert.ok(t9, 'turn 9 traced')
    assert.equal(t9.configuredReasoningEffort, 'high', 'an explicit config effort is recorded as configured')
    assert.equal(t9.reasoningEffort, 'high', 'an explicit config effort is used as-is')
  }
  config.reasoningEffort = 'auto'
  config.provider = 'auto'
  config.model = 'auto'
  // 关闭 includeReasoning：素材不再带思考过程段
  config.includeReasoning = false
  const before10 = generatedCalls.length
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 10 }, seq: 30 })
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第十轮' }] }, seq: 31 })
  emit({ type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: '内心戏' }, { type: 'text', text: '正文' }] } }, seq: 32 })
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 10, reason: { kind: 'completed' } }, seq: 33 })
  await wait(120)
  const material10 = generatedCalls[before10].messages[0].content[0].text
  assert.ok(!material10.includes('内心戏') && !material10.includes('思考过程'), 'reasoning omitted when disabled')
  assert.ok(material10.includes('正文'), 'visible text still present')
  config.includeReasoning = true
}

// ---- 额度耗尽这类失败必须可见，不能被记成 ok ----
{
  streamMode = 'empty'
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 11 }, seq: 40 })
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第十一轮' }] }, seq: 41 })
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 11, reason: { kind: 'completed' } }, seq: 42 })
  await wait(150)
  {
    const res = makeRes()
    await routes.get('/api/quip/v1/generations').handler({ url: '/api/quip/v1/generations?limit=5' }, res)
    const t11 = JSON.parse(res.body).generations.find((entry) => entry.turn === 11)
    assert.ok(t11, 'turn 11 traced')
    assert.equal(t11.outcome, 'empty', 'no-text stream is recorded as empty, not ok')
    assert.match(t11.error, /returned no text/)
    assert.equal(t11.finishKind, 'stop', 'the empty stream did end with a stop finish')
    assert.equal(t11.failure, null, 'a stop finish carries no failure')
    // 兜底仍然给出一句，用户不至于什么都没有
    assert.equal(t11.source, 'fallback')
    assert.ok(t11.text !== '', 'fallback still supplies a line')
  }
  {
    // 「调用了模型但零输出 → 兜底」与「没调模型 → 兜底」在 record 里靠 outcome 区分；
    // 前者带那次调用的真实 usage（全 0），后者 usage 为 null
    const rec11 = fakeSession.calls.map((c) => c.data).find((d) => d?.turn === 11)
    assert.ok(rec11, 'turn 11 record was appended')
    assert.equal(rec11.plugin.source, 'fallback')
    assert.equal(rec11.plugin.outcome, 'empty', 'outcome tells "model was called but returned nothing"')
    assert.deepEqual(rec11.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, 'real usage of the empty call is kept')
    assert.deepEqual(rec11.message.source, { kind: 'dsh-quip' }, 'still a fallback line, not a model line')
  }
  // finish chunk 自带 error 时同样记失败并保留原始原因
  streamMode = 'finishError'
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 12 }, seq: 43 })
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第十二轮' }] }, seq: 44 })
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 12, reason: { kind: 'completed' } }, seq: 45 })
  await wait(150)
  {
    const res = makeRes()
    await routes.get('/api/quip/v1/generations').handler({ url: '/api/quip/v1/generations?limit=5' }, res)
    const t12 = JSON.parse(res.body).generations.find((entry) => entry.turn === 12)
    assert.equal(t12.outcome, 'error', 'a finish-chunk error is a failure')
    assert.match(t12.error, /insufficient quota/, 'the model error survives into the trace')
    assert.equal(t12.finishKind, 'error', 'finish kind records the failure ending')
    assert.deepEqual(t12.failure, { message: 'insufficient quota', code: 'ACCOUNT_QUOTA_EXCEEDED', status: 429 }, 'failure is kept verbatim')
  }
  {
    // 失败事实也精简进会话日志 record，让日志读者不用回查生成记录就能归因
    const rec12 = fakeSession.calls.map((c) => c.data).find((d) => d?.turn === 12)
    assert.ok(rec12, 'turn 12 record was appended')
    assert.equal(rec12.plugin.finish, 'error', 'record carries the finish kind')
    assert.deepEqual(rec12.plugin.failure, { code: 'ACCOUNT_QUOTA_EXCEEDED', message: 'insufficient quota', status: 429 }, 'record failure is the trimmed summary')
  }
  streamMode = 'ok'
}

// ---- 流程 8：跟随会话模型 ----
{
  streamMode = 'ok'
  config.followSessionModel = true
  // 会话记录一次用户切换（zai-coding-cn/glm-5.4 + max），之后生成必须用它
  emit({ type: 'model/selection', data: { provider: 'zai-coding-cn', model: 'glm-5.4', reasoningEffort: 'max' }, seq: 50 })
  const before8 = generatedCalls.length
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 13 }, seq: 51 })
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第十三轮' }] }, seq: 52 })
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 13, reason: { kind: 'completed' } }, seq: 53 })
  await wait(150)
  assert.equal(generatedCalls[before8].provider, 'zai-coding-cn', 'route follows the session selection')
  assert.equal(generatedCalls[before8].model, 'glm-5.4')
  assert.equal(generatedCalls[before8].reasoningEffort, 'max', 'session effort is used as-is')
  assert.equal(fakeSession.calls.at(-1).data.plugin.routeSource, 'session')

  // request/header 是实际请求路由，能补上会话没显式选的等级
  emit({ type: 'request/header', data: { header: { config: { provider: 'workbuddy', model: 'hy4flash-free', reasoningEffort: 'low' } } }, seq: 54 })
  const before8b = generatedCalls.length
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 14 }, seq: 55 })
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第十四轮' }] }, seq: 56 })
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 14, reason: { kind: 'completed' } }, seq: 57 })
  await wait(150)
  assert.equal(generatedCalls[before8b].provider, 'workbuddy', 'request header updates the tracked route')
  assert.equal(generatedCalls[before8b].model, 'hy4flash-free')
  assert.equal(generatedCalls[before8b].reasoningEffort, 'low')

  // 关闭跟随：回落到配置的 provider/model
  config.followSessionModel = false
  config.provider = 'deepseek'
  config.model = 'deepseek-reasoner'
  const before8c = generatedCalls.length
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 15 }, seq: 58 })
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第十五轮' }] }, seq: 59 })
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 15, reason: { kind: 'completed' } }, seq: 60 })
  await wait(150)
  assert.equal(generatedCalls[before8c].provider, 'deepseek', 'config route when not following')
  assert.equal(fakeSession.calls.at(-1).data.plugin.routeSource, 'config')
  config.followSessionModel = false
  config.provider = 'auto'
  config.model = 'auto'
}


// ---- quip 占最后一步之后的槽位，主对话的重试不影响它 ----
{
  streamMode = 'ok'
  const beforeR = fakeSession.calls.length
  // 主对话最后一步 step 1 重试了两次：那条 assistant/message 按 token-usage 的规则是 (20, 1, 2)
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 20 }, seq: 61 })
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '重试轮' }] }, seq: 62 })
  emit({ type: 'step/end', data: { turn: 20, step: 1 }, seq: 63 })
  emit({ type: 'llm/retry-started', data: { turn: 20, step: 1, retry: 1 }, seq: 64 })
  emit({ type: 'llm/retry-started', data: { turn: 20, step: 1, retry: 2 }, seq: 65 })
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 20, reason: { kind: 'completed' } }, seq: 66 })
  await wait(150)
  const recR = fakeSession.calls[beforeR].data
  assert.equal(recR.turn, 20)
  assert.equal(recR.step, 2, 'quip takes the slot after the last step: 1 + 1')
  assert.equal('attempt' in recR, false, 'no attempt field even when the main loop retried: those retries belong to step 1')
  // 主对话那条重试后成功的消息按 token-usage 规则是 (20, 1, 2)；quip 是 (20, 2, 0)——不同槽
  assert.notDeepEqual([recR.turn, recR.step, 0], [20, 1, 2], 'quip slot differs from the retried main-loop message')
}

// ---- 流程 8d：展示文本保留引号——带包裹引号的输出原样成为最终文本 ----
{
  streamMode = 'quoted'
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 21 }, seq: 67 })
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二十一轮' }] }, seq: 68 })
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 21, reason: { kind: 'completed' } }, seq: 69 })
  await wait(120)
  const res = makeRes()
  await routes.get('/api/quip/v1/generations').handler({ url: '/api/quip/v1/generations?limit=5' }, res)
  const t21 = JSON.parse(res.body).generations.find((entry) => entry.turn === 21)
  assert.equal(t21.source, 'model')
  // 这条短输出保留包裹整句的引号，写进会话日志的文本与展示一致。
  assert.equal(t21.text, '"把引号也当成我的一部分"', 'quoted model output is shown verbatim')
  assert.equal(fakeSession.calls.at(-1).data.message.content[0].text, '"把引号也当成我的一部分"', 'record text equals the shown text')
  streamMode = 'ok'
}


// ---- 流程 9：轮次中途插件重载（内存素材丢失）→ turn/end 时从会话日志补折，这轮不丢 ----
{
  // 模拟重载后的 ctx：turn/start 与中间事件都没被看到，只收到 turn/end；
  // readSession 返回的日志里本轮 turn/end 尚未持久化（批处理窗口内）——after.seq 来自日志、after.turnEndSeq 来自实时事件
  const sess = { id: 'session-rebuild', header: { origin: null, delegationDepth: 0 } }
  const before = generatedCalls.length
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 5, reason: { kind: 'completed' } }, seq: 30 }, sess)
  await wait(150)
  assert.equal(generatedCalls.length, before + 1, 'turn/end without in-memory material rebuilds it from the session log and still generates')
  const call = generatedCalls[before]
  assert.ok(call.messages[0].content[0].text.includes('补折轮次的用户发言'), 'rebuilt material carries the user text from the log')
  assert.ok(call.messages[0].content[0].text.includes('补折轮次的回复'), 'rebuilt material carries the assistant text from the log')
  const rec = fakeSession.calls.at(-1).data
  assert.equal(rec.turn, 5)
  assert.equal(rec.step, 4, 'virtual step = last step/end in the log + 1')
  assert.equal(rec.after.seq, 28, 'after.seq is the last assistant/message read from the log')
  assert.equal(rec.after.messageId, 'asst-rebuild')
  assert.equal(rec.after.turnEndSeq, 30, 'turnEndSeq comes from the live turn/end event')
  // 补折路径的 timing.rebuildMs 是非负数字（与实时折叠的 null 形成对照）
  const t5 = await fullTraceOf(5, 'session-rebuild')
  assert.ok(t5, 'turn 5 (rebuilt) traced')
  assert.ok(typeof t5.timing.rebuildMs === 'number' && t5.timing.rebuildMs >= 0, 'rebuildMs is a non-negative number on the rebuilt path')
  // 找不到本轮 turn/start（日志里没有这一轮）→ 安静放弃，不抛错、不生成
  const before2 = generatedCalls.length
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 77, reason: { kind: 'completed' } }, seq: 40 }, sess)
  await wait(80)
  assert.equal(generatedCalls.length, before2, 'a turn/end whose turn is absent from the log is dropped quietly')
}

// ---- 流程 9b：目标轮结束事件已落盘，补折在下一轮 turn/start 前停止 ----
{
  // 读会话日志与下一轮开始之间存在竞态：readSession 的快照里可能已经有下一轮的事件。
  // 下一轮的 turn/start、发言、回复与 turn/end 都排除在补折范围之外。
  const sess = { id: 'session-rebuild3', header: { origin: null, delegationDepth: 0 } }
  const before = generatedCalls.length
  // 只发目标轮的实时 turn/end（seq 404 与夹具一致，最终 turnEndSeq 取实时事件的 seq）
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 7, reason: { kind: 'completed' } }, seq: 404 }, sess)
  await wait(150)
  assert.equal(generatedCalls.length, before + 1, 'rebuild3: the capped rebuild still generates for the target turn')
  const material = generatedCalls.at(-1).messages[0].content[0].text
  assert.ok(material.includes('目标轮发言') && material.includes('目标轮回复'), 'rebuild3: material carries the target turn texts')
  assert.ok(!material.includes('下一轮发言') && !material.includes('下一轮回复'), 'rebuild3: material excludes the next turn')
  const rec = fakeSession.calls.at(-1).data
  assert.equal(rec.turn, 7, 'rebuild3: the session-log record pins to the target turn')
  const t7 = await fullTraceOf(7, 'session-rebuild3')
  assert.ok(t7, 'rebuild3: traced')
  assert.equal(t7.turn, 7)
  assert.equal(t7.afterSeq, 403, 'rebuild3: afterSeq is the target turn\'s last assistant message')
  assert.equal(t7.turnEndSeq, 404, 'rebuild3: turnEndSeq is the target turn\'s own end seq')
  assert.ok(t7.messageId.startsWith('quip-') && t7.messageId.includes('-7-'), 'rebuild3: messageId pins the record to turn 7: ' + t7.messageId)
  assert.ok(Number.isFinite(t7.step), 'rebuild3: step is a finite number')
  assert.ok(typeof t7.timing.rebuildMs === 'number' && t7.timing.rebuildMs >= 0, 'rebuild3: rebuildMs is a non-negative number on the rebuilt path')
}

// ---- 流程 9c：目标轮结束事件未落盘，补折仍在下一轮 turn/start 前停止 ----
{
  // 日志补折遇到下一轮 turn/start 就停。本轮结束原因与 turnEndSeq 由实时 turn/end 补齐。
  const sess = { id: 'session-rebuild4', header: { origin: null, delegationDepth: 0 } }
  const before = generatedCalls.length
  // 实时 turn/end 的 seq 507：夹具里下一轮 turn/end 用 508，两者不重叠
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 7, reason: { kind: 'completed' } }, seq: 507 }, sess)
  await wait(150)
  assert.equal(generatedCalls.length, before + 1, 'rebuild4: the guard-capped rebuild still generates for the open turn')
  const material = generatedCalls.at(-1).messages[0].content[0].text
  assert.ok(material.includes('未结束轮发言') && material.includes('未结束轮回复'), 'rebuild4: material carries the open turn texts')
  assert.ok(!material.includes('越界轮发言') && !material.includes('越界轮回复'), 'rebuild4: material stops before the next turn that started without an end')
  const rec = fakeSession.calls.at(-1).data
  assert.equal(rec.turn, 7, 'rebuild4: the session-log record pins to the target turn')
  const t7 = await fullTraceOf(7, 'session-rebuild4')
  assert.ok(t7, 'rebuild4: traced')
  assert.equal(t7.turn, 7)
  assert.equal(t7.afterSeq, 503, 'rebuild4: afterSeq is the open turn\'s last assistant message')
  assert.equal(t7.turnEndSeq, 507, 'rebuild4: turnEndSeq comes from the live turn/end event')
}

// ---- 结束形态按宿主协议判定 ----
{
  let seq = 70
  const runTurn = async (turn) => {
    emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn }, seq: seq++ })
    emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `第${turn}轮` }] }, seq: seq++ })
    emit({ type: 'turn/end', time: Date.now(), data: { turn, reason: { kind: 'completed' } }, seq: seq++ })
    await wait(150)
  }
  const scenarios = [
    {
      // 半句 + finish error：失败先于文本，半句绝不展示
      mode: 'errorPartial', turn: 30,
      check: (t, rec) => {
        assert.equal(t.outcome, 'error', '30: finish error makes the call a failure')
        assert.equal(t.source, 'fallback', '30: partial text is not shown')
        assert.ok(t.text !== '半句还没说完' && t.text !== '', '30: the shown line is a fallback line')
        assert.equal(t.finishKind, 'error', '30: finish kind is error')
        assert.equal(t.failure.code, 'ACCOUNT_QUOTA_EXCEEDED', '30: failure carries the provider code')
        assert.equal(t.failure.status, 429, '30: failure carries the http status verbatim')
        assert.equal(rec.plugin.source, 'fallback', '30: record source is fallback')
        assert.equal(rec.plugin.outcome, 'error', '30: record outcome is error')
        assert.equal(rec.plugin.finish, 'error', '30: record finish is error')
        assert.deepEqual(rec.plugin.failure, { code: 'ACCOUNT_QUOTA_EXCEEDED', message: 'insufficient quota', status: 429 }, '30: record failure is the trimmed summary')
        assert.equal(rec.message.content[0].text, t.text, '30: record text equals the shown text')
        assert.equal(rec.usage, null, '30: no usage chunk arrived → usage is null')
        assert.ok('finish' in rec.plugin && 'failure' in rec.plugin, '30: record plugin carries finish and failure keys')
      },
    },
    {
      // 半句 + finish aborted：宿主侧中止，部分输出同样不展示
      mode: 'abortedPartial', turn: 31,
      check: (t, rec) => {
        assert.equal(t.outcome, 'aborted', '31: finish aborted is its own outcome')
        assert.equal(t.source, 'fallback', '31: partial text is not shown')
        assert.ok(t.text !== '半句还没说完' && t.text !== '', '31: the shown line is a fallback line')
        assert.equal(t.finishKind, 'aborted', '31: finish kind is aborted')
        assert.match(t.error, /aborted/, '31: the error names the abort')
        assert.match(t.error, /cancelled/, '31: the failure message survives into the error')
        assert.equal(rec.plugin.finish, 'aborted', '31: record finish is aborted')
        assert.deepEqual(rec.plugin.failure, { code: 'ABORTED', message: 'cancelled' }, '31: record failure has no status key')
      },
    },
    {
      // 半句 + finish max-tokens：宿主已经正常收尾，收到的文本照常展示
      mode: 'maxTokensPartial', turn: 32,
      check: (t, rec) => {
        assert.equal(t.outcome, 'ok', '32: max-tokens with text is still ok')
        assert.equal(t.source, 'model', '32: the text came from the model')
        assert.equal(t.text, '撞上限的半句', '32: the partial text is shown verbatim')
        assert.equal(t.finishKind, 'max-tokens', '32: finish kind records the limit ending')
        assert.equal(t.failure, null, '32: max-tokens carries no failure')
        assert.equal(rec.message.source.kind, 'model', '32: record is a model line')
        assert.equal(rec.plugin.finish, 'max-tokens', '32: record finish is max-tokens')
        assert.equal('failure' in rec.plugin, false, '32: no failure key on a clean ending')
      },
    },
    {
      // 无文本 + usage + finish error：与「正常结束但零输出」可区分——这是失败，不是 empty
      mode: 'errorEmpty', turn: 33,
      check: (t, rec) => {
        assert.equal(t.outcome, 'error', '33: finish error is an error, not empty')
        assert.notEqual(t.outcome, 'empty', '33: a failed call is not misrecorded as empty')
        assert.equal(t.source, 'fallback', '33: fallback supplies the line')
        assert.equal(t.finishKind, 'error', '33: finish kind is error')
        assert.equal(t.failure.code, 'INVALID_CREDENTIAL', '33: failure carries the auth code')
        assert.deepEqual(t.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, '33: the received usage is still recorded')
        assert.deepEqual(rec.plugin.failure, { code: 'INVALID_CREDENTIAL', message: 'bad key', status: 401 }, '33: record failure is the trimmed summary')
      },
    },
    {
      // 无文本 + usage，流直接结束（无 finish）：这才是 empty；与 33 的 error 形成对照
      mode: 'noFinishEmpty', turn: 34,
      check: (t, rec) => {
        assert.equal(t.outcome, 'empty', '34: a stream without finish and without text is empty')
        assert.equal(t.finishKind, null, '34: no finish chunk → finishKind null')
        assert.equal(t.failure, null, '34: no finish chunk → no failure')
        assert.match(t.error, /finish=none/, '34: the error names the missing finish')
      },
    },
    {
      // 有文本，无 finish 流结束：宿主组装器按正常收尾对待，展示
      mode: 'noFinishText', turn: 35,
      check: (t) => {
        assert.equal(t.outcome, 'ok', '35: text without a finish is still ok')
        assert.equal(t.text, '没有终态的一句', '35: the text is shown verbatim')
        assert.equal(t.finishKind, null, '35: no finish chunk → finishKind null')
      },
    },
    {
      // 哨兵 + finish error：失败先于 skip，哨兵救不了这轮
      mode: 'skipOnError', turn: 36,
      check: (t) => {
        assert.equal(t.outcome, 'error', '36: failure wins over the skip sentinel')
        assert.equal(t.source, 'fallback', '36: fallback supplies the line')
      },
    },
    {
      // 哨兵 + finish stop（非 calm 风格）：展示哨兵原文并按配置落盘，不触发兜底
      mode: 'skipOnStop', turn: 37,
      check: (t, rec) => {
        assert.equal(t.outcome, 'skip', '37: sentinel with a clean stop is a skip')
        assert.equal(t.source, 'skip', '37: source stays skip')
        assert.equal(t.finishKind, 'stop', '37: finish kind is stop')
        assert.equal(t.text, '（这轮不说了）', '37: non-calm style displays the skip sentinel verbatim')
        assert.ok(rec, '37: non-calm skip writes a session-log record when writeSessionLog is enabled')
        assert.equal(rec.message.content[0].text, '（这轮不说了）', '37: record text equals the skip sentinel')
        assert.equal(rec.message.source.kind, 'model', '37: skip sentinel is attributed to the model')
        assert.equal(rec.plugin.source, 'skip', '37: record plugin.source stays skip')
        assert.equal(rec.plugin.outcome, 'skip', '37: record plugin.outcome stays skip')
      },
    },
    {
      // 哨兵 + finish stop（calm 风格）：维持静默留白，不展示也不写会话日志
      mode: 'skipOnStop', turn: 41, style: 'calm',
      check: (t, rec) => {
        assert.equal(t.outcome, 'skip', '41: sentinel with a clean stop is a skip')
        assert.equal(t.source, 'skip', '41: calm style keeps source skip')
        assert.equal(t.finishKind, 'stop', '41: finish kind is stop')
        assert.equal(t.text, '（这轮不说了）', '41: sentinel text stays in trace for panel inspection')
        assert.equal(t.recordSeq, null, '41: calm skip writes no session-log record')
        assert.equal(rec, undefined, '41: calm skip writes no session-log record')
      },
    },
    {
      // 思考增量 + 正文 + usage + 带 replayState 的 stop
      mode: 'reasoning', turn: 38,
      check: async (t) => {
        assert.equal(t.outcome, 'ok', '38: reasoning + text + stop is ok')
        // usage 原样透传：provider 多报的字段（cachedTokens）也保留
        assert.deepEqual(t.usage, { inputTokens: 9, outputTokens: 7, reasoningTokens: 3, cachedTokens: 11 }, '38: usage is passed through verbatim, extra fields kept')
        assert.equal(t.finishKind, 'stop', '38: finish kind is stop')
        // replayState / reasoningText 是大字段，只在单条全文里
        const full = await fullTraceOf(38)
        assert.ok(full, '38: full trace retrievable')
        assert.equal(full.reasoningText, '先想想', '38: reasoning deltas concatenate into the trace')
        assert.deepEqual(full.replayState, { response: { id: 'resp_1' } }, '38: replay state is kept verbatim')
      },
    },
    {
      // 迭代中途抛带 failure 的异常（宿主 LlmError 形状）：失败事实取 failure 原样
      mode: 'throwsLlmError', turn: 39,
      check: (t) => {
        assert.equal(t.outcome, 'error', '39: a thrown stream is a failure')
        assert.deepEqual(t.failure, { message: 'stream closed', code: 'STREAM_CLOSED' }, '39: the LlmError failure is kept verbatim')
        assert.ok(t.text !== '半句', '39: partial text is not shown')
        assert.match(t.error, /stream closed/, '39: the thrown message survives into the error')
        assert.equal(t.finishKind, null, '39: no finish chunk arrived')
      },
    },
    {
      // 迭代中途抛普通异常：失败事实折成 { code: error.name, message }
      mode: 'throwsPlain', turn: 40,
      check: (t) => {
        assert.equal(t.outcome, 'error', '40: a plain throw is a failure')
        assert.deepEqual(t.failure, { code: 'Error', message: 'boom' }, '40: a plain error is folded into a failure fact')
      },
    },
  ]
  for (const { mode, turn, style, check } of scenarios) {
    const savedStyle = config.style
    if (style !== undefined) config.style = style
    try {
      streamMode = mode
      await runTurn(turn)
      const res = makeRes()
      await routes.get('/api/quip/v1/generations').handler({ url: '/api/quip/v1/generations?limit=50' }, res)
      const t = JSON.parse(res.body).generations.find((entry) => entry.turn === turn)
      assert.ok(t, `${mode}: turn ${turn} traced`)
      const rec = fakeSession.calls.map((c) => c.data).find((d) => d?.turn === turn)
      await check(t, rec)
    } finally {
      config.style = savedStyle
    }
  }
  streamMode = 'ok'
}

// ---- 超时配置（QUIP_TIMEOUT_MS 优先）与没有兜底时的死字段 ----
{
  let seq = 100
  const runTurn = async (turn) => {
    emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn }, seq: seq++ })
    emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: `第${turn}轮` }] }, seq: seq++ })
    emit({ type: 'turn/end', time: Date.now(), data: { turn, reason: { kind: 'completed' } }, seq: seq++ })
    await wait(150)
  }
  // 轮 50：环境变量清掉后，配置 timeoutSeconds 生效（秒 → 毫秒）
  streamMode = 'ok'
  delete process.env.QUIP_TIMEOUT_MS
  config.timeoutSeconds = 45
  await runTurn(50)
  const t50 = await fullTraceOf(50)
  assert.ok(t50, '50: traced')
  assert.equal(t50.timeoutMs, 45000, 'timeoutSeconds applies when QUIP_TIMEOUT_MS is absent')
  assert.equal(t50.timedOut, false, 'a fast turn does not trip the 45 s timeout')
  // 轮 51：环境变量优先于配置
  process.env.QUIP_TIMEOUT_MS = '150'
  await runTurn(51)
  const t51 = await fullTraceOf(51)
  assert.ok(t51, '51: traced')
  assert.equal(t51.timeoutMs, 150, 'QUIP_TIMEOUT_MS overrides timeoutSeconds')
  assert.equal(t51.timedOut, false)
  // 轮 52：模型失败 + 兜底关闭 → 无文本可展示，也不写会话日志
  config.fallback = false
  streamMode = 'fail'
  await runTurn(52)
  const t52 = await fullTraceOf(52)
  assert.ok(t52, '52: traced')
  assert.equal(t52.outcome, 'error')
  assert.equal(t52.source, 'error', 'no text anywhere → source stays error')
  assert.equal(t52.text, '', 'fallback disabled → nothing is shown')
  assert.equal(t52.timing.persistMs, null, 'no session-log append was attempted → persistMs stays null')
  assert.equal(t52.recordSeq, null, 'no session-log append → no seq')
  assert.equal(fakeSession.calls.map((c) => c.data).find((d) => d?.turn === 52), undefined, 'no session-log record without a shown line')
  // 离开本块前恢复环境变量与配置快照
  delete config.timeoutSeconds
  config.fallback = true
  streamMode = 'ok'
  // /status 暴露两个新配置项（恢复后的默认值）
  {
    const res = makeRes()
    await routes.get('/api/quip/v1/status').handler({ url: '/api/quip/v1/status' }, res)
    const body = JSON.parse(res.body)
    assert.equal(body.config.timeoutSeconds, 120, 'timeoutSeconds defaults to 120')
    assert.equal(body.config.redact, true, 'redact defaults to on')
  }
}

// ---- 流程 10：素材逐字原样、思考取首尾两条、工具计次、脱敏开关 ----
{
  streamMode = 'ok'
  // 夹具全部是普通中文句子，故意不含 sk- / 长 hex / key=value 等会被脱敏的形态（脱敏另有 65/66 对照场景）。
  // R4 的「继续想。」重复 210 次 → 思考 870 字（真正超过八百字），轮 60 的素材总长才会明显大于
  // 生成记录曾经的 2000 字截断上限——这是「全文落 trace」断言能成立的前提。
  const USER_LONG = '请帮我把登录页的滚动条修一下，顺便看看提交按钮的样式。'.repeat(22) + '用户发言结尾标记'
  const S1 = '第一步的正文，先看 CSS。'
  const S2 = '第二步的正文，改了容器高度。'
  const S3 = '第三步的正文，跑了一遍回归。'
  const S4 = '第四步的正文，这里故意写一段超过三百字的说明：' + '补充说明。'.repeat(60) + '第四步结尾标记'
  const R1 = '第一步的思考：滚动条颜色可能被覆盖了。'
  const R2 = '第二步的思考：也可能是容器高度。'
  const R3 = '第三步的思考：回归应该没问题。'
  const R4 = '第四步的思考：这里写一段超过八百字的思考，' + '继续想。'.repeat(210) + '第四步思考结尾标记'
  const REASONING_SECTION = '【本轮助手思考过程（用户可能未展开查看；若引用其中绕路或纠结，须说清楚让没看过程也能听懂）】'
  const TOOLS_LINE = '【本轮工具使用】共 5 次：read×2、edit×1、bash×2'
  const REPLY_4STEPS = '【本轮助手回复】\n第 1 步：' + S1 + '\n第 2 步：' + S2 + '\n第 3 步：' + S3 + '\n第 4 步：' + S4
  let seq = 200
  // 轮 60 与轮 61 用同一套夹具，只差 includeReasoning 开关
  const runFourStepTurn = async (turn) => {
    emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn }, seq: seq++ })
    emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: USER_LONG }] }, seq: seq++ })
    const steps = [[R1, S1], [R2, S2], [R3, S3], [R4, S4]]
    for (let i = 0; i < steps.length; i++) {
      emit({ type: 'assistant/message', data: { turn, step: i + 1, message: { id: `asst-${turn}-${i + 1}`, content: [
        { type: 'reasoning', text: steps[i][0] },
        { type: 'text', text: steps[i][1] },
      ] } }, seq: seq++ })
    }
    for (const name of ['read', 'edit', 'read', 'bash', 'bash']) {
      emit({ type: 'tool/call', data: { name }, seq: seq++ })
    }
    emit({ type: 'step/end', data: { turn, step: 4 }, seq: seq++ })
    emit({ type: 'turn/end', time: Date.now(), data: { turn, reason: { kind: 'completed' } }, seq: seq++ })
    await wait(150)
  }

  // 轮 60：四步轮次，includeReasoning 开、脱敏开——全文逐字、思考首尾两条、工具按名计次
  const before60 = generatedCalls.length
  await runFourStepTurn(60)
  assert.equal(generatedCalls.length, before60 + 1, '60: generated')
  const material60 = generatedCalls[before60].messages[0].content[0].text
  assert.ok(material60.includes('【本轮用户发言】\n' + USER_LONG), '60: user text verbatim, no truncation')
  assert.ok(!material60.includes('摘要') && !material60.includes('摘录'), '60: section titles no longer say 摘要/摘录')
  // 整段连续出现 = 无截断、无乱序、无插入
  assert.ok(material60.includes(REPLY_4STEPS), '60: all four reply steps verbatim and in order')
  // 思考只取首尾两条：第一条与最后一条全文；中间步骤的思考不进素材
  assert.ok(material60.includes(REASONING_SECTION + '\n第 1 步：' + R1 + '\n第 4 步：' + R4), '60: first and last reasoning only, full text')
  assert.ok(!material60.includes(R2) && !material60.includes(R3), '60: middle-step reasoning stays out')
  assert.ok(material60.includes(TOOLS_LINE), '60: tool counts by name in first-seen order, no 8-name cap')
  assert.ok(material60.indexOf('【本轮用户发言】') < material60.indexOf('【本轮助手回复】')
    && material60.indexOf('【本轮助手回复】') < material60.indexOf('【本轮工具使用】')
    && material60.indexOf('【本轮工具使用】') < material60.indexOf('【本轮耗时】')
    && material60.indexOf('【本轮耗时】') < material60.indexOf('【本轮助手思考过程'), '60: order user → reply → tools → duration → reasoning')
  assert.ok(material60.length > 2000, '60: the material is well over the old 2000-char trace cap')
  const t60 = await fullTraceOf(60)
  assert.ok(t60, '60: traced')
  assert.equal(t60.material, material60, '60: trace stores the full material, not a 2000-char slice')

  // 轮 61：同样的四步，includeReasoning 关——思考段整个不出现，其余各段不变
  config.includeReasoning = false
  const before61 = generatedCalls.length
  await runFourStepTurn(61)
  assert.equal(generatedCalls.length, before61 + 1, '61: generated')
  const material61 = generatedCalls[before61].messages[0].content[0].text
  assert.ok(!material61.includes('思考过程') && !material61.includes(R1) && !material61.includes(R4), '61: reasoning section omitted entirely when disabled')
  assert.ok(material61.includes('【本轮用户发言】\n' + USER_LONG), '61: user text verbatim')
  assert.ok(material61.includes(REPLY_4STEPS), '61: reply steps verbatim')
  assert.ok(material61.includes(TOOLS_LINE), '61: tool counts unchanged')
  config.includeReasoning = true

  // 轮 62：单步轮次、没有 data.step——同一条思考只出现一次，正文不带「第 N 步：」
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 62 }, seq: seq++ })
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '单步轮次的用户发言' }] }, seq: seq++ })
  emit({ type: 'assistant/message', data: { message: { id: 'asst-62-1', content: [
    { type: 'reasoning', text: '只有一步的思考' },
    { type: 'text', text: '只有一步的正文' },
  ] } }, seq: seq++ })
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 62, reason: { kind: 'completed' } }, seq: seq++ })
  await wait(150)
  const material62 = generatedCalls.at(-1).messages[0].content[0].text
  assert.equal(material62.split('只有一步的思考').length - 1, 1, '62: the single reasoning appears exactly once (first === last)')
  assert.ok(material62.includes('【本轮助手回复】\n只有一步的正文'), '62: no step label without data.step')

  // 轮 63：整轮没有思考——渲染占位句而不是空段
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 63 }, seq: seq++ })
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '无思考轮次的用户发言' }] }, seq: seq++ })
  emit({ type: 'assistant/message', data: { message: { id: 'asst-63-1', content: [{ type: 'text', text: '没有思考的正文' }] } }, seq: seq++ })
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 63, reason: { kind: 'completed' } }, seq: seq++ })
  await wait(150)
  const material63 = generatedCalls.at(-1).messages[0].content[0].text
  assert.ok(material63.includes('（本轮无思考过程）'), '63: no-reasoning placeholder shown')

  // 轮 64：120 步大轮次——回复逐字无截断，同名工具计次不封顶，trace 全文等长
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 64 }, seq: seq++ })
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '百步轮次的用户发言' }] }, seq: seq++ })
  for (let i = 1; i <= 120; i++) {
    emit({ type: 'assistant/message', data: { turn: 64, step: i, message: { id: `asst-64-${i}`, content: [{ type: 'text', text: `第${i}步正文内容，这一步做了事情。` }] } }, seq: seq++ })
  }
  for (let i = 0; i < 120; i++) {
    emit({ type: 'tool/call', data: { name: 'read' }, seq: seq++ })
  }
  emit({ type: 'step/end', data: { turn: 64, step: 120 }, seq: seq++ })
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 64, reason: { kind: 'completed' } }, seq: seq++ })
  await wait(150)
  const material64 = generatedCalls.at(-1).messages[0].content[0].text
  const expectedReply = Array.from({ length: 120 }, (_, i) => `第 ${i + 1} 步：第${i + 1}步正文内容，这一步做了事情。`).join('\n')
  assert.ok(material64.includes('【本轮助手回复】\n' + expectedReply), '64: all 120 steps verbatim and in order')
  assert.ok(material64.includes('共 120 次：read×120'), '64: 120 same-name calls counted, no cap')
  assert.ok(material64.includes('【本轮体量】这是一轮体量较大的任务'), '64: 120-step turn emits qualitative scale hint')
  assert.ok(material64.length > 120 * 20, '64: a 120-step material is far larger than the old caps allowed')
  const t64 = await fullTraceOf(64)
  assert.ok(t64, '64: traced')
  assert.equal(t64.material.length, material64.length, '64: the trace stores the material in full')

  const SECRET_TEXT = '我的密钥是 sk-abcdefghijklmnopqrstuvwx 请保管好'
  // 轮 65：脱敏关——原文（含密钥形态）逐字进素材，trace 快照 redact=false
  config.redact = false
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 65 }, seq: seq++ })
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: SECRET_TEXT }] }, seq: seq++ })
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 65, reason: { kind: 'completed' } }, seq: seq++ })
  await wait(150)
  const material65 = generatedCalls.at(-1).messages[0].content[0].text
  assert.ok(material65.includes('sk-abcdefghijklmnopqrstuvwx'), '65: redact off → the secret shape survives verbatim')
  const t65 = await fullTraceOf(65)
  assert.ok(t65, '65: traced')
  assert.equal(t65.redacted, false, '65: trace snapshots redact=off')
  // 轮 66：脱敏开（对照）——密钥形态被替换为 [redacted]
  config.redact = true
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 66 }, seq: seq++ })
  emit({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: SECRET_TEXT }] }, seq: seq++ })
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 66, reason: { kind: 'completed' } }, seq: seq++ })
  await wait(150)
  const material66 = generatedCalls.at(-1).messages[0].content[0].text
  assert.ok(!material66.includes('sk-abcdefghijklmnopqrstuvwx'), '66: redact on → the secret shape is replaced')
  assert.ok(material66.includes('[redacted]'), '66: the redaction marker appears')
  const t66 = await fullTraceOf(66)
  assert.ok(t66, '66: traced')
  assert.equal(t66.redacted, true, '66: trace snapshots redact=on')

  // 补折路径：session-rebuild2 的内存素材缺失，只发 turn/end 触发从日志补折
  const sess2 = { id: 'session-rebuild2', header: { origin: null, delegationDepth: 0 } }
  const beforeR2 = generatedCalls.length
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 80, reason: { kind: 'completed' } }, seq: seq++ }, sess2)
  await wait(150)
  assert.equal(generatedCalls.length, beforeR2 + 1, 'rebuild2: turn/end without in-memory material rebuilds from the log')
  const materialR2 = generatedCalls.at(-1).messages[0].content[0].text
  assert.ok(materialR2.includes('【本轮助手回复】\n第 1 步：补折2第一步的正文\n第 2 步：补折2第二步的正文'), 'rebuild2: both reply steps verbatim with step labels')
  assert.ok(materialR2.includes(REASONING_SECTION), 'rebuild2: reasoning section present')
  assert.ok(materialR2.includes('第 1 步：补折2第一步的思考\n第 2 步：补折2第二步的思考'), 'rebuild2: first and last reasoning both appear')
  assert.ok(materialR2.includes('【本轮工具使用】共 1 次：grep×1'), 'rebuild2: tool counted by name')
  const tR2 = await fullTraceOf(80, 'session-rebuild2')
  assert.ok(tR2, 'rebuild2: traced')
  assert.ok(typeof tR2.timing.rebuildMs === 'number', 'rebuild2: rebuildMs is a number on the rebuilt path')
}

// ---- POST /config 写回（timeoutSeconds 类型与范围校验） ----
{
  const editsBefore = configEdits.length
  const ok = await postConfig({ config: { timeoutSeconds: 600, redact: false } })
  assert.equal(ok.status, 200, 'an in-range timeoutSeconds is accepted')
  assert.equal(configEdits.at(-1).timeoutSeconds, 600, 'the validated value reaches the editor')
  const outOfRange = await postConfig({ config: { timeoutSeconds: 9999 } })
  assert.equal(outOfRange.status, 400, 'out-of-range timeoutSeconds is rejected')
  assert.equal(configEdits.at(-1).redact, false, 'redact passes through to the editor')
  const bad = await postConfig({ config: { timeoutSeconds: 'abc' } })
  assert.equal(bad.status, 400, 'a non-numeric timeoutSeconds is rejected')
  assert.match(bad.body, /timeoutSeconds must be a number/, 'the error names the field')
  assert.equal(configEdits.length, editsBefore + 1, 'the rejected patch never reaches the config editor')
}

// ---- 生成记录落盘：按 500 条分文件、只追加不重写、永久保留 ----
{
  const dir = join(dataDir, 'generations')
  const names = readdirSync(dir).sort()
  // 预置的满文件 + 迁移进来的旧文件 + 本次运行新建的文件；旧版单文件已不在数据目录根下
  assert.deepEqual(names.slice(0, 2), ['generations-20240601-120000.jsonl', PREFILL_NAME], 'legacy file migrated with its first-record stamp; prefill kept')
  assert.equal(names.length, 3, 'a full file makes the next record start a new file')
  assert.equal(existsSync(join(dataDir, 'generations.jsonl')), false, 'legacy single file was moved, not copied')
  const freshName = names[2]
  assert.match(freshName, /^generations-\d{8}-\d{6}\.jsonl$/, 'file name is the first record\'s local time')
  const lines = readFileSync(join(dir, freshName), 'utf8').split('\n').filter(Boolean)
  // 主流程至轮 21 共 15 次生成，另 3 次来自独立的日志补折会话（rebuild、rebuild3、rebuild4）。
  // 30–41(结束形态，error/aborted/skip/empty/ok/timeout 等每次尝试都记) = 12 条；
  // 50 51(超时配置) 52(无兜底失败) = 3 条；
  // 60 61 62 63 64 65 66(流程 10 素材逐字/思考首尾/百步/脱敏开关) + 80(session-rebuild2 补折) = 8 条，共 41 条
  assert.equal(lines.length, 41, 'one generation record per attempted turn, all in the fresh file')
  const traces = lines.map((line) => JSON.parse(line))
  // 文件按追加顺序，第一条是 turn 1
  const first = traces[0]
  assert.equal(first.turn, 1)
  // 定位坐标：recordSeq 是 appendPluginRecord 返回的日志 seq（fake 包返回调用次数 → 1）；
  // step / messageId / afterSeq / turnEndSeq 与写进会话日志的 record 一致，面板据此定位到那一行
  assert.equal(first.recordSeq, 1, 'recordSeq is the seq returned by appendPluginRecord')
  const rec1 = fakeSession.calls[0].data
  assert.equal(first.step, rec1.step)
  assert.equal(first.messageId, rec1.message.id)
  assert.equal(first.afterSeq, rec1.after.seq)
  assert.equal(first.turnEndSeq, rec1.after.turnEndSeq)
  for (const trace of traces) {
    assert.equal(trace.file, freshName, 'every record names the file it lives in')
    assert.equal('raw' in trace, false, 'raw is gone: one text field only')
    assert.equal('cleaned' in trace, false, 'cleaned is gone: one text field only')
    assert.deepEqual(
      ['afterSeq', 'file', 'messageId', 'recordSeq', 'step', 'text', 'turnEndSeq'].filter((key) => !(key in trace)),
      [], `every trace carries the locate coordinates: ${JSON.stringify(Object.keys(trace))}`)
    // 三个终态字段无条件存在：值可以为 null，但键不能缺
    assert.ok('finishKind' in trace, 'every trace carries finishKind')
    assert.ok('failure' in trace, 'every trace carries failure')
    assert.ok('replayState' in trace, 'every trace carries replayState')
    assert.equal('maxTokens' in trace, false, 'maxTokens is a dead field: dropped from new records too')
  }
  // 写入失败（turn 2 品牌检查失败）的记录：recordSeq 为 null，但 step / messageId 仍在
  const brandFail = traces.find((trace) => trace.turn === 2)
  assert.equal(brandFail.recordSeq, null, 'failed persist leaves recordSeq null')
  assert.equal(typeof brandFail.messageId, 'string', 'messageId is still recorded when persist fails')
  // 预置文件未被改动：永久保留、不重写
  const prefillLines = readFileSync(join(dir, PREFILL_NAME), 'utf8').split('\n').filter(Boolean)
  assert.equal(prefillLines.length, 500, 'the full pre-existing file is untouched')
  // 迁移文件内容与原旧文件一致（只 rename）
  const migrated = JSON.parse(readFileSync(join(dir, names[0]), 'utf8').trim())
  assert.equal(migrated.cleaned, '旧格式的最终文本', 'migration only renames; content untouched')
}

// ---- 删文件后重载：用户在文件管理器里删掉记录文件，面板查询立即反映 ----
{
  const before = makeRes()
  await routes.get('/api/quip/v1/generations').handler({ url: '/api/quip/v1/generations?limit=500' }, before)
  const beforeList = JSON.parse(before.body).generations
  assert.equal(beforeList.length, 500, 'memory cap: at most GEN_MEMORY_LIMIT records')
  assert.ok(beforeList.some((entry) => entry.session === 'session-prefill'), 'pre-existing file is loaded into memory')
  const capped = makeRes()
  await routes.get('/api/quip/v1/generations').handler({ url: '/api/quip/v1/generations?limit=1000' }, capped)
  assert.equal(JSON.parse(capped.body).generations.length, 500, 'limit=1000 cannot exceed the 500-record memory cap')
  rmSync(join(dataDir, 'generations', PREFILL_NAME))
  const after = makeRes()
  await routes.get('/api/quip/v1/generations').handler({ url: '/api/quip/v1/generations?limit=500' }, after)
  const afterList = JSON.parse(after.body).generations
  assert.equal(afterList.some((entry) => entry.session === 'session-prefill'), false, 'deleted file drops out without a restart')
  assert.equal(afterList.length, 42, '41 fresh + 1 migrated legacy record')
  const legacy = afterList.find((entry) => entry.session === 'session-legacy')
  assert.equal(legacy.text, '旧格式的最终文本', 'legacy cleaned field is normalised into text on load')
  assert.equal('raw' in legacy, false, 'legacy raw is dropped on load')
  assert.equal('maxTokens' in legacy, false, 'legacy maxTokens is dropped on load (the disk line keeps it)')
  assert.equal(legacy.file, 'generations-20240601-120000.jsonl', 'legacy record names the migrated file')
}

// ---- status：暴露记录目录的真实路径（面板「打开记录文件夹」用） ----
{
  const res = makeRes()
  await routes.get('/api/quip/v1/status').handler({ url: '/api/quip/v1/status' }, res)
  assert.equal(JSON.parse(res.body).dataDir, realpathSync(join(dataDir, 'generations')), 'dataDir is the real path of the records dir')
}


// ==================== 第二批次（host 侧）：状态帧 / watch 概览 / 历史去重 / 关闭中止 / 恢复会话模型 ====================

// ---- 本批次 helpers ----
/** 注册一个 SSE 订阅者（mock req 的 close 永不触发，帧累积在 res.events）。 */
const attachWatcher = (sessionId, onFrame) => {
  const res = makeRes()
  if (onFrame) {
    res.write = (frame) => {
      res.events.push(frame)
      if (frame.startsWith('data: ')) onFrame(JSON.parse(frame.slice(6)))
    }
  }
  const req = { url: `/api/quip/v1/watch?session=${encodeURIComponent(sessionId)}`, on: () => {} }
  routes.get('/api/quip/v1/watch').handler(req, res)
  return res
}
/** 把一个 res 上累积的 data: 帧解析成对象列表（过滤 retry 心跳行）。 */
const dataFramesOf = (res) => res.events.filter((frame) => frame.startsWith('data: ')).map((frame) => JSON.parse(frame.slice(6)))
/** 触发 session/disposed（清内存 + 中止在途生成）。 */
const disposeSession = (sess) => {
  for (const { name, listener } of listeners) {
    if (name === 'session/disposed') listener(sess)
  }
}
/** GET /quips 的列表与 watch 概览。 */
const readQuips = async (sessionId) => {
  const res = makeRes()
  await routes.get('/api/quip/v1/quips').handler({ url: `/api/quip/v1/quips?session=${encodeURIComponent(sessionId)}` }, res)
  assert.equal(res.statusCode, 200)
  return JSON.parse(res.body)
}
const watchOf = async (sessionId) => (await readQuips(sessionId)).watch
/** 一轮完整事件（turn/start → user → assistant → turn/end）。 */
// emitFn 可换成另一插件实例的事件分发器（独立实例有自己的监听器表）。
const emitTurnOn = (sess, turn, userText, reason = 'completed', emitFn = emit) => {
  emitFn({ type: 'turn/start', time: Date.now() - 1000, data: { turn }, seq: 9000 + turn }, sess)
  emitFn({ type: 'user/message', time: Date.now() - 900, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] }, seq: 9000.1 + turn }, sess)
  emitFn({ type: 'assistant/message', time: Date.now() - 500, data: { turn, step: 1, message: { id: `asst-b2-${turn}`, source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: `第二批次第 ${turn} 轮的回复` }] } }, seq: 9000.2 + turn }, sess)
  emitFn({ type: 'turn/end', time: Date.now(), data: { turn, reason: { kind: reason } }, seq: 9000.3 + turn }, sess)
}
const runTurnOn = async (...args) => {
  emitTurnOn(...args)
  await wait(120)
}

// ---- 批次 H：保留上限的补读——上限管展示条数，内存只是缓存，不足时回日志补齐 ----
{
  streamMode = 'ok'
  const quipsOf = async (sessionId) => (await readQuips(sessionId)).quips

  // 1. 上限 4：首次冷读只留最新的 4 条（截断发生，标记）
  config.historyPerSession = 4
  const first = await quipsOf('session-keep-readback')
  assert.equal(first.length, 4, 'readback: the first cold read truncates to the limit')
  assert.deepEqual(first.map((entry) => entry.turn), [303, 304, 305, 306], 'readback: the newest entries survive the cold read')
  const readsAfterCold = sessionQueryReads

  // 2. 上限调大到 6：命中缓存但条数不足且被截断过 → 补读一次，读回全部 6 条
  config.historyPerSession = 6
  const refilled = await quipsOf('session-keep-readback')
  assert.equal(refilled.length, 6, 'readback: raising the limit refills from the session log')
  assert.deepEqual(refilled.map((entry) => entry.turn), [301, 302, 303, 304, 305, 306], 'readback: the refill restores the full log in order')
  assert.equal(sessionQueryReads, readsAfterCold + 1, 'readback: the refill reads the session log exactly once')

  // 3. 上限调回 4：命中且超出新上限 → 截掉、不读日志；再调回 6 → 又一次补读
  config.historyPerSession = 4
  const recut = await quipsOf('session-keep-readback')
  assert.equal(recut.length, 4, 'readback: lowering the limit re-truncates the cached list')
  assert.equal(sessionQueryReads, readsAfterCold + 1, 'readback: lowering the limit does not read the log')
  config.historyPerSession = 6
  const refilled2 = await quipsOf('session-keep-readback')
  assert.equal(refilled2.length, 6, 'readback: raising the limit refills again after a re-truncation')
  assert.equal(sessionQueryReads, readsAfterCold + 2, 'readback: the second refill reads the log exactly once more')

  // 4. 上限 100：上一步补读已取回全部 6 条、未被再截断 → 缓存够用，不再读日志
  config.historyPerSession = 100
  const all = await quipsOf('session-keep-readback')
  assert.equal(all.length, 6, 'readback: a limit above the log size keeps every entry without reading again')
  assert.equal(sessionQueryReads, readsAfterCold + 2, 'readback: an un-truncated session never re-reads the log (first check)')
  const allAgain = await quipsOf('session-keep-readback')
  assert.equal(allAgain.length, 6, 'readback: the follow-up request still serves the cache')
  assert.equal(sessionQueryReads, readsAfterCold + 2, 'readback: an un-truncated session never re-reads the log (second check)')

  // 5. 实时追加路径同样标记：上限 4 下连续生成使缓存被截 → 调大后从日志补齐（含实时写入日志的条目）
  config.historyPerSession = 4
  const sessLive = { id: 'session-keep-live', header: { origin: null, delegationDepth: 0 } }
  const liveStart = await quipsOf(sessLive.id)
  assert.equal(liveStart.length, 4, 'readback: the live session starts truncated from its log')
  const readsLive = sessionQueryReads
  await runTurnOn(sessLive, 320, '补读实时轮甲')
  await runTurnOn(sessLive, 321, '补读实时轮乙')
  const liveCapped = await quipsOf(sessLive.id)
  assert.equal(liveCapped.length, 4, 'readback: live pushes keep the cache at the limit')
  assert.equal(sessionQueryReads, readsLive, 'readback: live pushes at the limit do not read the log')
  config.historyPerSession = 10
  const liveRefill = await quipsOf(sessLive.id)
  assert.deepEqual(
    liveRefill.map((entry) => entry.turn).sort((a, b) => a - b),
    [301, 302, 303, 304, 305, 306, 320, 321],
    'readback: the refill includes the live quips persisted into the log')
  assert.equal(sessionQueryReads, readsLive + 1, 'readback: the live refill reads the log exactly once')

  // 5b. pushQuip 自身的截断同样标记：经过补读的完整缓存（无标记）下实时追加超限 →
  // 截断标记 → 调大上限后照样补读
  config.historyPerSession = 4
  await runTurnOn(sessLive, 322, '补读实时轮丙')
  const liveCapped2 = await quipsOf(sessLive.id)
  assert.equal(liveCapped2.length, 4, 'readback: the pushQuip-side truncation caps the cache')
  assert.equal(sessionQueryReads, readsLive + 1, 'readback: capping after live pushes does not read the log')
  config.historyPerSession = 9
  const liveRefill2 = await quipsOf(sessLive.id)
  assert.equal(liveRefill2.length, 9, 'readback: the pushQuip-side truncation marker also triggers a refill')
  assert.equal(sessionQueryReads, readsLive + 2, 'readback: this refill reads the log exactly once more')

  // 6. 会话关闭：截断标记随缓存一并清掉——重新冷读后若未再截断，调大上限不再补读
  config.historyPerSession = 4
  const sessBye = { id: 'session-keep-dispose', header: { origin: null, delegationDepth: 0 } }
  const byeStart = await quipsOf(sessBye.id)
  assert.equal(byeStart.length, 4, 'readback: the disposed session starts truncated from its log')
  const readsBye = sessionQueryReads
  disposeSession(sessBye)
  config.historyPerSession = 6
  const byeCold = await quipsOf(sessBye.id)
  assert.equal(byeCold.length, 6, 'readback: after dispose the cache is gone, so the next read is a cold refill')
  assert.equal(sessionQueryReads, readsBye + 1, 'readback: the post-dispose cold read reads the log exactly once')
  config.historyPerSession = 100
  await quipsOf(sessBye.id)
  assert.equal(sessionQueryReads, readsBye + 1, 'readback: dispose cleared the truncated flag, so no refill happens')

  // 7. 重启后的老会话没打开过就迎来生成：pushQuip 缓存 miss 新建空列表（被标记可能
  // 不完整）→ 打开会话请求 /quips 时从日志补齐到全部条数（上限之内）
  config.historyPerSession = 32
  const sessRestart = { id: 'session-keep-restart', header: { origin: null, delegationDepth: 0 } }
  // dispose 等价「重启清空内存」；此后不请求 /quips（不冷读），直接生成 1 轮
  disposeSession(sessRestart)
  await runTurnOn({ ...sessRestart }, 330, '重启后直接生成轮')
  const readsRestart = sessionQueryReads
  const restartList = await quipsOf(sessRestart.id)
  assert.deepEqual(
    restartList.map((entry) => entry.turn).sort((a, b) => a - b),
    [301, 302, 303, 304, 305, 306, 330],
    'readback: a cache built without a cold read gets refilled from the log')
  assert.equal(sessionQueryReads, readsRestart + 1, 'readback: the refill after a restart-style append reads the log exactly once')
  // 补齐后的缓存是完整的：再请求不读日志
  await quipsOf(sessRestart.id)
  assert.equal(sessionQueryReads, readsRestart + 1, 'readback: the refilled cache is complete and stops re-reading')

  config.historyPerSession = 32
}

// ---- 批次 A：SSE 状态帧（generating / done） ----
{
  streamMode = 'ok'
  // 正常生成：generating → quip，没有 done
  const sessA = { id: 'session-frames-ok', header: { origin: null, delegationDepth: 0 } }
  const wA = attachWatcher(sessA.id)
  await runTurnOn(sessA, 201, '状态帧正常轮')
  const framesA = dataFramesOf(wA)
  assert.deepEqual(framesA[0], { state: 'generating', turn: 201 }, 'frames: generating opens a normal turn')
  assert.equal(framesA[1]?.turn, 201, 'frames: the quip frame follows generating')
  assert.ok(framesA[1]?.text, 'frames: the quip frame carries text')
  assert.equal(framesA.some((f) => f.state === 'done'), false, 'frames: a pushed quip frame is not followed by done')
  assert.equal(framesA.length, 2, 'frames: a normal turn is exactly generating + quip')

  // 跳过（哨兵 + stop）：calm 风格保持 generating → done，没有 quip 帧
  {
    const savedStyle = config.style
    config.style = 'calm'
    try {
      streamMode = 'skipOnStop'
      const sessS = { id: 'session-frames-skip', header: { origin: null, delegationDepth: 0 } }
      const wS = attachWatcher(sessS.id)
      await runTurnOn(sessS, 202, '状态帧跳过轮')
      const framesS = dataFramesOf(wS)
      assert.deepEqual(framesS[0], { state: 'generating', turn: 202 }, 'frames: skip announces generating too')
      assert.deepEqual(framesS.at(-1), { state: 'done', turn: 202 }, 'frames: a calm skipped attempt ends with done')
      assert.equal(framesS.some((f) => f.text !== undefined), false, 'frames: a calm skipped attempt produces no quip frame')
    } finally {
      config.style = savedStyle
    }
  }

  // 无兜底失败：generating → done
  config.fallback = false
  streamMode = 'fail'
  const sessF = { id: 'session-frames-fail', header: { origin: null, delegationDepth: 0 } }
  const wF = attachWatcher(sessF.id)
  await runTurnOn(sessF, 203, '状态帧无兜底失败轮')
  const framesF = dataFramesOf(wF)
  assert.deepEqual(framesF[0], { state: 'generating', turn: 203 }, 'frames: a failing attempt announces generating')
  assert.deepEqual(framesF.at(-1), { state: 'done', turn: 203 }, 'frames: a no-fallback failure ends with done, not a quip')
  assert.equal(framesF.some((f) => f.text !== undefined), false, 'frames: a no-fallback failure produces no quip frame')
  config.fallback = true
  streamMode = 'ok'

  // finishTurn 分支：总开关关闭 → 只有 done，没有 generating
  config.enabled = false
  const sessD = { id: 'session-frames-disabled', header: { origin: null, delegationDepth: 0 } }
  const wD = attachWatcher(sessD.id)
  await runTurnOn(sessD, 204, '状态帧总开关关闭轮')
  assert.deepEqual(dataFramesOf(wD), [{ state: 'done', turn: 204 }], 'frames: a disabled switch finishes with exactly one done frame')
  config.enabled = true

  // finishTurn 分支：结束原因不参与（error 且未开 includeInterrupted）→ 只有 done
  const sessE = { id: 'session-frames-reason', header: { origin: null, delegationDepth: 0 } }
  const wE = attachWatcher(sessE.id)
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 205 }, seq: 9205 }, sessE)
  emit({ type: 'user/message', time: Date.now() - 900, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '状态帧 error 轮' }] }, seq: 9205.1 }, sessE)
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 205, reason: { kind: 'error' } }, seq: 9205.2 }, sessE)
  await wait(80)
  assert.deepEqual(dataFramesOf(wE), [{ state: 'done', turn: 205 }], 'frames: a non-participating end reason finishes with exactly one done frame')
  // finishTurn 分支：空轮（素材不足）→ 只有 done
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 206 }, seq: 9206 }, sessE)
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 206, reason: { kind: 'completed' } }, seq: 9206.1 }, sessE)
  await wait(80)
  assert.deepEqual(dataFramesOf(wE).at(-1), { state: 'done', turn: 206 }, 'frames: an empty turn finishes with done')
  assert.equal(dataFramesOf(wE).some((f) => f.state === 'generating'), false, 'frames: an empty turn never opens generating')
}

// ---- 批次 B：/quips 的 watch 概览 ----
{
  streamMode = 'ok'
  // enabled / includeInterrupted 随配置变化
  config.enabled = false
  config.includeInterrupted = false
  assert.equal((await watchOf('session-watch-conf')).enabled, false, 'watch.enabled mirrors the disabled config')
  config.enabled = true
  config.includeInterrupted = true
  const w1 = await watchOf('session-watch-conf')
  assert.equal(w1.enabled, true, 'watch.enabled mirrors the enabled config')
  assert.equal(w1.includeInterrupted, true, 'watch.includeInterrupted mirrors the enabled config')
  config.includeInterrupted = false
  assert.equal((await watchOf('session-watch-conf')).includeInterrupted, false, 'watch.includeInterrupted follows config changes')
  assert.equal(typeof w1.subagent, 'boolean', 'watch.subagent is always a boolean')
  assert.ok(Array.isArray(w1.generating), 'watch.generating is always a list')

  // generating：生成进行中列出该 turn（升序），结束后为空；缓存命中的读取不碰日志
  const sessG = { id: 'session-watch-gen', header: { origin: null, delegationDepth: 0 } }
  await watchOf(sessG.id) // 预热：miss 一次（读日志），之后的读取走缓存
  const readsBefore = sessionQueryReads
  streamMode = 'hang'
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 210 }, seq: 9210 }, sessG)
  emit({ type: 'user/message', time: Date.now() - 900, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'watch generating 轮' }] }, seq: 9210.1 }, sessG)
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 210, reason: { kind: 'completed' } }, seq: 9210.2 }, sessG)
  const wG = await watchOf(sessG.id)
  assert.deepEqual(wG.generating, [210], 'watch.generating lists the in-flight turn')
  assert.equal(sessionQueryReads, readsBefore, 'a warm /quips read does not touch the session log')
  await wait(400) // > QUIP_TIMEOUT_MS(150)：超时 → 照旧兜底，generating 清空
  streamMode = 'ok'
  const wG2 = await watchOf(sessG.id)
  assert.deepEqual(wG2.generating, [], 'watch.generating empties once the generation settles')
  {
    const res = makeRes()
    await routes.get('/api/quip/v1/quips').handler({ url: '/api/quip/v1/quips?session=session-watch-gen' }, res)
    assert.ok(JSON.parse(res.body).quips.some((entry) => entry.turn === 210 && entry.source === 'fallback'), 'the timed-out turn still got its fallback quip (contrast with the disposed abort)')
  }

  // subagent：活会话 header 标了子代理 → true；快照带子代理 header 且无活会话 → true
  liveSessions.set('session-sub-live', { id: 'session-sub-live', header: { origin: 'subagent', delegationDepth: 1 } })
  assert.equal((await watchOf('session-sub-live')).subagent, true, 'a live subagent session reports subagent true')
  assert.equal((await watchOf('session-cold-header')).subagent, true, 'a cold snapshot with a subagent header reports subagent true')
  // 判定随缓存持久化：第二次是缓存命中（活会话表里也没有该会话），不得翻转成 false
  assert.equal((await watchOf('session-cold-header')).subagent, true, 'a warm second read keeps subagent true without the live session')
  // 活会话存在时以活会话 header 为准，即使冷读判定表里记的是别的值
  liveSessions.set('session-cold-header', { id: 'session-cold-header', header: { origin: null, delegationDepth: 0 } })
  assert.equal((await watchOf('session-cold-header')).subagent, false, 'a live non-subagent session wins over the recorded subagent flag')
  liveSessions.delete('session-cold-header')
  assert.equal((await watchOf('session-cold-header')).subagent, true, 'removing the live session falls back to the recorded subagent flag')
  // session/disposed 清掉判定表：dispose 后冷读的快照不再带 header → 不得沿用旧值 true
  assert.equal((await watchOf('session-sub-volatile')).subagent, true, 'the volatile session starts as a subagent via its snapshot header')
  volatileSubagentHeader = null
  disposeSession({ id: 'session-sub-volatile', header: { origin: null, delegationDepth: 0 } })
  assert.equal((await watchOf('session-sub-volatile')).subagent, false, 'a disposed session re-judges from a fresh cold read instead of the stale flag')
  // 拿不到活会话、快照也没带 header：false，且缓存命中不为它读日志
  const readsBefore2 = sessionQueryReads
  const plainWatch = await watchOf('session-watch-gen')
  assert.equal(plainWatch.subagent, false, 'no live session and no snapshot header → subagent false')
  assert.equal(sessionQueryReads, readsBefore2, 'subagent=false on a warm cache does not read the log')
  liveSessions.clear()
}

// ---- 批次 C：历史去重（素材里带上最近用过的模型句，排在固定指令行之前） ----
{
  streamMode = 'ok'
  // 同会话已有 6 条模型尾注：素材带最近 5 条（倒序），最旧的与兜底句不进
  const sessX = { id: 'session-dedupe', header: { origin: null, delegationDepth: 0 } }
  await watchOf(sessX.id) // 预热缓存（miss 一次）
  await runTurnOn(sessX, 220, '去重轮')
  const matX = generatedCalls.at(-1).messages[0].content[0].text
  assert.ok(matX.includes('已经用过的尾注'), 'dedupe: the history preamble is appended to the material')
  const dedupeAnchor = '不要与它们相似：'
  // 历史段排在固定指令行之前（素材保持「内容 → 指令」的收尾结构）：只数这两个锚点之间的行
  const dedupeInstruction = '请依据以上素材，按系统指令输出最终文本。'
  const historyBlock = matX.slice(matX.indexOf(dedupeAnchor) + dedupeAnchor.length, matX.lastIndexOf(dedupeInstruction))
  const historyLines = historyBlock.split('\n').filter((line) => line.trim() !== '')
  assert.equal(historyLines.length, 5, 'dedupe: exactly five history entries')
  assert.ok(matX.trimEnd().endsWith(dedupeInstruction), 'dedupe: the history sits before the closing instruction line')
  assert.deepEqual(historyLines, ['去重模型句六', '去重模型句五', '去重模型句四', '去重模型句三', '去重模型句二'], 'dedupe: the newest five, newest first')
  assert.ok(!matX.includes('去重模型句一'), 'dedupe: the oldest model quip is out of the window')
  assert.ok(!matX.includes('去重兜底句'), 'dedupe: fallback lines never enter the history')

  // 首轮（无历史、无日志）：不追加这一段
  const sessFresh = { id: 'session-fresh', header: { origin: null, delegationDepth: 0 } }
  await runTurnOn(sessFresh, 221, '首轮无历史')
  assert.ok(!generatedCalls.at(-1).messages[0].content[0].text.includes('已经用过的尾注'), 'a first turn without history has no dedupe section')

  // 只用本会话的历史：下一条会话（自己的日志为空、内存只有自己的句子）不带别人的
  await runTurnOn(sessFresh, 222, '不跨会话轮')
  const matOther = generatedCalls.at(-1).messages[0].content[0].text
  assert.ok(matOther.includes('已经用过的尾注'), 'the fresh session now carries its own one-line history')
  assert.ok(matOther.includes('（叉腰）这波我自己都觉得很可以'), 'the history is this session\'s own quip')
  assert.ok(!matOther.includes('去重模型句'), 'history never crosses sessions')

  // 切换风格后不串味：同一会话里 playful 的历史不进 roast 的素材
  const savedStyle = config.style
  try {
    config.style = 'roast'
    await runTurnOn(sessFresh, 223, '切换到 roast 第一轮')
    const matSwitch = generatedCalls.at(-1).messages[0].content[0].text
    assert.ok(!matSwitch.includes('已经用过的尾注'), 'switching to roast skips previous playful quips in history')
    await runTurnOn(sessFresh, 224, '切换到 roast 第二轮')
    const matSameStyle = generatedCalls.at(-1).messages[0].content[0].text
    assert.ok(matSameStyle.includes('已经用过的尾注') && matSameStyle.includes('（叉腰）这波我自己都觉得很可以'), 'second turn in roast carries its own roast history')
  } finally {
    config.style = savedStyle
  }

  // 内存清空（模拟重载）后的第一轮：仍能从会话日志带上历史
  const sessR = { id: 'session-reload', header: { origin: null, delegationDepth: 0 } }
  await runTurnOn(sessR, 230, '重载前轮')
  const matPre = generatedCalls.at(-1).messages[0].content[0].text
  assert.ok(matPre.includes('重载历史模型句甲') && matPre.includes('重载历史模型句乙'), 'a cold first turn restores history from the log')
  assert.ok(!matPre.includes('重载兜底句'), 'the restored history still excludes fallback lines')
  disposeSession(sessR) // 清 quips / sessionModels / watchers —— 模拟重载后的空内存
  await runTurnOn({ ...sessR }, 231, '重载后轮')
  const matR = generatedCalls.at(-1).messages[0].content[0].text
  assert.ok(matR.includes('已经用过的尾注') && matR.includes('重载历史模型句乙'), 'the first turn after a memory wipe still carries history from the log')
  assert.ok(!matR.includes('重载兜底句'), 'the post-wipe history still excludes fallback lines')
}

// ---- 批次 D：系统提示词的新公共规则、风格枚举与中性兜底池 ----
{
  assert.deepEqual(STYLE_IDS, ['bigfish', 'playful', 'roast', 'narrator', 'calm'], 'STYLE_IDS exposes the five built-in styles with bigfish first')
  for (const styleId of STYLE_IDS) {
    const prompt = buildSystemPrompt(styleId, '', { maxChars: 40 })
    assert.ok(prompt.includes('不必逐字计数'), `style ${styleId}: the system prompt says not to count characters`)
    assert.ok(prompt.includes('不要加 emoji'), `style ${styleId}: built-in styles forbid emoji`)
  }
  const rules = buildOutputRules({ maxChars: 40 })
  assert.ok(!rules.includes('主角 AI'), 'shared output rules do not lock custom prompts to first-person AI')
  assert.ok(!rules.includes('emoji'), 'shared output rules do not inject emoji instructions')
  const customBuilt = buildSystemPrompt('custom', '第三人称解说员', { maxChars: 40 })
  assert.ok(customBuilt.startsWith('第三人称解说员') && customBuilt.includes(rules), 'custom prompt is paired directly with shared output rules')
  assert.deepEqual(fallbackPoolOf('custom'), NEUTRAL_FALLBACKS, 'custom style falls back to neutral fallbacks instead of playful')
  assert.deepEqual(fallbackPoolOf('unknown-style'), NEUTRAL_FALLBACKS, 'unknown style falls back to neutral fallbacks')
}

// ---- 批次 E：会话关闭中止在途生成 ----
{
  const sess = { id: 'session-dispose', header: { origin: null, delegationDepth: 0 } }
  const w = attachWatcher(sess.id)
  streamMode = 'hang'
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 240 }, seq: 9240 }, sess)
  emit({ type: 'user/message', time: Date.now() - 900, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '关闭中止轮' }] }, seq: 9240.1 }, sess)
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 240, reason: { kind: 'completed' } }, seq: 9240.2 }, sess)
  disposeSession(sess) // 生成进行中（远未到 150ms 超时）关闭会话
  await wait(300)
  streamMode = 'ok'
  const frames = dataFramesOf(w)
  assert.deepEqual(frames[0], { state: 'generating', turn: 240 }, 'dispose: the in-flight generation had announced itself')
  assert.deepEqual(frames.at(-1), { state: 'done', turn: 240 }, 'dispose: the watcher still receives the done frame')
  assert.equal(frames.some((f) => f.text !== undefined), false, 'dispose: no quip frame for the aborted generation')
  const t = await fullTraceOf(240, 'session-dispose')
  assert.ok(t, 'dispose: the aborted attempt is still traced as a generation record')
  assert.equal(t.outcome, 'aborted', 'dispose: the outcome stays aborted')
  assert.equal(t.timedOut, false, 'dispose: the abort came from the dispose, not the timeout timer')
  assert.deepEqual(t.failure, { code: 'session-disposed', message: 'session disposed during generation' }, 'dispose: the failure code names the dispose')
  assert.equal(t.text, '', 'dispose: no fallback line for a disposed session')
  assert.equal(fakeSession.calls.some((c) => c.session?.id === 'session-dispose'), false, 'dispose: no session-log record for the disposed session')
  assert.deepEqual((await watchOf('session-dispose')).generating, [], 'dispose: the in-flight turn is cleared from watch.generating')
}

// ---- 实时回退：从轮 3 回到轮 2，缓存中仅保留回退点之前的尾注 ----
{
  const sess = { id: 'session-regression-live-rewind', header: {} }
  const getTurns = async () => (await readQuips(sess.id)).quips.map(({ turn }) => turn)
  assert.deepEqual(await getTurns(), [])
  const watcher = attachWatcher(sess.id)
  try {
    for (const turn of [1, 2, 3]) {
      emitTurnOn(sess, turn, '回退前已生成尾注')
      await drain()
    }
    assert.deepEqual(await getTurns(), [1, 2, 3])
    const readsBeforeRewind = sessionQueryReads
    emit({ type: 'turn/start', seq: 9010, time: Date.now(), data: { turn: 2 } }, sess)
    assert.deepEqual(dataFramesOf(watcher).at(-1), { state: 'rewind', turn: 2 })
    assert.deepEqual(await getTurns(), [1], 'live cache drops the old turn and all later quips before the new turn finishes')
    assert.equal(sessionQueryReads, readsBeforeRewind, 'the result comes from the live cache')
  } finally {
    disposeSession(sess)
  }
}

// ---- 冷读与实时回退的交界：按测试控制快照和轮次事件 ----
{
  const base = Date.now() - 1000
  const session = (name) => ({ id: 'session-regression-' + name, header: {} })
  const start = (turn, seq) => ({ type: 'turn/start', time: base + seq, seq, data: { turn } })
  const user = (seq) => ({ type: 'user/message', time: base + seq, seq,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '补折轮次的发言' }] } })
  const end = (turn, seq) => ({ type: 'turn/end', time: base + seq, seq, data: { turn, reason: { kind: 'completed' } } })
  const record = (turn, seq, text) => ({ type: 'plugin:dsh-quip/quip', time: base + seq, seq, ignorable: true,
    data: { ...currentRecord(turn, 1, 'model', text), after: { turnEndSeq: seq - 1 } } })
  const turns = async (sess) => (await readQuips(sess.id)).quips.map(({ turn }) => turn)
  const endAndWaitForStream = async (sess, turn, seq) => {
    const { promise, resolve, reject } = Promise.withResolvers()
    onStreamStart = resolve
    const timer = setTimeout(() => reject(new Error(`no model stream for ${sess.id} turn ${turn}`)), 1000)
    try {
      emit(end(turn, seq), sess)
      const call = await promise
      assert.equal(call.sessionId, sess.id)
      return call
    } finally {
      clearTimeout(timer)
      onStreamStart = null
    }
  }
  const close = (sess) => {
    disposeSession(sess)
    rewindLogFixtures.delete(sess.id)
    liveSessions.delete(sess.id)
  }

  // 重载后只有 /quips 恢复的缓存，高轮次尚未出现在实时分支里。
  {
    const sess = session('rewind-cold-cache')
    rewindLogFixtures.set(sess.id, { events: [record(1, 10, '保留轮次'), record(5, 20, '缓存的旧轮次')] })
    try {
      assert.deepEqual(await turns(sess), [1, 5])
      const watcher = attachWatcher(sess.id)
      emit(start(2, 30), sess)
      assert.deepEqual(dataFramesOf(watcher), [{ state: 'rewind', turn: 2 }], 'the cold cache alone triggers rewind')
      assert.deepEqual(await turns(sess), [1], 'rewind trims the existing cold cache')
    } finally {
      close(sess)
    }
  }

  // 直接从 turn/end 补折启动任务，尚无实时分支，也未请求 /quips。
  {
    const sess = session('rewind-in-flight')
    rewindLogFixtures.set(sess.id, { events: [start(5, 10), user(11)] })
    const watcher = attachWatcher(sess.id)
    streamMode = 'hang'
    try {
      const call = await endAndWaitForStream(sess, 5, 12)
      assert.equal(call.signal.aborted, false)
      emit(start(2, 20), sess)
      assert.deepEqual(dataFramesOf(watcher), [{ state: 'generating', turn: 5 }, { state: 'rewind', turn: 2 }],
        'the in-flight task alone triggers rewind')
      assert.equal(call.signal.aborted, true)
      await drain()
      assert.equal((await fullTraceOf(5, sess.id)).failure?.code, 'turn-rewound')
    } finally {
      close(sess)
      streamMode = 'ok'
    }
  }

  // 两次回退使较高的边界出栈，旧分支迟到的结束事件仍不能生成。
  {
    const sess = session('rewind-twice')
    const watcher = attachWatcher(sess.id)
    const branch = { rewinds: [] }
    try {
      assert.deepEqual(await turns(sess), [])
      emit(start(5, 10), sess)
      const first = start(3, 20)
      const second = start(1, 30)
      for (const event of [first, second]) {
        emit(event, sess)
        recordRewind(branch, event.data.turn, event)
      }
      assert.deepEqual(dataFramesOf(watcher), [{ state: 'rewind', turn: 3 }, { state: 'rewind', turn: 1 }])
      // 外部读回看不见这条冗余边界，因为最新边界会先命中。直接验证栈的内容。
      assert.deepEqual(branch.rewinds, [{ turn: 1, time: second.time, seq: second.seq }])
      emit(start(2, 40), sess)
      emit(user(41), sess)
      const before = generatedCalls.length
      emit(end(2, 29), sess)
      await drain()
      assert.equal(generatedCalls.length, before, 'a delayed end from the discarded branch cannot generate')

      // 旧 turn/end 已消费折叠态，新分支的 turn/end 从日志补折。
      rewindLogFixtures.set(sess.id, { events: [start(2, 40), user(41)] })
      emit(end(2, 42), sess)
      await drain()
      emit(start(3, 50), sess)
      emit(user(51), sess)
      emit(end(3, 52), sess)
      await drain()
      assert.deepEqual(await turns(sess), [2, 3], 'new turns survive successive rewinds')
    } finally {
      close(sess)
    }
  }

  // /quips 已开始读旧日志，实时回退发生后才收到旧快照。
  {
    const sess = session('rewind-during-read')
    const snapshot = Promise.withResolvers()
    rewindLogFixtures.set(sess.id, snapshot.promise)
    try {
      emit(start(5, 20), sess)
      const before = sessionQueryReads
      const pending = turns(sess)
      assert.equal(sessionQueryReads, before + 1)
      emit(start(2, 30), sess)
      snapshot.resolve({ events: [
        record(1, 10, '保留轮次'), record(2, 15, '回退点的旧尾注'), record(5, 25, '被回退的旧尾注'),
      ] })
      assert.deepEqual(await pending, [1], 'the merged read applies the rewind that arrived during restoration')
      assert.deepEqual(await turns(sess), [1], 'the warm cache only contains the current branch')
    } finally {
      snapshot.resolve({ events: [] })
      close(sess)
    }
  }

  // 两次仅发送 turn/end，第二次补折出同一轮的新分支。
  {
    const sess = session('rewind-generate-replacement')
    const watcher = attachWatcher(sess.id)
    rewindLogFixtures.set(sess.id, { events: [start(2, 10), user(11)] })
    streamMode = 'hang'
    try {
      const oldCall = await endAndWaitForStream(sess, 2, 12)
      assert.equal(oldCall.signal.aborted, false)
      rewindLogFixtures.set(sess.id, { events: [start(2, 20), user(21)] })
      streamMode = 'ok'
      await endAndWaitForStream(sess, 2, 22)
      await drain()
      assert.equal(oldCall.signal.aborted, true, 'generate cancels an in-flight attempt with a different turn anchor')
      const frames = dataFramesOf(watcher)
      assert.deepEqual(frames.map((frame) => frame.state ?? 'quip'), ['generating', 'rewind', 'generating', 'quip'])
      assert.equal(frames.at(-1).after.turnEndSeq, 22, 'the replacement completed and owns the new tail')
    } finally {
      close(sess)
      streamMode = 'ok'
    }
  }

  // 关闭会话后，先前发起的恢复请求不能写回缓存。
  {
    const sess = session('dispose-during-read')
    const snapshot = Promise.withResolvers()
    rewindLogFixtures.set(sess.id, snapshot.promise)
    liveSessions.set(sess.id, sess)
    try {
      const before = sessionQueryReads
      const pending = turns(sess)
      assert.equal(sessionQueryReads, before + 1)
      disposeSession(sess)
      liveSessions.delete(sess.id)
      snapshot.resolve({ events: [record(5, 20, '关闭前的旧快照')] })
      assert.deepEqual(await pending, [5], 'the waiting request really received a nonempty snapshot')
      rewindLogFixtures.set(sess.id, { events: [] })
      assert.deepEqual(await turns(sess), [], 'a new read sees no cache from the disposed session')
      assert.equal(sessionQueryReads, before + 2)
    } finally {
      snapshot.resolve({ events: [] })
      close(sess)
    }
  }
}

// ---- 回退：旧生成退出不清理新占位，冷读过滤旧分支并恢复半行后的本地记录 ----
{
  const sess = { id: 'session-rewind-quips', header: {} }
  await watchOf(sess.id)
  const watcher = attachWatcher(sess.id)
  const base = Date.now() - 1000
  const send = (type, seq, data) => {
    const event = { type, seq, time: base + seq, data }
    rewindEvents.push(event)
    emit(event, sess)
  }
  const start = (turn, seq) => send('turn/start', seq, { turn })
  const end = (turn, seq) => {
    send('user/message', seq - 1, { source: { kind: 'user' }, content: [{ type: 'text', text: '生成素材' }] })
    send('turn/end', seq, { turn, reason: { kind: 'completed' } })
  }
  start(2, 20)
  const oldRecord = { ...currentRecord(2, 1, 'model', '旧分支'), after: { turnEndSeq: 23 } }
  streamMode = 'hang'
  end(2, 23)
  rewindEvents.push({ type: 'plugin:dsh-quip/quip', seq: 24, time: base + 24, ignorable: true, data: oldRecord })
  await drain()
  const oldCall = generatedCalls.at(-1)
  assert.equal(oldCall.sessionId, sess.id, JSON.stringify(dataFramesOf(watcher)))
  const oldSignal = oldCall.signal
  assert.equal(oldSignal.aborted, false)
  finishGate = new Promise((resolve) => { finishGateResolve = resolve })
  streamMode = 'gatedFinish'
  start(2, 30)
  end(2, 33)
  assert.equal(oldSignal.aborted, true)
  await drain()
  const oldTraceResult = await fullTraceOf(2, sess.id)
  assert.equal(oldTraceResult.turnEndSeq, 23)
  assert.equal(oldTraceResult.outcome, 'aborted')
  assert.equal(oldTraceResult.failure?.code, 'turn-rewound')
  assert.deepEqual((await watchOf(sess.id)).generating, [2], 'old task cleanup preserves the replacement task')
  finishGateResolve()
  await drain()
  const frames = dataFramesOf(watcher)
  assert.deepEqual(frames.map((frame) => frame.state ?? 'quip'), ['generating', 'rewind', 'generating', 'quip'])
  assert.equal(frames.at(-1).text, '闸门后的一句')
  assert.equal((await fullTraceOf(2, sess.id)).turnEndSeq, 33)
  disposeSession(sess)
  streamMode = 'ok'
  finishGate = null
  finishGateResolve = null

  const trace = { session: sess.id, turn: 2, ts: base + 35, durationMs: 1, turnEndSeq: 33,
    messageId: 'local-rewind-2', text: '新分支的本地恢复', source: 'model', writeSessionLog: true, recordSeq: null }
  const oldTrace = { ...trace, turn: 3, ts: base + 26, turnEndSeq: 26, messageId: 'old-3', text: '回退点之后的旧分支' }
  const fixture = join(dataDir, 'generations', 'generations-20990101-000000.jsonl')
  const priorTrace = { ...trace, turn: 1, ts: base + 15, turnEndSeq: 13, messageId: 'local-before-rewind', text: '半行前的完整尾注' }
  writeFileSync(fixture, [JSON.stringify(priorTrace), '{"ts":' + JSON.stringify(trace), JSON.stringify(oldTrace), ''].join('\n'))
  try {
    const res = makeRes()
    await routes.get('/api/quip/v1/quips').handler({ url: '/api/quip/v1/quips?session=' + sess.id }, res)
    assert.deepEqual(JSON.parse(res.body).quips.map((entry) => entry.text), [priorTrace.text, trace.text])
  } finally {
    rmSync(fixture)
  }
}

// ---- 批次 F：轮次中途重载后恢复会话模型 ----
{
  streamMode = 'ok'
  config.followSessionModel = true
  // 补折路径从日志恢复选择：取日志里最后一个能解析出的（model/selection 在 request/header 之后）
  const sessR = { id: 'session-model-restore', header: { origin: null, delegationDepth: 0 } }
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 250, reason: { kind: 'completed' } }, seq: 9250 }, sessR)
  await wait(150)
  const callR = generatedCalls.at(-1)
  assert.equal(callR.provider, 'p-restore-select', 'reload: the route follows the model restored from the log')
  assert.equal(callR.model, 'm-restore-select', 'reload: the restored model id is used')
  assert.equal(callR.reasoningEffort, 'high', 'reload: the restored selection keeps its reasoning effort')
  {
    const res = makeRes()
    await routes.get('/api/quip/v1/status').handler({ url: '/api/quip/v1/status' }, res)
    assert.deepEqual(JSON.parse(res.body).sessionModels['session-model-restore'], { provider: 'p-restore-select', model: 'm-restore-select', reasoningEffort: 'high' }, 'reload: /status exposes the restored session model')
  }
  // 内存里已有（实时事件记的）时不被日志覆盖
  const sessL = { id: 'session-model-live', header: { origin: null, delegationDepth: 0 } }
  emit({ type: 'model/selection', data: { provider: 'p-live', model: 'm-live', reasoningEffort: 'low' }, seq: 9251 }, sessL)
  // 只发 turn/end（内存素材缺失 → 补折路径）：实时选择必须赢过日志里的 request/header
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 251, reason: { kind: 'completed' } }, seq: 9252 }, sessL)
  await wait(150)
  const callL = generatedCalls.at(-1)
  assert.equal(callL.provider, 'p-live', 'a live selection wins over the log snapshot on the rebuild path')
  assert.equal(callL.model, 'm-live', 'the live model id survives the rebuild')
  config.followSessionModel = false
}

// ---- 批次 G：session/disposed 不给已推出 quip 帧的在途生成补 done ----
{
  const sess = { id: 'session-dispose-quip', header: { origin: null, delegationDepth: 0 } }
  await watchOf(sess.id)
  const { promise: disposed, resolve: signalDisposed } = Promise.withResolvers()
  const w = attachWatcher(sess.id, (frame) => {
    if (frame.turn === 260 && frame.text !== undefined) {
      // write 后的微任务在生成任务标记 quipPushed 之后、等待持久化结束之前执行。
      queueMicrotask(() => {
        disposeSession(sess)
        signalDisposed()
      })
    }
  })
  const { promise: gate, resolve: finishA } = Promise.withResolvers()
  finishGate = gate
  const start = (turn, mode) => {
    const { promise, resolve } = Promise.withResolvers()
    onStreamStart = resolve
    streamMode = mode
    emitTurnOn(sess, turn, '关闭时仍在生成')
    return promise
  }
  const a = await start(260, 'gatedFinish')
  onStreamStart = null
  const callsBeforeB = generatedCalls.length
  emitTurnOn(sess, 261, '关闭时仍在排队')
  assert.equal(a.signal.aborted, false)
  assert.equal(generatedCalls.length, callsBeforeB, 'dispose-late: turn B stays queued while turn A is running')
  assert.deepEqual((await watchOf(sess.id)).generating, [260, 261])
  finishA()
  // 让测试在缺帧时明确失败，而非留在永远无法兑现的顶层 await。
  await drain()
  assert.ok(dataFramesOf(w).some((frame) => frame.turn === 260 && frame.text !== undefined))
  await disposed
  await drain()
  assert.equal(a.signal.aborted, true, 'dispose saw A in flight even though its quip frame was already sent')
  assert.equal(generatedCalls.length, callsBeforeB, 'dispose-late: queued turn B never invoked llm.stream')
  assert.equal(w.ended, true)
  streamMode = 'ok'
  finishGate = null
  const frames = dataFramesOf(w)
  assert.deepEqual(frames[0], { state: 'generating', turn: 260 }, 'dispose-late: turn A had announced generating')
  assert.ok(frames.some((f) => f.state === 'generating' && f.turn === 261), 'dispose-late: turn B had announced generating on enqueue')
  const quipFrameA = frames.find((f) => f.turn === 260 && f.text !== undefined)
  assert.ok(quipFrameA, 'dispose-late: turn A pushed its quip frame before the dispose landed')
  assert.equal(frames.some((f) => f.state === 'done' && f.turn === 260), false, 'dispose-late: no extra done after an already pushed quip frame')
  assert.ok(frames.some((f) => f.state === 'done' && f.turn === 261), 'dispose-late: the queued generation without a quip frame still gets done')
  const tb = await fullTraceOf(261, 'session-dispose-quip')
  assert.ok(tb, 'dispose-late: the queued generation is traced')
  assert.equal(tb.outcome, 'aborted', 'dispose-late: the queued generation was aborted by the dispose')
  assert.equal(tb.failure?.code, 'session-disposed', 'dispose-late: the queued generation keeps the dispose failure code')
}


// ---- 批次 H：outputLanguage（auto / zh / en）与 /config 校验 ----
{
  // /config 校验 outputLanguage 非法值返回 400，合法值正常保存
  {
    const editsBefore = configEdits.length
    const resBad = await postConfig({ config: { outputLanguage: 'fr' } })
    assert.equal(resBad.status, 400, 'invalid outputLanguage is rejected with 400')
    assert.equal(configEdits.length, editsBefore, 'invalid outputLanguage does not call configEditor')
  }
  {
    const editsBefore = configEdits.length
    const resOk = await postConfig({ config: { outputLanguage: 'en' } })
    assert.equal(resOk.status, 200, 'valid outputLanguage en saves cleanly')
    assert.equal(configEdits.length, editsBefore + 1, 'valid outputLanguage commits via configEditor')
    assert.equal(configEdits.at(-1).outputLanguage, 'en', 'configEditor receives outputLanguage en')
  }

  // 1) outputLanguage: 'en' 强制英文：英文提示词 + 英文素材 + 记录 outputLanguage/effectiveLanguage
  streamMode = 'ok'
  config.outputLanguage = 'en'
  const sessEn = { id: 'session-lang-en', header: { origin: null, delegationDepth: 0 } }
  emit({ type: 'turn/start', time: Date.now() - 1000, data: { turn: 270 }, seq: 9270 }, sessEn)
  emit({ type: 'user/message', time: Date.now() - 800, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '即使我用中文提问，也请输出英文尾注' }] }, seq: 9270.1 }, sessEn)
  emit({ type: 'assistant/message', time: Date.now() - 400, data: { turn: 270, step: 1, message: { id: 'm-lang-en', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '好的，已经改好了。' }] } }, seq: 9270.2 }, sessEn)
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 270, reason: { kind: 'completed' } }, seq: 9270.3 }, sessEn)
  await wait(120)
  const tEn = await fullTraceOf(270, 'session-lang-en')
  assert.ok(tEn.systemPrompt.includes('Write in English'), 'forced en uses English system prompt even on Chinese turn')
  assert.ok(tEn.material.includes('[User message]'), 'forced en uses English material headings')
  assert.equal(tEn.outputLanguage, 'en', 'trace records configured outputLanguage')
  assert.equal(tEn.effectiveLanguage, 'en', 'trace records resolved effectiveLanguage')

  // 2) outputLanguage: 'en' 下英文跳过哨兵生效、错误时落英文兜底池
  streamMode = 'skipEn'
  emit({ type: 'turn/start', time: Date.now() - 500, data: { turn: 271 }, seq: 9271 }, sessEn)
  emit({ type: 'user/message', time: Date.now() - 400, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }, seq: 9271.1 }, sessEn)
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 271, reason: { kind: 'completed' } }, seq: 9271.2 }, sessEn)
  await wait(120)
  const tSkipEn = await fullTraceOf(271, 'session-lang-en')
  assert.equal(tSkipEn.outcome, 'skip', 'English skip sentinel yields outcome skip')
  assert.equal(tSkipEn.source, 'skip', 'English skip sentinel keeps source skip')
  assert.equal(tSkipEn.text, '(skipping this turn)', 'non-calm English skip displays sentinel verbatim')

  streamMode = 'fail'
  emit({ type: 'turn/start', time: Date.now() - 500, data: { turn: 272 }, seq: 9272 }, sessEn)
  emit({ type: 'user/message', time: Date.now() - 400, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Trigger fallback' }] }, seq: 9272.1 }, sessEn)
  emit({ type: 'turn/end', time: Date.now(), data: { turn: 272, reason: { kind: 'completed' } }, seq: 9272.2 }, sessEn)
  await wait(120)
  const tFbEn = await fullTraceOf(272, 'session-lang-en')
  assert.equal(tFbEn.source, 'fallback', 'error under forced en falls back')
  assert.equal(/[\u4e00-\u9fff]/.test(tFbEn.text), false, 'English fallback line contains no Chinese characters')

  // 3) 冷会话在首轮前上报。DSH 显式偏好优先，未设置时按会话隔离。
  streamMode = 'ok'
  config.outputLanguage = 'auto'
  const sessAuto = { id: 'session-lang-auto', header: { origin: null, delegationDepth: 0 } }
  const quipsRes = makeRes()
  await routes.get('/api/quip/v1/quips').handler({
    url: '/api/quip/v1/quips?session=session-lang-auto&uiLanguage=zh',
  }, quipsRes)
  assert.equal(quipsRes.statusCode, 200)
  const sessOther = { id: 'session-lang-other', header: { origin: null, delegationDepth: 0 } }
  liveSessions.set(sessOther.id, sessOther)
  await routes.get('/api/quip/v1/quips').handler({
    url: '/api/quip/v1/quips?session=session-lang-other&uiLanguage=en',
  }, makeRes())
  liveSessions.set(sessAuto.id, sessAuto)
  localePreference = 'ja'
  await runTurnOn(sessAuto, 273, '请检查一下路由中间件')
  const tAutoEn = await fullTraceOf(273, sessAuto.id)
  assert.equal(tAutoEn.outputLanguage, 'auto')
  assert.equal(tAutoEn.effectiveLanguage, 'en', 'configured Japanese UI resolves to en despite Chinese material and client fallback')
  assert.ok(tAutoEn.systemPrompt.includes('Write in English'), 'auto sends the English system prompt')
  const statusRes = makeRes()
  await routes.get('/api/quip/v1/status').handler({ url: '/api/quip/v1/status?uiLanguage=zh' }, statusRes)
  assert.equal(JSON.parse(statusRes.body).stylePrompts.playful, tAutoEn.systemPrompt, 'status uses the configured Host language too')

  localePreference = 'zh-CN'
  await runTurnOn(sessAuto, 274, 'Please inspect the routing middleware')
  const tAutoZh = await fullTraceOf(274, sessAuto.id)
  assert.equal(tAutoZh.effectiveLanguage, 'zh', 'auto follows the changed Host language')
  assert.ok(tAutoZh.systemPrompt.includes('中文为主'), 'auto sends the Chinese system prompt')

  localePreference = undefined
  await runTurnOn(sessAuto, 275, 'Please inspect the routing middleware')
  assert.equal((await fullTraceOf(275, sessAuto.id)).effectiveLanguage, 'zh', 'auto falls back to the active client language')

  // 3b) 无显式偏好时的完整优先级：宿主显式偏好 > 本会话上报 > 进程级最近客户端语言 > 系统 locale。
  //   lastClientUiLanguage 只由可验证会话的 /quips 上报与 /status 的合法 uiLanguage 写入。
  const sessZhOpen = { id: 'session-lang-open-zh', header: { origin: null, delegationDepth: 0 } }
  const sessEnOpen = { id: 'session-lang-open-en', header: { origin: null, delegationDepth: 0 } }
  try {
    streamMode = 'ok'
    liveSessions.set(sessZhOpen.id, sessZhOpen)
    liveSessions.set(sessEnOpen.id, sessEnOpen)
    for (const [sess, lang] of [[sessZhOpen, 'zh'], [sessEnOpen, 'en']]) {
      const opened = makeRes()
      await routes.get('/api/quip/v1/quips').handler({ url: `/api/quip/v1/quips?session=${sess.id}&uiLanguage=${lang}` }, opened)
      assert.equal(opened.statusCode, 200)
    }
    // 已打开的会话各用自己的上报、互不串语言；宿主偏好为 system / auto / 空白 / 未设置时都一样
    for (const [turnNo, pref] of [[276, 'system'], [277, 'auto'], [278, '   '], [279, undefined]]) {
      localePreference = pref
      await runTurnOn(sessZhOpen, turnNo, '请检查一下路由中间件')
      await runTurnOn(sessEnOpen, turnNo, 'Please inspect the routing middleware')
      assert.equal((await fullTraceOf(turnNo, sessZhOpen.id)).effectiveLanguage, 'zh', `preference=${JSON.stringify(pref)}: the zh session keeps its own report`)
      assert.equal((await fullTraceOf(turnNo, sessEnOpen.id)).effectiveLanguage, 'en', `preference=${JSON.stringify(pref)}: the en session keeps its own report`)
    }
    // 宿主显式偏好高于所有客户端缓存与系统 locale
    for (const [turnNo, pref, expected] of [[286, 'ja', 'en'], [287, 'zh-CN', 'zh']]) {
      localePreference = pref
      await runTurnOn(sessZhOpen, turnNo, '请检查一下路由中间件')
      assert.equal((await fullTraceOf(turnNo, sessZhOpen.id)).effectiveLanguage, expected, `host preference ${pref} overrides every client language`)
    }
    // 宿主偏好为 system / auto / 空白：从未调用过 /quips 的新会话复用 lastClientUiLanguage（此刻为 /quips 最近一次上报的 en）
    for (const [turnNo, pref] of [[288, 'system'], [289, 'auto'], [290, '   ']]) {
      localePreference = pref
      const viaQuips = { id: `session-lang-fresh-quips-${turnNo}`, header: { origin: null, delegationDepth: 0 } }
      await runTurnOn(viaQuips, turnNo, 'Check fallback on non-explicit preference')
      assert.equal((await fullTraceOf(turnNo, viaQuips.id)).effectiveLanguage, 'en', `preference=${JSON.stringify(pref)}: a fresh session reuses the last client language reported via /quips`)
      const zhStatus = makeRes()
      await routes.get('/api/quip/v1/status').handler({ url: '/api/quip/v1/status?uiLanguage=zh' }, zhStatus)
      assert.equal(JSON.parse(zhStatus.body).autoLanguage, 'zh', 'status previews its request language')
      const viaStatus = { id: `session-lang-fresh-status-${turnNo}`, header: { origin: null, delegationDepth: 0 } }
      await runTurnOn(viaStatus, turnNo, 'Check fallback on non-explicit preference')
      assert.equal((await fullTraceOf(turnNo, viaStatus.id)).effectiveLanguage, 'zh', `preference=${JSON.stringify(pref)}: a fresh session reuses the last client language reported via /status`)
      const backToEn = makeRes()
      await routes.get('/api/quip/v1/quips').handler({ url: `/api/quip/v1/quips?session=${sessEnOpen.id}&uiLanguage=en` }, backToEn)
    }
    // 伪造不污染：未知会话的 /quips 上报与非法 uiLanguage 的 /status 都不改 lastClientUiLanguage（仍为 en）
    localePreference = 'system'
    const forgedQuips = makeRes()
    await routes.get('/api/quip/v1/quips').handler({ url: '/api/quip/v1/quips?session=session-lang-nonexistent&uiLanguage=zh' }, forgedQuips)
    assert.equal(forgedQuips.statusCode, 200, 'quips for an unknown session still responds')
    const forgedStatus = makeRes()
    await routes.get('/api/quip/v1/status').handler({ url: '/api/quip/v1/status?uiLanguage=fr' }, forgedStatus)
    assert.equal(JSON.parse(forgedStatus.body).autoLanguage, 'en', 'status ignores an invalid uiLanguage')
    const viaForged = { id: 'session-lang-fresh-forged', header: { origin: null, delegationDepth: 0 } }
    await runTurnOn(viaForged, 291, 'Check fallback after forged reports')
    assert.equal((await fullTraceOf(291, viaForged.id)).effectiveLanguage, 'en', 'forged reports do not pollute the last client language')
    // /quips 的另一条安全路径：不在活会话表、但冷读到有效 header 的会话，其上报同样更新缓存
    const coldReport = makeRes()
    await routes.get('/api/quip/v1/quips').handler({ url: '/api/quip/v1/quips?session=session-lang-cold-report&uiLanguage=zh' }, coldReport)
    assert.equal(coldReport.statusCode, 200, 'quips for a cold session with a valid header still responds')
    const afterColdReport = { id: 'session-lang-fresh-cold-report', header: { origin: null, delegationDepth: 0 } }
    await runTurnOn(afterColdReport, 295, 'Check fallback after a cold-read report')
    assert.equal((await fullTraceOf(295, afterColdReport.id)).effectiveLanguage, 'zh', 'a verifiable cold session report via /quips updates the last client language')
    // 冷读后仍不在活会话表，再次请求 /quips 命中 subagentBySession 缓存路径时同样更新 lastClientUiLanguage
    const knownColdReport = makeRes()
    await routes.get('/api/quip/v1/quips').handler({ url: '/api/quip/v1/quips?session=session-lang-cold-report&uiLanguage=en' }, knownColdReport)
    assert.equal(knownColdReport.statusCode, 200, 'repeated quips for a known cold session still responds')
    const afterKnownCold = { id: 'session-lang-fresh-known-cold', header: { origin: null, delegationDepth: 0 } }
    await runTurnOn(afterKnownCold, 296, 'Check fallback after a known cold-session report')
    assert.equal((await fullTraceOf(296, afterKnownCold.id)).effectiveLanguage, 'en', 'a report for a session cached in subagentBySession updates the last client language')
    // 验证 /status 在首个 await（listModels）挂起期间已同步更新 lastClientUiLanguage
    const origListModels = ctx.llm.listModels
    let releaseListModels
    const listModelsGate = new Promise((resolve) => { releaseListModels = resolve })
    ctx.llm.listModels = async (id) => {
      await listModelsGate
      return origListModels.call(ctx.llm, id)
    }
    const pendingStatusRes = makeRes()
    const pendingStatusPromise = routes.get('/api/quip/v1/status').handler({ url: '/api/quip/v1/status?uiLanguage=zh' }, pendingStatusRes)
    try {
      const duringStatus = { id: 'session-lang-during-status', header: { origin: null, delegationDepth: 0 } }
      await runTurnOn(duringStatus, 297, 'Check language while /status is still awaiting listModels')
      assert.equal((await fullTraceOf(297, duringStatus.id)).effectiveLanguage, 'zh', '/status records uiLanguage synchronously before awaiting listModels')
    } finally {
      releaseListModels()
      await pendingStatusPromise
      ctx.llm.listModels = origListModels
    }
    settingsDescribeThrows = true
    const errStatus = makeRes()
    await routes.get('/api/quip/v1/status').handler({ url: '/api/quip/v1/status?uiLanguage=en' }, errStatus)
    assert.equal(errStatus.statusCode, 200, 'status survives settings.describe throwing')
    assert.equal(JSON.parse(errStatus.body).autoLanguage, 'en', 'status previews its request language when settings.describe throws')
    await runTurnOn(sessAuto, 292, 'Check settings.describe throw resilience')
    assert.equal((await fullTraceOf(292, sessAuto.id)).effectiveLanguage, 'zh', 'generate survives settings.describe throwing')
    settingsDescribeThrows = false

    // 冷启动：独立插件实例（lastClientUiLanguage === null），会话也从未上报，只能靠系统 locale。
    //   两种 LC_ALL 都验证，中文机与英文 CI runner 上结果一致。
    const savedEnv = { LC_ALL: process.env.LC_ALL, LC_MESSAGES: process.env.LC_MESSAGES, LANG: process.env.LANG }
    const coldRoutes = new Map()
    const coldListeners = []
    const coldDisposers = []
    try {
      for (const key of Object.keys(savedEnv)) delete process.env[key]
      // 路由、事件监听与 effect 各自隔离，宿主服务（llm / sessions / settings）复用
      const coldCtx = {
        ...ctx,
        on: (name, listener) => { coldListeners.push({ name, listener }); return () => {} },
        effect: (setup) => { const dispose = setup(); coldDisposers.push(dispose); return dispose },
        get: (name) => (name === 'webServer'
          ? { register: (route) => { coldRoutes.set(route.path, route); return () => coldRoutes.delete(route.path) } }
          : ctx.get(name)),
      }
      apply(coldCtx, config)
      localePreference = 'system'
      const emitCold = (event, sess) => {
        for (const { name, listener } of coldListeners) if (name === 'session/event') listener(sess, event)
      }
      const coldTraceOf = async (turn, sessionId) => {
        const list = makeRes()
        await coldRoutes.get('/api/quip/v1/generations').handler({ url: '/api/quip/v1/generations?limit=100' }, list)
        const slim = JSON.parse(list.body).generations.find((entry) => entry.turn === turn && entry.session === sessionId)
        assert.ok(slim, `the cold instance recorded turn ${turn}`)
        const full = makeRes()
        await coldRoutes.get('/api/quip/v1/generations').handler({ url: `/api/quip/v1/generations?session=${encodeURIComponent(sessionId)}&ts=${slim.ts}` }, full)
        return JSON.parse(full.body).generations[0]
      }
      for (const [turnNo, lcAll, expected] of [[293, 'zh_CN.UTF-8', 'zh'], [294, 'en_US.UTF-8', 'en']]) {
        process.env.LC_ALL = lcAll
        const coldSess = { id: `session-lang-cold-${expected}`, header: { origin: null, delegationDepth: 0 } }
        emitTurnOn(coldSess, turnNo, 'Check system locale fallback on cold start', 'completed', emitCold)
        await wait(120)
        const trace = await coldTraceOf(turnNo, coldSess.id)
        assert.equal(trace.effectiveLanguage, expected, `LC_ALL=${lcAll} resolves a cold-start session to ${expected}`)
        assert.ok(trace.systemPrompt.includes(expected === 'zh' ? '中文为主' : 'Write in English'), `LC_ALL=${lcAll} sends the ${expected} system prompt`)
      }
    } finally {
      for (const key of Object.keys(savedEnv)) {
        if (savedEnv[key] === undefined) delete process.env[key]
        else process.env[key] = savedEnv[key]
      }
      for (const dispose of coldDisposers.splice(0)) dispose?.()
    }

    // 4) custom 风格：auto 不强行覆盖人设语言（支持日语等其他语言）；显式选 en 则附加语言覆盖规则且与预览一致。
    localePreference = 'zh'
    config.style = 'custom'
    config.customPrompt = '日本語で短く一言だけコメントして。'
    config.outputLanguage = 'auto'
    const customAutoStatus = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, customAutoStatus)
    await runTurnOn(sessAuto, 280, '请检查一下登录页')
    const rulesAutoZh = JSON.parse(customAutoStatus.body).outputRulesAutoByLang.zh
    assert.ok(!rulesAutoZh.includes('即使人设指定了其他语言'), 'custom + auto output rules do not override persona language')
    assert.equal(generatedCalls.at(-1).system, `${config.customPrompt}\n\n${rulesAutoZh}`, 'custom + auto sends non-overriding output rules')

    config.customPrompt = '用中文，以值班工程师的口吻写一句。'
    config.outputLanguage = 'en'
    const customStatus = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, customStatus)
    await runTurnOn(sessEn, 281, '请检查一下登录页')
    const rulesEn = JSON.parse(customStatus.body).outputRulesByLang.en
    assert.ok(rulesEn.includes('Write in English even if the persona specifies another language'))
    assert.equal(generatedCalls.at(-1).system, `${config.customPrompt}\n\n${rulesEn}`)
  } finally {
    settingsDescribeThrows = false
    localePreference = 'zh'
    config.style = 'playful'
    config.customPrompt = ''
    config.outputLanguage = 'auto'
    liveSessions.delete(sessAuto.id)
    liveSessions.delete(sessOther.id)
    liveSessions.delete(sessZhOpen.id)
    liveSessions.delete(sessEnOpen.id)
  }
}


// ---- 自定义兜底池从配置写入传到实际生成，并参与双语预览 ----
{
  const savedConfig = { ...config }
  const sess = { id: 'session-custom-fallbacks', header: { origin: null } }
  const readStatus = async () => {
    const res = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, res)
    assert.equal(res.statusCode, 200)
    return JSON.parse(res.body)
  }
  applyConfigEdits = true
  streamMode = 'fail'
  try {
    const editsBefore = configEdits.length
    for (const invalid of [null, ['one'], 42]) {
      const result = await postConfig({ config: { customFallbacks: invalid } })
      assert.equal(result.status, 400)
      assert.equal(JSON.parse(result.body).error, 'customFallbacks must be a string')
    }
    assert.equal(configEdits.length, editsBefore)
    const customFallbacks = '   Custom fallback line   \r\n\t'
    const result = await postConfig({
      config: { style: 'custom', customPrompt: 'Write one short line.', outputLanguage: 'en', fallback: true, customFallbacks },
    })
    assert.equal(result.status, 200)
    assert.equal(JSON.parse(result.body).config.customFallbacks, customFallbacks)
    const status = await readStatus()
    assert.equal(status.config.customFallbacks, customFallbacks)
    assert.equal(status.defaults.customFallbacks, '')
    const expected = Object.fromEntries(['zh', 'en'].map((lang) => [
      lang, Object.fromEntries(STYLE_IDS.map((id) => [id, fallbackPoolOf(id, lang)])),
    ]))
    assert.deepEqual(status.styleFallbacksByLang, expected)
    assert.equal(status.styleFallbacksByLang.zh.bigfish[0], '活干完了，本鱼先去扒两口白饭')
    assert.equal(status.styleFallbacksByLang.en.bigfish[0], 'Job done—Whale-chan is clocking out for lunch.')
    assert.deepEqual(status.styleFallbacks, expected.en)
    assert.deepEqual(status.neutralFallbacksByLang, { zh: NEUTRAL_FALLBACKS, en: NEUTRAL_FALLBACKS_EN })
    assert.deepEqual(status.neutralFallbacks, NEUTRAL_FALLBACKS_EN)
    assert.ok(status.stylePromptTemplatesByLang.zh.bigfish.includes('{{maxChars}}'), '/status includes zh system prompt template with {{maxChars}}')
    assert.ok(status.stylePromptTemplatesByLang.en.bigfish.includes('{{maxWords}}'), '/status includes en system prompt template with {{maxWords}}')
    assert.ok(status.outputRuleTemplatesByLang.zh.includes('{{maxChars}}'), '/status includes forced zh output rule template')
    assert.ok(status.outputRuleTemplatesAutoByLang.en.includes('{{maxWords}}'), '/status includes auto en output rule template')
    await runTurnOn(sess, 301, 'Check custom fallback')
    const customTrace = await fullTraceOf(301, sess.id)
    assert.equal(customTrace.source, 'fallback')
    assert.equal(customTrace.text, 'Custom fallback line')

    assert.equal((await postConfig({ customFallbacks: '' })).status, 200)
    assert.equal((await readStatus()).config.customFallbacks, '')
    await runTurnOn(sess, 302, 'Check neutral English fallback')
    assert.ok(NEUTRAL_FALLBACKS_EN.includes((await fullTraceOf(302, sess.id)).text))

    assert.equal((await postConfig({ outputLanguage: 'zh' })).status, 200)
    const zhStatus = await readStatus()
    assert.deepEqual(zhStatus.styleFallbacks, expected.zh)
    assert.deepEqual(zhStatus.neutralFallbacks, NEUTRAL_FALLBACKS)
    await runTurnOn(sess, 303, '检查中文中性兜底')
    assert.ok(NEUTRAL_FALLBACKS.includes((await fullTraceOf(303, sess.id)).text))

    // style='custom' 且 customPrompt 被直接留空（绕过 /config 校验）但 customFallbacks 非空时：
    // effectiveStyle 回退为默认风格（bigfish），失败兜底随之取 bigfish 兜底池，不误用 customFallbacks。
    config.style = 'custom'
    config.customPrompt = '   '
    config.customFallbacks = '不应生效的自定义兜底'
    config.outputLanguage = 'zh'
    config.fallback = true
    await runTurnOn(sess, 304, '检查空 customPrompt 回退默认风格兜底')
    const degradedTrace = await fullTraceOf(304, sess.id)
    assert.equal(degradedTrace.style, 'bigfish', 'empty customPrompt degrades effective style to default bigfish')
    assert.doesNotMatch(degradedTrace.material, /^【本轮(?:工具使用|耗时)】/m, 'effective bigfish omits tools and duration')
    assert.equal(degradedTrace.source, 'fallback')
    assert.ok(fallbackPoolOf('bigfish', 'zh').includes(degradedTrace.text), 'degraded style uses default bigfish fallback pool rather than customFallbacks')
    assert.notEqual(degradedTrace.text, '不应生效的自定义兜底')
  } finally {
    for (const key of Object.keys(config)) delete config[key]
    Object.assign(config, savedConfig)
    streamMode = 'ok'
    applyConfigEdits = false
  }
}

// ---- 写入会话日志默认关闭，实时与冷读的尾注仍由插件提供 ----
{
  let sess = { id: 'session-write-toggle', header: { origin: null, delegationDepth: 0 } }
  const before = fakeSession.calls.length
  const watcher = attachWatcher(sess.id)
  const getQuips = async () => {
    const res = makeRes()
    await routes.get('/api/quip/v1/quips').handler({ url: `/api/quip/v1/quips?session=${sess.id}` }, res)
    return JSON.parse(res.body).quips
  }
  try {
    streamMode = 'ok'
    delete config.writeSessionLog
    const status = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, status)
    assert.equal(JSON.parse(status.body).config.writeSessionLog, false, 'existing configs without the setting default to off')
    const health = makeRes()
    await routes.get('/api/quip/v1/health').handler({}, health)
    const healthBody = JSON.parse(health.body)
    assert.equal(healthBody.persistence.enabled, false, 'diagnostics expose the configured write mode')
    assert.equal(healthBody.persistence.ok, true, 'health stays ok when session log writing is disabled')

    await runTurnOn(sess, 282, '写入关闭时生成尾注')
    const trace = await fullTraceOf(282, sess.id)
    assert.equal(trace.writeSessionLog, false)
    assert.equal(trace.recordSeq, null)
    assert.equal(trace.timing.persistMs, null)
    assert.equal(trace.usage.totalTokens, 333, 'local generation still records usage')
    assert.equal(fakeSession.calls.length, before, 'the session writer is skipped')
    const frames = dataFramesOf(watcher)
    assert.equal(frames.find((frame) => frame.turn === 282 && frame.text)?.text, trace.text, 'SSE still carries the visible quip')
    assert.equal(frames.some((frame) => frame.turn === 282 && frame.state === 'done'), false, 'a quip frame is already terminal')
    assert.equal((await getQuips()).find((quip) => quip.turn === 282)?.text, trace.text, 'initial cache refill preserves the local quip')
    disposeSession(sess)
    assert.equal((await getQuips()).find((quip) => quip.turn === 282)?.text, trace.text, 'cold read restores local quips beside old session records')
    sess = { ...sess }

    assert.equal((await postConfig({ writeSessionLog: 'true' })).status, 400)
    assert.equal((await postConfig({ writeSessionLog: true })).status, 200)
    config.writeSessionLog = configEdits.at(-1).writeSessionLog
    await runTurnOn(sess, 283, '写入开启时生成尾注')
    const written = fakeSession.calls.at(-1)
    assert.equal(fakeSession.calls.length, before + 1)
    assert.equal(written.type, 'plugin:dsh-quip/quip')
    assert.equal(written.data.turn, 283)
    assert.deepEqual(written.data.usage, { inputTokens: 321, outputTokens: 12, totalTokens: 333 })
    assert.equal(written.data.request.provider, 'deepseek')
    const newTrace = await fullTraceOf(283, sess.id)
    assert.equal(newTrace.writeSessionLog, true)
    assert.equal(newTrace.recordSeq, before + 1)

    assert.equal((await postConfig({ writeSessionLog: false })).status, 200)
    config.writeSessionLog = configEdits.at(-1).writeSessionLog
    await runTurnOn(sess, 284, '再次关闭写入')
    assert.equal(fakeSession.calls.length, before + 1)
    const lastTrace = await fullTraceOf(284, sess.id)
    disposeSession(sess)
    // 模拟日志里的对应 record 缺失，避免同轮去重掩盖本地恢复误收已写入条目。
    const alreadyWritten = { ...newTrace, turn: 285, messageId: 'already-written-locally', text: '已写入，不应从本地补回' }
    const fixture = join(dataDir, 'generations', 'generations-20990101-000000.jsonl')
    writeFileSync(fixture, JSON.stringify(alreadyWritten) + '\n')
    try {
      const restored = (await getQuips()).filter(({ turn }) => turn >= 282).sort((a, b) => a.turn - b.turn)
      assert.deepEqual(restored.map(({ turn, text }) => [turn, text]), [
        [282, trace.text], [283, written.data.message.content[0].text], [284, lastTrace.text],
      ], 'cold read merges session records and unwritten local quips, skipping already written traces')
    } finally {
      rmSync(fixture)
    }
  } finally {
    config.writeSessionLog = true
  }
}

// ---- 轻量前情开关（includeRecentContext，默认关闭） ----
{
  const savedIncludeRecentContext = config.includeRecentContext
  const savedOutputLanguage = config.outputLanguage
  const savedRedact = config.redact
  const sessLive = { id: 'session-recent-live', header: { origin: null, delegationDepth: 0 } }
  const sessCold = { id: 'session-recent-cold', header: { origin: null, delegationDepth: 0 } }
  const sessRebuild = { id: 'session-recent-rebuild', header: { origin: null, delegationDepth: 0 } }
  const emitTurn = async (sess, turn, userText, assistantText, { empty = false } = {}) => {
    const t0 = Date.now() - 2000
    emit({ type: 'turn/start', seq: turn * 10, time: t0, data: { turn } }, sess)
    if (!empty) {
      if (userText !== null) {
        emit({ type: 'user/message', seq: turn * 10 + 1, time: t0 + 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }, sess)
      }
      if (assistantText !== null) {
        emit({
          type: 'assistant/message', seq: turn * 10 + 2, time: t0 + 1000,
          data: { turn, step: 1, message: { id: `m-${sess.id}-${turn}`, source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: assistantText }] } },
        }, sess)
      }
    }
    emit({ type: 'turn/end', seq: turn * 10 + 3, time: t0 + 1500, data: { turn, reason: { kind: 'completed' } } }, sess)
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
  try {
    streamMode = 'ok'
    delete config.includeRecentContext
    config.outputLanguage = 'zh'
    config.redact = true

    // 1. 默认关闭 + POST /config 布尔校验
    const statusRes = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, statusRes)
    assert.equal(JSON.parse(statusRes.body).config.includeRecentContext, false, 'includeRecentContext defaults to false')
    assert.equal((await postConfig({ includeRecentContext: 'yes' })).status, 400, 'non-boolean includeRecentContext is rejected')
    assert.equal((await postConfig({ includeRecentContext: true })).status, 200, 'boolean includeRecentContext is accepted')
    assert.equal(configEdits.at(-1).includeRecentContext, true)

    // 2. 关闭时连续多轮不带前情且不触发额外 readSession
    config.includeRecentContext = false
    const readsClosed = sessionQueryReads
    await emitTurn(sessLive, 1, '关闭前情轮1用户', '关闭前情轮1助手')
    await emitTurn(sessLive, 2, '关闭前情轮2用户', '关闭前情轮2助手')
    const closedMat = generatedCalls.at(-1).messages[0].content[0].text
    assert.ok(!closedMat.includes('最近几轮前情'), 'recent context omitted when toggle is off')
    const closedTrace = await fullTraceOf(2, sessLive.id)
    assert.equal(closedTrace.includeRecentContext, false, 'trace records includeRecentContext=false')
    // session-recent-live 的 quips 缓存未建时会为 recentSessionQuips 读一次日志（第 1 轮）；第 2 轮缓存已建不再读
    assert.ok(sessionQueryReads <= readsClosed + 1, 'no extra readSession triggered for recent context when off')

    // 3. 开启后：会话中途开启立即可用前序缓存；连续到第 5 轮仅带第 2、3、4 轮，位于本轮素材前
    config.includeRecentContext = true
    await emitTurn(sessLive, 3, '开启前情轮3用户', '开启前情轮3助手')
    await emitTurn(sessLive, 4, '开启前情轮4用户', '开启前情轮4助手')
    await emitTurn(sessLive, 5, '开启前情轮5用户', '开启前情轮5助手')
    const turn5Mat = generatedCalls.at(-1).messages[0].content[0].text
    assert.ok(turn5Mat.startsWith('【最近几轮前情'), 'recent context placed at top of material')
    assert.ok(turn5Mat.includes('第 2 轮') && turn5Mat.includes('第 3 轮') && turn5Mat.includes('第 4 轮'), 'turn 5 includes turns 2, 3, 4')
    assert.ok(!turn5Mat.includes('第 1 轮') && !turn5Mat.includes('第 5 轮（'), 'turn 5 excludes turn 1 and itself from recent context')
    assert.ok(turn5Mat.indexOf('【最近几轮前情') < turn5Mat.indexOf('【本轮用户发言】'), 'recent context precedes current user message')
    const openTrace = await fullTraceOf(5, sessLive.id)
    assert.equal(openTrace.includeRecentContext, true, 'trace records includeRecentContext=true')

    // 4. 新会话第 1 轮（turn = 1）：不带前情、不触发 recentSessionContext 读盘
    const sessFirst = { id: 'session-fresh', header: { origin: null, delegationDepth: 0 } }
    // 先预热 /quips 让 quips 缓存就绪，排除 recentSessionQuips 的冷读干扰
    await routes.get('/api/quip/v1/quips').handler({ url: `/api/quip/v1/quips?session=${sessFirst.id}` }, makeRes())
    const readsBeforeFirst = sessionQueryReads
    await emitTurn(sessFirst, 1, '全新会话首轮', '首轮回复')
    assert.equal(sessionQueryReads, readsBeforeFirst, 'turn 1 on a fresh session does not trigger readSession for recent context')
    assert.ok(!generatedCalls.at(-1).messages[0].content[0].text.includes('最近几轮前情'), 'turn 1 has no recent context block')
    disposeSession(sessFirst)

    // 5. 英文输出语言：前情段落自动切换英文
    config.outputLanguage = 'en'
    await emitTurn(sessLive, 6, 'Turn 6 English check', 'Reply 6')
    const turn6Mat = generatedCalls.at(-1).messages[0].content[0].text
    assert.ok(turn6Mat.startsWith('[Recent turn context'), 'English output uses English recent context header')
    assert.ok(turn6Mat.includes('- Turn 3') && turn6Mat.includes('- Turn 5'), 'English recent context lists prior turns')
    config.outputLanguage = 'zh'

    // 6. Rewind 场景（回退到 turn 4 且 turn 4 为空轮，再跑 turn 5）：旧分支 turn 4/5/6 不复活
    await emitTurn(sessLive, 4, null, null, { empty: true })
    await emitTurn(sessLive, 5, '回退后的新轮5用户', '回退后的新轮5助手')
    const rewindMat = generatedCalls.at(-1).messages[0].content[0].text
    assert.ok(rewindMat.includes('第 2 轮') && rewindMat.includes('第 3 轮'), 'turns before rewind point remain')
    assert.ok(!rewindMat.includes('开启前情轮4用户') && !rewindMat.includes('开启前情轮5用户'), 'reverted turns do not resurrect after empty turn')

    // 7. 先关脱敏产生含跨 100 字符边界长密钥的轮次，再开脱敏跑下一轮：前情绝不泄漏半截密钥
    config.redact = false
    const secretPrefix = `${'铺'.repeat(88)}：`
    const secretTurnUser = `${secretPrefix}sk-live-1234567890abcdefghijklmnop`
    assert.equal(Array.from(secretPrefix).length, 89, 'prefix pins secret across 100-char boundary')
    assert.ok(Array.from(secretTurnUser).length > 100, 'raw secret message exceeds 100 chars')
    await emitTurn(sessLive, 6, secretTurnUser, '收到')
    config.redact = true
    await emitTurn(sessLive, 7, '现在开启了脱敏', '好的')
    const afterRedactMat = generatedCalls.at(-1).messages[0].content[0].text
    assert.ok(!afterRedactMat.includes('sk-live-'), 'recent context never leaks raw or truncated secret after toggling redact on')
    assert.ok(afterRedactMat.includes('[redacted]'), 'recent context shows redacted placeholder for the cross-boundary secret')

    // 8. dispose 清理缓存：销毁后再来新轮次不再携带销毁前的旧前情
    disposeSession(sessLive)
    const reopened = { ...sessLive }
    await emitTurn(reopened, 1, '销毁后重开首轮', '首轮回复')
    assert.ok(!generatedCalls.at(-1).messages[0].content[0].text.includes('现在开启了脱敏'), 'dispose clears prior recent turn summaries')
    disposeSession(reopened)

    // 9. 重启/缓存缺失冷恢复：sessCold 内存为空，turn 5 从日志冷恢复 2/3/4；turn 6 不再重复冷读
    await routes.get('/api/quip/v1/quips').handler({ url: `/api/quip/v1/quips?session=${sessCold.id}` }, makeRes())
    const readsBeforeCold = sessionQueryReads
    await emitTurn(sessCold, 5, '冷恢复后的轮5', '冷恢复后的回复5')
    const coldMat = generatedCalls.at(-1).messages[0].content[0].text
    assert.equal(sessionQueryReads, readsBeforeCold + 1, 'cold hydration reads session log once')
    assert.ok(coldMat.includes('冷恢复用户轮2') && coldMat.includes('冷恢复用户轮3') && coldMat.includes('冷恢复用户轮4'), 'cold hydration restores turns 2-4')
    assert.ok(!coldMat.includes('冷恢复用户轮1'), 'cold hydration keeps only latest 3 turns')
    const readsAfterCold = sessionQueryReads
    await emitTurn(sessCold, 6, '冷恢复后的轮6', '冷恢复后的回复6')
    assert.equal(sessionQueryReads, readsAfterCold, 'hydrated session does not re-read session log on subsequent turns')
    disposeSession(sessCold)

    // 10. 中途重载补折（rebuildMaterialFromLog）顺手预热前情，不触发二次 readSession
    await routes.get('/api/quip/v1/quips').handler({ url: `/api/quip/v1/quips?session=${sessRebuild.id}` }, makeRes())
    const readsBeforeRebuild = sessionQueryReads
    emit({ type: 'turn/end', seq: 33, time: Date.now(), data: { turn: 3, reason: { kind: 'completed' } } }, sessRebuild)
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(sessionQueryReads, readsBeforeRebuild + 1, 'rebuildMaterialFromLog reuses single readSession for both material rebuild and recent context')
    const rebuildMat = generatedCalls.at(-1).messages[0].content[0].text
    assert.ok(rebuildMat.includes('补折前情轮1用户') && rebuildMat.includes('补折前情轮2用户'), 'rebuild pre-hydrates recent context from the same snapshot')
    disposeSession(sessRebuild)

    // 11. 关闭轻量前情时，紧邻上一轮中断（且未开 includeInterrupted）自动补带该中断轮及之前 <= 10 分钟内最多 2 轮
    const sessAbortCarry = { id: 'session-abort-carry', header: { origin: null, delegationDepth: 0 } }
    const savedIncludeInterrupted = config.includeInterrupted
    const emitTimedTurn = async (sess, turn, tStart, tEnd, userText, assistantText, reason = 'completed') => {
      emit({ type: 'turn/start', seq: turn * 10, time: tStart, data: { turn } }, sess)
      emit({ type: 'user/message', seq: turn * 10 + 1, time: tStart + 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: userText }] } }, sess)
      emit({
        type: 'assistant/message', seq: turn * 10 + 2, time: tEnd - 100,
        data: { turn, step: 1, message: { id: `asst-${sess.id}-${turn}`, source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: assistantText }] } },
      }, sess)
      emit({ type: 'turn/end', seq: turn * 10 + 3, time: tEnd, data: { turn, reason: { kind: reason } } }, sess)
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
    try {
      config.includeRecentContext = false
      config.includeInterrupted = false
      config.outputLanguage = 'zh'
      const base = 1_700_100_000_000
      const min = 60_000
      await emitTimedTurn(sessAbortCarry, 1, base, base + 5_000, '很早之前轮1用户', '很早之前轮1回复', 'completed')
      await emitTimedTurn(sessAbortCarry, 2, base + 15 * min, base + 15 * min + 5_000, '十分钟内轮2用户', '十分钟内轮2回复', 'completed')
      const callsBeforeAbort = generatedCalls.length
      await emitTimedTurn(sessAbortCarry, 3, base + 18 * min, base + 18 * min + 5_000, '被叫停轮3用户', '被叫停轮3半截回复', 'aborted')
      assert.equal(generatedCalls.length, callsBeforeAbort, 'aborted turn skips quip when includeInterrupted is false')

      await emitTimedTurn(sessAbortCarry, 4, base + 19 * min, base + 19 * min + 5_000, '纠偏后的轮4用户', '纠偏后的轮4回复', 'completed')
      const afterAbortMat = generatedCalls.at(-1).messages[0].content[0].text
      assert.ok(afterAbortMat.startsWith('【最近几轮前情'), 'turn after aborted turn auto-includes prior context')
      assert.ok(afterAbortMat.includes('十分钟内轮2用户') && afterAbortMat.includes('被叫停轮3用户') && afterAbortMat.includes('结束原因 aborted'),
        'auto-includes interrupted turn and preceding turn within 10 minutes')
      assert.ok(!afterAbortMat.includes('很早之前轮1用户'), 'excludes turns beyond 10-minute gap')

      // 下一轮紧邻正常完成轮（Turn 4）时，不再自动带前情
      await emitTimedTurn(sessAbortCarry, 5, base + 20 * min, base + 20 * min + 5_000, '正常轮5用户', '正常轮5回复', 'completed')
      const normalMat = generatedCalls.at(-1).messages[0].content[0].text
      assert.ok(!normalMat.includes('最近几轮前情'), 'normal turn following completed turn omits auto context when toggle is off')

      // 开启 includeInterrupted 后，中断轮本身已出尾注，下一轮不再自动补带
      config.includeInterrupted = true
      await emitTimedTurn(sessAbortCarry, 6, base + 21 * min, base + 21 * min + 5_000, '开启中断生成的轮6用户', '轮6半截', 'aborted')
      await emitTimedTurn(sessAbortCarry, 7, base + 22 * min, base + 22 * min + 5_000, '轮7用户', '轮7回复', 'completed')
      const afterIncludedAbortMat = generatedCalls.at(-1).messages[0].content[0].text
      assert.ok(!afterIncludedAbortMat.includes('最近几轮前情'), 'does not auto-carry interrupted context when includeInterrupted is true')

      // 中间夹空轮：Turn 8 中断 -> Turn 9 空轮 -> Turn 10 完成，Turn 10 不把相隔一轮的 Turn 8 当成紧邻中断轮
      config.includeInterrupted = false
      await emitTimedTurn(sessAbortCarry, 8, base + 23 * min, base + 23 * min + 5_000, '隔空轮前的轮8中断', '轮8半截', 'aborted')
      emit({ type: 'turn/start', seq: 90, time: base + 24 * min, data: { turn: 9 } }, sessAbortCarry)
      emit({ type: 'turn/end', seq: 93, time: base + 24 * min + 1_000, data: { turn: 9, reason: { kind: 'completed' } } }, sessAbortCarry)
      await new Promise((resolve) => setTimeout(resolve, 40))
      await emitTimedTurn(sessAbortCarry, 10, base + 25 * min, base + 25 * min + 5_000, '空轮后的轮10', '轮10回复', 'completed')
      const afterEmptyGapMat = generatedCalls.at(-1).messages[0].content[0].text
      assert.ok(!afterEmptyGapMat.includes('最近几轮前情'), 'does not treat non-adjacent aborted turn across empty turn as immediate predecessor')

      // 轮次中途重载补折（rebuildMaterialFromLog）在关闭 includeRecentContext 时同样预热并承接紧邻中断轮
      const sessAbortRebuild = { id: 'session-abort-rebuild', header: { origin: null, delegationDepth: 0 } }
      await routes.get('/api/quip/v1/quips').handler({ url: `/api/quip/v1/quips?session=${sessAbortRebuild.id}` }, makeRes())
      const readsBeforeAbortRebuild = sessionQueryReads
      emit({ type: 'turn/end', seq: 33, time: Date.now(), data: { turn: 3, reason: { kind: 'completed' } } }, sessAbortRebuild)
      await new Promise((resolve) => setTimeout(resolve, 60))
      assert.equal(sessionQueryReads, readsBeforeAbortRebuild + 1, 'abort-carry rebuild reuses single readSession')
      const abortRebuildMat = generatedCalls.at(-1).messages[0].content[0].text
      assert.ok(abortRebuildMat.includes('重载前轮1正常') && abortRebuildMat.includes('重载前轮2被停') && abortRebuildMat.includes('结束原因 aborted'),
        'rebuildMaterialFromLog pre-hydrates and carries immediately preceding aborted turn even when includeRecentContext is false')
      disposeSession(sessAbortRebuild)
    } finally {
      if (savedIncludeInterrupted === undefined) delete config.includeInterrupted
      else config.includeInterrupted = savedIncludeInterrupted
      disposeSession(sessAbortCarry)
    }
  } finally {
    if (savedIncludeRecentContext === undefined) delete config.includeRecentContext
    else config.includeRecentContext = savedIncludeRecentContext
    config.outputLanguage = savedOutputLanguage
    config.redact = savedRedact
  }
}

// ---- 无 provider、中断轮及展示软上限，均经过实际生成路径 ----
const regressionSession = (name) => ({
  id: 'session-regression-' + name, header: { origin: null, delegationDepth: 0 },
})
{
  const sess = regressionSession('no-provider')
  await watchOf(sess.id)
  const watcher = attachWatcher(sess.id)
  const before = generatedCalls.length
  const saved = providers
  providers = []
  try {
    emitTurnOn(sess, 1, '没有模型时仍应显示兜底尾注')
    await drain()
    assert.equal(generatedCalls.length, before)
    const trace = await fullTraceOf(1, sess.id)
    assert.equal(trace.outcome, 'no-provider')
    assert.equal(trace.source, 'no-provider')
    assert.equal(trace.provider, null)
    assert.ok(Number.isInteger(trace.recordSeq))
    assert.ok(fallbackPoolOf(config.style, trace.effectiveLanguage).includes(trace.text))
    assert.equal(dataFramesOf(watcher).at(-1).text, trace.text)
    assert.equal(fakeSession.calls.at(-1).data.plugin.outcome, 'no-provider')
  } finally {
    providers = saved
    disposeSession(sess)
  }
}
{
  const sess = regressionSession('interrupted')
  await watchOf(sess.id)
  const watcher = attachWatcher(sess.id)
  const before = generatedCalls.length
  config.includeInterrupted = true
  try {
    const reasons = ['interrupted', 'aborted']
    for (const [index, reason] of reasons.entries()) {
      const turn = index + 1
      emitTurnOn(sess, turn, '这轮被用户中断', reason)
      await drain()
      assert.equal(generatedCalls.length, before + turn, reason)
      const trace = await fullTraceOf(turn, sess.id)
      assert.equal(trace.outcome, 'ok')
      assert.equal(trace.turnReason, reason)
      assert.ok(trace.text)
      assert.equal(dataFramesOf(watcher).at(-1).text, trace.text)
    }
    config.includeInterrupted = false
    for (const [index, reason] of reasons.entries()) {
      const turn = index + reasons.length + 1
      emitTurnOn(sess, turn, '关闭开关后不生成尾注', reason)
      await drain()
      assert.equal(generatedCalls.length, before + reasons.length, reason)
      assert.deepEqual(dataFramesOf(watcher).at(-1), { state: 'done', turn })
      assert.equal(await fullTraceOf(turn, sess.id), undefined)
    }
  } finally {
    config.includeInterrupted = false
    disposeSession(sess)
  }
}
{
  const sess = regressionSession('display')
  await watchOf(sess.id)
  const watcher = attachWatcher(sess.id)
  const savedMaxChars = config.maxChars
  const savedWriteSessionLog = config.writeSessionLog
  config.writeSessionLog = true
  try {
    streamMode = 'action'
    assert.equal(isSkipSentinel(SKIP_SENTINEL), true)
    assert.equal(isSkipSentinel(SKIP_SENTINEL + '只是引用，活已经干完了'), false)
    emitTurnOn(sess, 1, '括号动作可以正常显示')
    await drain()
    assert.equal((await fullTraceOf(1, sess.id)).outcome, 'ok')
    assert.equal(dataFramesOf(watcher).at(-1).text, SKIP_SENTINEL + '只是引用，活已经干完了')
    for (const name of ['constructor', 'toString']) {
      assert.equal(buildSystemPrompt(name, ''), buildSystemPrompt('bigfish', ''))
    }
    streamMode = 'display'
    const samples = [
      [40, '鲸'.repeat(400), '鲸'.repeat(400)],
      [40, '鲸'.repeat(401), '鲸'.repeat(399) + '…'],
      [150, '鲸'.repeat(599), '鲸'.repeat(599)],
      [150, '鲸'.repeat(600), '鲸'.repeat(600)],
      [150, '鲸'.repeat(601), '鲸'.repeat(599) + '…'],
      [200, '鲸'.repeat(800), '鲸'.repeat(800)],
      [200, '鲸'.repeat(801), '鲸'.repeat(799) + '…'],
      [40, '鲸'.repeat(399) + '🐋', '鲸'.repeat(399) + '🐋'],
      [40, '鲸'.repeat(398) + '🐋鱼尾', '鲸'.repeat(398) + '🐋…'],
      [40, '鲸'.repeat(398) + ' 鱼尾', '鲸'.repeat(398) + '…'],
    ]
    for (const [index, [maxChars, output, expected]] of samples.entries()) {
      const turn = index + 2
      config.maxChars = maxChars
      displayOutput = output
      const writesBefore = fakeSession.calls.length
      emitTurnOn(sess, turn, '检查异常长输出的展示上限')
      await drain()
      const trace = await fullTraceOf(turn, sess.id)
      assert.equal(trace.rawText, output)
      assert.equal(trace.text, expected, `display sample ${index + 1}`)
      assert.equal(dataFramesOf(watcher).at(-1).text, expected)
      assert.equal(fakeSession.calls.length, writesBefore + 1)
      const record = fakeSession.calls.at(-1).data
      assert.equal(record.turn, turn)
      assert.equal(record.message.content[0].text, expected)
    }
  } finally {
    config.maxChars = savedMaxChars
    config.writeSessionLog = savedWriteSessionLog
    streamMode = 'ok'
    disposeSession(sess)
  }
}

// ---- 两种落盘故障的可见性及失败记录的冷读恢复 ----
{
  const sess = regressionSession('failed-writes')
  await watchOf(sess.id)
  fakeSession.state.mode = 'brand'
  try {
    emitTurnOn(sess, 1, '已配置会话日志，但写入失败')
    await drain()
  } finally {
    fakeSession.state.mode = 'ok'
  }
  const trace = await fullTraceOf(1, sess.id)
  assert.equal(trace.writeSessionLog, true)
  assert.equal(trace.recordSeq, null)
  disposeSession(sess)
  const reads = sessionQueryReads
  const cold = makeRes()
  await routes.get('/api/quip/v1/quips').handler({ url: '/api/quip/v1/quips?session=' + sess.id }, cold)
  assert.equal(sessionQueryReads, reads + 1)
  assert.deepEqual(JSON.parse(cold.body).quips.map((quip) => quip.text), [trace.text])

  const dir = join(dataDir, 'generations')
  const backup = dir + '-backup'
  const broken = regressionSession('generation-write-error')
  await watchOf(broken.id)
  renameSync(dir, backup)
  try {
    // 普通文件阻止 mkdir/append，无需依赖当前用户的目录权限。
    writeFileSync(dir, '')
    const before = warnings.length
    emitTurnOn(broken, 1, '生成记录目录无法写入')
    await drain()
    assert.ok(warnings.slice(before).some(([format, name, message]) =>
      format.includes('generation log append failed') && name === 'Error' && message.includes('EEXIST')))
  } finally {
    disposeSession(broken)
    rmSync(dir, { force: true })
    renameSync(backup, dir)
  }
}

// ---- 会话关闭后流迟到结束，不再写尾注或重建会话缓存 ----
{
  const sess = regressionSession('late-completion')
  await watchOf(sess.id)
  const watcher = attachWatcher(sess.id)
  const status = async () => {
    const res = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, res)
    return JSON.parse(res.body)
  }
  const { promise, resolve } = Promise.withResolvers()
  finishGate = promise
  streamMode = 'gatedFinish'
  const previous = (await status()).sessions
  let reachedFinish = false
  finishGate = promise.then(() => { reachedFinish = true })
  try {
    emitTurnOn(sess, 1, '底层流在关闭之后才结束')
    await drain()
    const call = generatedCalls.at(-1)
    assert.deepEqual((await watchOf(sess.id)).generating, [1])
    disposeSession(sess)
    assert.equal(call.signal.aborted, true)
    resolve()
    await drain()
    assert.equal(reachedFinish, true)
    assert.deepEqual(dataFramesOf(watcher), [{ state: 'generating', turn: 1 }, { state: 'done', turn: 1 }])
    assert.equal((await status()).sessions, previous - 1)
    assert.equal((await fullTraceOf(1, sess.id)).outcome, 'aborted')
    assert.equal(fakeSession.calls.some((call) => call.session.id === sess.id), false)
  } finally {
    resolve()
    streamMode = 'ok'
    finishGate = null
  }
}

// ---- 会话内顺序生成：队列串行、避重接力、超时隔离、补折协调、乱序自愈与单调时间戳 ----
{
  // 1. 同会话严格顺序生成与避重接力
  {
    const sess = regressionSession('seq-order-dedupe')
    await watchOf(sess.id)
    const watcher = attachWatcher(sess.id)
    const { promise: gate1, resolve: release1 } = Promise.withResolvers()
    const { promise: turn1Entered, resolve: signalTurn1 } = Promise.withResolvers()
    const callsBefore = generatedCalls.length
    let seqCall = 0
    streamOverride = (options) => {
      if (options.sessionId !== sess.id) return okStream('其他会话')
      seqCall += 1
      if (seqCall === 1) {
        signalTurn1()
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '第一轮的独特尾注甲' }
          await gate1
          yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      return okStream('第二轮的独特尾注乙')
    }
    try {
      emitTurnOn(sess, 1, '顺序第一轮')
      await turn1Entered
      await drain()
      emitTurnOn(sess, 2, '顺序第二轮')
      await drain()
      assert.deepEqual((await watchOf(sess.id)).generating, [1, 2], 'seq-order: both turns report generating while queued')
      assert.equal(generatedCalls.length, callsBefore + 1, 'seq-order: turn 2 waits in queue while turn 1 is in flight')
      const earlyFrames = dataFramesOf(watcher)
      assert.deepEqual(
        earlyFrames.filter((f) => f.state === 'generating').map((f) => f.turn),
        [1, 2],
        'seq-order: SSE emits generating frames on enqueue for both turns',
      )
      release1()
      await wait(60)
      await drain()
      assert.equal(generatedCalls.length, callsBefore + 2, 'seq-order: turn 2 invokes llm.stream after turn 1 finishes')
      const turn2Material = generatedCalls.at(-1).messages[0].content[0].text
      assert.ok(turn2Material.includes('第一轮的独特尾注甲'), 'seq-order: turn 2 receives turn 1 quip in recent-quips appendix')
      const quipTurns = dataFramesOf(watcher).filter((f) => f.text !== undefined).map((f) => f.turn)
      assert.deepEqual(quipTurns, [1, 2], 'seq-order: SSE quip frames arrive strictly in turn order')
      const t1 = await fullTraceOf(1, sess.id)
      const t2 = await fullTraceOf(2, sess.id)
      assert.ok(t1 && t2 && t1.recordSeq < t2.recordSeq, 'seq-order: session log recordSeq increases monotonically by turn')
      assert.ok(t1.ts < t2.ts, 'seq-order: turn 2 trace is recorded after turn 1')
    } finally {
      release1()
      streamOverride = null
      disposeSession(sess)
    }
  }

  // 2. 排队等待时间不扣减超时额度（QUIP_TIMEOUT_MS = 150）
  {
    const sess = regressionSession('queue-timeout-isolation')
    await watchOf(sess.id)
    const { promise: turn1Started, resolve: signalTurn1 } = Promise.withResolvers()
    let callIndex = 0
    streamOverride = (options) => {
      if (options.sessionId !== sess.id) return okStream('其他')
      callIndex += 1
      if (callIndex === 1) {
        signalTurn1()
        return (async function* () {
          await wait(105)
          yield { type: 'text-delta', index: 0, text: '第一轮慢响应' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      return (async function* () {
        await wait(65)
        yield { type: 'text-delta', index: 0, text: '排队后不超时' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    }
    try {
      const wallStart = Date.now()
      emitTurnOn(sess, 1, '超时测试轮1')
      await turn1Started
      emitTurnOn(sess, 2, '超时测试轮2')
      await wait(240)
      await drain()
      const wallMs = Date.now() - wallStart
      const t1 = await fullTraceOf(1, sess.id)
      const t2 = await fullTraceOf(2, sess.id)
      assert.ok(wallMs >= 150, `queue-timeout: combined wall time (${wallMs}ms) exceeds 150ms budget`)
      assert.equal(t1.outcome, 'ok')
      assert.equal(t2.outcome, 'ok', 'queue-timeout: queued wait does not eat into turn 2 timeout budget')
      assert.equal(t2.timedOut, false)
      assert.equal(t2.text, '排队后不超时')
      assert.ok(t2.durationMs < 150, `queue-timeout: turn 2 durationMs (${t2.durationMs}ms) measures execution only`)
    } finally {
      streamOverride = null
      disposeSession(sess)
    }
  }

  // 3. 跨会话并行不互锁
  {
    const sessA = regressionSession('cross-sess-a')
    const sessB = regressionSession('cross-sess-b')
    await watchOf(sessA.id)
    await watchOf(sessB.id)
    const { promise: gateA, resolve: releaseA } = Promise.withResolvers()
    const { promise: aEntered, resolve: signalA } = Promise.withResolvers()
    streamOverride = (options) => {
      if (options.sessionId === sessA.id) {
        signalA()
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '会话A等待闸门' }
          await gateA
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      return okStream('会话B立即完成')
    }
    try {
      emitTurnOn(sessA, 1, '会话A阻塞')
      await aEntered
      emitTurnOn(sessB, 1, '会话B并行')
      await wait(40)
      await drain()
      const tb = await fullTraceOf(1, sessB.id)
      assert.equal(tb?.outcome, 'ok', 'cross-session: session B completes immediately while session A is blocked')
      assert.equal(tb?.text, '会话B立即完成')
      assert.deepEqual((await watchOf(sessA.id)).generating, [1], 'cross-session: session A stays in flight')
      releaseA()
      await wait(40)
      await drain()
      assert.equal((await fullTraceOf(1, sessA.id))?.outcome, 'ok')
    } finally {
      releaseA()
      streamOverride = null
      disposeSession(sessA)
      disposeSession(sessB)
    }
  }

  // 4. 入队快照会话模型选择
  {
    const prevFollow = config.followSessionModel
    config.followSessionModel = true
    const sess = regressionSession('snapshot-model')
    await watchOf(sess.id)
    const { promise: gate1, resolve: release1 } = Promise.withResolvers()
    const { promise: t1Entered, resolve: signalT1 } = Promise.withResolvers()
    streamOverride = (options) => {
      if (options.sessionId === sess.id && options.messages[0].content[0].text.includes('模型快照轮1')) {
        signalT1()
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '模型快照1' }
          await gate1
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      return okStream('模型快照后续')
    }
    try {
      emit({ type: 'model/selection', data: { provider: 'p1', model: 'm1', reasoningEffort: 'low' }, seq: 9401 }, sess)
      emitTurnOn(sess, 1, '模型快照轮1')
      await t1Entered
      emitTurnOn(sess, 2, '在m1下入队')
      // 轮次 2 入队后立即切模型，不得影响已排队的轮次 2
      emit({ type: 'model/selection', data: { provider: 'p2', model: 'm2', reasoningEffort: 'high' }, seq: 9402 }, sess)
      release1()
      await wait(60)
      await drain()
      const t2 = await fullTraceOf(2, sess.id)
      assert.equal(t2.provider, 'p1', 'model-snapshot: queued turn 2 keeps provider snapshotted at enqueue')
      assert.equal(t2.model, 'm1', 'model-snapshot: queued turn 2 keeps model snapshotted at enqueue')
      assert.equal(t2.reasoningEffort, 'low', 'model-snapshot: queued turn 2 keeps effort snapshotted at enqueue')
      emitTurnOn(sess, 3, '在m2下入队')
      await wait(60)
      await drain()
      const t3 = await fullTraceOf(3, sess.id)
      assert.equal(t3.provider, 'p2')
      assert.equal(t3.model, 'm2')
    } finally {
      release1()
      streamOverride = null
      config.followSessionModel = prevFollow
      disposeSession(sess)
    }
  }

  // 5. 部分 Rewind 只取消排队中的高轮次，不打断低轮次
  {
    const sess = regressionSession('partial-rewind')
    await watchOf(sess.id)
    const watcher = attachWatcher(sess.id)
    const { promise: gate1, resolve: release1 } = Promise.withResolvers()
    const { promise: t1Entered, resolve: signalT1 } = Promise.withResolvers()
    let call1Options = null
    streamOverride = (options) => {
      if (options.sessionId === sess.id && call1Options === null) {
        call1Options = options
        signalT1()
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '低轮次不被打断' }
          await gate1
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      return okStream('回退后新轮2')
    }
    try {
      emitTurnOn(sess, 1, '低轮次运行中')
      await t1Entered
      const callsAfterT1 = generatedCalls.length
      emitTurnOn(sess, 2, '旧轮2排队')
      emitTurnOn(sess, 3, '旧轮3排队')
      assert.deepEqual((await watchOf(sess.id)).generating, [1, 2, 3])
      // 触发 turn 2 rewind 并紧接完成新轮 2
      emit({ type: 'turn/start', time: Date.now() - 500, data: { turn: 2 }, seq: 9500 }, sess)
      emit({ type: 'user/message', time: Date.now() - 400, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '新轮2发言' }] }, seq: 9501 }, sess)
      emit({ type: 'assistant/message', time: Date.now() - 200, data: { turn: 2, step: 1, message: { id: 'pr-new-2', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '新轮2回复' }] } }, seq: 9502 }, sess)
      emit({ type: 'turn/end', time: Date.now(), data: { turn: 2, reason: { kind: 'completed' } }, seq: 9503 }, sess)
      assert.equal(call1Options.signal.aborted, false, 'partial-rewind: running turn 1 is not aborted by rewind(2)')
      assert.equal(generatedCalls.length, callsAfterT1, 'partial-rewind: old queued turns 2 & 3 never called llm.stream')
      const genRes = makeRes()
      await routes.get('/api/quip/v1/generations').handler({ url: `/api/quip/v1/generations?session=${encodeURIComponent(sess.id)}&limit=10` }, genRes)
      const cancelled = JSON.parse(genRes.body).generations
      const oldT2 = cancelled.find((r) => r.turn === 2 && r.outcome === 'aborted')
      const oldT3 = cancelled.find((r) => r.turn === 3 && r.outcome === 'aborted')
      assert.equal(oldT2?.failure?.code, 'turn-rewound', 'partial-rewind: old queued turn 2 logs turn-rewound')
      assert.equal(oldT3?.failure?.code, 'turn-rewound', 'partial-rewind: old queued turn 3 logs turn-rewound')
      const framesBeforeRelease = dataFramesOf(watcher)
      assert.equal(framesBeforeRelease.some((f) => f.state === 'done' && (f.turn === 2 || f.turn === 3)), false,
        'partial-rewind: rewind emits rewind frame without redundant done for queued turns')
      assert.ok(framesBeforeRelease.some((f) => f.state === 'rewind' && f.turn === 2))
      release1()
      await wait(60)
      await drain()
      const t1 = await fullTraceOf(1, sess.id)
      const newT2 = await fullTraceOf(2, sess.id)
      assert.equal(t1.outcome, 'ok')
      assert.equal(newT2.outcome, 'ok', 'partial-rewind: new turn 2 executes after turn 1 completes')
      assert.ok(t1.ts < newT2.ts)
    } finally {
      release1()
      streamOverride = null
      disposeSession(sess)
    }
  }

  // 6. 热重载异步补折与实时轮次的顺序协调（含排序插队、空轮与前情不误删）
  {
    // 分支一 + 队列按 turn 升序插队
    const sess = regressionSession('rebuild-coord-ok')
    await watchOf(sess.id)
    const { promise: rebuildGate1, resolve: releaseRebuild1 } = Promise.withResolvers()
    const { promise: rebuildGate11, resolve: releaseRebuild11 } = Promise.withResolvers()
    const { promise: gate10, resolve: release10 } = Promise.withResolvers()
    const { promise: t10Entered, resolve: signalT10 } = Promise.withResolvers()
    const base = Date.now() - 10_000
    let readCount = 0
    pendingSessionReads.set(sess.id, async () => {
      readCount += 1
      if (readCount === 1) {
        await rebuildGate1
        return {
          events: [
            { type: 'turn/start', seq: 1, time: base, data: { turn: 1 } },
            { type: 'user/message', seq: 2, time: base + 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '补折轮1发言' }] } },
            { type: 'assistant/message', seq: 3, time: base + 200, data: { turn: 1, step: 1, message: { id: 'rb1', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '补折轮1回复' }] } } },
          ],
        }
      }
      await rebuildGate11
      return {
        events: [
          { type: 'turn/start', seq: 110, time: base + 5000, data: { turn: 11 } },
          { type: 'user/message', seq: 111, time: base + 5100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '补折轮11插队' }] } },
          { type: 'assistant/message', seq: 112, time: base + 5200, data: { turn: 11, step: 1, message: { id: 'rb11', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '补折轮11回复' }] } } },
        ],
      }
    })
    try {
      const callsBefore = generatedCalls.length
      emit({ type: 'turn/end', time: base + 500, data: { turn: 1, reason: { kind: 'completed' } }, seq: 4 }, sess)
      emitTurnOn(sess, 2, '实时轮2等补折轮1')
      await drain()
      assert.equal(generatedCalls.length, callsBefore, 'rebuild-coord: live turn 2 waits for lower-turn pending rebuild 1')
      releaseRebuild1()
      await wait(60)
      await drain()
      const t1 = await fullTraceOf(1, sess.id)
      const t2 = await fullTraceOf(2, sess.id)
      assert.ok(t1 && t2 && t1.ts < t2.ts, 'rebuild-coord: rebuilt turn 1 executes before live turn 2')

      // 插队验证：turn 10 持闸门期间，turn 12 先入队、晚归补折 turn 11 插入到 turn 12 之前
      streamOverride = (options) => {
        if (options.sessionId === sess.id && options.messages[0].content[0].text.includes('闸门轮10')) {
          signalT10()
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: '闸门10' }
            await gate10
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        }
        return okStream('插队后顺序完成')
      }
      emitTurnOn(sess, 10, '闸门轮10')
      await t10Entered
      emit({ type: 'turn/end', time: base + 5500, data: { turn: 11, reason: { kind: 'completed' } }, seq: 113 }, sess)
      emitTurnOn(sess, 12, '先入队的高轮次12')
      await drain()
      // 在 turn 10 仍在运行期间放行 turn 11 的补折，使其插入 queue.pending 中 turn 12 之前
      releaseRebuild11()
      await drain()
      release10()
      await wait(80)
      await drain()
      const t11 = await fullTraceOf(11, sess.id)
      const t12 = await fullTraceOf(12, sess.id)
      assert.ok(t11 && t12 && t11.ts < t12.ts, 'rebuild-coord: late-arriving turn 11 inserts ahead of queued turn 12')
    } finally {
      releaseRebuild1()
      releaseRebuild11()
      release10()
      streamOverride = null
      pendingSessionReads.delete(sess.id)
      disposeSession(sess)
    }

    // 分支二：补折为空轮发 done 不发 generating，随后 turn 2 立即执行
    const sessEmpty = regressionSession('rebuild-coord-empty')
    await watchOf(sessEmpty.id)
    const watcherEmpty = attachWatcher(sessEmpty.id)
    const { promise: emptyGate, resolve: releaseEmpty } = Promise.withResolvers()
    const baseEmpty = Date.now() - 5000
    pendingSessionReads.set(sessEmpty.id, async () => {
      await emptyGate
      return { events: [{ type: 'turn/start', seq: 1, time: baseEmpty, data: { turn: 1 } }] }
    })
    try {
      const callsBefore = generatedCalls.length
      emit({ type: 'turn/end', time: baseEmpty + 200, data: { turn: 1, reason: { kind: 'completed' } }, seq: 2 }, sessEmpty)
      emitTurnOn(sessEmpty, 2, '空补折之后的轮2')
      await drain()
      assert.equal(generatedCalls.length, callsBefore, 'rebuild-empty: turn 2 waits while turn 1 rebuild is pending')
      const preFrames = dataFramesOf(watcherEmpty)
      assert.equal(preFrames.some((f) => f.state === 'generating' && f.turn === 1), false,
        'rebuild-empty: rebuild does not pre-announce generating for empty turn')
      releaseEmpty()
      await wait(60)
      await drain()
      const postFrames = dataFramesOf(watcherEmpty)
      assert.ok(postFrames.some((f) => f.state === 'done' && f.turn === 1), 'rebuild-empty: empty rebuild emits done')
      assert.equal(postFrames.some((f) => f.state === 'generating' && f.turn === 1), false)
      assert.equal((await fullTraceOf(2, sessEmpty.id))?.outcome, 'ok', 'rebuild-empty: turn 2 runs after empty rebuild settles')
    } finally {
      releaseEmpty()
      pendingSessionReads.delete(sessEmpty.id)
      disposeSession(sessEmpty)
    }

    // 分支三：补折晚归不误删已记录的更高轮次前情摘要
    const prevRecent = config.includeRecentContext
    const sessCtx = regressionSession('rebuild-summary-keep')
    await watchOf(sessCtx.id)
    const { promise: ctxGate, resolve: releaseCtx } = Promise.withResolvers()
    const baseCtx = Date.now() - 8000
    pendingSessionReads.set(sessCtx.id, async () => {
      await ctxGate
      return {
        events: [
          { type: 'turn/start', seq: 1, time: baseCtx, data: { turn: 1 } },
          { type: 'user/message', seq: 2, time: baseCtx + 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '补折一号摘要内容' }] } },
          { type: 'assistant/message', seq: 3, time: baseCtx + 200, data: { turn: 1, step: 1, message: { id: 'rc1', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '一号回复' }] } } },
        ],
      }
    })
    try {
      emit({ type: 'turn/end', time: baseCtx + 300, data: { turn: 1, reason: { kind: 'completed' } }, seq: 4 }, sessCtx)
      // turn 2 走实时 folding 先完成 finishTurn（记录 turn 2 摘要），随后放行 turn 1 补折
      emitTurnOn(sessCtx, 2, '实时二号摘要内容')
      await drain()
      releaseCtx()
      await wait(60)
      await drain()
      config.includeRecentContext = true
      emitTurnOn(sessCtx, 3, '第三轮检查前情')
      await wait(60)
      await drain()
      const call3 = generatedCalls.filter((c) => c.sessionId === sessCtx.id).at(-1)
      const mat3 = call3.messages[0].content[0].text
      assert.ok(mat3.includes('补折一号摘要内容'), 'rebuild-summary: turn 3 context keeps rebuilt turn 1 summary')
      assert.ok(mat3.includes('实时二号摘要内容'), 'rebuild-summary: late turn 1 rebuild did not prune earlier-recorded turn 2 summary')
    } finally {
      releaseCtx()
      pendingSessionReads.delete(sessCtx.id)
      if (prevRecent === undefined) delete config.includeRecentContext
      else config.includeRecentContext = prevRecent
      disposeSession(sessCtx)
    }
  }

  // 6a. 热重载补折期间回退，旧分支补折不反杀新分支
  {
    const sess = regressionSession('rebuild-rewind-race')
    await watchOf(sess.id)
    const watcher = attachWatcher(sess.id)
    const { promise: gate5, resolve: release5 } = Promise.withResolvers()
    const sameMs = Date.now()
    pendingSessionReads.set(sess.id, async () => {
      await gate5
      return {
        events: [
          { type: 'turn/start', seq: 50, time: sameMs - 1000, data: { turn: 5 } },
          { type: 'user/message', seq: 51, time: sameMs - 900, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '旧分支五轮' }] } },
          { type: 'assistant/message', seq: 52, time: sameMs - 500, data: { turn: 5, step: 1, message: { id: 'old5', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '旧分支回复' }] } } },
        ],
      }
    })
    try {
      const callsBefore = generatedCalls.length
      // 不带 seq、同毫秒触发：使 followsRewinds(sameMs >= sameMs) 放行，专靠 !item.cancelled 与 pendingRebuilds 判定拦截
      emit({ type: 'turn/end', time: sameMs, data: { turn: 5, reason: { kind: 'completed' } } }, sess)
      emit({ type: 'turn/start', time: sameMs, data: { turn: 5 } }, sess)
      assert.ok(dataFramesOf(watcher).some((f) => f.state === 'rewind' && f.turn === 5),
        'rebuild-rewind: turn/start detects pending rebuild and broadcasts rewind')
      release5()
      await wait(40)
      await drain()
      assert.equal(generatedCalls.length, callsBefore,
        'rebuild-rewind: cancelled old rebuild does not enqueue or invoke llm.stream')
      // 完成新分支第 5 轮
      emit({ type: 'user/message', time: sameMs + 10, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '新分支五轮发言' }] } }, sess)
      emit({ type: 'assistant/message', time: sameMs + 20, data: { turn: 5, step: 1, message: { id: 'new5', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '新分支五轮回复' }] } } }, sess)
      emit({ type: 'turn/end', time: sameMs + 30, data: { turn: 5, reason: { kind: 'completed' } } }, sess)
      await wait(60)
      await drain()
      assert.equal(generatedCalls.length, callsBefore + 1)
      assert.ok(generatedCalls.at(-1).messages[0].content[0].text.includes('新分支五轮发言'),
        'rebuild-rewind: new branch turn 5 completes cleanly')
    } finally {
      release5()
      pendingSessionReads.delete(sess.id)
      disposeSession(sess)
    }
  }

  // 7. 排队期间关闭总开关（enabled = false）
  {
    const sess = regressionSession('disable-while-queued')
    await watchOf(sess.id)
    const watcher = attachWatcher(sess.id)
    const { promise: gate1, resolve: release1 } = Promise.withResolvers()
    const { promise: t1Entered, resolve: signalT1 } = Promise.withResolvers()
    streamOverride = (options) => {
      if (options.sessionId === sess.id) {
        signalT1()
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '关闭前轮1' }
          await gate1
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      return okStream('不应触发')
    }
    try {
      emitTurnOn(sess, 1, '开着总开关入队1')
      await t1Entered
      const callsAfterT1 = generatedCalls.length
      emitTurnOn(sess, 2, '排队轮2')
      assert.deepEqual((await watchOf(sess.id)).generating, [1, 2])
      config.enabled = false
      release1()
      await wait(60)
      await drain()
      assert.equal(generatedCalls.length, callsAfterT1, 'disable-queued: turn 2 skips llm.stream when disabled while queued')
      assert.equal(await fullTraceOf(2, sess.id), undefined, 'disable-queued: turn 2 does not write a generation trace')
      assert.ok(dataFramesOf(watcher).some((f) => f.state === 'done' && f.turn === 2), 'disable-queued: turn 2 broadcasts done')
      assert.deepEqual((await watchOf(sess.id)).generating, [], 'disable-queued: generating list drains cleanly')
    } finally {
      config.enabled = true
      release1()
      streamOverride = null
      disposeSession(sess)
    }
  }

  // 8. mergeQuips 与 pushQuip 历史乱序自愈
  {
    const prevCap = config.historyPerSession
    const outOfOrderEvents = [
      { type: 'plugin:dsh-quip/quip', seq: 1, time: 1000, ignorable: true, data: currentRecord(7, 1, 'model', '乱序句7') },
      { type: 'plugin:dsh-quip/quip', seq: 2, time: 2000, ignorable: true, data: currentRecord(8, 1, 'model', '乱序句8') },
      { type: 'plugin:dsh-quip/quip', seq: 3, time: 3000, ignorable: true, data: currentRecord(9, 1, 'model', '乱序句9') },
      { type: 'plugin:dsh-quip/quip', seq: 4, time: 3500, ignorable: true, data: currentRecord(10, 1, 'model', '乱序句10') },
      { type: 'plugin:dsh-quip/quip', seq: 5, time: 5000, ignorable: true, data: currentRecord(11, 1, 'model', '乱序句11（晚完成）') },
      { type: 'plugin:dsh-quip/quip', seq: 6, time: 4000, ignorable: true, data: currentRecord(12, 1, 'model', '乱序句12（先完成）') },
    ]
    pendingSessionReads.set('session-regression-ooo-all', async () => ({ events: outOfOrderEvents }))
    pendingSessionReads.set('session-regression-ooo-cap4', async () => ({ events: outOfOrderEvents }))
    const sessLive = regressionSession('pushquip-ooo')
    await watchOf(sessLive.id)
    const baseLive = Date.now() - 4000
    pendingSessionReads.set(sessLive.id, async () => ({
      events: [
        { type: 'turn/start', seq: 10, time: baseLive, data: { turn: 10 } },
        { type: 'user/message', seq: 11, time: baseLive + 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '后推入的轮10' }] } },
        { type: 'assistant/message', seq: 12, time: baseLive + 200, data: { turn: 10, step: 1, message: { id: 'pq10', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '轮10回复' }] } } },
      ],
    }))
    try {
      config.historyPerSession = 32
      assert.deepEqual(
        (await readQuips('session-regression-ooo-all')).quips.map((q) => q.turn),
        [7, 8, 9, 10, 11, 12],
        'mergeQuips: restores ascending turn order despite inverted timestamps',
      )
      // historyPerSession 有效下限为 4：截断时保留最新 4 轮 [9, 10, 11, 12]
      config.historyPerSession = 4
      assert.deepEqual(
        (await readQuips('session-regression-ooo-cap4')).quips.map((q) => q.turn),
        [9, 10, 11, 12],
        'mergeQuips: truncation keeps newest 4 turns in ascending turn order',
      )

      // pushQuip 有序插入与截断：先推送 11..14，再通过无前置 turn/start 的补折推入更旧的 turn 10
      config.historyPerSession = 4
      for (const turn of [11, 12, 13, 14]) emitTurnOn(sessLive, turn, `先推入轮${turn}`)
      await wait(80)
      await drain()
      emit({ type: 'turn/end', time: baseLive + 300, data: { turn: 10, reason: { kind: 'completed' } }, seq: 13 }, sessLive)
      await wait(60)
      await drain()
      assert.deepEqual(
        (await readQuips(sessLive.id)).quips.map((q) => q.turn),
        [11, 12, 13, 14],
        'pushQuip: inserts turn 10 in order and drops oldest turn 10 when exceeding limit 4',
      )
    } finally {
      config.historyPerSession = prevCap
      pendingSessionReads.delete('session-regression-ooo-all')
      pendingSessionReads.delete('session-regression-ooo-cap4')
      pendingSessionReads.delete(sessLive.id)
      disposeSession(sessLive)
    }
  }

  // 9. dispose 后同 sessionId 立即重开隔离（含 releaseInFlight、队列与 pendingRebuilds 双引用核对）
  {
    const sameId = 'session-regression-reopen-inflight'
    const s1 = { id: sameId, header: { origin: null, delegationDepth: 0 } }
    const s2 = { id: sameId, header: { origin: null, delegationDepth: 0 } }
    const { promise: gate1, resolve: release1 } = Promise.withResolvers()
    const { promise: gate2, resolve: release2 } = Promise.withResolvers()
    const { promise: s1In, resolve: signalS1 } = Promise.withResolvers()
    const { promise: s2In, resolve: signalS2 } = Promise.withResolvers()
    let reopenCall = 0
    streamOverride = (options) => {
      if (options.sessionId !== sameId) return okStream('其他')
      reopenCall += 1
      if (reopenCall === 1) {
        signalS1()
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '旧会话流' }
          await gate1
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      if (reopenCall === 2) {
        signalS2()
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '新会话流' }
          await gate2
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      return okStream('新会话轮2')
    }
    try {
      emitTurnOn(s1, 1, '旧实例轮1')
      await s1In
      disposeSession(s1)
      emitTurnOn(s2, 1, '同ID新实例轮1')
      await s2In
      // 放行旧实例流并等其 finally 执行 releaseInFlight 与 drainSessionQueue finally
      release1()
      await wait(30)
      await drain()
      assert.deepEqual((await watchOf(sameId)).generating, [1],
        'reopen-isolation: old releaseInFlight does not clear new session abortsInFlight entry')
      // 再入队新实例轮 2：旧队列退场不得删除新实例在 sessionQueues 中的队列，轮 2 必须仍排队
      const callsBeforeS2Turn2 = generatedCalls.length
      emitTurnOn(s2, 2, '同ID新实例轮2')
      await drain()
      assert.equal(generatedCalls.length, callsBeforeS2Turn2,
        'reopen-isolation: old queue exit does not delete new session queue entry')
      assert.deepEqual((await watchOf(sameId)).generating, [1, 2])
      release2()
      await wait(60)
      await drain()
      assert.equal((await fullTraceOf(1, sameId))?.outcome, 'ok')
      assert.equal((await fullTraceOf(1, sameId))?.text, '新会话流')
      assert.equal((await fullTraceOf(2, sameId))?.outcome, 'ok')
    } finally {
      release1()
      release2()
      streamOverride = null
      disposeSession(s2)
    }

    // 跨代 pendingRebuilds 清理双引用核对
    const sameRebuildId = 'session-regression-reopen-rebuild'
    const r1 = { id: sameRebuildId, header: { origin: null, delegationDepth: 0 } }
    const r2 = { id: sameRebuildId, header: { origin: null, delegationDepth: 0 } }
    const { promise: rGate1, resolve: releaseR1 } = Promise.withResolvers()
    const { promise: rGate2, resolve: releaseR2 } = Promise.withResolvers()
    const baseR = Date.now() - 4000
    let rRead = 0
    pendingSessionReads.set(sameRebuildId, async () => {
      rRead += 1
      if (rRead === 1) {
        await rGate1
        return {
          events: [
            { type: 'turn/start', seq: 1, time: baseR, data: { turn: 1 } },
            { type: 'user/message', seq: 2, time: baseR + 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '旧补折' }] } },
            { type: 'assistant/message', seq: 3, time: baseR + 200, data: { turn: 1, step: 1, message: { id: 'rr1', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '旧回复' }] } } },
          ],
        }
      }
      await rGate2
      return {
        events: [
          { type: 'turn/start', seq: 1, time: baseR, data: { turn: 1 } },
          { type: 'user/message', seq: 2, time: baseR + 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '新补折轮1' }] } },
          { type: 'assistant/message', seq: 3, time: baseR + 200, data: { turn: 1, step: 1, message: { id: 'rr2', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '新回复1' }] } } },
        ],
      }
    })
    try {
      const callsBefore = generatedCalls.length
      emit({ type: 'turn/end', time: baseR + 300, data: { turn: 1, reason: { kind: 'completed' } }, seq: 4 }, r1)
      disposeSession(r1)
      emit({ type: 'turn/end', time: baseR + 300, data: { turn: 1, reason: { kind: 'completed' } }, seq: 4 }, r2)
      // 先放行旧实例 r1 的补折并等其 finally 执行完，再发 r2 的轮 2，确保检测 pendingRebuilds 表项仍在
      releaseR1()
      await drain()
      await wait(20)
      emitTurnOn(r2, 2, '新实例轮2等待新补折轮1')
      await drain()
      assert.equal(generatedCalls.length, callsBefore,
        'reopen-rebuild: old rebuild cleanup does not delete new session pendingRebuilds entry')
      releaseR2()
      await wait(60)
      await drain()
      const rt1 = await fullTraceOf(1, sameRebuildId)
      const rt2 = await fullTraceOf(2, sameRebuildId)
      assert.ok(rt1 && rt2 && rt1.ts < rt2.ts, 'reopen-rebuild: new turn 1 executes ahead of new turn 2')
    } finally {
      releaseR1()
      releaseR2()
      pendingSessionReads.delete(sameRebuildId)
      disposeSession(r2)
    }
  }

  // 10. 批量取消的记录 ts 唯一、展示方向正确、以及耗时非负守卫
  {
    const sessA = regressionSession('batch-cancel-ts')
    const sessB = regressionSession('non-neg-timing')
    await watchOf(sessA.id)
    await watchOf(sessB.id)
    const { promise: gate11, resolve: release11 } = Promise.withResolvers()
    const { promise: t11In, resolve: signalT11 } = Promise.withResolvers()
    streamOverride = (options) => {
      if (options.sessionId === sessA.id) {
        signalT11()
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: '阻塞轮11' }
          await gate11
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      return okStream('同毫秒紧接出队成功')
    }
    try {
      emitTurnOn(sessA, 11, '阻塞轮11')
      await t11In
      // 排队 8 个轮次，确保单调分配器 lastTraceTs 超前真实时钟数毫秒
      for (let turn = 12; turn <= 19; turn += 1) {
        emitTurnOn(sessA, turn, `排队轮${turn}`)
      }
      disposeSession(sessA)
      // 同毫秒内紧接着为会话 B 出队生成（锁定 startedAt 取 Date.now() 而非 nextTraceTs()）
      emitTurnOn(sessB, 1, '同毫秒紧接生成')
      release11()
      await wait(60)
      await drain()

      const listRes = makeRes()
      await routes.get('/api/quip/v1/generations').handler({ url: `/api/quip/v1/generations?session=${encodeURIComponent(sessA.id)}&limit=20` }, listRes)
      const cancelledList = JSON.parse(listRes.body).generations.filter((r) => r.turn >= 12 && r.turn <= 19)
      assert.equal(cancelledList.length, 8, 'batch-cancel: all 8 queued turns are recorded')
      assert.deepEqual(
        cancelledList.map((r) => r.turn),
        [19, 18, 17, 16, 15, 14, 13, 12],
        'batch-cancel: GET /generations displays cancelled turns newest-first (descending)',
      )
      const ascCancelled = [...cancelledList].reverse()
      for (let i = 1; i < ascCancelled.length; i += 1) {
        assert.ok(ascCancelled[i - 1].ts < ascCancelled[i].ts,
          `batch-cancel: ts is strictly increasing (${ascCancelled[i - 1].ts} < ${ascCancelled[i].ts})`)
      }
      // 逐条按 session + ts 精准命中对应 turn（不串行）
      for (const item of ascCancelled) {
        const single = makeRes()
        await routes.get('/api/quip/v1/generations').handler({ url: `/api/quip/v1/generations?session=${encodeURIComponent(sessA.id)}&ts=${item.ts}` }, single)
        const hits = JSON.parse(single.body).generations
        assert.equal(hits.length, 1)
        assert.equal(hits[0].turn, item.turn, `batch-cancel: GET /generations?ts=${item.ts} matches exact turn ${item.turn}`)
      }
      // 核对 JSONL 物理追加顺序为 turn 升序 [12..19]
      const genFiles = readdirSync(join(dataDir, 'generations')).filter((n) => n.endsWith('.jsonl')).sort()
      const diskLines = genFiles.flatMap((name) =>
        readFileSync(join(dataDir, 'generations', name), 'utf8')
          .split('\n')
          .filter((l) => l.trim() !== '')
          .map((l) => JSON.parse(l)),
      ).filter((r) => r.session === sessA.id && r.turn >= 12 && r.turn <= 19)
      assert.deepEqual(
        diskLines.map((r) => r.turn),
        [12, 13, 14, 15, 16, 17, 18, 19],
        'batch-cancel: JSONL physical append order is ascending by turn',
      )

      const tb = await fullTraceOf(1, sessB.id)
      assert.equal(tb.outcome, 'ok')
      assert.ok(tb.timing.routeMs >= 0, `batch-cancel: routeMs (${tb.timing.routeMs}) must be non-negative`)
      assert.ok(tb.timing.streamMs >= 0, `batch-cancel: streamMs (${tb.timing.streamMs}) must be non-negative`)
      assert.ok(tb.durationMs >= 0, `batch-cancel: durationMs (${tb.durationMs}) must be non-negative`)
    } finally {
      release11()
      streamOverride = null
      disposeSession(sessB)
    }
  }
}

// ---- 模型元数据失败后重试，成功后复用 ----
{
  const listModels = ctx.llm.listModels
  const resolveModelInfo = ctx.llm.resolveModelInfo
  let attempts = 0
  ctx.llm.listModels = async () => [{ id: 'metadata-retry' }]
  ctx.llm.resolveModelInfo = async () => {
    attempts += 1
    if (attempts === 1) throw new Error('temporary model catalog failure')
    return { reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } }
  }
  const model = async () => {
    const res = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, res)
    return JSON.parse(res.body).providers[0].models[0]
  }
  try {
    assert.deepEqual((await model()).efforts, [])
    assert.equal(attempts, 1)
    const recovered = await model()
    assert.deepEqual(recovered.efforts, [{ id: 'high', name: 'High' }])
    assert.equal(recovered.defaultEffort, 'high')
    assert.deepEqual(await model(), recovered)
    assert.equal(attempts, 2)
  } finally {
    ctx.llm.listModels = listModels
    ctx.llm.resolveModelInfo = resolveModelInfo
  }
}

// ---- 跟随 DSH 辅助模型（modelSource: auxiliary）：配置联动、路由与思考等级、实时生效、旧宿主降级、/status ----
{
  // 1. 配置兼容：枚举、双向同步与矛盾时以 modelSource 为准
  assert.deepEqual(MODEL_SOURCES, ['session', 'auxiliary', 'fixed'])
  const base = { followSessionModel: false }
  assert.deepEqual(validateConfigPatch({ modelSource: 'auxiliary' }, base), { modelSource: 'auxiliary', followSessionModel: false })
  assert.deepEqual(validateConfigPatch({ modelSource: 'session' }, base), { modelSource: 'session', followSessionModel: true })
  assert.deepEqual(validateConfigPatch({ modelSource: 'fixed' }, base), { modelSource: 'fixed', followSessionModel: false })
  assert.deepEqual(validateConfigPatch({ followSessionModel: true }, base), { followSessionModel: true, modelSource: 'session' }, 'the legacy field alone derives modelSource')
  assert.deepEqual(validateConfigPatch({ followSessionModel: false }, base), { followSessionModel: false, modelSource: 'fixed' })
  assert.deepEqual(validateConfigPatch({ modelSource: 'auxiliary', followSessionModel: true }, base), { modelSource: 'auxiliary', followSessionModel: false }, 'a conflicting pair follows modelSource')
  assert.deepEqual(validateConfigPatch({ modelSource: 'session', followSessionModel: false }, base), { modelSource: 'session', followSessionModel: true })
  assert.throws(() => validateConfigPatch({ modelSource: 'bogus' }, base), /^Error: modelSource must be one of: session, auxiliary, fixed$/)
  const editsBeforeAux = configEdits.length
  const savedAux = await postConfig({ modelSource: 'auxiliary' })
  assert.equal(savedAux.status, 200, savedAux.body)
  assert.equal(configEdits.at(-1).modelSource, 'auxiliary', 'POST /config writes modelSource')
  assert.equal(configEdits.at(-1).followSessionModel, false, 'POST /config keeps the legacy field in sync with modelSource')
  assert.equal((await postConfig({ followSessionModel: false })).status, 200)
  assert.equal(configEdits.at(-1).modelSource, 'fixed', 'POST /config with only the legacy field writes the derived modelSource too')
  assert.equal(configEdits.at(-1).followSessionModel, false)
  assert.equal(configEdits.length, editsBeforeAux + 2)

  // 2–5. 路由与思考等级：宿主有 auxiliaryModel 服务
  const originalGet = ctx.get
  const originalResolveModelInfo = ctx.llm.resolveModelInfo
  const originalListModels = ctx.llm.listModels
  const hadIsModelInCatalog = 'isModelInCatalog' in ctx.llm
  const originalIsModelInCatalog = ctx.llm.isModelInCatalog
  const originalProviders = providers
  /** isModelInCatalog 桩（仅在宿主没有 previewAutomatic 的降级路径使用）：listed 里的 provider/model 视为在目录中；throwing 里的查询抛错。 */
  let listed = new Set()
  let throwing = new Set()
  const catalogCalls = []
  /** listModels 桩：记录每次调用；listModelsThrowing 里的 provider 抛错（模拟目录拉取失败）。 */
  const listModelsCalls = []
  let listModelsThrowing = new Set()
  ctx.llm.listModels = async (id) => {
    listModelsCalls.push(id)
    if (listModelsThrowing.has(id)) throw new Error(`catalog down for ${id}`)
    return originalListModels(id)
  }
  /**
   * previewAutomatic 桩：记录每次收到的 catalog（验证 /status 与生成路径都复用了各自拉取的目录）。
   * 默认直接返回 previewReturns；previewFromCatalog 为 true 时按 DSH 语义对收到的 catalog 本地判定
   * （候选固定为内置默认顺序 deepseek-account → deepseek-official；某候选 provider 拉取失败 → null）；previewThrows 为 true 时抛错。
   */
  let previewReturns = 'primary'
  let previewFromCatalog = false
  let previewThrows = false
  const previewCalls = []
  const auxService = {
    previewAutomatic(catalog) {
      previewCalls.push(catalog)
      if (previewThrows) throw new Error('preview down')
      if (!previewFromCatalog) return previewReturns
      for (const { provider, model } of [{ provider: 'deepseek-account', model: 'deepseek-flash' }, { provider: 'deepseek-official', model: 'deepseek-flash' }]) {
        const listing = catalog.get(provider)
        if (listing === undefined) continue
        if (listing === null) return null
        if (listing.some((item) => item.id === model)) return { provider, model }
      }
      return 'primary'
    },
  }
  ctx.get = (name) => (name === 'auxiliaryModel' ? auxService : originalGet(name))
  ctx.llm.isModelInCatalog = async (provider, model) => {
    catalogCalls.push(`${provider}/${model}`)
    if (throwing.has(`${provider}/${model}`)) throw new Error(`catalog down for ${provider}`)
    return listed.has(`${provider}/${model}`)
  }
  ctx.llm.resolveModelInfo = async (provider, model) => ({
    provider, id: model, name: model,
    // 只有名字以 -efforts 结尾的模型声明思考等级（全新的模型 id，不与前面测试的元数据缓存撞键）
    ...(model.endsWith('-efforts') ? { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } } : {}),
  })
  const sess = { id: 'session-aux-main', header: { origin: null, delegationDepth: 0 } }
  const lastCall = () => generatedCalls.at(-1)
  /** warnings 记的是 logger.warn 的原始参数（格式串与参数分离）：每个 needle 都要在某个参数里出现。 */
  const warnedSince = (from, ...needles) => warnings.slice(from)
    .some((args) => needles.every((needle) => args.some((arg) => String(arg).includes(needle))))
  try {
    // 2. 固定模型路由 + trace.routeSource === 'auxiliary'；DSH 显式等级且目标模型支持时传入
    config.modelSource = 'auxiliary'
    auxiliarySettingsValue = { model: { provider: 'aux-p', model: 'aux-fixed-efforts' }, reasoningEffort: 'high' }
    await runTurnOn(sess, 1, '辅助固定模型轮')
    assert.equal(lastCall().provider, 'aux-p', 'a fixed DSH auxiliary model is used as the route')
    assert.equal(lastCall().model, 'aux-fixed-efforts')
    assert.equal(lastCall().reasoningEffort, 'high', 'an explicit DSH effort supported by the target model is passed')
    assert.equal(catalogCalls.length, 0, 'a fixed auxiliary model needs no catalog lookup')
    let trace = await fullTraceOf(1, sess.id)
    assert.equal(trace.routeSource, 'auxiliary')
    assert.equal(trace.provider, 'aux-p')
    assert.equal(trace.configuredReasoningEffort, 'high')
    assert.equal(trace.reasoningEffort, 'high')

    // DSH 显式等级但目标模型不支持：warn 并走默认（不传 reasoningEffort）
    auxiliarySettingsValue = { model: { provider: 'aux-p', model: 'aux-fixed-efforts' }, reasoningEffort: 'max' }
    const warnsBefore = warnings.length
    await runTurnOn(sess, 2, '辅助等级不支持轮')
    assert.equal(lastCall().model, 'aux-fixed-efforts')
    assert.equal('reasoningEffort' in lastCall(), false, 'an unsupported DSH effort is dropped instead of rejected by the adapter')
    assert.ok(warnings.length > warnsBefore, 'the unsupported effort is reported at warn level')
    assert.ok(warnedSince(warnsBefore, 'auxiliary reasoning effort', 'max', 'aux-p', 'aux-fixed-efforts'), 'the warning names the rejected effort and the route')
    trace = await fullTraceOf(2, sess.id)
    assert.equal(trace.configuredReasoningEffort, 'max', 'the trace still records the DSH-configured effort')
    assert.equal(trace.reasoningEffort, null)

    // 模型元数据查不到：保守不传（不强行塞一个可能被 adapter 拒绝的值）
    ctx.llm.resolveModelInfo = async () => { throw new Error('meta down') }
    auxiliarySettingsValue = { model: { provider: 'aux-p', model: 'aux-nometa' }, reasoningEffort: 'low' }
    const warnsBeforeMeta = warnings.length
    await runTurnOn(sess, 3, '辅助元数据缺失轮')
    assert.equal(lastCall().model, 'aux-nometa')
    assert.equal('reasoningEffort' in lastCall(), false, 'without model metadata the explicit effort is not forced')
    assert.ok(warnings.length > warnsBeforeMeta)
    ctx.llm.resolveModelInfo = async (provider, model) => ({
      provider, id: model, name: model,
      ...(model.endsWith('-efforts') ? { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } } : {}),
    })

    // DSH 里为「默认」（空串）：不传，走模型/适配器默认；trace 记 null
    auxiliarySettingsValue = { model: { provider: 'aux-p', model: 'aux-fixed-efforts' }, reasoningEffort: '' }
    await runTurnOn(sess, 4, '辅助等级默认轮')
    assert.equal('reasoningEffort' in lastCall(), false, 'the DSH default effort is not passed')
    trace = await fullTraceOf(4, sess.id)
    assert.equal(trace.configuredReasoningEffort, null)
    assert.equal(trace.reasoningEffort, null)
    // 未配置 reasoningEffort 键同样视为默认
    auxiliarySettingsValue = { model: { provider: 'aux-p', model: 'aux-fixed-efforts' } }
    await runTurnOn(sess, 5, '辅助等级未配置轮')
    assert.equal('reasoningEffort' in lastCall(), false)

    // 3a. automatic：宿主 previewAutomatic 判定命中（自定义候选，含 deepseek-account 之外的 provider/model）→ 直接采用。
    //     插件只按 providerIds 拉一次目录交给宿主，不再逐候选查 isModelInCatalog（settings 里读不到 candidates，部署顺序只有宿主知道）
    previewReturns = { provider: 'custom-p', model: 'custom-m' }
    listModelsCalls.length = 0
    catalogCalls.length = 0
    previewCalls.length = 0
    auxiliarySettingsValue = { model: 'automatic' }
    await runTurnOn(sess, 6, '辅助自动命中轮')
    assert.deepEqual(listModelsCalls, ['deepseek'], 'automatic fetches each registered provider catalog once for the host verdict')
    assert.deepEqual(previewCalls.at(-1).get('deepseek'), [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }], 'previewAutomatic receives the freshly fetched catalog')
    assert.equal(catalogCalls.length, 0, 'the per-candidate isModelInCatalog path is not used when the host provides previewAutomatic')
    assert.equal(lastCall().provider, 'custom-p', 'a route verdict from the host is used as-is')
    assert.equal(lastCall().model, 'custom-m')
    assert.equal((await fullTraceOf(6, sess.id)).routeSource, 'auxiliary')

    // 3b. 判定指向第二个候选形态：同样直接采用
    previewReturns = { provider: 'aux-p', model: 'aux-pro' }
    await runTurnOn(sess, 7, '辅助自动第二候选轮')
    assert.equal(lastCall().provider, 'aux-p')
    assert.equal(lastCall().model, 'aux-pro')

    // 3c. 候选 provider 目录拉取失败 → 宿主判定 null：warn 并安全回落会话模型（其他 provider 不被拖垮）
    emit({ type: 'model/selection', data: { provider: 'sess-p', model: 'sess-m', reasoningEffort: 'max' }, seq: 9501 }, sess)
    providers = [...originalProviders, { id: 'deepseek-account', name: 'Account' }]
    listModelsThrowing = new Set(['deepseek-account'])
    previewFromCatalog = true
    const warnsBeforeBlocked = warnings.length
    await runTurnOn(sess, 8, '辅助自动目录失败轮')
    assert.equal(previewCalls.at(-1).get('deepseek-account'), null, 'a failed provider catalog is handed to the host as null')
    assert.deepEqual(previewCalls.at(-1).get('deepseek'), [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }], 'other providers are still delivered')
    assert.ok(warnedSince(warnsBeforeBlocked, 'catalog fetch failed', 'deepseek-account'), 'the failed provider fetch is logged at warn level')
    assert.ok(warnedSince(warnsBeforeBlocked, 'could not be resolved'), 'the blocked verdict is logged at warn level')
    assert.equal(lastCall().provider, 'sess-p', 'a blocked verdict falls back to the session model')
    assert.equal(lastCall().model, 'sess-m')
    assert.equal((await fullTraceOf(8, sess.id)).routeSource, 'auxiliary')
    // 目录正常但候选全部未命中 → 宿主判定 'primary'：同样回落会话模型；DSH 未指定等级时沿用会话等级；trace 仍记 auxiliary
    listModelsThrowing = new Set()
    await runTurnOn(sess, 9, '辅助自动全未命中轮')
    assert.equal(lastCall().provider, 'sess-p', "a 'primary' verdict falls back to the session model")
    assert.equal(lastCall().model, 'sess-m')
    assert.equal(lastCall().reasoningEffort, 'max', 'the session effort is inherited on fallback when DSH leaves the effort at default')
    trace = await fullTraceOf(9, sess.id)
    assert.equal(trace.routeSource, 'auxiliary', 'fallback keeps routeSource auxiliary for troubleshooting')
    assert.equal(trace.configuredReasoningEffort, null)
    // previewAutomatic 自身抛错：warn 并视为无法判定 → 安全回落
    previewThrows = true
    const warnsBeforeThrows = warnings.length
    await runTurnOn(sess, 22, '辅助判定抛错轮')
    assert.ok(warnedSince(warnsBeforeThrows, 'previewAutomatic failed'), 'a throwing host verdict is logged at warn level')
    assert.equal(lastCall().provider, 'sess-p', 'a throwing verdict falls back safely')
    previewThrows = false
    previewFromCatalog = false
    providers = originalProviders
    // 回落会话模型但 DSH 显式指定了等级：按目标（会话）模型的元数据判定是否支持
    previewReturns = 'primary'
    auxiliarySettingsValue = { model: 'automatic', reasoningEffort: 'low' }
    await runTurnOn(sess, 10, '辅助回退显式等级轮')
    assert.equal(lastCall().provider, 'sess-p')
    assert.equal('reasoningEffort' in lastCall(), false, 'an explicit DSH effort unsupported by the fallback session model is dropped')
    assert.equal((await fullTraceOf(10, sess.id)).configuredReasoningEffort, 'low')
    auxiliarySettingsValue = { model: 'automatic' }

    // 3e. 全部未命中且会话没有模型：回落固定模型（本插件 provider/model）
    const sessNoModel = { id: 'session-aux-nomodel', header: { origin: null, delegationDepth: 0 } }
    config.provider = 'deepseek'
    config.model = 'deepseek-reasoner'
    await runTurnOn(sessNoModel, 1, '辅助自动无会话模型轮')
    assert.equal(lastCall().provider, 'deepseek', 'without a session model automatic falls back to the fixed config route')
    assert.equal(lastCall().model, 'deepseek-reasoner')
    assert.equal('reasoningEffort' in lastCall(), false, 'the fixed mode auto→lowest rule does not apply under auxiliary')
    assert.equal((await fullTraceOf(1, sessNoModel.id)).routeSource, 'auxiliary')
    config.provider = 'auto'
    config.model = 'auto'

    // 3f. 宿主判定 'primary'（DSH 原生 candidates: [] 即此结果）：不走候选、直接回落会话模型；
    //     DSH 未指定等级时沿用会话等级，DSH 显式指定且会话模型支持时透传该等级
    emit({ type: 'model/selection', data: { provider: 'sess-p', model: 'sess-m-efforts', reasoningEffort: 'low' }, seq: 9505 }, sess)
    listModelsCalls.length = 0
    previewCalls.length = 0
    auxiliarySettingsValue = { model: 'automatic' }
    await runTurnOn(sess, 17, '辅助空候选轮')
    assert.equal(previewCalls.length, 1, 'an empty candidate list still goes through the host verdict')
    assert.equal(listModelsCalls.length, 1, 'the catalog is fetched once for that verdict')
    assert.equal(lastCall().provider, 'sess-p', "a 'primary' verdict falls straight back to the session model")
    assert.equal(lastCall().model, 'sess-m-efforts')
    assert.equal(lastCall().reasoningEffort, 'low', 'the session effort is inherited when DSH leaves the effort at default')
    assert.equal((await fullTraceOf(17, sess.id)).routeSource, 'auxiliary')
    auxiliarySettingsValue = { model: 'automatic', reasoningEffort: 'high' }
    await runTurnOn(sess, 18, '辅助空候选显式等级轮')
    assert.equal(lastCall().reasoningEffort, 'high', 'an explicit DSH effort supported by the fallback session model is passed through')
    trace = await fullTraceOf(18, sess.id)
    assert.equal(trace.configuredReasoningEffort, 'high')
    assert.equal(trace.reasoningEffort, 'high')
    auxiliarySettingsValue = { model: 'automatic' }

    // 3g. 宿主没有 previewAutomatic（防御性降级）：按内置默认候选顺序用 isModelInCatalog 查询；单个候选抛错只 warn 并继续
    ctx.get = (name) => (name === 'auxiliaryModel' ? {} : originalGet(name))
    listed = new Set(['deepseek-official/deepseek-flash'])
    throwing = new Set()
    catalogCalls.length = 0
    previewCalls.length = 0
    await runTurnOn(sess, 19, '辅助降级默认候选轮')
    assert.deepEqual(catalogCalls, ['deepseek-account/deepseek-flash', 'deepseek-official/deepseek-flash'], 'without previewAutomatic the built-in default candidate order is used')
    assert.equal(previewCalls.length, 0)
    assert.equal(lastCall().provider, 'deepseek-official')
    listed = new Set()
    throwing = new Set(['deepseek-account/deepseek-flash'])
    catalogCalls.length = 0
    const warnsBeforeThrow = warnings.length
    await runTurnOn(sess, 23, '辅助降级候选抛错轮')
    assert.deepEqual(catalogCalls, ['deepseek-account/deepseek-flash', 'deepseek-official/deepseek-flash'])
    assert.ok(warnedSince(warnsBeforeThrow, 'catalog lookup failed', 'deepseek-account', 'deepseek-flash'), 'a throwing candidate is logged at warn level and skipped')
    assert.equal(lastCall().provider, 'sess-p', 'the degraded path falls back to the session model when nothing is listed')
    throwing = new Set()
    ctx.get = (name) => (name === 'auxiliaryModel' ? auxService : originalGet(name))

    // 4. 目录拉取期间被取消：短路返回——不再请求宿主判定、不查模型元数据，也不打「等级不支持」的误导性 warn
    {
      const sessCancel = { id: 'session-aux-cancel', header: { origin: null, delegationDepth: 0 } }
      const { promise: gateCancel, resolve: releaseCancel } = Promise.withResolvers()
      const listModelsBefore = ctx.llm.listModels
      ctx.llm.listModels = async () => { await gateCancel; return [] }
      const warnsBeforeCancel = warnings.length
      previewCalls.length = 0
      auxiliarySettingsValue = { model: 'automatic', reasoningEffort: 'high' }
      emitTurnOn(sessCancel, 1, '辅助目录拉取期间取消轮')
      await drain()
      disposeSession(sessCancel)
      releaseCancel()
      await wait(120)
      ctx.llm.listModels = listModelsBefore
      assert.equal(previewCalls.length, 0, 'the host verdict is never requested once cancelled')
      assert.ok(!warnedSince(warnsBeforeCancel, 'is not offered by'), 'no misleading effort warning after a cancelled catalog fetch')
      const cancelledTrace = await fullTraceOf(1, sessCancel.id)
      assert.equal(cancelledTrace.outcome, 'aborted')
      assert.equal(cancelledTrace.routeSource, 'auxiliary')
      assert.equal(cancelledTrace.configuredReasoningEffort, 'high', 'the DSH effort is still recorded on the cancelled trace')
      assert.equal(cancelledTrace.reasoningEffort, null)
    }

    // 5. 运行期改 DSH 辅助模型配置：同一插件实例下一次生成即生效（不重装、不重启）
    auxiliarySettingsValue = { model: { provider: 'aux-p', model: 'aux-fixed-efforts' } }
    await runTurnOn(sess, 11, '辅助实时生效前一轮')
    assert.equal(lastCall().model, 'aux-fixed-efforts')
    auxiliarySettingsValue = { model: { provider: 'aux-p2', model: 'aux-switched' }, reasoningEffort: 'high' }
    await runTurnOn(sess, 12, '辅助实时生效后一轮')
    assert.equal(lastCall().provider, 'aux-p2', 'a DSH auxiliary config change applies to the very next generation')
    assert.equal(lastCall().model, 'aux-switched')
    // 宿主配置行缺失（旧版 0.4 布局没有该行）：按 automatic 处理，交给宿主判定
    auxiliarySettingsValue = undefined
    previewReturns = { provider: 'aux-p', model: 'aux-missing-row' }
    previewCalls.length = 0
    await runTurnOn(sess, 13, '辅助配置行缺失轮')
    assert.equal(previewCalls.length, 1, 'a missing config row is treated as automatic and resolved by the host')
    assert.equal(lastCall().provider, 'aux-p')
    previewReturns = 'primary'

    // 排队取消的同步路径（recordQueuedCancellation 不做目录查询）：先用一个阻塞轮占住会话队列，
    // 让后面的 auxiliary 轮次停留在排队态，再用同轮 turn/start 触发回退取消它们。
    // 固定模型记 DSH 配置的路由与等级；automatic 记回落的会话模型；routeSource 一律 auxiliary。
    const sessQueue = { id: 'session-aux-queue', header: { origin: null, delegationDepth: 0 } }
    const { promise: gateQueue, resolve: releaseQueue } = Promise.withResolvers()
    const { promise: queueBlockerIn, resolve: signalQueueBlocker } = Promise.withResolvers()
    streamOverride = (options) => {
      if (options.sessionId !== sessQueue.id) return okStream('ok')
      signalQueueBlocker()
      return (async function* () {
        await gateQueue
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    }
    try {
      emitTurnOn(sessQueue, 1, '辅助排队阻塞轮')
      await queueBlockerIn
      auxiliarySettingsValue = { model: { provider: 'aux-p', model: 'aux-fixed-efforts' }, reasoningEffort: 'high' }
      emitTurnOn(sessQueue, 2, '辅助排队取消固定轮')
      catalogCalls.length = 0
      listModelsCalls.length = 0
      previewCalls.length = 0
      // 取消时刻实时读 DSH 配置：固定模型 → 记 DSH 的路由与等级
      emit({ type: 'turn/start', time: Date.now(), data: { turn: 2 }, seq: 9602 }, sessQueue)
      const cancelledFixed = await fullTraceOf(2, sessQueue.id)
      assert.equal(cancelledFixed.outcome, 'aborted')
      assert.equal(cancelledFixed.failure?.code, 'turn-rewound')
      assert.equal(cancelledFixed.routeSource, 'auxiliary')
      assert.equal(cancelledFixed.provider, 'aux-p', 'a queued cancellation under a fixed auxiliary model records the DSH route')
      assert.equal(cancelledFixed.configuredReasoningEffort, 'high')
      emit({ type: 'model/selection', data: { provider: 'sess-p', model: 'sess-m', reasoningEffort: 'max' }, seq: 9603 }, sessQueue)
      auxiliarySettingsValue = { model: 'automatic' }
      emitTurnOn(sessQueue, 3, '辅助排队取消自动轮')
      // automatic → 同步回落会话模型（入队时快照的选择），不做目录查询
      emit({ type: 'turn/start', time: Date.now(), data: { turn: 3 }, seq: 9604 }, sessQueue)
      const cancelledAuto = await fullTraceOf(3, sessQueue.id)
      assert.equal(cancelledAuto.outcome, 'aborted')
      assert.equal(cancelledAuto.failure?.code, 'turn-rewound')
      assert.equal(cancelledAuto.routeSource, 'auxiliary')
      assert.equal(cancelledAuto.provider, 'sess-p', 'a queued cancellation under automatic records the session fallback route')
      assert.equal(cancelledAuto.configuredReasoningEffort, null)
      assert.equal(catalogCalls.length, 0, 'queued cancellations never query the catalog per candidate')
      assert.equal(listModelsCalls.length, 0, 'queued cancellations never fetch provider catalogs')
      assert.equal(previewCalls.length, 0, 'queued cancellations never request a host verdict')
    } finally {
      releaseQueue()
      await wait(120)
      streamOverride = null
    }

    // 7. /status 的 auxiliary 字段：有服务时实时读配置并复用本次拉取的目录
    previewReturns = { provider: 'preview-p', model: 'preview-m' }
    previewCalls.length = 0
    auxiliarySettingsValue = { model: 'automatic', reasoningEffort: 'high' }
    let statusRes = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, statusRes)
    let auxiliary = JSON.parse(statusRes.body).auxiliary
    assert.equal(previewCalls.length, 1, 'status delegates the automatic preview to previewAutomatic')
    assert.deepEqual(previewCalls[0].get('deepseek'), [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }], 'previewAutomatic receives the catalog fetched by this very status call')
    assert.deepEqual(auxiliary, { available: true, mode: 'automatic', configuredModel: 'automatic', configuredEffort: 'high', resolved: { provider: 'preview-p', model: 'preview-m' } })
    previewReturns = 'primary'
    statusRes = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, statusRes)
    assert.equal(JSON.parse(statusRes.body).auxiliary.resolved, 'primary', "the host's 'primary' verdict is passed through")
    previewReturns = null
    statusRes = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, statusRes)
    assert.equal(JSON.parse(statusRes.body).auxiliary.resolved, null, "the host's null verdict (blocked lookup) is passed through")
    // 固定模型：不调 previewAutomatic，resolved 即配置的路由
    previewCalls.length = 0
    auxiliarySettingsValue = { model: { provider: 'aux-p', model: 'aux-fixed-efforts' }, reasoningEffort: '' }
    statusRes = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, statusRes)
    auxiliary = JSON.parse(statusRes.body).auxiliary
    assert.equal(previewCalls.length, 0)
    assert.deepEqual(auxiliary, { available: true, mode: 'fixed', configuredModel: { provider: 'aux-p', model: 'aux-fixed-efforts' }, configuredEffort: null, resolved: { provider: 'aux-p', model: 'aux-fixed-efforts' } })
    // 非法配置值不静默落回 automatic：/status 报读取失败态（mode/configuredModel/configuredEffort/resolved 全 null）
    auxiliarySettingsValue = { model: { provider: '', model: 'x' }, reasoningEffort: 42 }
    previewReturns = 'primary'
    statusRes = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, statusRes)
    assert.deepEqual(JSON.parse(statusRes.body).auxiliary, { available: true, mode: null, configuredModel: null, configuredEffort: null, resolved: null })

    // 7b. P1-1 回归：settings.describe() 抛错时，即使 previewAutomatic 可返回自动候选，
    // 也不得发起模型调用；生成记录记 error + auxiliary-config-error，/status 返回全 null 状态
    settingsDescribeThrows = true
    previewReturns = { provider: 'leak-p', model: 'leak-m' }
    statusRes = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, statusRes)
    assert.deepEqual(JSON.parse(statusRes.body).auxiliary, { available: true, mode: null, configuredModel: null, configuredEffort: null, resolved: null })
    const callsBeforeCfgErr = generatedCalls.length
    await runTurnOn(sess, 22, '辅助配置读取抛错轮')
    assert.equal(generatedCalls.length, callsBeforeCfgErr, 'failed auxiliary setting read must never call an automatic candidate model')
    trace = await fullTraceOf(22, sess.id)
    assert.equal(trace.routeSource, 'auxiliary')
    assert.equal(trace.outcome, 'error')
    assert.equal(trace.failure?.code, 'auxiliary-config-error')
    assert.equal(trace.source, 'fallback', 'fallback after auxiliary config error records source fallback')
    settingsDescribeThrows = false
    previewReturns = 'primary'

    // 7c. P1-2 回归：目录查询挂起受生成超时控制，超时后记 timeout、不发模型调用，且不阻塞同会话后续轮次
    {
      const sessCatalogTimeout = { id: 'session-aux-catalog-timeout', header: { origin: null, delegationDepth: 0 } }
      const savedTimeout = process.env.QUIP_TIMEOUT_MS
      const savedListModels = ctx.llm.listModels
      const { promise: stuckCatalog, release: releaseStuck } = (() => {
        const { promise, resolve } = Promise.withResolvers()
        return { promise, release: () => resolve([]) }
      })()
      const { promise: firstLookupEntered, resolve: signalFirstLookup } = Promise.withResolvers()
      let lookupCount = 0
      process.env.QUIP_TIMEOUT_MS = '80'
      auxiliarySettingsValue = { model: 'automatic' }
      previewReturns = { provider: 'aux-p', model: 'aux-after-timeout' }
      ctx.llm.listModels = async () => {
        lookupCount += 1
        if (lookupCount === 1) {
          signalFirstLookup()
          return stuckCatalog
        }
        return [{ id: 'aux-after-timeout' }]
      }
      const callsBeforeTimeout = generatedCalls.length
      try {
        emitTurnOn(sessCatalogTimeout, 1, '目录查询超时轮')
        await firstLookupEntered
        emitTurnOn(sessCatalogTimeout, 2, '超时后恢复轮')
        await wait(350)
        const t1 = await fullTraceOf(1, sessCatalogTimeout.id)
        const t2 = await fullTraceOf(2, sessCatalogTimeout.id)
        assert.ok(t1, 'timed-out catalog lookup still records a trace')
        assert.equal(t1.outcome, 'timeout')
        assert.equal(t1.timedOut, true)
        assert.equal(t1.routeSource, 'auxiliary')
        assert.ok(t2, 'the second queued turn runs after the first turn times out')
        assert.equal(t2.outcome, 'ok')
        assert.equal(t2.provider, 'aux-p')
        assert.equal(t2.model, 'aux-after-timeout')
        assert.equal(generatedCalls.length, callsBeforeTimeout + 1, 'only the second turn calls the model; the timed-out first turn does not')
      } finally {
        releaseStuck()
        ctx.llm.listModels = savedListModels
        if (savedTimeout === undefined) delete process.env.QUIP_TIMEOUT_MS
        else process.env.QUIP_TIMEOUT_MS = savedTimeout
        previewReturns = 'primary'
      }
    }

    // 7d. P2-2 回归：模型元数据查询超时后释放挂起的 modelMetaCache 项，后续同模型轮次可重新查询并恢复成功
    {
      const sessMetaTimeout = { id: 'session-aux-meta-timeout', header: { origin: null, delegationDepth: 0 } }
      const savedTimeout = process.env.QUIP_TIMEOUT_MS
      const savedResolveModelInfo = ctx.llm.resolveModelInfo
      const { promise: stuckMeta, resolve: releaseMeta } = Promise.withResolvers()
      let metaCalls = 0
      process.env.QUIP_TIMEOUT_MS = '80'
      auxiliarySettingsValue = { model: { provider: 'aux-p', model: 'aux-meta-timeout' }, reasoningEffort: 'high' }
      ctx.llm.resolveModelInfo = async (provider, model) => {
        if (provider === 'aux-p' && model === 'aux-meta-timeout') {
          metaCalls += 1
          if (metaCalls === 1) return stuckMeta
          return { reasoning: { efforts: [{ id: 'high', name: 'High' }] } }
        }
        return savedResolveModelInfo(provider, model)
      }
      try {
        await runTurnOn(sessMetaTimeout, 1, '元数据查询超时轮')
        const t1 = await fullTraceOf(1, sessMetaTimeout.id)
        assert.ok(t1, 'timed-out metadata lookup still records a trace')
        assert.equal(t1.outcome, 'timeout')
        assert.equal(t1.timedOut, true)
        await runTurnOn(sessMetaTimeout, 2, '元数据超时后恢复轮')
        const t2 = await fullTraceOf(2, sessMetaTimeout.id)
        assert.ok(t2, 'the second turn runs after metadata cache eviction')
        assert.equal(metaCalls, 2, 'timed-out metadata entry is evicted so the next turn queries resolveModelInfo again')
        assert.equal(t2.outcome, 'ok')
        assert.equal(lastCall().reasoningEffort, 'high')
      } finally {
        releaseMeta(null)
        ctx.llm.resolveModelInfo = savedResolveModelInfo
        if (savedTimeout === undefined) delete process.env.QUIP_TIMEOUT_MS
        else process.env.QUIP_TIMEOUT_MS = savedTimeout
        auxiliarySettingsValue = undefined
      }
    }

    // 宿主服务没有 previewAutomatic：按内置默认候选本地匹配，且区分「目录拉取失败」与「空目录」
    ctx.get = (name) => (name === 'auxiliaryModel' ? {} : originalGet(name))
    providers = [{ id: 'deepseek-account', name: 'Account' }, { id: 'deepseek-official', name: 'Official' }]
    auxiliarySettingsValue = { model: 'automatic' }
    listModelsThrowing = new Set(['deepseek-account'])
    statusRes = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, statusRes)
    let body = JSON.parse(statusRes.body)
    assert.equal(body.auxiliary.resolved, null, 'a failed catalog fetch blocks the local preview instead of reading as a miss')
    assert.deepEqual(body.providers.map((p) => p.id), ['deepseek-account', 'deepseek-official'])
    assert.deepEqual(body.providers[0].models, [], 'a failed provider still lists no models')
    listModelsThrowing = new Set()
    const listModelsStub = ctx.llm.listModels
    ctx.llm.listModels = async (id) => (id === 'deepseek-official' ? [{ id: 'deepseek-flash' }] : [])
    statusRes = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, statusRes)
    assert.deepEqual(JSON.parse(statusRes.body).auxiliary.resolved, { provider: 'deepseek-official', model: 'deepseek-flash' }, 'an empty catalog is a miss and the next default candidate wins')
    ctx.llm.listModels = async () => []
    statusRes = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, statusRes)
    assert.equal(JSON.parse(statusRes.body).auxiliary.resolved, 'primary', 'no listed candidate resolves to primary')
    ctx.llm.listModels = listModelsStub
    providers = originalProviders

    // 6. 旧宿主无 auxiliaryModel 服务：/status 报不可用；生成安全回落会话模型，无会话模型再回落固定模型
    ctx.get = originalGet
    statusRes = makeRes()
    await routes.get('/api/quip/v1/status').handler({}, statusRes)
    assert.deepEqual(JSON.parse(statusRes.body).auxiliary, { available: false })
    catalogCalls.length = 0
    listModelsCalls.length = 0
    previewCalls.length = 0
    await runTurnOn(sess, 16, '旧宿主辅助回退会话轮')
    assert.equal(lastCall().provider, 'sess-p', 'without the host service auxiliary falls back to the session model')
    assert.equal(lastCall().reasoningEffort, 'low', 'the session effort (sess-m-efforts, set in 3f) is inherited')
    assert.equal(catalogCalls.length, 0, 'no per-candidate lookup without the host service')
    assert.equal(listModelsCalls.length, 0, 'no catalog fetch without the host service')
    assert.equal(previewCalls.length, 0, 'no host verdict without the host service')
    trace = await fullTraceOf(16, sess.id)
    assert.equal(trace.routeSource, 'auxiliary', 'the legacy-host fallback is still recorded as auxiliary mode')
    config.provider = 'deepseek'
    config.model = 'deepseek-chat'
    await runTurnOn(sessNoModel, 2, '旧宿主辅助回退固定轮')
    assert.equal(lastCall().provider, 'deepseek', 'without the host service and a session model auxiliary falls back to the fixed route')
    assert.equal((await fullTraceOf(2, sessNoModel.id)).routeSource, 'auxiliary')
    // 旧宿主的排队取消：同样同步回落（无会话模型 → 固定模型）
    const sessLegacyQueue = { id: 'session-aux-legacy-queue', header: { origin: null, delegationDepth: 0 } }
    const { promise: gateLegacy, resolve: releaseLegacy } = Promise.withResolvers()
    const { promise: legacyBlockerIn, resolve: signalLegacyBlocker } = Promise.withResolvers()
    streamOverride = (options) => {
      if (options.sessionId !== sessLegacyQueue.id) return okStream('ok')
      signalLegacyBlocker()
      return (async function* () {
        await gateLegacy
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    }
    try {
      emitTurnOn(sessLegacyQueue, 1, '旧宿主排队阻塞轮')
      await legacyBlockerIn
      emitTurnOn(sessLegacyQueue, 2, '旧宿主辅助排队取消轮')
      emit({ type: 'turn/start', time: Date.now(), data: { turn: 2 }, seq: 9800 }, sessLegacyQueue)
      const legacyCancelled = await fullTraceOf(2, sessLegacyQueue.id)
      assert.equal(legacyCancelled.outcome, 'aborted')
      assert.equal(legacyCancelled.routeSource, 'auxiliary')
      assert.equal(legacyCancelled.provider, 'deepseek', 'a queued cancellation on a legacy host records the fixed fallback route')
      assert.equal(legacyCancelled.configuredReasoningEffort, null, 'a legacy-host cancellation records no DSH effort (none exists on that host)')
    } finally {
      releaseLegacy()
      await wait(120)
      streamOverride = null
    }
    config.provider = 'auto'
    config.model = 'auto'
    // 5b. 无服务时不读取 auxiliary-model 设置：即便 settings 里塞了固定模型行与等级，仍回落会话/固定模型且等级记 null
    auxiliarySettingsValue = { model: { provider: 'aux-p', model: 'aux-fixed-efforts' }, reasoningEffort: 'high' }
    await runTurnOn(sess, 20, '旧宿主不读辅助设置轮')
    assert.equal(lastCall().provider, 'sess-p', 'without the host service the auxiliary-model setting is ignored and the session model is used')
    assert.equal(lastCall().reasoningEffort, 'low', 'the session effort (low, from the 3f selection) is inherited, not the DSH one (high)')
    trace = await fullTraceOf(20, sess.id)
    assert.equal(trace.routeSource, 'auxiliary')
    assert.equal(trace.configuredReasoningEffort, null, 'no DSH effort is recorded without the host service')
    auxiliarySettingsValue = undefined

    // 3. session 模式：有会话选择记 session；无选择回落固定配置时仍记 config（既有日志契约，运行时与排队取消两条路径）
    config.modelSource = 'session'
    config.provider = 'deepseek'
    config.model = 'deepseek-chat'
    await runTurnOn(sess, 21, '会话模式有选择轮')
    assert.equal(lastCall().provider, 'sess-p')
    assert.equal((await fullTraceOf(21, sess.id)).routeSource, 'session', 'session mode with a selection records routeSource session')
    await runTurnOn(sessNoModel, 4, '会话模式无选择回落轮')
    assert.equal(lastCall().provider, 'deepseek', 'session mode without a selection falls back to the fixed config route')
    assert.equal((await fullTraceOf(4, sessNoModel.id)).routeSource, 'config', 'session mode without a selection records routeSource config')
    {
      const sessSourceQueue = { id: 'session-source-queue', header: { origin: null, delegationDepth: 0 } }
      const { promise: gateSource, resolve: releaseSource } = Promise.withResolvers()
      const { promise: sourceBlockerIn, resolve: signalSourceBlocker } = Promise.withResolvers()
      streamOverride = (options) => {
        if (options.sessionId !== sessSourceQueue.id) return okStream('ok')
        signalSourceBlocker()
        return (async function* () {
          await gateSource
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      }
      try {
        emitTurnOn(sessSourceQueue, 1, '会话模式排队阻塞轮')
        await sourceBlockerIn
        emitTurnOn(sessSourceQueue, 2, '会话模式排队取消轮')
        emit({ type: 'turn/start', time: Date.now(), data: { turn: 2 }, seq: 9900 }, sessSourceQueue)
        const sourceCancelled = await fullTraceOf(2, sessSourceQueue.id)
        assert.equal(sourceCancelled.outcome, 'aborted')
        assert.equal(sourceCancelled.routeSource, 'config', 'a queued session-mode cancellation without a selection records routeSource config')
        assert.equal(sourceCancelled.provider, 'deepseek')
      } finally {
        releaseSource()
        await wait(120)
        streamOverride = null
      }
    }
    config.provider = 'auto'
    config.model = 'auto'
  } finally {
    ctx.get = originalGet
    ctx.llm.resolveModelInfo = originalResolveModelInfo
    ctx.llm.listModels = originalListModels
    providers = originalProviders
    if (hadIsModelInCatalog) ctx.llm.isModelInCatalog = originalIsModelInCatalog
    else delete ctx.llm.isModelInCatalog
    auxiliarySettingsValue = undefined
    delete config.modelSource
    config.provider = 'auto'
    config.model = 'auto'
  }
}

// ---- 配置接口的协议和异常响应 ----
{
  const before = configEdits.length
  const handler = routes.get('/api/quip/v1/config').handler
  const res = makeRes()
  await handler({ method: 'GET' }, res)
  assert.equal(res.statusCode, 405)
  assert.deepEqual(JSON.parse(res.body), { error: 'method not allowed' })
  for (const missing of ['editor', 'entry']) {
    const saved = ctx.fiber
    try {
      if (missing === 'editor') configEditorAvailable = false
      else ctx.fiber = {}
      const denied = await postConfig({ enabled: false })
      assert.equal(denied.status, 503)
      assert.deepEqual(JSON.parse(denied.body), { error: 'configuration cannot be saved in this profile' })
    } finally {
      ctx.fiber = saved
      configEditorAvailable = true
    }
  }

  // 用真实 HTTP 连接检查超大请求收到 400，覆盖 destroy() 造成连接重置的情况。
  const server = createServer(handler)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/quip/v1/config`
    for (const [body, error] of [['{', 'invalid json body'], [' '.repeat(64 * 1024 + 1), 'body too large']]) {
      const response = await fetch(url, { method: 'POST', body, signal: AbortSignal.timeout(2000) })
      assert.equal(response.status, 400)
      assert.deepEqual(await response.json(), { error })
    }
    assert.equal(configEdits.length, before)
    const atLimit = '{"enabled":true}'.padEnd(64 * 1024)
    const response = await fetch(url, { method: 'POST', body: atLimit, signal: AbortSignal.timeout(2000) })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).config.enabled, true)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
  assert.equal(configEdits.length, before + 1)
}

// ---- HTTP 路由鉴权门卫（auth: 'required' 与 0.2.x connection.requestRejection） ----
{
  const paths = [
    '/api/quip/v1/banner',
    '/api/quip/v1/health',
    '/api/quip/v1/status',
    '/api/quip/v1/quips',
    '/api/quip/v1/watch',
    '/api/quip/v1/generations',
    '/api/quip/v1/config',
  ]
  for (const path of paths) {
    assert.equal(routes.get(path)?.auth, 'required', `${path} must declare auth: required`)
  }
  try {
    for (const [status, expectedBody] of [[401, 'unauthorized'], [403, 'forbidden']]) {
      let seenReq = null
      mockConnection = {
        requestRejection(req) {
          seenReq = req
          return status
        },
      }
      const editsBefore = configEdits.length
      for (const path of paths) {
        const res = makeRes()
        const req = {
          method: path.endsWith('/config') ? 'POST' : 'GET',
          url: path === '/api/quip/v1/quips' || path === '/api/quip/v1/watch'
            ? `${path}?session=session-test-1`
            : path,
          on: () => {},
        }
        await routes.get(path).handler(req, res)
        assert.equal(seenReq, req)
        assert.equal(res.statusCode, status, `${path} should return ${status}`)
        assert.deepEqual(res.headers, { 'Cache-Control': 'no-store' })
        assert.equal(res.body, expectedBody)
        assert.equal(res.ended, true)
        assert.deepEqual(res.events, [])
      }
      assert.equal(configEdits.length, editsBefore)
    }

    mockConnection = { requestRejection: () => undefined }
    const healthRes = makeRes()
    await routes.get('/api/quip/v1/health').handler({ method: 'GET', url: '/api/quip/v1/health' }, healthRes)
    assert.equal(healthRes.statusCode, 200)
    assert.equal(JSON.parse(healthRes.body).ok, true)

    // 0.3.x 形态：存在 connection 服务但已移除 requestRejection，不传 peer 亦放行
    mockConnection = {}
    const v03Res = makeRes()
    await routes.get('/api/quip/v1/health').handler({ method: 'GET', url: '/api/quip/v1/health' }, v03Res)
    assert.equal(v03Res.statusCode, 200)
    assert.equal(JSON.parse(v03Res.body).ok, true)

    // 0.3.x 宿主准入并传入存活 peer 时，即使 connection 服务暂不可用也直接放行
    mockConnection = undefined
    const peerRes = makeRes()
    await routes.get('/api/quip/v1/health').handler({ method: 'GET', url: '/api/quip/v1/health' }, peerRes, { id: 'peer-1' })
    assert.equal(peerRes.statusCode, 200)
    assert.equal(JSON.parse(peerRes.body).ok, true)

    // 0.2.x 边界：无 peer 且 connection 缺失时 fail-closed 返回 503
    const editsBefore503 = configEdits.length
    for (const [path, method] of [['/api/quip/v1/health', 'GET'], ['/api/quip/v1/config', 'POST']]) {
      const res = makeRes()
      await routes.get(path).handler({ method, url: path, on: () => {} }, res)
      assert.equal(res.statusCode, 503, `${path} should return 503 when connection is missing`)
      assert.deepEqual(res.headers, { 'Cache-Control': 'no-store' })
      assert.equal(res.body, 'authentication unavailable')
      assert.equal(res.ended, true)
    }
    assert.equal(configEdits.length, editsBefore503)

    // 0.2.x 边界：requestRejection 抛异常时 fail-closed 返回 503
    mockConnection = { requestRejection: () => { throw new Error('boom') } }
    const throwRes = makeRes()
    await routes.get('/api/quip/v1/health').handler({ method: 'GET', url: '/api/quip/v1/health' }, throwRes)
    assert.equal(throwRes.statusCode, 503)
    assert.deepEqual(throwRes.headers, { 'Cache-Control': 'no-store' })
    assert.equal(throwRes.body, 'authentication unavailable')
    assert.equal(throwRes.ended, true)
  } finally {
    mockConnection = {}
  }
}

// ---- 卸载撤销路由、关闭连接、清除刚注册的真实心跳 ----
{
  const watchers = [attachWatcher('session-unload'), attachWatcher('session-unload')]
  assert.ok(watchers.every((res) => res.statusCode === 200 && !res.ended))
  const cleared = []
  const clearIntervalNormally = globalThis.clearInterval
  assert.ok(heartbeat)
  try {
    globalThis.clearInterval = (timer) => {
      cleared.push(timer)
      clearIntervalNormally(timer)
    }
    for (const dispose of disposers.splice(0)) dispose()
  } finally {
    globalThis.clearInterval = clearIntervalNormally
  }
  assert.equal(routes.size, 0)
  assert.ok(watchers.every((res) => res.ended === true))
  assert.deepEqual(cleared, [heartbeat])
  listeners.length = 0
}

// ---- 用独立模块夹具验证写入器探测及没有 Schema 的配置校验 ----
{
  const fakeWriterUrl = pathToFileURL(join(fakeSessionDir, 'lib', 'index.js')).href
  const probe = new fakeSession.Session()
  const previousPrepareStackTrace = Error.prepareStackTrace
  const customPrepareStackTrace = (error) => error.message
  Error.prepareStackTrace = customPrepareStackTrace
  try {
    assert.equal(probeHostSessionUrl(probe), fakeWriterUrl)
    assert.equal(Error.prepareStackTrace, customPrepareStackTrace, 'the probe restores the previous stack formatter')
  } finally {
    Error.prepareStackTrace = previousPrepareStackTrace
  }
  const alternate = join(root, 'other-dsh-session.mjs')
  writeFileSync(alternate, 'export class Session { append(events) { return events.length } }')
  const alternateUrl = pathToFileURL(alternate).href
  const { Session } = await import(alternateUrl)
  const mismatch = await resolveSessionWriter(new Session())
  assert.equal(mismatch.match, 'mismatch')
  assert.equal(mismatch.label, 'host-resolve')
  assert.equal(mismatch.append, fakeSession.appendPluginRecord)
  assert.equal(mismatch.hostUrl, alternateUrl)
  assert.equal(mismatch.url, fakeWriterUrl)
  assert.equal(mismatch.candidates[0].loaded, true)
  assert.equal(mismatch.candidates[0].hasAppend, false)

  const installDir = process.env.DSH_INSTALL_DIR
  delete process.env.DSH_INSTALL_DIR
  try {
    const probed = await resolveSessionWriter(probe)
    assert.equal(probed.label, 'host-probed')
    assert.equal(probed.match, 'match')
    assert.equal(probed.append, fakeSession.appendPluginRecord)
    const missing = await resolveSessionWriter({})
    assert.equal(missing.append, null)
    assert.equal(missing.match, 'none')
    assert.deepEqual(missing.candidates, [])

    // 拷入临时根目录，正常的本地模块解析找不到项目安装的 Schema。
    const standalone = join(root, 'standalone')
    mkdirSync(standalone)
    for (const item of ['src', 'prompts', 'package.json']) {
      cpSync(new URL('../' + item, import.meta.url), join(standalone, item), { recursive: true })
    }
    const withoutSchema = await import(pathToFileURL(join(standalone, 'src', 'index.js')).href)
    assert.equal(withoutSchema.Config, undefined)
    withoutSchema.apply(ctx, config)
    const before = configEdits.length
    for (const [key, value, detail] of [
      ['enabled', 'true', 'a boolean'],
      ['outputLanguage', 'fr', 'one of: auto, zh, en'],
      ['maxChars', 201, 'between 8 and 200'],
      ['timeoutSeconds', 16, 'use a step of 5'],
      ['temperature', 1.25, 'use a step of 0.1'],
      ['historyPerSession', '32', 'a number'],
      ['model', 42, 'a string'],
    ]) {
      const result = await postConfig({ config: { [key]: value } })
      assert.equal(result.status, 400, key)
      assert.match(JSON.parse(result.body).error, new RegExp(`^${key} must (?:be )?`))
      assert.ok(JSON.parse(result.body).error.endsWith(detail), key)
    }
    assert.equal(configEdits.length, before)
    assert.equal((await postConfig({ config: { enabled: true, timeoutSeconds: 15 } })).status, 200)

    const sess = regressionSession('no-writer')
    await watchOf(sess.id)
    const watcher = attachWatcher(sess.id)
    emitTurnOn(sess, 1, '没有写入器仍保留尾注')
    await drain()
    const health = makeRes()
    await routes.get('/api/quip/v1/health').handler({}, health)
    const { persistence } = JSON.parse(health.body)
    assert.equal(persistence.writerLabel, 'none')
    assert.equal(persistence.lastError.name, 'NO_WRITER')
    assert.equal(persistence.failed, 1)
    assert.equal(persistence.ok, false)
    assert.ok(dataFramesOf(watcher).at(-1).text)
    assert.equal((await fullTraceOf(1, sess.id)).recordSeq, null)
  } finally {
    process.env.DSH_INSTALL_DIR = installDir
    for (const dispose of disposers.splice(0)) dispose()
  }
}

// ---- 0.3.x 布局夹具：Session 与 appendPluginRecord 迁入 dsh-session-store，dsh-session 退为纯定义库 ----
{
  // 复刻 0.3.x 布局：<root>/store-root/node_modules/@deepseek-ai/{dsh, dsh-session, dsh-session-store}，
  // DSH_INSTALL_DIR 指向 dsh。store 经符号链接挂进作用域目录（链接式打包布局）：
  // require.resolve 按 realpath 返回真实目录，直拼候选保留链接路径——两类候选 URL
  // 不同、各自可用，正好验证「resolve 优先、直拼兜底」的互补设计在去重下不被吞掉。
  const storeRoot = join(root, 'store-root')
  const storeScope = join(storeRoot, 'node_modules', '@deepseek-ai')
  const storeReal = join(storeScope, 'dsh-session-store-real')
  const storeLinked = join(storeScope, 'dsh-session-store')
  const shellDir = join(storeScope, 'dsh-session')
  const installDir = join(storeScope, 'dsh')
  const storeEntry = join(storeReal, 'lib', 'index.js')
  const shellEntry = join(shellDir, 'lib', 'index.js')
  mkdirSync(join(storeReal, 'lib'), { recursive: true })
  mkdirSync(join(shellDir, 'lib'), { recursive: true })
  mkdirSync(installDir, { recursive: true })
  writeFileSync(join(storeReal, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-session-store', type: 'module', main: 'lib/index.js',
    exports: { '.': './lib/index.js' },
  }))
  writeFileSync(storeEntry, [
    'export const storeCalls = []',
    'export class Session { append(events) { return events.length } }',
    'export function appendPluginRecord(session, type, data) {',
    '  storeCalls.push({ session, type, data })',
    '  return storeCalls.length',
    '}',
  ].join('\n'))
  symlinkSync(storeReal, storeLinked, 'dir')
  // 0.3.x 的纯定义库：只剩常量与类型定义，不再导出 appendPluginRecord
  writeFileSync(join(shellDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-session', type: 'module', main: 'lib/index.js',
    exports: { '.': './lib/index.js' },
  }))
  writeFileSync(shellEntry, 'export const PLUGIN_RECORD_TYPE = "plugin"')
  writeFileSync(join(installDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', type: 'module' }))

  const previousInstallDir = process.env.DSH_INSTALL_DIR
  process.env.DSH_INSTALL_DIR = installDir
  try {
    const storeModule = await import(pathToFileURL(storeEntry).href)
    const storeEntryUrl = pathToFileURL(storeEntry).href

    // 候选顺序：store 的两类在前，0.2.x 旧包候选殿后；直拼候选在链接式布局下
    // URL 与 resolve 版本不同，按 URL 去重后两者都保留
    const candidates = candidateSessionModules()
    const indexOf = (label) => candidates.findIndex((entry) => entry.label === label)
    const storeResolveIndex = indexOf('host-store-resolve')
    assert.ok(storeResolveIndex >= 0, 'the 0.3.x layout yields the store resolve candidate')
    assert.ok(indexOf('host-store-asar') >= 0, 'the direct-path store candidate survives dedupe on a linked layout')
    const resolveIndex = indexOf('host-resolve')
    assert.ok(resolveIndex >= 0, 'the legacy dsh-session candidates stay listed for 0.2.x compatibility')
    assert.ok(storeResolveIndex < resolveIndex, 'store candidates precede the legacy ones')

    // 探测：StoreSession 的方法定义就在 store 包入口（该目录无链接环节，URL 即入口本身）
    assert.equal(probeHostSessionUrl(new storeModule.Session()), storeEntryUrl)

    // 解析：探测命中时首选 host-probed（store 实例），append 与 match 全对
    const probed = await resolveSessionWriter(new storeModule.Session())
    assert.equal(probed.match, 'match')
    assert.equal(probed.append, storeModule.appendPluginRecord)
    assert.equal(probed.url, storeEntryUrl)

    // 解析：探测不到（普通对象）时沿候选顺序命中 host-store-resolve；
    // 空壳 dsh-session 平滑跳过（import 成功但没有 appendPluginRecord），不误选
    const unprobed = await resolveSessionWriter({})
    assert.equal(unprobed.label, 'host-store-resolve')
    assert.equal(unprobed.match, 'unverified', 'without a host URL the match stays unverified')
    assert.equal(unprobed.append, storeModule.appendPluginRecord)
    const shellReport = unprobed.candidates.find((entry) => entry.label === 'host-resolve')
    assert.ok(shellReport, 'the shell dsh-session candidate is part of the report')
    assert.equal(shellReport.loaded, true, 'the 0.3.x shell module still imports cleanly')
    assert.equal(shellReport.hasAppend, false, 'the 0.3.x shell module no longer exports appendPluginRecord')
    const linkedReport = unprobed.candidates.find((entry) => entry.label === 'host-store-asar')
    assert.equal(linkedReport?.loaded, true, 'the direct-path store candidate resolves on its own on a linked layout')
  } finally {
    if (previousInstallDir === undefined) delete process.env.DSH_INSTALL_DIR
    else process.env.DSH_INSTALL_DIR = previousInstallDir
  }
}

console.log('host mock integration smoke: ALL OK')
