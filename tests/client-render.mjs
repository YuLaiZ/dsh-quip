/**
 * Client 半边的 jsdom 真渲染冒烟：真实 client render（含异步 fetch、状态
 * 更新与重渲染），覆盖设置卡「控件态」与生成记录面板——崩溃（设置卡空白
 * 类 bug）会以 React 错误直接抛出。
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { JSDOM, VirtualConsole } from 'jsdom'

process.on('unhandledRejection', (err) => { throw err })

const unexpectedMessages = []
for (const level of ['error', 'warn']) {
  const original = console[level]
  console[level] = (...args) => {
    unexpectedMessages.push({ level, args })
    original.apply(console, args)
  }
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true
const require = createRequire(import.meta.url)
const React = require('react')

const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
const dictionaries = source.match(/^    const DICTS = (\{[\s\S]*?^    \})$/m)
assert.ok(dictionaries, 'client dictionary literal exists')
const { zh, en } = new Function(`return (${dictionaries[1]})`)()
const dictionaryKeys = (dictionary) => Object.keys(dictionary).sort().flatMap((key) => {
  const value = dictionary[key]
  return value !== null && typeof value === 'object'
    ? [key, ...dictionaryKeys(value).map((child) => `${key}.${child}`)]
    : [key]
})
assert.deepEqual(dictionaryKeys(zh), dictionaryKeys(en), 'Chinese and English dictionaries have identical keys')

// ---- jsdom 全局 ----
const virtualConsole = new VirtualConsole().forwardTo(console, { jsdomErrors: 'none' })
virtualConsole.on('jsdomError', (error) => {
  if (error.type === 'css-parsing' && error.message === 'Could not parse CSS stylesheet') return
  console.error(error)
})
const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>', {
  url: 'http://127.0.0.1:65412/',
  virtualConsole,
})
globalThis.window = dom.window
globalThis.document = dom.window.document

// ReactDOM 在加载时探测浏览器事件能力，所以要先安装 jsdom 全局。
const { createRoot } = require('react-dom/client')
const actFn = React.act

function changeValue(node, value) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node), 'value').set
  return actFn(async () => {
    setter.call(node, value)
    node.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    node.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
}

// ---- 捕获 ModuleLoader ----
let loaded = null
dom.window.__ModuleLoader__ = {
  load(def) { loaded = def },
}

// ---- mock fetch：区分 /status、列表 /generations、单条 /generations?ts=、POST /config，并记录每次请求 ----
const fetchCalls = []
const postBodies = []
// 固定 ts：列表与单条返回的必须是同一条记录（Date.now() 每次调用不同会对不上）。
// 取本地时间 2026-09-05 08:07——月、日、时、分都小于 10，时间列的补零漏了就会露馅
const recordTs = new Date(2026, 8, 5, 8, 7).getTime()
const rawText = '  （叉腰）稳了\n'
const reasoningText = '先想想这轮干了啥'
const systemPromptText = '你是一个爱写自评的助手，每轮一句话。'
// 列表记录：新契约不再带 material / systemPrompt 大字段，改为四个字数
const listRecord = {
  ts: recordTs, session: 's1', turn: 1, style: 'playful',
  // 会话日志定位坐标（host 在 record 落盘后回填）
  step: 8, messageId: 'quip-s1-1-8-abc', recordSeq: 105, afterSeq: 102, turnEndSeq: 104,
  provider: 'zai-coding-cn', model: 'glm-5.3-flash', reasoningEffort: 'low',
  // 一个 text 字段 = 用户最终看到的那句（模型原文或兜底句），来源看 source；file = 所属记录文件
  text: '（叉腰）稳了', file: 'generations-20261124-172100.jsonl', source: 'model',
  usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 },
  durationMs: 800, error: null,
  materialChars: '素材正文'.length, systemPromptChars: systemPromptText.length,
  rawTextChars: rawText.length, reasoningTextChars: reasoningText.length,
}
// 第二条：长会话 id（列表里的会话列截前 8 位）、无 file（文件列缺字段时不渲染该格）
const listRecord2 = {
  ...listRecord, ts: recordTs + 1, turn: 2, session: 'abcdefgh-1234-5678', file: '',
  text: '第二条', usage: { inputTokens: 3, outputTokens: 1, totalTokens: 4 },
}
// 第三条：无 session——会话列没有可取的短标识，整格不渲染
const listRecord3 = {
  ...listRecord, ts: recordTs + 2, turn: 3, session: '', file: '',
  text: '第三条', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
}
// 完整记录 = 列表那条 + 全文与新字段（单条 ?ts= 请求返回）
const fullRecord = {
  ...listRecord,
  material: '素材正文', systemPrompt: systemPromptText,
  rawText, reasoningText,
  // 已知三键之外的用量字段（host 加字段时详情不丢信息）
  usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12, cacheReadTokens: 3 },
  finishKind: 'stop', failure: null, replayState: null,
  chunks: 12, timedOut: false, timeoutMs: 120000, turnReason: 'completed',
  timing: { routeMs: 3, rebuildMs: null, firstChunkMs: 210, firstTextMs: 480, streamMs: 790, persistMs: 2 },
  configuredReasoningEffort: 'auto', effortsOffered: ['low', 'high'], providerDefaultEffort: 'high',
  routeSource: 'session',
  modelContextWindow: 128000, modelDefaultMaxTokens: 8192,
  maxChars: 64, includeReasoning: true, fallbackEnabled: true,
  redacted: true, pluginVersion: '0.1.0', hostVersion: '0.2.2-rc.5',
}
// 故障注入：只让下一次对应请求失败（各场景块置位，消费一次自动复位）
let nextSaveResponse = null
let failListOnce = false
let generationListMock = null
let pendingGenerationList = null
let failDetailOnce = false
// 竞态钩子：非 null 时下一次带 ts= 的单条请求挂起（json() 等待手动 resolve），只挂一次
let staleDetailPromise = null
let staleDetailServed = false
// /status 的 config：各测试块可临时加字段（用完恢复），影响 draft 初值与保存 payload
const statusConfig = { enabled: true, style: 'playful', outputLanguage: 'auto', customPrompt: '', provider: 'auto', model: 'auto', timeoutSeconds: 120, redact: true }
// 内置风格的完整提示词 mock（host /status 新增的 stylePrompts 字段，按已保存的字数上限渲染）；
// 整体置 null 可模拟旧版 host（响应不带该字段），用完恢复
let stylePromptsMock = {
  bigfish: 'bigfish 风格的完整提示词（mock）',
  playful: 'playful 风格的完整提示词（mock）',
  roast: 'roast 风格的完整提示词（mock）',
  narrator: 'narrator 风格的完整提示词（mock）',
  calm: 'calm 风格的完整提示词（mock）',
}
let stylePromptsByLangMock = {
  zh: stylePromptsMock,
  en: {
    bigfish: 'bigfish English prompt (mock)',
    playful: 'playful English prompt (mock)',
    roast: 'roast English prompt (mock)',
    narrator: 'narrator English prompt (mock)',
    calm: 'calm English prompt (mock)',
  },
}
let styleFallbacksByLangMock
let neutralFallbacksByLangMock
let autoLanguageMock = 'zh'
let outputRulesMock = '输出规则（必须遵守）：mock'
let outputRulesByLangMock = {
  zh: '输出规则（必须遵守）：强制中文 mock',
  en: 'Output rules (must follow): forced en mock',
}
let outputRulesAutoByLangMock = {
  zh: outputRulesMock,
  en: 'Output rules (must follow): auto en mock',
}
let stylePromptTemplatesByLangMock = null
let outputRuleTemplatesByLangMock = null
let outputRuleTemplatesAutoByLangMock = null
// /status 的 auxiliary：宿主对 DSH 辅助模型的支持与解析结果（设置页只用 available）；undefined = 响应不带该字段（旧版 host）
let auxiliaryMock = undefined
// /status 的 defaults：host 从 schema 现算的全量默认值，「恢复默认」按钮的数据来源；
// 整体置 null 可模拟旧版 host（响应不带该字段），用完恢复
let defaultsMock = {
  enabled: true, style: 'bigfish', outputLanguage: 'auto', customPrompt: '', customFallbacks: '', modelSource: 'session', followSessionModel: true,
  provider: 'auto', model: 'auto', reasoningEffort: 'auto',
  maxChars: 64, temperature: 1.2, timeoutSeconds: 120,
  includeInterrupted: false, includeReasoning: true, includeRecentContext: false, redact: true,
  fallback: true, historyPerSession: 32, writeSessionLog: false,
}
// 状态驱动等待态的 watch 夹具：按 session 前缀 s-(gen|sub|…) 的 /quips 响应返回它
let watchQuips = []
let pendingSettledRead
let watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }

globalThis.fetch = dom.window.fetch = async (url, init) => {
  const target = String(url)
  if (target.includes('/status')) {
    fetchCalls.push(target)
    return {
      ok: true,
      json: async () => ({
        config: statusConfig,
        providers: [
          { id: 'zai-coding-cn', name: 'Zai', models: [
            { id: 'glm-5.3', name: 'GLM-5.3', efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }], defaultEffort: 'max' },
            { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', efforts: [], defaultEffort: null },
          ] },
          { id: 'workbuddy', name: 'WorkBuddy', models: [
            { id: 'hy4flash-free', name: 'Hy4 flash', efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' },
          ] },
        ],
        styles: ['bigfish', 'playful', 'roast', 'narrator', 'calm', 'custom'],
        outputLanguages: ['auto', 'zh', 'en'],
        autoLanguage: autoLanguageMock,
        // 每个内置风格的完整提示词（旧版 host 场景由 stylePromptsMock = null 模拟）
        stylePrompts: stylePromptsMock,
        stylePromptsByLang: stylePromptsByLangMock,
        stylePromptTemplatesByLang: stylePromptTemplatesByLangMock,
        styleFallbacks: styleFallbacksByLangMock?.[autoLanguageMock],
        styleFallbacksByLang: styleFallbacksByLangMock,
        neutralFallbacks: neutralFallbacksByLangMock?.[autoLanguageMock],
        neutralFallbacksByLang: neutralFallbacksByLangMock,
        // custom 风格末尾自动附加的公共输出规则（旧版 host 场景由 outputRulesMock = null 模拟）
        outputRules: outputRulesMock,
        outputRulesByLang: outputRulesByLangMock,
        outputRulesAutoByLang: outputRulesAutoByLangMock,
        outputRuleTemplatesByLang: outputRuleTemplatesByLangMock,
        outputRuleTemplatesAutoByLang: outputRuleTemplatesAutoByLangMock,
        // 全部配置字段的默认值（旧版 host 场景由 defaultsMock = null 模拟）
        defaults: defaultsMock,
        // 宿主对 DSH 辅助模型的支持与解析结果（旧版 host 场景由 auxiliaryMock = undefined 模拟：响应不带该字段）
        ...(auxiliaryMock === undefined ? {} : { auxiliary: auxiliaryMock }),
        // 记录目录的真实路径：面板「打开记录文件夹」把它交给宿主
        dataDir: '/mock/quip/generations',
      }),
    }
  }
  if (target.includes('/config') && init?.method === 'POST') {
    // 记录保存请求的 body：设置卡测试断言写回的 timeoutSeconds / redact
    fetchCalls.push(target)
    postBodies.push({ url: target, body: JSON.parse(init.body) })
    const response = nextSaveResponse
    nextSaveResponse = null
    const config = postBodies.at(-1).body.config
    return response === null ? { ok: true, json: async () => ({ config }) } : response()
  }
  if (target.includes('/generations')) {
    fetchCalls.push(target)
    const ts = new URL(target, 'http://127.0.0.1').searchParams.get('ts')
    if (ts !== null) {
      // 单条全文：按 ts 命中才给完整记录（ts 不匹配给空数组，能暴露前端拼错参数）
      if (failDetailOnce) { failDetailOnce = false; return { ok: false, status: 500, json: async () => ({}) } }
      // 竞态钩子：第一次命中即挂起，让测试在它仍「在途」时操作刷新
      if (staleDetailPromise !== null && !staleDetailServed) {
        staleDetailServed = true
        return { ok: true, json: async () => await staleDetailPromise }
      }
      return { ok: true, json: async () => ({ generations: ts === String(recordTs) ? [fullRecord] : [] }) }
    }
    if (failListOnce) { failListOnce = false; return { ok: false, status: 500, json: async () => ({}) } }
    return { ok: true, json: async () => ({ generations: await (pendingGenerationList ?? generationListMock ?? [listRecord, listRecord2, listRecord3]) }) }
  }
  if (target.includes('/quips')) {
    // 计数进 fetchCalls（现有断言都按 /generations 过滤，不受影响）：
    // SSE onopen 补拉全量的测试要数 /quips 的请求次数
    fetchCalls.push(target)
    if (target.includes('/quips?session=s-settled&') && pendingSettledRead !== undefined) {
      const snapshot = pendingSettledRead
      return { ok: true, json: () => snapshot }
    }
    // s-empty / s-stale：该轮没有俏皮话、响应不带 watch（旧版 host 形态，等待态回退时间窗）
    if (/session=s-(empty|stale)/.test(target)) {
      return { ok: true, json: async () => ({ quips: [] }) }
    }
    // 状态驱动等待态的夹具会话：响应带 watch（对象每次浅拷贝，测试块改 watchFixture 不影响已返回的旧值）
    if (/session=s-(gen|dock|sub|restore|aborted-off|aborted-on|off|gap|degraded|reconnect|settled|switch-)/.test(target)) {
      return {
        ok: true,
        json: async () => ({
          quips: [...watchQuips],
          watch: { ...watchFixture, generating: [...watchFixture.generating] },
        }),
      }
    }
    // s-fallback：v2 兜底句——message.source 是插件 producer kind（不挂模型），
    // 尝试过的路由只在 request 里；悬停明细要标出「兜底池」并仍显示那次路由
    if (/session=s-fallback/.test(target)) {
      return {
        ok: true,
        json: async () => ({
          quips: [{
            v: 2, turn: 3, step: 1, attempt: 0,
            text: '（挠头）中间手滑了一下，别在意',
            message: { role: 'assistant', content: [{ type: 'text', text: '（挠头）中间手滑了一下，别在意' }], source: { kind: 'dsh-quip' }, id: 'quip-fb' },
            usage: { inputTokens: 438, outputTokens: 128, totalTokens: 566 },
            request: { provider: 'zai-coding-cn', model: 'glm-5.4', reasoningEffort: 'low', temperature: 1.2 },
            after: { seq: 20, messageId: 'asst-20', turnEndSeq: 22 },
            plugin: { name: 'dsh-quip', source: 'fallback', outcome: 'empty', durationMs: 1400 },
            source: 'fallback', time: Date.now(),
          }],
        }),
      }
    }
    return {
      ok: true,
      json: async () => ({
        quips: [{
          turn: 1, text: '（叉腰）稳了', source: 'model',
          provider: 'zai-coding-cn', model: 'glm-5.3-flash',
          usage: { inputTokens: 10, outputTokens: 2 }, time: Date.now(),
        }],
      }),
    }
  }
  return { ok: false, status: 404, json: async () => ({}) }
}
// EventSource mock：浏览器端订阅通道。实例都进 esInstances，由测试手动驱动
// onopen / emit（消息帧）/ failClosed（失败到 CLOSED）来模拟服务端行为
const esInstances = []
class FakeEventSource {
  // 真实 EventSource 的 readyState 常量：client 的 onerror 靠 EventSource.CLOSED 判断是否放弃重连
  static CONNECTING = 0
  static OPEN = 1
  static CLOSED = 2
  constructor(url) {
    this.url = String(url)
    this.readyState = 0
    this.onopen = null
    this.onmessage = null
    this.onerror = null
    esInstances.push(this)
  }
  close() { this.readyState = 2 }
  /** 发一帧 JSON 文本（相当于服务端的 data: 行）。 */
  emit(frame) { this.onmessage?.({ data: JSON.stringify(frame) }) }
  /** 连接失败且不再自动重连（readyState CLOSED）。 */
  failClosed() { this.readyState = 2; this.onerror?.() }
}
globalThis.EventSource = dom.window.EventSource = FakeEventSource

/**
 * 等 fetch / 订阅链落地。挂载后 refresh → watch → openStream 全是微任务，
 * setImmediate 三轮覆盖所有异步链（含 refresh.then 里延迟建立的 SSE）。
 */
const settle = async (rounds = 3) => {
  for (let i = 0; i < rounds; i += 1) {
    await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  }
}

await import(fileURLToPath(new URL('../src/client.js', import.meta.url)))
assert.ok(loaded !== null, 'ModuleLoader captured')

// ---- factory + apply，捕获注册 ----
const moduleExports = loaded.factory(require)
const injected = new Map()
const registered = new Map()
const clientEvents = new Map()
let currentSlotName = ''
// 会话 Remote mock：记录面板「打开记录文件夹」经它在系统文件管理器里打开目录
const openedPaths = []
const mockCtx = {
  effect(setup) { const dispose = setup?.(); return () => dispose?.() },
  on(name, callback) { clientEvents.set(name, callback) },
  remote: {
    session: {
      canOpenWorkspacePath: async () => ({ ok: true, value: true }),
      openWorkspacePath: async (request) => { openedPaths.push(request); return { ok: true, value: { opened: true } } },
    },
  },
  slots: {
    inject(name, callback) { injected.set(name, callback) },
    register(options, component) { registered.set(`${currentSlotName}:${options.id ?? options.key}`, { options, component }) },
  },
}
moduleExports.apply(mockCtx)
for (const [name, callback] of injected.entries()) { currentSlotName = name; callback() }
// 启动即报到：客户端立即加载，还没挂载任何会话或设置卡，apply 就把当前界面语言报给宿主，
// 且此时只有这一次请求（宿主据此让未在前端打开的会话在 auto 下回退到正确语言）
await settle()
assert.deepEqual(fetchCalls, ['/api/quip/v1/status?uiLanguage=zh'], 'apply reports the interface language on startup before anything mounts')

const tailEntry = registered.get('conversation.chat.turnTail:dsh-quip')
const settingsEntry = registered.get('plugins.bundle.config:@yulaiz/dsh-quip')
const inputEntry = registered.get('conversation.input.dock:dsh-quip-session')
assert.ok(tailEntry, 'tail component registered')
assert.ok(settingsEntry, 'settings component registered under plugins.bundle.config')
assert.equal(settingsEntry.options.name, 'plugins.bundle.config', 'settings slot name is plugins.bundle.config')
assert.equal(settingsEntry.options.key, '@yulaiz/dsh-quip', 'settings slot key matches package.json name')
assert.ok(!injected.has('settings.section'), 'legacy settings.section slot is no longer injected')
assert.ok(!injected.has('settings.section.icon'), 'legacy settings.section.icon slot is no longer injected')

// ---- 空白会话先从输入区上报，尾注挂载后复用同一 SSE 连接 ----
{
  const container = document.createElement('div')
  const root = createRoot(container)
  const sessionId = 's-dock-new'
  const sessionStreams = () => esInstances.filter(
    (entry) => new URL(entry.url, 'http://127.0.0.1').searchParams.get('session') === sessionId,
  )
  document.body.appendChild(container)
  try {
    await actFn(async () => { root.render(React.createElement(inputEntry.component, { sessionId })) })
    await settle()
    assert.ok(fetchCalls.includes(`/api/quip/v1/quips?session=${sessionId}&uiLanguage=zh`), 'the input dock reports locale before any tail mounts')
    assert.equal(sessionStreams().length, 1)

    await actFn(async () => {
      root.render(React.createElement(React.Fragment, null,
        React.createElement(inputEntry.component, { sessionId }),
        React.createElement(tailEntry.component, { sessionId, turn: 1 })))
    })
    await settle()
    assert.equal(sessionStreams().length, 1, 'the input dock and tail share one event stream')

    await actFn(async () => { clientEvents.get('locale/change')({ active: 'en' }) })
    assert.ok(fetchCalls.includes(`/api/quip/v1/quips?session=${sessionId}&uiLanguage=en`), 'a live locale change reports the new language')
  } finally {
    await actFn(async () => root.unmount())
    container.remove()
  }
  assert.equal(sessionStreams()[0].readyState, FakeEventSource.CLOSED)
}

// ---- 无活跃会话时切换语言：没有 /quips 会携带新语言，补发一次 /status 让宿主记录 ----
{
  const statusReports = (language) => fetchCalls.filter((url) => url === `/api/quip/v1/status?uiLanguage=${language}`).length
  // 上面有会话打开时切换语言只走了 /quips，没有重复打 /status
  assert.equal(statusReports('en'), 0, 'a locale change with an open session reports through /quips only')
  await actFn(async () => { clientEvents.get('locale/change')({ active: 'en' }) })
  await settle()
  assert.equal(statusReports('en'), 1, 'a locale change with no open session re-reports the language through /status')
}

// ---- plugins.bundle.config 视图防御与 locale/change 实时切换 ----
{
  const viewContainer = document.createElement('div')
  document.body.appendChild(viewContainer)
  const viewRoot = createRoot(viewContainer)
  const prevLang = document.documentElement.lang
  const prevAuto = autoLanguageMock
  const prevPostCount = postBodies.length
  try {
    await actFn(async () => { viewRoot.render(React.createElement(settingsEntry.component, { view: 'summary' })) })
    assert.equal(viewContainer.innerHTML, '', 'summary view renders null')

    await actFn(async () => { viewRoot.render(React.createElement(settingsEntry.component, { view: 'page' })) })
    await settle()
    assert.ok(viewContainer.querySelector('.qp-settings') !== null, 'page view renders settings')
    assert.ok(viewContainer.textContent.includes('人设与表达'), 'settings renders Chinese text initially')
    const banner = viewContainer.querySelector('.qp-settings > img.qp-banner')
    assert.equal(banner?.getAttribute('src'), '/api/quip/v1/banner')
    assert.equal(banner.getAttribute('alt'), '')
    assert.ok(banner.nextElementSibling.matches('.qp-card'))
    await actFn(async () => banner.dispatchEvent(new dom.window.Event('error')))
    assert.equal(viewContainer.querySelector('.qp-banner'), null, 'broken banner disappears without blocking settings')
    assert.equal(viewContainer.querySelector('.qp-prompt-view').textContent, stylePromptsByLangMock.zh.playful, 'auto preview starts in Chinese')

    const saveBtn = viewContainer.querySelector('.qp-save-bar button[data-variant="primary"]')
    await actFn(async () => { saveBtn.click() })
    await settle()
    assert.equal(viewContainer.querySelector('.qp-status').textContent, '已保存', 'status shows Chinese saved message')

    await actFn(async () => {
      document.documentElement.lang = 'en'
      autoLanguageMock = 'en'
      clientEvents.get('locale/change')({ active: 'en' })
    })
    await settle()
    assert.ok(viewContainer.textContent.includes('Persona and expression'), 'settings switches to English on locale/change')
    assert.equal(viewContainer.querySelector('.qp-status').textContent, 'Saved', 'saved status re-translates immediately on locale/change')
    assert.equal(viewContainer.querySelector('.qp-prompt-view').textContent, stylePromptsByLangMock.en.playful, 'auto preview switches to English immediately on locale/change')

    // 模拟宿主异步写入 settings.locale.preference 的竞态：服务端 autoLanguage 仍为陈旧 'en'，
    // 切回中文时客户端预览与状态提示仍必须实时切回中文、不被陈旧响应覆写
    await actFn(async () => {
      document.documentElement.lang = prevLang
      clientEvents.get('locale/change')({ active: 'zh-CN' })
    })
    await settle()
    assert.ok(viewContainer.textContent.includes('人设与表达'), 'settings switches back to Chinese on locale/change')
    assert.equal(viewContainer.querySelector('.qp-status').textContent, '已保存', 'saved status switches back to Chinese on locale/change')
    assert.equal(viewContainer.querySelector('.qp-prompt-view').textContent, stylePromptsByLangMock.zh.playful, 'auto preview switches back to Chinese immediately even if host autoLanguage lags')

    await actFn(async () => { saveBtn.click() })
    await settle()
    assert.equal(viewContainer.querySelector('.qp-status').textContent, '已保存', 'status stays Chinese after saving while host autoLanguage lags')
    assert.equal(viewContainer.querySelector('.qp-prompt-view').textContent, stylePromptsByLangMock.zh.playful, 'auto preview does not revert to stale English after saving')
  } finally {
    document.documentElement.lang = prevLang
    autoLanguageMock = prevAuto
    postBodies.length = prevPostCount
    await actFn(async () => viewRoot.unmount())
    viewContainer.remove()
  }
}

// ---- 真渲染 turnTail：已有俏皮话 → 显示文本，不显示等待态 ----
{
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await actFn(async () => {
    root.render(React.createElement(tailEntry.component, { sessionId: 's1', turn: 1, seq: 10, openFile: () => {} }))
  })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  const html = container.innerHTML
  assert.ok(container.textContent.includes('（叉腰）稳了'), `tail shows quip: ${container.textContent.slice(0, 160)}`)
  assert.ok(html.includes('data-quip-turn="1"'), 'tail carries turn marker')
  assert.ok(!html.includes('qp-wait'), 'no waiting placeholder once the quip arrived')
  assert.ok(fetchCalls.includes('/api/quip/v1/quips?session=s1&uiLanguage=zh'), 'the session read carries the active Chinese UI language')
  // 旁白风格：不再有气泡图标（竖线由 CSS ::before 画）
  assert.ok(!html.includes('qp-tail-mark'), 'tail has no icon mark')
  await actFn(async () => root.unmount())
}

// ---- 兜底句渲染：来源标记进 data 属性与悬停明细；尝试过的路由仍可见 ----
{
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const turn3 = { turn: 3, end: { time: Date.now() - 60_000 }, status: 'closed' }
  await actFn(async () => {
    root.render(React.createElement(tailEntry.component, { sessionId: 's-fallback', turn: turn3, seq: 10, openFile: () => {} }))
  })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  const tail = container.querySelector('.qp-tail')
  assert.ok(tail !== null, 'fallback tail rendered')
  assert.ok(container.textContent.includes('中间手滑了一下'), 'fallback text shown')
  assert.equal(tail.getAttribute('data-quip-source'), 'fallback', 'data-quip-source marks the line as fallback')
  const title = tail.getAttribute('title') ?? ''
  assert.ok(title.includes('438 进 / 128 出'), 'Chinese hover usage uses the Chinese dictionary')
  assert.ok(title.includes('兜底池'), 'hover detail names the fallback pool: ' + title)
  assert.ok(title.includes('zai-coding-cn/glm-5.4'), 'hover detail keeps the attempted route: ' + title)
  await actFn(async () => root.unmount())
}

// ---- 等待态：轮次刚结束、俏皮话还没到 → 显示占位 ----
{
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  // owner props 的 turn 是 TurnLocation 对象：{ turn, end: { time }, status }
  const justEnded = { turn: 2, end: { time: Date.now() }, status: 'closed' }
  await actFn(async () => {
    root.render(React.createElement(tailEntry.component, { sessionId: 's-empty', turn: justEnded, seq: 10, openFile: () => {} }))
  })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  const html = container.innerHTML
  assert.ok(html.includes('data-quip-waiting="true"'), 'freshly ended turn shows the waiting placeholder')
  assert.equal(container.querySelectorAll('.qp-wait i').length, 3, 'placeholder has three dots')
  // aria-label 不进 textContent，读属性断言无障碍标签
  const waitNode = container.querySelector('[data-quip-waiting="true"]')
  assert.ok(waitNode !== null, 'waiting node found')
  assert.ok((waitNode.getAttribute('aria-label') ?? '').includes('碎碎念'), 'placeholder is labelled for assistive tech')
  await actFn(async () => root.unmount())
}

// ---- 历史轮次：早已结束且没有俏皮话 → 不占位（翻历史不闪） ----
{
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const longAgo = { turn: 1, end: { time: Date.now() - 60_000 }, status: 'closed' }
  await actFn(async () => {
    root.render(React.createElement(tailEntry.component, { sessionId: 's-stale', turn: longAgo, seq: 10, openFile: () => {} }))
  })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.equal(container.innerHTML, '', 'stale turn without a quip renders nothing')
  await actFn(async () => root.unmount())
}

// ---- 真渲染设置卡：loading → 控件态 → 生成记录展开 ----
{
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await actFn(async () => {
    root.render(React.createElement(settingsEntry.component, {}))
  })
  // 等 /status fetch 落地
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  const html = container.innerHTML
  assert.ok(html.includes('qp-settings'), 'settings root rendered')
  assert.ok(html.includes('qp-card'), 'settings card rendered')

  // 设置卡内联样式表：变量必须都带 --dsw- 前缀（宿主设计系统没有 --dsh-alias-*），
  // 详情代码块的灰底声明要指向真实存在的变量，否则整条 background 失效
  const sectionCss = container.querySelector('.qp-settings style').textContent
  assert.ok(!sectionCss.includes('--dsh-alias-'), 'section css never references the nonexistent --dsh-alias-* variables')
  const preRule = sectionCss.slice(sectionCss.indexOf('.qp-gen-detail pre{'))
  assert.ok(/\.qp-gen-detail pre\{[^}]*background:var\(--dsw-alias-interactive-bg-hover\)/.test(preRule), 'the detail pre rule backgrounds on --dsw-alias-interactive-bg-hover')
  // 窄面板的时间列规则：只隐藏日期部分（月日），时分保留、列宽收窄——日期不能整个去掉，
  // 跨天记录只看时分像乱序
  assert.ok(
    sectionCss.includes('@container (max-width: 640px){.qp-gen-when{width:44px}.qp-gen-when-date{display:none}}'),
    'narrow panels narrow the time column to HH:mm by hiding only the date part')
  assert.match(sectionCss, /@container \(max-width: 640px\)\{[^{}]*\.qp-gen-file\{display:none/)
  assert.match(sectionCss, /\.qp-gen-row\[aria-expanded="true"\] \.qp-gen-row-chevron\{transform:rotate\(180deg\)/)
  // 警告色与头部精简：0.3+ 宿主换了 warn token 名（旧名作回退），插件详情页已自带标题与简介
  assert.ok(sectionCss.includes('--dsw-alias-state-warn-primary'), 'outcome badge color prefers the renamed host warn token')
  assert.ok(sectionCss.includes('--dsw-alias-state-warn-tertiary'), 'outcome badge background prefers the renamed host warn fill token')
  assert.ok(!sectionCss.includes('.qp-settings-heading'), 'legacy heading hide/style rules are removed')
  assert.equal(container.querySelector('.qp-settings-heading'), null, 'no duplicate self-drawn heading wrapper')
  assert.equal(container.querySelector('h2'), null, 'no duplicate h2 heading in bundle config page')

  // 控件态：风格下拉 + 风格标签
  assert.ok(html.includes('qp-select'), 'selects rendered')
  assert.ok(html.includes('俏皮'), 'style labels rendered')
  // 默认跟随会话模型：固定模型行不出现，模型选项也不渲染。mock /status 没有 auxiliary 字段
  // （旧版宿主形态）：模型来源只有「跟随会话 / 固定模型」两项，没有「跟随辅助」
  assert.ok(!html.includes('glm-5.3-flash'), 'fixed model row hidden while following the session')
  const sourceSegments = container.querySelector('#qp-model-source')
  assert.ok(sourceSegments !== null, 'model source segmented control rendered')
  assert.equal(sourceSegments.getAttribute('role'), 'radiogroup')
  const sourceRadios = [...sourceSegments.querySelectorAll('[role="radio"]')]
  assert.deepEqual(sourceRadios.map((node) => node.textContent), ['跟随会话', '固定模型'], 'without the host auxiliary service only two sources are offered')
  assert.equal(sourceRadios[0].getAttribute('aria-checked'), 'true', 'follow-session defaults on')
  assert.equal(sourceRadios[0].tabIndex, 0, 'the checked segment is the single tab stop')
  assert.ok(html.includes('与你在输入框上方选的保持一致'), 'the session hint is shown under the selected source')
  assert.equal(container.querySelector('[role="switch"][aria-label="跟随会话模型"]'), null, 'the legacy follow-session toggle is gone')

  // 切到固定模型：固定模型行出现，模型选项可见
  await actFn(async () => { sourceRadios[1].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  const afterUnfollow = container.innerHTML
  assert.ok(afterUnfollow.includes('glm-5.3-flash'), 'model options rendered once a fixed model is chosen')
  assert.equal(container.querySelector('#qp-model-source [role="radio"][aria-checked="true"]').textContent, '固定模型', 'the fixed segment is now checked')
  // auto 模型时不该出现思考等级下拉（auto 时不知道具体模型，无法定等级）
  assert.ok(container.querySelector('.qp-select--narrow') === null, 'no effort select while the model is auto')

  // 选中声明了思考等级的模型后：等级下拉与模型下拉在同一行，且为窄下拉
  const modelSelect = container.querySelector('.qp-select[aria-label="生成模型"]')
  assert.ok(modelSelect !== null, 'model select found')
  await actFn(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
    setter.call(modelSelect, 'zai-coding-cn/glm-5.3')
    modelSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  const narrow = container.querySelector('.qp-select--narrow')
  assert.equal(container.querySelectorAll('select.qp-select').length, 3)
  assert.equal(container.querySelectorAll('.qp-menu-chevron, .qp-select-chevron').length, 0, 'native fallbacks have no extra arrows')
  assert.ok(narrow !== null, 'reasoning effort select rendered for a model with efforts')
  assert.ok(narrow.closest('.qp-actions')?.querySelector('.qp-select:not(.qp-select--narrow)') !== null, 'reasoning select sits in the model row')
  assert.ok(narrow.textContent.includes('High'), 'effort options rendered')
  assert.equal(narrow.value, 'auto', 'effort defaults to auto')

  // 先在多等级模型上选中 high，再切到同样支持 high 的模型：仍一律重置为 auto
  await actFn(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
    setter.call(narrow, 'high')
    narrow.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.equal(container.querySelector('.qp-select--narrow').value, 'high', 'effort updated to high before switching model')

  // 只有一个思考等级时也要显示（例如 hy4flash-free 只有 high），而不是隐藏
  await actFn(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
    setter.call(container.querySelector('.qp-select[aria-label="生成模型"]'), 'workbuddy/hy4flash-free')
    container.querySelector('.qp-select[aria-label="生成模型"]').dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  const single = container.querySelector('.qp-select--narrow')
  assert.ok(single !== null, 'a single reasoning level is still shown, not hidden')
  assert.ok(single.textContent.includes('High'), 'the only level is listed')
  assert.equal(single.value, 'auto', 'switching models always resets effort to auto even when the new model supports the old effort')

  // 重新选回 high 后，若再次以相同模型值触发 change，不应误重置
  await actFn(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
    setter.call(single, 'high')
    single.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.equal(container.querySelector('.qp-select--narrow').value, 'high')
  await actFn(async () => {
    const select = container.querySelector('.qp-select[aria-label="生成模型"]')
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.equal(container.querySelector('.qp-select--narrow').value, 'high', 're-selecting the same model keeps the chosen effort')
  // 收回：切回多等级模型继续后面的断言
  await actFn(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
    setter.call(container.querySelector('.qp-select[aria-label="生成模型"]'), 'zai-coding-cn/glm-5.3')
    container.querySelector('.qp-select[aria-label="生成模型"]').dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  // 切到无等级模型：等级下拉消失，且旧等级被重置为 auto
  await actFn(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
    setter.call(container.querySelector('.qp-select[aria-label="生成模型"]'), 'zai-coding-cn/glm-5.3-flash')
    container.querySelector('.qp-select[aria-label="生成模型"]').dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.ok(container.querySelector('.qp-select--narrow') === null, 'effort select disappears for a model without levels')
  // 切回有等级模型：恢复出现
  await actFn(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
    setter.call(container.querySelector('.qp-select[aria-label="生成模型"]'), 'zai-coding-cn/glm-5.3')
    container.querySelector('.qp-select[aria-label="生成模型"]').dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })

  // 展开生成记录面板：标题行整体是 toggle（jsdom 里没有宿主 primitives，走自绘的 role=button 标题行）
  const toggle = container.querySelector('.qp-gen-head[role="button"]')
  assert.ok(toggle !== null, 'generation toggle row exists')
  assert.equal(toggle.getAttribute('aria-expanded'), 'false', 'toggle row starts collapsed')
  await actFn(async () => { toggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  const afterOpen = container.innerHTML
  assert.ok(afterOpen.includes('qp-gen-list'), 'generation list rendered after toggle')
  assert.equal(toggle.getAttribute('aria-expanded'), 'true', 'toggle row reports expanded')
  assert.ok(afterOpen.includes('qp-gen-chevron'), 'self-drawn chevron rendered without host primitives')
  // 刷新模型列表是带文字的按钮，不再是字符图标
  assert.ok([...container.querySelectorAll('button')].some((b) => b.textContent === '刷新'), 'refresh is a labelled button')
  assert.ok(afterOpen.includes('（叉腰）稳了'), 'generation record text visible')

  // 点开一条记录详情（素材全文来自单条 ?ts= 请求，点击后等它落地再断言）
  const row = container.querySelector('.qp-gen-row')
  assert.ok(row !== null, 'generation row exists')
  assert.equal(row.getAttribute('aria-expanded'), 'false')
  assert.equal(document.getElementById(row.getAttribute('aria-controls')).hidden, true)
  assert.ok(row.lastElementChild.matches('.qp-gen-row-chevron[aria-hidden="true"]'))
  assert.ok(row.lastElementChild.querySelector('svg'))
  // 时间列带月日（MM-dd HH:mm）：记录跨天分散在同一个文件里，只看时分像乱序；
  // 夹具的月、日、时、分都小于 10，验证补零
  assert.equal(row.querySelector('.qp-gen-when')?.textContent ?? '', '09-05 08:07', 'list time column shows MM-dd HH:mm (records span days)')
  assert.equal(row.querySelector('.qp-gen-when-date')?.textContent ?? '', '09-05 ', 'the date part is its own span so narrow panels can hide only it')
  // 轮次与会话列：定位一条记录用的两个短标识
  assert.equal(row.querySelector('.qp-gen-turn')?.textContent ?? '', '第 1 轮', 'list shows the turn column')
  assert.equal(row.querySelector('.qp-gen-session')?.textContent ?? '', 's1', 'list shows a short session tag')
  const allRows = container.querySelectorAll('.qp-gen-row')
  assert.equal(allRows[1]?.querySelector('.qp-gen-session')?.textContent ?? '', 'abcdefgh', 'long session id is trimmed to a stable 8-char tag')
  assert.ok(allRows[2]?.querySelector('.qp-gen-session') === null, 'records without a session render no session cell')
  await actFn(async () => { row.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  const detail = container.innerHTML
  assert.ok(detail.includes('素材正文'), 'record detail expanded')

  assert.equal(row.getAttribute('aria-expanded'), 'true')
  const detailRegion = document.getElementById(row.getAttribute('aria-controls'))
  assert.equal(detailRegion.hidden, false)
  assert.ok(detailRegion.contains(container.querySelector('.qp-gen-detail')))
  const diagnostics = container.querySelector('.qp-gen-diag button')
  assert.equal(diagnostics.textContent, '诊断与日志定位')
  assert.equal(diagnostics.getAttribute('aria-expanded'), 'false')
  assert.equal(container.querySelector('.qp-gen-locate'), null)
  const summary = container.querySelector('dl.qp-gen-summary')
  for (const value of ['zai-coding-cn/glm-5.3-flash', 'auto → low', '10 进 / 2 出 / 共 12', '800 毫秒']) {
    assert.ok(summary.textContent.includes(value))
  }
  assert.equal(container.querySelector('.qp-gen-quote .qp-gen-main').textContent, listRecord.text)
  await actFn(async () => { diagnostics.click() })
  assert.equal(diagnostics.getAttribute('aria-expanded'), 'true')

  // 会话日志定位：详情列出 turn / seq / step / message.id / after 锚点，并给出可复制的定位命令
  const locate = container.querySelector('.qp-gen-locate')
  assert.ok(locate !== null, 'locate block rendered for a record with a session')
  const command = locate.querySelector('.qp-gen-cmd').textContent
  assert.ok(command.includes("-name 's1'"), 'locate command finds the session directory: ' + command)
  assert.ok(command.includes('.seq==105'), 'locate command hits the exact record seq: ' + command)
  assert.ok(command.includes('zstd -dc'), 'locate command decodes the zstd log')
  const copyBtn = locate.querySelector('button[data-copy]')
  assert.ok(copyBtn !== null, 'copy button exists')
  assert.equal(copyBtn.textContent, '复制定位命令')
  const detailText = container.querySelector('.qp-gen-detail').textContent
  const entries = Object.fromEntries([...container.querySelectorAll('.qp-gen-diag-body dt')]
    .map((label) => [label.textContent, label.nextElementSibling.textContent]))
  for (const [label, expected] of Object.entries({
    '轮次': '1', '会话日志 seq': '105', '虚拟步 step': '8', 'message.id': 'quip-s1-1-8-abc',
    '所评论回复的 seq': '102', cacheReadTokens: '3', session: 's1', '结束原因': 'stop',
    'chunk 数': '12', '超时': '阈值 120000 ms', '轮次结束原因': 'completed',
    '宿主版本': '0.2.2-rc.5 · plugin 0.1.0', '模型窗口': '128000 · 默认输出上限 8192',
    '模型公布的等级': 'low、high，默认 high', '配置快照': '长度设置 64 · 带思考 是 · 兜底 开',
    '路由来源': 'session',
  })) {
    assert.equal(entries[label], expected, 'diagnostic field ' + label)
  }
  assert.match(entries['耗时明细'], /首块 210 ms.*写入 2 ms/)
  assert.match(command, /jq/)
  // 合并后的文本字段：详情只有「文本」一项，不再有「结果 / 模型原始输出」两份
  assert.ok(detailText.includes('文本'), 'detail shows the merged text field')
  assert.ok(!detailText.includes('模型原始输出'), 'raw output row is gone')
  assert.ok(!detailText.includes('结果'), 'result row is gone')
  assert.ok(detailText.includes('（叉腰）稳了'), 'detail text is the shown line')
  // 每条记录显示所属文件：行内一处、详情里带完整路径一处
  assert.equal(container.querySelectorAll('.qp-gen-file').length, 1, 'row shows the record file name')
  // 宽面板行内显示时间戳短名，完整路径在悬停提示和诊断区。
  assert.equal(container.querySelector('.qp-gen-file').textContent, '20261124-172100')
  assert.equal(container.querySelector('.qp-gen-file').getAttribute('title'), '/mock/quip/generations/generations-20261124-172100.jsonl')
  assert.ok(detailText.includes('/mock/quip/generations/generations-20261124-172100.jsonl'), 'detail shows the full record path')
  // 「打开记录文件夹」：宿主能打开 → 按钮可用；点击把目录路径交给 session Remote（不带 action = 直接进入目录）
  const openBtn = [...container.querySelectorAll('.qp-gen-head-actions .qp-btn')].find((b) => /打开记录文件夹/.test(b.textContent))
  assert.ok(openBtn !== null, 'open-folder button rendered when the panel is open')
  assert.equal(openBtn.disabled, false, 'open-folder button is enabled when the host can open paths')
  await actFn(async () => { openBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.deepEqual(openedPaths, [{ path: '/mock/quip/generations' }], 'open-folder hands the records dir to session.openWorkspacePath without an action')
  // 保留策略提示：告诉用户不会自动清理、想删就删文件
  assert.match(container.querySelector('.qp-gen-retention').textContent, /永久保存/)
  // jsdom 没有 clipboard：点复制应落到「复制失败，请手动选中复制」而不是抛错
  await actFn(async () => { copyBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  assert.match(copyBtn.textContent, /^复制失败/)
  const previousClipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard')
  let copiedCommand = ''
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true, value: { async writeText(text) { copiedCommand = text } },
  })
  try {
    await actFn(async () => { copyBtn.click() })
    assert.equal(copiedCommand, command)
    assert.equal(copyBtn.getAttribute('data-copy'), 'ok')
  } finally {
    if (previousClipboard === undefined) delete globalThis.navigator.clipboard
    else Object.defineProperty(globalThis.navigator, 'clipboard', previousClipboard)
  }
  await actFn(async () => root.unmount())
}

// ---- 「打开记录文件夹」的宿主入口：0.3+ 的 remote.desktopFiles 与 0.2.x 的 remote.session ----
/** 以自定义 remote 应用插件，返回局部注册表里的设置卡组件（不污染全局 mockCtx 的注册表）。 */
const applySettingsWith = (remote, injectCalls = null, ctxExtras = null) => {
  const registeredLocal = new Map()
  let slotName = ''
  const ctx = {
    effect(setup) { const dispose = setup?.(); return () => dispose?.() },
    on() {},
    remote,
    ...(injectCalls === null ? {} : { inject(deps, callback) { injectCalls.push({ deps, callback }) } }),
    slots: {
      inject(name, callback) { slotName = name; callback() },
      register(options, component) { registeredLocal.set(`${slotName}:${options.id ?? options.key}`, { options, component }) },
    },
    ...(ctxExtras === null ? {} : ctxExtras),
  }
  moduleExports.apply(ctx)
  const settings = registeredLocal.get('plugins.bundle.config:@yulaiz/dsh-quip')?.component
  assert.ok(settings !== undefined, 'settings component registered on the custom remote')
  return settings
}
/** 渲染设置卡并展开生成记录面板，返回容器、root 与「打开记录文件夹」按钮的查找器。 */
const openGenLog = async (settings) => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await actFn(async () => { root.render(React.createElement(settings, {})) })
  await settle()
  const toggle = container.querySelector('.qp-gen-head[role="button"]')
  assert.ok(toggle !== null, 'generation toggle row exists on the custom remote')
  await actFn(async () => { toggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await settle(2)
  const findOpenBtn = () => [...container.querySelectorAll('.qp-gen-head-actions .qp-btn')]
    .find((b) => /打开记录文件夹|已打开|无法打开文件夹/.test(b.textContent))
  return { container, root, findOpenBtn }
}

// ---- 0.3+ 的 remote.desktopFiles：没有 session 回退能力时也照常打开记录目录 ----
{
  const desktopOpenCalls = []
  const settings = applySettingsWith({
    desktopFiles: {
      canOpen: async () => ({ ok: true, value: true }),
      open: async (request) => { desktopOpenCalls.push(request); return { ok: true, value: { opened: true } } },
    },
    session: {},
  })
  const { container, root, findOpenBtn } = await openGenLog(settings)
  try {
    const openBtn = findOpenBtn()
    assert.ok(openBtn !== undefined, 'open-folder button rendered on the desktopFiles path')
    assert.equal(openBtn.disabled, false, 'desktopFiles.canOpen ok enables the button without any session fallback')
    await actFn(async () => { openBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(2)
    assert.deepEqual(desktopOpenCalls, [{ path: '/mock/quip/generations' }], 'desktopFiles.open receives the records dir')
    assert.match(findOpenBtn().textContent, /已打开/, 'the button settles into the opened state')
  } finally {
    await actFn(async () => root.unmount())
    container.remove()
  }
}

// ---- 两种入口并存时优先 remote.desktopFiles，不碰旧 remote.session ----
{
  const desktopOpenCalls = []
  const sessionCalls = { canOpen: 0, open: 0 }
  const settings = applySettingsWith({
    desktopFiles: {
      canOpen: async () => ({ ok: true, value: true }),
      open: async (request) => { desktopOpenCalls.push(request); return { ok: true, value: { opened: true } } },
    },
    session: {
      canOpenWorkspacePath: async () => { sessionCalls.canOpen += 1; return { ok: true, value: true } },
      openWorkspacePath: async () => { sessionCalls.open += 1; return { ok: true, value: { opened: true } } },
    },
  })
  const { container, root, findOpenBtn } = await openGenLog(settings)
  try {
    const openBtn = findOpenBtn()
    assert.equal(openBtn.disabled, false, 'the button is enabled while both entry points exist')
    await actFn(async () => { openBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(2)
    assert.deepEqual(desktopOpenCalls, [{ path: '/mock/quip/generations' }], 'desktopFiles wins over the session fallback')
    assert.equal(sessionCalls.canOpen, 0, 'the legacy session probe stays untouched')
    assert.equal(sessionCalls.open, 0, 'legacy session.openWorkspacePath stays untouched')
  } finally {
    await actFn(async () => root.unmount())
    container.remove()
  }
}

// ---- desktopFiles 异步迟到就绪与撤下：inject 订阅驱动按钮自动启用/禁用 ----
{
  const desktopOpenCalls = []
  const injectCalls = []
  const childDisposes = []
  const remote = {}
  const settings = applySettingsWith(remote, injectCalls)
  const { container, root, findOpenBtn } = await openGenLog(settings)
  try {
    const initial = findOpenBtn()
    assert.ok(initial !== undefined, 'open-folder button rendered before desktopFiles arrives')
    assert.equal(initial.disabled, true, 'the button starts disabled while desktopFiles is absent')
    assert.equal(injectCalls.length, 1, 'the desktopFiles watch subscription is registered once')
    assert.deepEqual(injectCalls[0].deps, ['remote.desktopFiles'], 'the optional inject targets remote.desktopFiles only')

    // desktopFiles 异步迟到就绪：宿主以子作用域重新触发 inject 回调
    remote.desktopFiles = {
      canOpen: async () => ({ ok: true, value: true }),
      open: async (request) => { desktopOpenCalls.push(request); return { ok: true, value: { opened: true } } },
    }
    await actFn(async () => {
      injectCalls[0].callback({
        effect(setup) {
          const dispose = setup?.()
          childDisposes.push(dispose)
        },
      })
    })
    await settle(2)
    const late = findOpenBtn()
    assert.equal(late.disabled, false, 'a late desktopFiles readiness enables the button')
    await actFn(async () => { late.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(2)
    assert.deepEqual(desktopOpenCalls, [{ path: '/mock/quip/generations' }], 'the late opener opens the records dir')

    // 宿主撤下 desktopFiles：子作用域 dispose 触发监听，探测重跑后按钮回到禁用
    await actFn(async () => {
      delete remote.desktopFiles
      for (const dispose of childDisposes) dispose?.()
    })
    await settle(2)
    assert.equal(findOpenBtn().disabled, true, 'a withdrawn desktopFiles disables the button again')
  } finally {
    await actFn(async () => root.unmount())
    container.remove()
  }
}

// ---- Cordis 访问拦截约束：父作用域 proxy 直读 remote.desktopFiles 必须抛 without inject ----
// 0.3+ 宿主的 remote 是 Cordis proxy：插件侧只能经 ctx.get('remote.desktopFiles')
// 或子作用域注入拿到可选服务，任何直读都会抛出真实异常文案。每个场景都用计数代理
// 模拟该拦截，结束后断言全程零违规（forbiddenAccess === 0）。
{
  const makeForbiddenRemote = (countForbidden, target = {}) => new Proxy(target, {
    get(t, prop) {
      if (prop === 'desktopFiles') {
        countForbidden()
        throw new Error('cannot get property "remote.desktopFiles" without inject')
      }
      return t[prop]
    },
  })
  const desktopServiceOf = (openCalls) => ({
    canOpen: async () => ({ ok: true, value: true }),
    open: async (request) => { openCalls.push(request); return { ok: true, value: { opened: true } } },
  })

  // ---- 0.3.x 初始已注册：挂载即可用，ctx.get 正向供服务，全程不碰父作用域 proxy ----
  {
    let forbiddenAccess = 0
    const desktopOpenCalls = []
    const desktopFilesService = desktopServiceOf(desktopOpenCalls)
    const remote = makeForbiddenRemote(() => { forbiddenAccess += 1 })
    const injectCalls = []
    const settings = applySettingsWith(remote, injectCalls, {
      get(name) { return name === 'remote.desktopFiles' ? desktopFilesService : undefined },
    })
    const { container, root, findOpenBtn } = await openGenLog(settings)
    try {
      assert.equal(injectCalls.length, 1, 'the optional inject subscription is registered once on 0.3+ hosts')
      assert.deepEqual(injectCalls[0].deps, ['remote.desktopFiles'], 'the optional inject targets remote.desktopFiles only')
      const openBtn = findOpenBtn()
      assert.ok(openBtn !== undefined, 'the open-folder button renders without any access error')
      assert.equal(openBtn.disabled, false, 'ctx.get-backed desktopFiles enables the button at mount time')
      await actFn(async () => { openBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
      await settle(2)
      assert.deepEqual(desktopOpenCalls, [{ path: '/mock/quip/generations' }], 'desktopFiles.open receives the records dir')
      assert.match(findOpenBtn().textContent, /已打开/, 'the button settles into the opened state')
    } finally {
      await actFn(async () => root.unmount())
      container.remove()
    }
    assert.equal(forbiddenAccess, 0, 'mounting and opening never reads remote.desktopFiles off the parent proxy')
  }

  // ---- 0.3.x 初始未注册 → 异步迟到注册 → 撤下：注入快照驱动启用/禁用 ----
  {
    let forbiddenAccess = 0
    const desktopOpenCalls = []
    let registeredService = undefined
    const remote = makeForbiddenRemote(() => { forbiddenAccess += 1 })
    const injectCalls = []
    const childDisposes = []
    const settings = applySettingsWith(remote, injectCalls, {
      get(name) { return name === 'remote.desktopFiles' ? registeredService : undefined },
    })
    const { container, root, findOpenBtn } = await openGenLog(settings)
    try {
      const initial = findOpenBtn()
      assert.ok(initial !== undefined, 'the open-folder button renders before the service registers')
      assert.equal(initial.disabled, true, 'the button starts disabled while ctx.get returns nothing')
      assert.equal(injectCalls.length, 1, 'the desktopFiles watch subscription is registered once')
      assert.deepEqual(injectCalls[0].deps, ['remote.desktopFiles'], 'the optional inject targets remote.desktopFiles only')

      // 服务迟到注册：宿主把服务挂进服务表，并以子作用域重新执行 inject 回调
      registeredService = desktopServiceOf(desktopOpenCalls)
      await actFn(async () => {
        injectCalls[0].callback({
          get(name) { return name === 'remote.desktopFiles' ? registeredService : undefined },
          effect(setup) { const dispose = setup?.(); childDisposes.push(dispose) },
        })
      })
      await settle(2)
      const late = findOpenBtn()
      assert.equal(late.disabled, false, 'a late registration enables the button via the injected child scope')
      await actFn(async () => { late.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
      await settle(2)
      assert.deepEqual(desktopOpenCalls, [{ path: '/mock/quip/generations' }], 'the late opener opens the records dir')

      // 服务撤下：宿主移除服务并 dispose 子作用域，按钮回到禁用
      await actFn(async () => {
        registeredService = undefined
        for (const dispose of childDisposes) dispose?.()
      })
      await settle(2)
      assert.equal(findOpenBtn().disabled, true, 'withdrawing the service disables the button again')
    } finally {
      await actFn(async () => root.unmount())
      container.remove()
    }
    assert.equal(forbiddenAccess, 0, 'registration and withdrawal never read remote.desktopFiles off the parent proxy')
  }

  // ---- 0.2.x 回退：ctx.get 恒空、无 ctx.inject，remote.session 承担打开能力 ----
  {
    let forbiddenAccess = 0
    const sessionOpenCalls = []
    const remote = makeForbiddenRemote(() => { forbiddenAccess += 1 }, {
      session: {
        canOpenWorkspacePath: async () => ({ ok: true, value: true }),
        openWorkspacePath: async (request) => { sessionOpenCalls.push(request); return { ok: true, value: { opened: true } } },
      },
    })
    const settings = applySettingsWith(remote, null, {
      get() { return undefined },
    })
    const { container, root, findOpenBtn } = await openGenLog(settings)
    try {
      const openBtn = findOpenBtn()
      assert.ok(openBtn !== undefined, 'the open-folder button renders on the 0.2.x fallback path')
      assert.equal(openBtn.disabled, false, 'remote.session fallback enables the button')
      await actFn(async () => { openBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
      await settle(2)
      assert.deepEqual(sessionOpenCalls, [{ path: '/mock/quip/generations' }], 'the session fallback opens the records dir')
      assert.match(findOpenBtn().textContent, /已打开/, 'the button settles into the opened state')
    } finally {
      await actFn(async () => root.unmount())
      container.remove()
    }
    assert.equal(forbiddenAccess, 0, 'the session fallback never reads remote.desktopFiles off the parent proxy')
  }
}

// ---- 新契约：展开即请求、单条全文按需缓存、刷新记录、详情新字段、设置卡新控件 ----
{
  fetchCalls.length = 0
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })

  await actFn(async () => { container.querySelector('.qp-adv-head').click() })
  // 设置卡新控件：超时数字输入（初值来自 /status config）与脱敏开关（默认开）
  const timeoutInput = container.querySelector('input[type="number"][aria-label="生成超时"]')
  assert.ok(timeoutInput !== null, 'timeout number input rendered')
  assert.equal(timeoutInput.value, '120', 'timeout input reflects the status config')
  assert.equal(timeoutInput.getAttribute('min'), '5', 'timeout input has min=5')
  assert.equal(timeoutInput.getAttribute('max'), '600', 'timeout input has max=600')
  const redactToggle = container.querySelector('[role="switch"][aria-label="素材脱敏"]')
  assert.ok(redactToggle !== null, 'redact toggle rendered')
  assert.equal(redactToggle.getAttribute('aria-checked'), 'true', 'redact toggle defaults on')

  const listCalls = () => fetchCalls.filter((u) => u.includes('/generations') && !u.includes('ts='))
  const detailCalls = () => fetchCalls.filter((u) => u.includes('/generations') && u.includes('ts='))

  // 展开面板：列表请求（不带 ts=）恰好 1 次
  const toggle = container.querySelector('.qp-gen-head[role="button"]')
  assert.ok(toggle !== null, 'generation toggle row exists')
  await actFn(async () => { toggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.equal(listCalls().length, 1, 'first expand requests the list exactly once')

  // 收起再展开：列表请求共 2 次（展开即请求，不再只在首次展开请求）
  await actFn(async () => { toggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { toggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.equal(listCalls().length, 2, 'collapse + expand requests the list again')

  // 「刷新记录」按钮在标题行动作区，与「打开记录文件夹」并列
  const refreshRecordsBtn = [...container.querySelectorAll('.qp-gen-head-actions .qp-btn')]
    .find((b) => b.textContent === '刷新记录')
  assert.ok(refreshRecordsBtn !== undefined, 'refresh-records button sits in the head actions')

  // 点开一行：单条全文请求（带 session 与 ts）恰好 1 次，详情渲染全文与新字段
  const row = container.querySelector('.qp-gen-row')
  assert.ok(row !== null, 'generation row exists')
  await actFn(async () => { row.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.equal(detailCalls().length, 1, 'opening a row requests the full record once')
  assert.ok(detailCalls()[0].includes('session=s1'), 'detail request carries the session: ' + detailCalls()[0])
  assert.ok(detailCalls()[0].includes(`ts=${recordTs}`), 'detail request carries the record ts: ' + detailCalls()[0])
  const detailText = container.querySelector('.qp-gen-detail').textContent
  for (const hidden of ['stop', '0.2.2-rc.5', '128000', 'cacheReadTokens']) {
    assert.ok(!detailText.includes(hidden), 'diagnostics starts collapsed: ' + hidden)
  }
  for (const expected of ['素材正文', '先想想这轮干了啥', '（叉腰）稳了', 'auto → low', '已脱敏']) {
    assert.ok(detailText.includes(expected), `full detail shows ${expected}: ${detailText.slice(0, 300)}`)
  }

  // 收起该行再展开：用缓存，单条请求不再增加
  await actFn(async () => { row.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  assert.equal(row.getAttribute('aria-expanded'), 'false')
  assert.equal(document.getElementById(row.getAttribute('aria-controls')).hidden, true)
  await actFn(async () => { row.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.equal(detailCalls().length, 1, 're-expanding the same row serves the cache')
  assert.ok(container.querySelector('.qp-gen-detail').textContent.includes('素材正文'), 'cached detail still renders the material')

  // 收起该行，点「刷新记录」：列表 +1；再展开该行：单条 +1（缓存已被清空）
  await actFn(async () => { row.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { refreshRecordsBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.equal(listCalls().length, 3, 'refresh records re-requests the list')
  await actFn(async () => { container.querySelector('.qp-gen-row').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.equal(detailCalls().length, 2, 'cleared cache makes the next expand refetch the full record')

  await actFn(async () => root.unmount())
}

// ---- 保存设置：POST body 带上 timeoutSeconds 与 redact ----
{
  postBodies.length = 0
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  const saveButton = [...container.querySelectorAll('button')].find((b) => b.textContent === '保存')
  assert.ok(saveButton !== undefined, 'save button found')
  await actFn(async () => { container.querySelector('.qp-adv-head').click() })
  // 超时输入中间态：清空输入框要保留空串（Number('') 是 0，不能把框顶成 0 再出现「05」）
  const timeoutInput = container.querySelector('input[type="number"][aria-label="生成超时"]')
  assert.ok(timeoutInput !== null, 'timeout input found in the save block')
  await changeValue(timeoutInput, '')
  assert.equal(timeoutInput.value, '', 'cleared timeout input keeps the empty string mid-state')
  // 空串点保存：Number('') || 120 落回默认 120
  await actFn(async () => { saveButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.equal(postBodies.length, 1, 'save POST captured once')
  const sentConfig = postBodies[0]?.body?.config
  assert.equal(sentConfig?.timeoutSeconds, 120, 'save sends timeoutSeconds')
  assert.equal(sentConfig?.redact, true, 'save sends redact')
  await actFn(async () => root.unmount())
}

// ---- 列表加载失败 → 失败提示；「刷新记录」就是重试 ----
{
  fetchCalls.length = 0
  failListOnce = true
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  const toggle = container.querySelector('.qp-gen-head[role="button"]')
  await actFn(async () => { toggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.match(container.querySelector('.qp-gen-empty[role="status"]').textContent, /读取失败/)
  const refreshRecordsBtn = [...container.querySelectorAll('.qp-gen-head-actions .qp-btn')]
    .find((b) => b.textContent === '刷新记录')
  assert.ok(refreshRecordsBtn !== undefined, 'refresh-records button stays available on failure')
  await actFn(async () => { refreshRecordsBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.ok(container.querySelector('.qp-gen-list') !== null, 'retrying via refresh shows the list again')
  await actFn(async () => root.unmount())
}

// ---- 冷加载与空列表共用状态容器 ----
{
  let finishList
  pendingGenerationList = new Promise((resolve) => { finishList = resolve })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle()
    await actFn(async () => { container.querySelector('.qp-gen-head').click() })
    assert.match(container.querySelector('.qp-gen-empty[role="status"]').textContent, /读取中/)
    await actFn(async () => { finishList([]) })
    assert.match(container.querySelector('.qp-gen-empty[role="status"]').textContent, /还没有生成记录/)
    assert.equal(container.querySelector('.qp-gen-retention'), null)
  } finally {
    pendingGenerationList = null
    await actFn(async () => root.unmount())
    container.remove()
  }
}

// ---- 失败记录的核心摘要、错误高亮与素材在诊断区展开前可见 ----
{
  const savedList = { ...listRecord }
  const savedList2 = { ...listRecord2 }
  const savedFull = { ...fullRecord }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    const failure = { source: 'fallback', outcome: 'timeout', error: '生成超时', outputLanguage: 'auto', effectiveLanguage: 'zh' }
    Object.assign(listRecord, failure)
    Object.assign(listRecord2, { source: 'error', outcome: 'error', text: '', error: '模型调用失败' })
    Object.assign(fullRecord, failure, { failure: { code: 'LLM_TIMEOUT', message: 'Request timed out', status: 504 } })
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle()
    await actFn(async () => { container.querySelector('.qp-gen-head').click() })
    await settle()
    const rows = container.querySelectorAll('.qp-gen-row')
    const row = rows[0]
    assert.equal(row.querySelector('[data-outcome="timeout"]').getAttribute('title'), '生成超时')
    assert.equal(rows[1].querySelector('.qp-gen-text').textContent, '模型调用失败', 'failed row with empty text falls back to error summary')
    await actFn(async () => { row.click() })
    await settle()
    const detail = container.querySelector('.qp-gen-detail')
    assert.deepEqual([...detail.children].map((node) => node.className),
      ['qp-gen-quote', 'qp-gen-kv qp-gen-summary', 'qp-gen-error', 'qp-gen-process', 'qp-gen-diag'])
    assert.match(detail.querySelector('.qp-gen-summary').textContent, /结局超时.*目标输出语言auto → zh/)
    assert.match(detail.querySelector('.qp-gen-error').textContent, /生成超时.*LLM_TIMEOUT\s+Request timed out · HTTP 504/)
    assert.match(detail.querySelector('.qp-gen-process').textContent, /素材（已脱敏）素材正文/)
    assert.equal(detail.querySelector('.qp-gen-diag button').getAttribute('aria-expanded'), 'false')
    assert.equal(detail.querySelector('.qp-gen-diag-body'), null)
    // 无生成正文（text === ''）的失败记录展开后不渲染空引用块，直接展示摘要与错误块
    await actFn(async () => { rows[1].click() })
    await settle()
    const emptyDetail = rows[1].parentElement.querySelector('.qp-gen-detail')
    assert.equal(emptyDetail.querySelector('.qp-gen-quote'), null, 'empty failed text omits empty quote block')
    assert.match(emptyDetail.querySelector('.qp-gen-error').textContent, /模型调用失败/)
  } finally {
    for (const field of ['outcome', 'outputLanguage', 'effectiveLanguage']) {
      delete listRecord[field]
      delete fullRecord[field]
    }
    delete listRecord2.outcome
    Object.assign(listRecord, savedList)
    Object.assign(listRecord2, savedList2)
    Object.assign(fullRecord, savedFull)
    await actFn(async () => root.unmount())
    container.remove()
  }
}

// ---- 单条全文请求失败 → 详情显示失败提示，不抛错；收起再展开即重试 ----
{
  fetchCalls.length = 0
  failDetailOnce = true
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { container.querySelector('.qp-gen-head[role="button"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  const row = container.querySelector('.qp-gen-row')
  await actFn(async () => { row.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.ok(container.querySelector('.qp-gen-detail').textContent.includes('读取失败'), 'failed detail shows the failure hint')
  // 失败不进缓存：收起再展开同一行会重新请求（这次成功）
  await actFn(async () => { row.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { row.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.ok(container.querySelector('.qp-gen-detail').textContent.includes('素材正文'), 're-expanding retries and renders the full record')
  await actFn(async () => root.unmount())
}

// ---- 未脱敏记录：素材块标题变为「未脱敏」 ----
{
  fullRecord.redacted = false
  try {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
    await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
    await actFn(async () => { container.querySelector('.qp-gen-head[role="button"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
    await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
    await actFn(async () => { container.querySelector('.qp-gen-row').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
    await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
    const detailText = container.querySelector('.qp-gen-detail').textContent
    assert.ok(detailText.includes('素材（未脱敏）'), 'unredacted record labels the material block')
    assert.ok(!detailText.includes('素材（已脱敏）'), 'redacted label is replaced for unredacted records')
    await actFn(async () => root.unmount())
  } finally {
    fullRecord.redacted = true
  }
}

// ---- 竞态防护：刷新记录后，旧的在途单条响应返回时被代数号丢弃 ----
{
  fetchCalls.length = 0
  staleDetailServed = false
  let releaseStale
  staleDetailPromise = new Promise((resolve) => { releaseStale = resolve })
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  const listCalls = () => fetchCalls.filter((u) => u.includes('/generations') && !u.includes('ts='))
  const detailCalls = () => fetchCalls.filter((u) => u.includes('/generations') && u.includes('ts='))

  await actFn(async () => { container.querySelector('.qp-gen-head[role="button"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })

  // 点开一行：第一次单条请求被钩子挂起（在途），详情显示「读取中」
  const row = container.querySelector('.qp-gen-row')
  assert.ok(row !== null, 'generation row exists')
  await actFn(async () => { row.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.equal(detailCalls().length, 1, 'stale-gated detail request is in flight')
  assert.ok(container.querySelector('.qp-gen-detail').textContent.includes('读取中'), 'detail shows loading while the stale request hangs')

  // 行保持展开，点「刷新记录」：列表 +1；在途标记随代数号一并作废 → 该行立刻重发单条请求（第二次，正常返回）
  const refreshRecordsBtn = [...container.querySelectorAll('.qp-gen-head-actions .qp-btn')]
    .find((b) => b.textContent === '刷新记录')
  assert.ok(refreshRecordsBtn !== undefined, 'refresh-records button rendered')
  await actFn(async () => { refreshRecordsBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.equal(listCalls().length, 2, 'refresh records re-requests the list')
  assert.equal(detailCalls().length, 2, 'refresh invalidates the in-flight marker so the open row refetches')
  assert.ok(container.querySelector('.qp-gen-detail').textContent.includes('素材正文'), 'the fresh response renders the material')

  // 释放第一次旧 promise：携带内容不同的过期假全文
  await actFn(async () => { releaseStale({ generations: [{ ...fullRecord, material: '过期结果' }] }) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  const detailText = container.querySelector('.qp-gen-detail').textContent
  assert.ok(!detailText.includes('过期结果'), 'stale response is dropped by the epoch guard')
  assert.ok(detailText.includes('素材正文'), 'the fresh material stays rendered after the stale one resolves')

  // 收起再展开该行：缓存里是第二次的结果，不再发请求
  await actFn(async () => { row.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { row.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.equal(detailCalls().length, 2, 'cache holds the fresh record; re-expand adds no request')
  assert.ok(container.querySelector('.qp-gen-detail').textContent.includes('素材正文'), 'cached detail keeps the fresh material')

  await actFn(async () => root.unmount())
  staleDetailPromise = null
}

// ---- 等待态按 host 状态帧驱动：generating / done / quip 帧的确定迁移 ----
{
  watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
  try {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    // 轮次结束已 10 秒：超出 SSE 连通时的 3 秒小窗——只有 generating 帧能点亮占位
    const turn2 = { turn: 2, end: { time: Date.now() - 10_000, data: { reason: { kind: 'completed' } } }, status: 'closed' }
    await actFn(async () => {
      root.render(React.createElement(tailEntry.component, { sessionId: 's-gen', turn: turn2, seq: 10, openFile: () => {} }))
    })
    await settle()
    const es = esInstances.find(
      (instance) => new URL(instance.url, 'http://127.0.0.1').searchParams.get('session') === 's-gen',
    )
    assert.ok(es !== undefined, 'normal session opens the watch stream')
    // 连接建立（真实 EventSource 连上即触发 onopen）：此后占位由状态帧驱动，窗口收窄到 3 秒
    await actFn(async () => { es.onopen?.() })
    await settle(1)
    assert.ok(!container.innerHTML.includes('data-quip-waiting'), 'no placeholder before the generating frame arrives')
    await actFn(async () => { es.emit({ state: 'generating', turn: 2 }) })
    assert.ok(container.innerHTML.includes('data-quip-waiting="true"'), 'generating frame shows the placeholder')
    await actFn(async () => { es.emit({ state: 'done', turn: 2 }) })
    assert.ok(!container.innerHTML.includes('data-quip-waiting'), 'done frame hides the placeholder')
    await actFn(async () => { es.emit({ turn: 2, text: '（挑眉）这轮稳了', time: Date.now() }) })
    assert.ok(container.textContent.includes('（挑眉）这轮稳了'), 'quip frame renders the text')
    assert.ok(!container.innerHTML.includes('data-quip-waiting'), 'placeholder never comes back once the quip arrived')
    await actFn(async () => root.unmount())
  } finally {
    watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
  }
}

// ---- SSE 连通后的短窗：只兜 turn/end 到 generating 帧之间的间隙，不硬撑长耗时 ----
{
  watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
  try {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const turn9 = { turn: 9, end: { time: Date.now() - 5_000, data: { reason: { kind: 'completed' } } }, status: 'closed' }
    await actFn(async () => {
      root.render(React.createElement(tailEntry.component, { sessionId: 's-gap', turn: turn9, seq: 10, openFile: () => {} }))
    })
    await settle()
    const es = esInstances.find((instance) => instance.url.includes('session=s-gap'))
    assert.ok(es !== undefined, 'gap session opens the watch stream')
    await actFn(async () => { es.onopen?.() })
    await settle(1)
    assert.ok(!container.innerHTML.includes('data-quip-waiting'), 'live 3s window does not stretch to the old 15s window')
    // 刚结束 1 秒的轮次仍在小窗内：帧间隙里给占位
    const turnFresh = { turn: 10, end: { time: Date.now() - 1_000, data: { reason: { kind: 'completed' } } }, status: 'closed' }
    await actFn(async () => {
      root.render(React.createElement(tailEntry.component, { sessionId: 's-gap', turn: turnFresh, seq: 11, openFile: () => {} }))
    })
    await settle()
    assert.ok(container.innerHTML.includes('data-quip-waiting="true"'), 'live 3s window covers the frame gap right after the turn ends')
    await actFn(async () => root.unmount())
  } finally {
    watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
  }
}

// ---- SSE 不可用（降级轮询）时回退 15 秒窗口：现状行为保留 ----
{
  watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
  const intervals = new Map()
  const setIntervalNormally = globalThis.setInterval
  const clearIntervalNormally = globalThis.clearInterval
  globalThis.setInterval = (callback, delay) => {
    const handle = Symbol('SSE polling')
    intervals.set(handle, { callback, delay })
    return handle
  }
  globalThis.clearInterval = (handle) => {
    if (typeof handle === 'symbol') intervals.delete(handle)
    else clearIntervalNormally(handle)
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    // 结束 6 秒：3 秒小窗已过、15 秒窗口内——SSE 失败后才该显示
    const turn8 = { turn: 8, end: { time: Date.now() - 6_000, data: { reason: { kind: 'completed' } } }, status: 'closed' }
    await actFn(async () => {
      root.render(React.createElement(tailEntry.component, { sessionId: 's-degraded', turn: turn8, seq: 10, openFile: () => {} }))
    })
    await settle()
    const es = esInstances.find((instance) => instance.url.includes('session=s-degraded'))
    assert.ok(es !== undefined, 'degraded session opens the watch stream first')
    // 先连上（streamLive=true，3 秒小窗已过 → 不占位），再失败降级 → 15 秒窗口兜住
    await actFn(async () => { es.onopen?.() })
    await settle(1)
    assert.ok(!container.innerHTML.includes('data-quip-waiting'), 'live session does not stretch the window past 3s')
    assert.equal(intervals.size, 0, 'polling has not started while SSE is healthy')
    await actFn(async () => { es.failClosed() })
    await settle()
    assert.ok(container.innerHTML.includes('data-quip-waiting="true"'), 'degraded polling keeps the 15s fallback window')
    assert.equal(intervals.size, 1)
    const [poll] = intervals.values()
    assert.equal(poll.delay, 8_000)
    const reads = () => fetchCalls.filter((url) => url.includes('/quips?session=s-degraded')).length
    const previousReads = reads()
    watchQuips = [{ turn: 8, text: '轮询取回的新尾注' }]
    await actFn(async () => poll.callback())
    await settle()
    assert.equal(reads(), previousReads + 1)
    assert.ok(container.textContent.includes('轮询取回的新尾注'))
    assert.equal(container.querySelector('[data-quip-waiting]'), null)
  } finally {
    try {
      await actFn(async () => root.unmount())
    } finally {
      globalThis.setInterval = setIntervalNormally
      globalThis.clearInterval = clearIntervalNormally
      watchQuips = []
      container.remove()
    }
    watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
  }
  assert.equal(intervals.size, 0, 'unmount clears the polling interval')
}

// ---- 结束原因与 watch 门控：aborted / enabled ----
{
  const turnAborted = { turn: 5, end: { time: Date.now(), data: { reason: { kind: 'aborted' } } }, status: 'closed' }
  // aborted + includeInterrupted false：不占位
  watchFixture = { enabled: true, subagent: false, includeInterrupted: false, generating: [] }
  const offContainer = document.createElement('div')
  document.body.appendChild(offContainer)
  const offRoot = createRoot(offContainer)
  await actFn(async () => {
    offRoot.render(React.createElement(tailEntry.component, { sessionId: 's-aborted-off', turn: turnAborted, seq: 10, openFile: () => {} }))
  })
  await settle()
  assert.ok(!offContainer.innerHTML.includes('data-quip-waiting'), 'aborted turn stays quiet when includeInterrupted is off')
  await actFn(async () => offRoot.unmount())
  // aborted + includeInterrupted true：占位
  watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
  const onContainer = document.createElement('div')
  document.body.appendChild(onContainer)
  const onRoot = createRoot(onContainer)
  await actFn(async () => {
    onRoot.render(React.createElement(tailEntry.component, { sessionId: 's-aborted-on', turn: turnAborted, seq: 10, openFile: () => {} }))
  })
  await settle()
  assert.ok(onContainer.innerHTML.includes('data-quip-waiting="true"'), 'aborted turn waits when includeInterrupted is on')
  await actFn(async () => onRoot.unmount())
  // enabled false：总开关关闭，即使刚结束的 completed 轮次也不占位
  watchFixture = { enabled: false, subagent: false, includeInterrupted: true, generating: [] }
  const offWatchContainer = document.createElement('div')
  document.body.appendChild(offWatchContainer)
  const offWatchRoot = createRoot(offWatchContainer)
  const turn6 = { turn: 6, end: { time: Date.now(), data: { reason: { kind: 'completed' } } }, status: 'closed' }
  await actFn(async () => {
    offWatchRoot.render(React.createElement(tailEntry.component, { sessionId: 's-off', turn: turn6, seq: 10, openFile: () => {} }))
  })
  await settle()
  assert.ok(!offWatchContainer.innerHTML.includes('data-quip-waiting'), 'disabled watch keeps the placeholder away')
  await actFn(async () => offWatchRoot.unmount())
  watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
}

// ---- 子代理会话：不占位、不建 SSE、不启动轮询 ----
{
  watchFixture = { enabled: true, subagent: true, includeInterrupted: false, generating: [4] }
  const intervalMs = []
  const originalSetInterval = globalThis.setInterval
  globalThis.setInterval = (fn, ms, ...rest) => { intervalMs.push(ms); return originalSetInterval(fn, ms, ...rest) }
  try {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const turn4 = { turn: 4, end: { time: Date.now(), data: { reason: { kind: 'completed' } } }, status: 'closed' }
    await actFn(async () => {
      root.render(React.createElement(tailEntry.component, { sessionId: 's-sub', turn: turn4, seq: 10, openFile: () => {} }))
    })
    await settle()
    assert.ok(!container.innerHTML.includes('data-quip-waiting'), 'subagent session shows no placeholder')
    assert.equal(esInstances.filter((instance) => instance.url.includes('session=s-sub')).length, 0, 'subagent session opens no EventSource')
    assert.equal(intervalMs.length, 0, 'subagent session starts no polling interval')
    await actFn(async () => root.unmount())
  } finally {
    globalThis.setInterval = originalSetInterval
    watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
  }
}

// ---- 页面加载时 watch.generating 已有该 turn：refresh 恢复 pending → 占位 ----
{
  watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [7] }
  try {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    // 结束已 20 秒（超出 15 秒兜底窗口）：占位只能来自 refresh 恢复的 pending
    const turn7 = { turn: 7, end: { time: Date.now() - 20_000, data: { reason: { kind: 'completed' } } }, status: 'closed' }
    await actFn(async () => {
      root.render(React.createElement(tailEntry.component, { sessionId: 's-restore', turn: turn7, seq: 10, openFile: () => {} }))
    })
    await settle()
    assert.ok(container.innerHTML.includes('data-quip-waiting="true"'), 'restores pending from watch.generating on load')
    await actFn(async () => root.unmount())
  } finally {
    watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
  }
}

// ---- done 帧把轮次记为已落定：即使仍在窗口内也不再占位 ----
{
  watchFixture = { enabled: false, subagent: false, includeInterrupted: true, generating: [] }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const staleRead = Promise.withResolvers()
  try {
    // 刚结束 0.5 秒：正常时间窗内没有 done 帧会显示占位
    const tailFor = (turn) => container.querySelector(`[data-quip-turn="${turn}"]`)
    await actFn(async () => {
      root.render([10, 11, 12, 13].map((turn) => React.createElement(tailEntry.component, {
        key: turn,
        sessionId: 's-settled',
        turn: { turn, end: { time: Date.now() - (turn === 13 ? 20_000 : 500), data: { reason: { kind: 'completed' } } }, status: 'closed' },
        seq: turn,
        openFile: () => {},
      })))
    })
    await settle()
    const es = esInstances.find((instance) => instance.url.includes('session=s-settled'))
    assert.ok(es !== undefined, 'settled session opens the watch stream')
    assert.ok(!container.querySelector('[data-quip-waiting]'), 'the watch fixture disables waiting before reconnect')
    watchFixture = { ...watchFixture, enabled: true }
    await actFn(async () => { es.onopen?.() })
    await settle(1)
    assert.equal(tailFor(11)?.hasAttribute('data-quip-waiting'), true, 'freshly ended turn initially waits')
    await actFn(async () => { es.emit({ state: 'done', turn: 11 }) })
    assert.equal(tailFor(11), null, 'done frame hides the placeholder inside the wait window')
    await actFn(async () => {
      es.emit({ turn: 10, text: '回退点之前的尾注' })
      es.emit({ turn: 11, text: '旧分支第十一轮' })
      es.emit({ state: 'done', turn: 12 })
      es.emit({ turn: 12, text: '旧分支第十二轮' })
      es.emit({ state: 'generating', turn: 13 })
    })
    assert.match(tailFor(10).textContent, /回退点之前的尾注/)
    assert.match(tailFor(11).textContent, /旧分支第十一轮/)
    assert.match(tailFor(12).textContent, /旧分支第十二轮/)
    assert.equal(tailFor(13)?.hasAttribute('data-quip-waiting'), true, 'older turn waits only while pending')

    pendingSettledRead = staleRead.promise
    const readsBefore = fetchCalls.length
    await actFn(async () => { es.onopen?.() })
    assert.equal(fetchCalls.length, readsBefore + 1, 'reconnect has a refresh awaiting its response')
    await actFn(async () => { es.emit({ state: 'rewind', turn: 11 }) })
    assert.match(tailFor(10).textContent, /回退点之前的尾注/)
    assert.doesNotMatch(container.textContent, /旧分支第十[一二]轮/)
    assert.equal(tailFor(11)?.hasAttribute('data-quip-waiting'), true, 'rewind clears the settled state at the rewind point')
    assert.equal(tailFor(12)?.hasAttribute('data-quip-waiting'), true, 'rewind clears the next turn’s settled state')
    assert.equal(tailFor(13), null, 'rewind clears the later turn’s pending state')
    await actFn(async () => {
      staleRead.resolve({
        quips: [{ turn: 11, text: '刷新响应里的旧尾注' }],
        watch: watchFixture,
      })
    })
    assert.doesNotMatch(container.textContent, /刷新响应里的旧尾注/)
    assert.match(tailFor(10).textContent, /回退点之前的尾注/, 'rewind invalidates the pending refresh snapshot')
    await actFn(async () => { es.emit({ state: 'done', turn: 11 }) })
    assert.equal(tailFor(11), null)
    await actFn(async () => { es.emit({ state: 'generating', turn: 11 }) })
    assert.equal(tailFor(11)?.hasAttribute('data-quip-waiting'), true, 'same-turn generation clears the earlier done state')
    await actFn(async () => { es.emit({ turn: 11, text: '这一轮已有尾注' }) })
    assert.match(tailFor(11).textContent, /这一轮已有尾注/)
    await actFn(async () => { es.emit({ state: 'generating', turn: 11 }) })
    assert.doesNotMatch(container.textContent, /这一轮已有尾注/)
    assert.equal(tailFor(11)?.hasAttribute('data-quip-waiting'), true, 'generating replaces an existing tail immediately')
  } finally {
    pendingSettledRead = undefined
    staleRead.resolve({ quips: [] })
    await actFn(async () => root.unmount())
    container.remove()
    watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
  }
}

// ---- SSE 连上（含自动重连）时补拉一次全量：连接建立期间漏掉的 generating 帧从 watch.generating 补回 ----
{
  watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
  try {
    const quipsCalls = () => fetchCalls.filter((url) => url.includes('/quips'))
    fetchCalls.length = 0
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    // 结束已 20 秒：超出所有时间窗（含 onopen 前的 15 秒兜底）——占位只能来自 onopen 补拉恢复的 pending
    const turn12 = { turn: 12, end: { time: Date.now() - 20_000, data: { reason: { kind: 'completed' } } }, status: 'closed' }
    await actFn(async () => {
      root.render(React.createElement(tailEntry.component, { sessionId: 's-reconnect', turn: turn12, seq: 10, openFile: () => {} }))
    })
    await settle()
    const es = esInstances.find((instance) => instance.url.includes('session=s-reconnect'))
    assert.ok(es !== undefined, 'reconnect session opens the watch stream')
    assert.equal(quipsCalls().length, 1, 'mounting a tail fetches /quips exactly once')
    assert.ok(!container.innerHTML.includes('data-quip-waiting'), 'no placeholder while the stream was down and nothing is pending')
    // 连接建立期间 host 已开始生成：fixture 更新后再触发 onopen
    watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [12] }
    await actFn(async () => { es.onopen?.() })
    await settle()
    assert.equal(quipsCalls().length, 2, 'onopen refetches /quips once to recover missed generating frames')
    assert.ok(container.innerHTML.includes('data-quip-waiting="true"'), 'onopen refetch restores pending for turns missed while the stream was down')
    await actFn(async () => root.unmount())
  } finally {
    watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
    fetchCalls.length = 0
  }
}

// ---- 设置卡「高级选项」折叠区：默认折叠、config 回填、保存 payload、非法输入兜底 ----
{
  Object.assign(statusConfig, { maxChars: 80, temperature: 0.7, fallback: false, includeInterrupted: true, historyPerSession: 16 })
  postBodies.length = 0
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle(2)
    const advHead = container.querySelector('.qp-adv-head')
    assert.ok(advHead !== null, 'advanced options disclosure row rendered')
    assert.equal(advHead.getAttribute('aria-expanded'), 'false', 'advanced options start collapsed')
    assert.ok(advHead.querySelector('.qp-gen-head-title svg[width="14"][height="14"]'), 'the fallback header has a sliders icon')
    assert.ok(advHead.closest('.qp-card'))
    assert.equal(advHead.closest('.qp-group-card'), null, 'the advanced card uses the regular card padding')
    const styleSelect = container.querySelector('select[aria-label="风格"]')
    assert.equal(styleSelect.parentElement.querySelector('svg'), null, 'the native style select has no extra arrow')
    assert.ok(container.querySelector('input[aria-label="单句长度设置"]'), 'line length is visible in the persona group')
    for (const label of ['生成温度', '生成超时', '中断的轮次也生成', '写入会话日志', '每会话保留条数']) {
      assert.equal(container.querySelector(`[aria-label="${label}"]`), null, `${label} stays hidden while advanced options are collapsed`)
    }
    await actFn(async () => { advHead.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(1)
    const maxCharsInput = container.querySelector('input[type="number"][aria-label="单句长度设置"]')
    const temperatureInput = container.querySelector('input[type="number"][aria-label="生成温度"]')
    const fallbackToggle = container.querySelector('[role="switch"][aria-label="失败时用兜底句"]')
    const interruptedToggle = container.querySelector('[role="switch"][aria-label="中断的轮次也生成"]')
    const historyInput = container.querySelector('input[type="number"][aria-label="每会话保留条数"]')
    for (const [name, node] of [
      ['maxChars', maxCharsInput], ['temperature', temperatureInput], ['fallback', fallbackToggle],
      ['includeInterrupted', interruptedToggle], ['historyPerSession', historyInput],
    ]) {
      assert.ok(node !== null, `advanced ${name} control rendered`)
    }
    const timeoutInput = container.querySelector('input[type="number"][aria-label="生成超时"]')
    for (const [input, unit] of [[maxCharsInput, '字'], [temperatureInput, undefined], [timeoutInput, '秒'], [historyInput, '条']]) {
      const field = input.closest('.qp-number-field')
      assert.ok(field, `${input.getAttribute('aria-label')} uses the shared number field`)
      assert.equal(field.querySelector('.qp-unit')?.textContent, unit)
      if (unit) assert.equal(input.getAttribute('aria-describedby'), field.querySelector('.qp-unit').id)
    }
    assert.equal(temperatureInput.closest('.qp-row').querySelector('.qp-hint').textContent,
      '控制说话的随机和脑洞程度：越低越稳重克制，越高越跳脱爱整活（过高可能跑偏）。范围 0–2，步长 0.1。')
    // /status 的 config 回填初值
    assert.equal(maxCharsInput.value, '80', 'maxChars input reflects the status config')
    assert.equal(temperatureInput.value, '0.7', 'temperature input reflects the status config')
    assert.equal(fallbackToggle.getAttribute('aria-checked'), 'false', 'fallback toggle reflects the status config')
    assert.equal(interruptedToggle.getAttribute('aria-checked'), 'true', 'includeInterrupted toggle reflects the status config')
    assert.equal(historyInput.value, '16', 'historyPerSession input reflects the status config')
    await changeValue(maxCharsInput, '100')
    await changeValue(temperatureInput, '1.5')
    await changeValue(historyInput, '8')
    await actFn(async () => { fallbackToggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await actFn(async () => { interruptedToggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(1)
    const saveButton = [...container.querySelectorAll('button')].find((b) => b.textContent === '保存')
    assert.ok(saveButton !== undefined, 'save button found for advanced options')
    await actFn(async () => { saveButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(2)
    assert.equal(postBodies.length, 1, 'advanced save POST captured')
    const sent = postBodies[0]?.body?.config
    assert.equal(sent?.maxChars, 100, 'save sends maxChars')
    assert.equal(sent?.temperature, 1.5, 'save sends temperature')
    assert.equal(sent?.fallback, true, 'save sends fallback')
    assert.equal(sent?.includeInterrupted, false, 'save sends includeInterrupted')
    assert.equal(sent?.historyPerSession, 8, 'save sends historyPerSession')
    // 非法输入：清空 maxChars 落回默认（不发空串）、越界温度夹回上限（不发 NaN）
    const maxCharsInput2 = container.querySelector('input[type="number"][aria-label="单句长度设置"]')
    const temperatureInput2 = container.querySelector('input[type="number"][aria-label="生成温度"]')
    await changeValue(maxCharsInput2, '')
    await changeValue(temperatureInput2, '5')
    await actFn(async () => { saveButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(2)
    const sent2 = postBodies[1]?.body?.config
    assert.equal(sent2?.maxChars, 64, 'cleared maxChars falls back to the default, not an empty payload')
    assert.equal(sent2?.temperature, 2, 'out-of-range temperature clamps to the schema max')
    for (const field of ['maxChars', 'temperature', 'historyPerSession', 'timeoutSeconds']) {
      assert.ok(Number.isFinite(sent2[field]), `${field} is a finite number in the save payload`)
    }
    await actFn(async () => root.unmount())
  } finally {
    for (const key of ['maxChars', 'temperature', 'fallback', 'includeInterrupted', 'historyPerSession']) delete statusConfig[key]
  }
}

// ---- 提示词区固定在「风格」行正下方：custom 可编辑 / 内置只读展示，随风格切换 ----
{
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle(2)
    const styleSelect = container.querySelector('.qp-select[aria-label="风格"]')
    assert.ok(styleSelect !== null, 'style select rendered for the prompt section check')
    const styleRow = styleSelect.closest('.qp-row')
    assert.ok(styleRow !== null, 'the style row is located')
    const langRow = container.querySelector('[role="radiogroup"][aria-label="输出语言"]')?.closest('.qp-row') ?? null
    assert.ok(langRow !== null && styleRow.nextElementSibling === langRow, 'the output language row sits below the style row')
    // 默认 playful（内置）：只读块紧跟风格/输出语言行，文本取 mock 的该风格提示词；textarea 不出现
    let promptBlock = langRow.nextElementSibling
    assert.ok(promptBlock !== null && promptBlock.querySelector('.qp-prompt-view') !== null, 'the read-only prompt view sits directly below the style/language rows')
    assert.equal(promptBlock.querySelector('.qp-prompt-view').textContent, stylePromptsMock.playful, 'the read-only view shows the current style prompt')
    assert.ok(container.querySelector('#qp-custom-prompt') === null, 'no custom prompt textarea for a built-in style')
    assert.equal(promptBlock.querySelector('.qp-prompt-view').getAttribute('tabindex'), '0', 'the read-only pre is focusable for keyboard scrolling')
    // 只读 pre 是文本容器、无内部文本节点语义：可编程关联的名称挂 aria-label（与可见标签同文本）
    assert.equal(promptBlock.querySelector('.qp-prompt-view').getAttribute('aria-label'), '俏皮弹幕的提示词', 'the read-only pre carries an accessible name for the style prompt')

    // 切到 custom：textarea 紧跟风格行，下方展示自动附加的输出规则只读块
    const selectSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
    await actFn(async () => {
      selectSetter.call(styleSelect, 'custom')
      styleSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    await settle(1)
    promptBlock = langRow.nextElementSibling
    assert.ok(promptBlock !== null && promptBlock.querySelector('#qp-custom-prompt') !== null, 'the custom prompt sits directly below the style/language rows')
    assert.equal(container.querySelectorAll('#qp-custom-prompt').length, 1, 'the custom prompt appears exactly once (no longer at the card bottom)')
    const rulesView = promptBlock.querySelector('.qp-prompt-view')
    assert.ok(rulesView !== null, 'custom mode renders the appended output rules read-only view')
    assert.equal(rulesView.textContent, outputRulesMock, 'the read-only view shows the appended output rules')
    assert.equal(rulesView.getAttribute('aria-label'), '自动附加的输出规则', 'the appended rules view carries its accessible name')
    // 与内置风格同款布局：整块不是 qp-row 左右两栏——标签在上、说明在中、编辑框通栏占满整行
    assert.ok(!promptBlock.classList.contains('qp-row'), 'the custom prompt block is not a two-column qp-row (same layout as the built-in view)')
    const customTextarea = promptBlock.querySelector('#qp-custom-prompt.qp-area')
    assert.ok(customTextarea !== null, 'the full-width editor sits inside the style details')
    assert.equal(customTextarea.getAttribute('rows'), '8', 'the custom textarea starts at 8 rows (near the read-only view height)')
    const customLabel = promptBlock.querySelector('label[for="qp-custom-prompt"]')
    assert.ok(customLabel !== null && customLabel.textContent.includes('自定义提示词'), 'the label keeps pointing at the textarea via htmlFor')

    // custom 提示词留空点保存：客户端拦截，不发 POST，状态栏给出必填提示
    const postsBeforeEmpty = postBodies.length
    const saveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === '保存')
    assert.ok(saveBtn !== undefined, 'save button rendered')
    await actFn(async () => { saveBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(1)
    assert.equal(postBodies.length, postsBeforeEmpty, 'empty customPrompt does not send a save request')
    assert.ok(container.querySelector('.qp-status')?.textContent.includes('自定义风格的提示词不能为空'), 'empty customPrompt shows required validation note')

    // 切回内置风格：只读块回来且文本跟着换，textarea 消失
    await actFn(async () => {
      selectSetter.call(styleSelect, 'narrator')
      styleSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    await settle(1)
    promptBlock = langRow.nextElementSibling
    assert.ok(promptBlock !== null && promptBlock.querySelector('.qp-prompt-view') !== null, 'the read-only view comes back for a built-in style')
    assert.equal(promptBlock.querySelector('.qp-prompt-view').textContent, stylePromptsMock.narrator, 'the view text follows the switched style')
    assert.ok(container.querySelector('#qp-custom-prompt') === null, 'the custom prompt disappears for a built-in style')
  } finally {
    await actFn(async () => root.unmount())
  }
}

// ---- 旧版 host：/status 不带 stylePrompts / outputRules 时不渲染只读块、也不报错 ----
{
  const savedPrompts = stylePromptsMock
  const savedPromptsByLang = stylePromptsByLangMock
  const savedRules = outputRulesMock
  const savedRulesByLang = outputRulesByLangMock
  const savedRulesAutoByLang = outputRulesAutoByLangMock
  const savedAutoLanguage = autoLanguageMock
  stylePromptsMock = null
  stylePromptsByLangMock = null
  outputRulesMock = null
  outputRulesByLangMock = null
  outputRulesAutoByLangMock = null
  autoLanguageMock = null
  try {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle(2)
    assert.ok(container.querySelector('.qp-settings') !== null, 'the settings card still renders without stylePrompts')
    assert.ok(container.querySelector('.qp-prompt-view') === null, 'no read-only prompt view without stylePrompts')
    const selectSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
    const styleSelect = container.querySelector('.qp-select[aria-label="风格"]')
    await actFn(async () => {
      selectSetter.call(styleSelect, 'custom')
      styleSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    await settle(1)
    assert.ok(container.querySelector('#qp-custom-prompt') !== null, 'custom textarea still renders without outputRules')
    assert.ok(container.querySelector('.qp-prompt-view') === null, 'no read-only outputRules view without outputRules')
    await actFn(async () => root.unmount())
  } finally {
    stylePromptsMock = savedPrompts
    stylePromptsByLangMock = savedPromptsByLang
    outputRulesMock = savedRules
    outputRulesByLangMock = savedRulesByLang
    outputRulesAutoByLangMock = savedRulesAutoByLang
    autoLanguageMock = savedAutoLanguage
  }
}

// ---- 「恢复默认」：只重置草稿、不发保存请求；再点保存才写入 defaults ----
{
  postBodies.length = 0
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle(2)
    const restoreBtn = [...container.querySelectorAll('.qp-actions button')].find((b) => b.textContent === '恢复默认')
    assert.ok(restoreBtn !== undefined, 'restore-defaults button rendered when /status carries defaults')
    const actionButtons = [...restoreBtn.closest('.qp-actions').querySelectorAll('button')]
    const saveBtnInitial = actionButtons.find((b) => b.textContent === '保存')
    assert.ok(saveBtnInitial !== undefined, 'save button sits in the same actions row')
    assert.ok(actionButtons.indexOf(restoreBtn) < actionButtons.indexOf(saveBtnInitial), 'restore-defaults sits to the left of save and uses the secondary button row')

    // 把若干字段改成非默认值：风格 → custom + 自定义提示词、超时 300、高级选项里 maxChars 100 与 fallback 关闭
    const selectSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
    const styleSelect = container.querySelector('.qp-select[aria-label="风格"]')
    await actFn(async () => {
      selectSetter.call(styleSelect, 'custom')
      styleSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    await settle(1)
    const customTextarea = container.querySelector('#qp-custom-prompt')
    assert.ok(customTextarea !== null, 'custom textarea rendered for editing')
    await changeValue(customTextarea, '我自己的提示词XYZ')
    // 展开高级选项，在恢复默认后核对展开状态。
    await actFn(async () => { container.querySelector('.qp-adv-head').click() })
    const timeoutInput = container.querySelector('input[type="number"][aria-label="生成超时"]')
    await changeValue(timeoutInput, '300')
    const maxCharsInput = container.querySelector('input[type="number"][aria-label="单句长度设置"]')
    const fallbackToggle = container.querySelector('[role="switch"][aria-label="失败时用兜底句"]')
    await changeValue(maxCharsInput, '100')
    await actFn(async () => { fallbackToggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(1)
    // 前置确认：草稿确实已是非默认值
    assert.equal(styleSelect.value, 'custom', 'style draft was changed to custom')
    assert.equal(timeoutInput.value, '300', 'timeout draft was changed away from the default')
    assert.equal(maxCharsInput.value, '100', 'maxChars draft was changed away from the default')
    assert.equal(fallbackToggle.getAttribute('aria-checked'), 'false', 'fallback draft was toggled off')

    // 点「恢复默认」：不发请求、提示出现、控件回到 defaults
    const postsBefore = postBodies.length
    await actFn(async () => { restoreBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(1)
    assert.equal(postBodies.length, postsBefore, 'restoring defaults sends no save request')
    const note = container.querySelector('.qp-status')
    assert.ok(note !== null && note.textContent.includes('已恢复默认值'), 'the restored-defaults note shows in the save status slot')
    assert.equal(container.querySelector('.qp-select[aria-label="风格"]').value, 'bigfish', 'style resets to the default')
    assert.equal(container.querySelector('input[type="number"][aria-label="生成超时"]').value, '120', 'timeout resets to the default')
    assert.equal(container.querySelector('input[type="number"][aria-label="单句长度设置"]').value, '64', 'maxChars resets to the default')
    assert.equal(container.querySelector('[role="switch"][aria-label="失败时用兜底句"]').getAttribute('aria-checked'), 'true', 'fallback resets to the default')
    // 只重置草稿值：高级选项仍保持展开
    assert.equal(container.querySelector('.qp-adv-head').getAttribute('aria-expanded'), 'true', 'restore keeps the advanced section expanded (draft values only)')

    // 再点保存才发请求，payload 逐字段等于 defaults（customPrompt 的重置由这里核对）
    const saveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === '保存')
    await actFn(async () => { saveBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(2)
    assert.equal(postBodies.length, postsBefore + 1, 'only the explicit save after restore sends a request')
    assert.deepEqual(postBodies[postBodies.length - 1]?.body?.config, defaultsMock, 'the save after restore sends exactly the defaults as the payload')
  } finally {
    await actFn(async () => root.unmount())
  }
}

// ---- draftFrom 的布尔兜底：config 与 defaults 都缺布尔字段时按既有规则回填 ----
// 现有夹具把布尔字段全给了值，`!== false` 与 `=== true` 两种写法结果相同、
// 变异检不出来；这里把布尔字段全部拿掉（缺省回正：启用 / 跟随会话 / 思考过程 /
// 脱敏 / 兜底；「被中断的轮次也生成」回负），规则写错立即红。defaults 路径走
// 同一个 draftFrom，缺字段形态同样要安全。
{
  const savedConfig = { ...statusConfig }
  const savedDefaults = defaultsMock
  // config 只带非布尔字段：给非默认值，同时确认这些仍被正确回填
  for (const key of Object.keys(statusConfig)) delete statusConfig[key]
  Object.assign(statusConfig, { style: 'narrator', customPrompt: '非默认提示词', timeoutSeconds: 300, maxChars: 100, temperature: 1.5, historyPerSession: 16 })
  // defaults 同样缺全部布尔字段
  defaultsMock = { style: 'roast', customPrompt: '', timeoutSeconds: 240, maxChars: 48, temperature: 0.5, historyPerSession: 8, provider: 'auto', model: 'auto', reasoningEffort: 'auto' }
  postBodies.length = 0
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle(2)
    // 非布尔字段仍按 config 回填（顺手锁住回填路径没有被布尔兜底改动波及）
    assert.equal(container.querySelector('.qp-select[aria-label="风格"]').value, 'narrator', 'config non-boolean fields still fill the draft (style)')
    await actFn(async () => { container.querySelector('.qp-adv-head').click() })
    assert.equal(container.querySelector('input[type="number"][aria-label="生成超时"]').value, '300', 'config non-boolean fields still fill the draft (timeout)')
    assert.equal(container.querySelector('input[type="number"][aria-label="单句长度设置"]').value, '100', 'config non-boolean fields still fill the draft (maxChars)')
    const booleanOnLabels = ['启用大肥鱼碎碎念', '素材带上思考过程', '素材脱敏', '失败时用兜底句']
    for (const label of booleanOnLabels) {
      const box = container.querySelector(`[role="switch"][aria-label="${label}"]`)
      assert.ok(box !== null, `boolean checkbox rendered for ${label}`)
      assert.equal(box.getAttribute('aria-checked'), 'true', `config missing boolean fields falls back to on (${label})`)
    }
    // config 缺 modelSource 与兼容字段 followSessionModel：模型来源按「跟随会话」推导（draftFrom 与 host 的 currentConfig 同口径）
    assert.equal(container.querySelector('#qp-model-source [role=\"radio\"][aria-checked=\"true\"]')?.textContent, '跟随会话', 'config missing modelSource derives the session source')
    const interruptedBox = container.querySelector('[role="switch"][aria-label="中断的轮次也生成"]')
    assert.ok(interruptedBox !== null, 'includeInterrupted checkbox rendered')
    assert.equal(interruptedBox.getAttribute('aria-checked'), 'false', 'config missing boolean fields falls back to off (includeInterrupted)')
    const recentContextBox = container.querySelector('[role="switch"][aria-label="素材带上轻量前情"]')
    assert.ok(recentContextBox !== null, 'includeRecentContext checkbox rendered')
    assert.equal(recentContextBox.getAttribute('aria-checked'), 'false', 'config missing boolean fields falls back to off (includeRecentContext)')

    // 恢复默认路径：defaults 缺布尔字段同样安全（两条路径共用 draftFrom，只验一处来源也各自锁一遍）
    const restoreBtn = [...container.querySelectorAll('.qp-actions button')].find((b) => b.textContent === '恢复默认')
    assert.ok(restoreBtn !== undefined, 'restore-defaults button rendered for a boolean-less defaults object')
    await actFn(async () => { restoreBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(1)
    assert.equal(container.querySelector('.qp-select[aria-label="风格"]').value, 'roast', 'restore applies the boolean-less defaults (style)')
    assert.equal(container.querySelector('input[type="number"][aria-label="生成超时"]').value, '240', 'restore applies the boolean-less defaults (timeout)')
    assert.equal(container.querySelector('input[type="number"][aria-label="单句长度设置"]').value, '48', 'restore applies the boolean-less defaults (maxChars)')
    for (const label of booleanOnLabels) {
      assert.equal(container.querySelector(`[role="switch"][aria-label="${label}"]`).getAttribute('aria-checked'), 'true', `defaults missing boolean fields falls back to on (${label})`)
    }
    assert.equal(container.querySelector('[role="switch"][aria-label="中断的轮次也生成"]').getAttribute('aria-checked'), 'false', 'defaults missing boolean fields falls back to off (includeInterrupted)')
    assert.equal(container.querySelector('[role="switch"][aria-label="素材带上轻量前情"]').getAttribute('aria-checked'), 'false', 'defaults missing boolean fields falls back to off (includeRecentContext)')
    assert.equal(container.querySelector('[role="switch"][aria-label="写入会话日志"]').getAttribute('aria-checked'), 'false', 'missing defaults keep session writing off')
    assert.equal(postBodies.length, 0, 'restore of a boolean-less defaults still sends no save request')
    assert.equal(container.querySelector('#qp-model-source [role=\"radio\"][aria-checked=\"true\"]')?.textContent, '跟随会话', 'defaults missing modelSource also derive the session source')
  } finally {
    await actFn(async () => root.unmount())
    for (const key of Object.keys(statusConfig)) delete statusConfig[key]
    Object.assign(statusConfig, savedConfig)
    defaultsMock = savedDefaults
  }
}

// ---- 旧版 host：/status 不带 defaults 时不渲染「恢复默认」、也不报错 ----
{
  const saved = defaultsMock
  defaultsMock = null
  try {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle(2)
    assert.ok(container.querySelector('.qp-settings') !== null, 'the settings card still renders without defaults')
    assert.equal(
      [...container.querySelectorAll('button')].some((b) => b.textContent === '恢复默认'),
      false,
      'no restore-defaults button without defaults',
    )
    await actFn(async () => root.unmount())
  } finally {
    defaultsMock = saved
  }
}

// ---- 「每会话保留条数」提示改直白：说明停止显示与恢复行为 ----
{
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle(2)
    // 提示文案在默认折叠的高级选项里：先展开再断言
    await actFn(async () => { container.querySelector('.qp-adv-head').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(1)
    const historyHint = container.querySelector('input[type="number"][aria-label="每会话保留条数"]')
      ?.closest('.qp-row')?.querySelector('.qp-hint')?.textContent ?? ''
    assert.ok(historyHint.includes('最多显示最近'), 'the kept-per-session hint states the display count limit: ' + historyHint)
    assert.ok(historyHint.includes('不影响已保存的记录'), 'the hint states saved logs are unaffected')
    assert.ok(historyHint.includes('重新打开会话即可显示更多'), 'the hint states raising the limit needs a session reopen to show more')
    assert.ok(historyHint.includes('范围 4–512'), 'the hint keeps the range')
    await actFn(async () => root.unmount())
  } finally {
    /* 无全局状态需恢复 */
  }
}

// ---- 详情打磨：usage 扩展字段、rawText 去重、系统提示词默认折叠置尾 ----
{
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
  await settle(2)
  await actFn(async () => { container.querySelector('.qp-gen-head[role="button"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await settle(2)
  await actFn(async () => { container.querySelector('.qp-gen-row').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await settle(2)
  const detailText = container.querySelector('.qp-gen-detail').textContent
  assert.ok(!detailText.includes('cacheReadTokens'), 'extra usage starts hidden')
  await actFn(async () => { container.querySelector('.qp-gen-diag button').click() })
  assert.match(container.querySelector('.qp-gen-diag-body').textContent, /cacheReadTokens3/)
  assert.ok(!detailText.includes('输出原文'), 'raw output block is skipped when it duplicates the shown text')
  assert.ok(detailText.includes('系统提示词'), 'system prompt block label is present')
  assert.ok(!detailText.includes('你是一个爱写自评的助手'), 'system prompt content stays collapsed by default')
  const blocks = [...container.querySelectorAll('.qp-gen-detail .qp-gen-block')]
  const lastBlock = blocks[blocks.length - 1]
  assert.ok(lastBlock !== undefined && lastBlock.textContent.includes('系统提示词'), 'system prompt block sits at the end of the content blocks')
  const promptToggle = lastBlock.querySelector('.qp-gen-block-toggle')
  assert.ok(promptToggle !== null, 'system prompt block has a toggle')
  assert.equal(promptToggle.getAttribute('aria-expanded'), 'false', 'system prompt toggle reports collapsed')
  await actFn(async () => { promptToggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await settle(1)
  assert.ok(container.querySelector('.qp-gen-detail').textContent.includes('你是一个爱写自评的助手'), 'clicking the label expands the system prompt')
  assert.equal(lastBlock.querySelector('.qp-gen-block-toggle').getAttribute('aria-expanded'), 'true', 'system prompt toggle reports expanded')
  await actFn(async () => root.unmount())
}

// ---- rawText 与 text 不同时仍渲染输出原文块 ----
{
  const previousRaw = fullRecord.rawText
  fullRecord.rawText = '  模型原文略有不同  \n'
  try {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle(2)
    await actFn(async () => { container.querySelector('.qp-gen-head[role="button"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(2)
    await actFn(async () => { container.querySelector('.qp-gen-row').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(2)
    const detailText = container.querySelector('.qp-gen-detail').textContent
    assert.ok(detailText.includes('输出原文'), 'raw output block renders when it differs from the shown text')
    assert.ok(detailText.includes('模型原文略有不同'), 'the distinct raw text stays visible')
    await actFn(async () => root.unmount())
  } finally {
    fullRecord.rawText = previousRaw
  }
}

// ---- merged 全文与列表瘦身的 text 短暂不一致时：rawText 去重按 merged.text 判断 ----
{
  const previousText = fullRecord.text
  const previousRaw = fullRecord.rawText
  // 全文响应里的 text 与列表那条不同（host 侧两次写入间的短暂状态）；
  // rawText 与全文的 text 相同 → 仍应判为重复、不渲染输出原文块
  fullRecord.text = '（叉腰）稳了（模型原文版）'
  fullRecord.rawText = '  （叉腰）稳了（模型原文版）\n'
  try {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle(2)
    await actFn(async () => { container.querySelector('.qp-gen-head[role="button"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(2)
    await actFn(async () => { container.querySelector('.qp-gen-row').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(2)
    assert.ok(
      !container.querySelector('.qp-gen-detail').textContent.includes('输出原文'),
      'rawText dedupe follows the merged full text, not the thin list copy')
    await actFn(async () => root.unmount())
  } finally {
    fullRecord.text = previousText
    fullRecord.rawText = previousRaw
  }
}

// ---- 双语兜底池、关闭提示、留空回退、填写和恢复默认 ----
{
  styleFallbacksByLangMock = {
    zh: { playful: ['俏皮兜底甲', '俏皮兜底乙'], roast: ['自嘲兜底'] },
    en: { playful: ['Playful fallback'], roast: ['Roast fallback'] },
  }
  neutralFallbacksByLangMock = { zh: ['中文中性兜底'], en: ['Neutral English fallback'] }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const click = (node) => actFn(async () => { node.click() })
  const chosenTab = () => container.querySelector('[role="tab"][aria-selected="true"]')
  const fallbackTab = () => container.querySelector('#qp-style-tab-fallbacks')
  const lines = () => [...container.querySelectorAll('.qp-fallback-list li')].map((li) => li.textContent)
  const control = (label) => container.querySelector(`[role="switch"][aria-label="${label}"]`)
  const update = changeValue
  const selectStyle = (value) => actFn(async () => {
    const select = container.querySelector('select[aria-label="风格"]')
    select.value = value
    select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  const radio = (label) => [...container.querySelectorAll('[role="radio"]')].find((node) => node.textContent === label)
  const button = (label) => [...container.querySelectorAll('.qp-save-bar button')].find((node) => node.textContent === label)
  try {
    postBodies.length = 0
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle()
    assert.equal(container.querySelector('h2'), null)
    assert.deepEqual([...container.querySelectorAll('.qp-group-title')].map((node) => node.textContent), ['人设与表达', '模型与生成', '素材与隐私'])
    assert.equal(chosenTab().textContent, '提示词')
    assert.equal(fallbackTab().textContent, '兜底池 (2)')
    await actFn(async () => {
      chosenTab().dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    })
    assert.equal(chosenTab(), fallbackTab())
    assert.equal(document.activeElement, fallbackTab(), 'arrow keys move focus as well as selection')
    assert.equal(container.querySelector('[role="tabpanel"]:not([hidden])').getAttribute('aria-labelledby'), fallbackTab().id)
    const poolHeading = () => container.querySelector('.qp-pool .qp-row-copy span').textContent
    assert.equal(poolHeading(), '俏皮弹幕的兜底池')
    assert.equal(container.querySelector('.qp-pool .qp-row-copy .qp-hint').textContent,
      '模型调用失败或无输出时，从以下兜底句中随机抽取一句。')
    assert.deepEqual(lines(), styleFallbacksByLangMock.zh.playful)
    await click(radio('English'))
    assert.equal(fallbackTab().textContent, '兜底池 (1)')
    assert.deepEqual(lines(), styleFallbacksByLangMock.en.playful)
    await selectStyle('roast')
    assert.equal(poolHeading(), '毒舌自嘲的兜底池')
    assert.deepEqual(lines(), styleFallbacksByLangMock.en.roast)
    await click(control('失败时用兜底句'))
    assert.match(container.querySelector('.qp-pool').textContent, /已关闭兜底/)
    assert.deepEqual(lines(), styleFallbacksByLangMock.en.roast)
    await click(control('启用大肥鱼碎碎念'))
    assert.equal(control('失败时用兜底句').disabled, false, 'settings remain editable while the plugin is off')
    assert.match(container.querySelector('.qp-status').textContent, /未保存/)

    await selectStyle('custom')
    assert.equal(fallbackTab().textContent, '兜底池 (0)')
    assert.deepEqual(lines(), neutralFallbacksByLangMock.en)
    await click(radio('中文'))
    assert.deepEqual(lines(), neutralFallbacksByLangMock.zh)
    const editor = container.querySelector('#qp-custom-fallbacks')
    assert.equal(editor.rows, 6)
    assert.match(container.querySelector('.qp-pool').textContent, /留空时/)
    const fallbackText = ' 第一条 \n\n 第二条  '
    await update(editor, fallbackText)
    assert.equal(fallbackTab().textContent, '兜底池 (2)')
    assert.deepEqual(lines(), [])
    assert.equal(chosenTab(), fallbackTab())
    await click(button('保存'))
    assert.equal(postBodies.length, 0, 'empty prompt stops save while the fallback tab is open')
    assert.match(container.querySelector('.qp-status').textContent, /自定义风格的提示词不能为空/)
    assert.equal(chosenTab().id, 'qp-style-tab-prompt')
    const promptEditor = container.querySelector('#qp-custom-prompt')
    assert.equal(document.activeElement, promptEditor, 'the editor gains focus after the prompt tab opens')
    assert.equal(promptEditor.getAttribute('aria-invalid'), 'true')
    const error = promptEditor.nextElementSibling
    assert.equal(error.getAttribute('role'), 'alert')
    assert.equal(error.textContent, '自定义风格的提示词不能为空')
    assert.ok(promptEditor.getAttribute('aria-describedby').split(' ').includes(error.id))
    await update(promptEditor, '写一句具体的复盘。')
    assert.equal(promptEditor.hasAttribute('aria-invalid'), false)
    assert.equal(container.querySelector('#qp-custom-prompt-error'), null, 'editing the prompt clears the local error')
    assert.doesNotMatch(container.querySelector('.qp-status').textContent, /自定义风格的提示词不能为空/)
    await click(fallbackTab())
    assert.equal(container.querySelector('#qp-custom-fallbacks').value, fallbackText)
    await click(button('保存'))
    await settle()
    assert.equal(postBodies.at(-1).body.config.customFallbacks, fallbackText)
    assert.equal(postBodies.at(-1).body.config.enabled, false)
    assert.equal(container.querySelector('.qp-status').textContent, '已保存')

    await click(button('恢复默认'))
    assert.equal(postBodies.length, 1, 'restore does not POST')
    await selectStyle('custom')
    assert.equal(container.querySelector('#qp-custom-fallbacks').value, '')
    assert.equal(fallbackTab().textContent, '兜底池 (0)')
    assert.deepEqual(lines(), neutralFallbacksByLangMock.zh)
  } finally {
    await actFn(async () => root.unmount())
    container.remove()
    styleFallbacksByLangMock = undefined
    neutralFallbacksByLangMock = undefined
  }
}

// ---- 宿主 primitives 集成：控件 props、交互与 Tooltip ----
{
  const tooltipCalls = []
  const menuCalls = []
  const h = React.createElement
  const primitivesStub = {
    IconChevronDownOutlineRegular() { return h('svg', { 'data-host-chevron': true }) },
    Menu(props) {
      menuCalls.push(props)
      const { anchor, open, items, onSelect, selectedId, onClose } = props
      return h(React.Fragment, null, anchor, open ? h('div', {
        role: 'menu', onKeyDown: (event) => { if (event.key === 'Escape') onClose() },
      }, items.map(({ id, label }) => h('button', {
        key: id, type: 'button', role: 'menuitem', 'data-selected': id === selectedId ? 'true' : undefined,
        onClick: () => onSelect(id),
      }, label))) : null)
    },
    Switch({ checked, onChange, label, disabled }) {
      return h('button', {
        type: 'button', role: 'switch', 'aria-label': label, 'aria-checked': checked, disabled,
        'data-host': 'switch', onClick: () => onChange(!checked),
      })
    },
    SegmentedControl({ id, value, options, onChange, label, disabled }) {
      return h('div', { role: 'tablist', 'aria-label': label, 'data-host': 'segments' },
        options.map((option) => {
          const active = value === option.value
          return h('button', {
            key: option.value, id: `${id}-${option.value}`, type: 'button', role: 'tab',
            'aria-selected': active, 'aria-controls': `${id}-${option.value}-panel`,
            tabIndex: active ? 0 : -1, disabled: disabled || option.disabled === true,
            onClick: () => { if (!active) onChange(option.value) },
          }, option.label)
        }))
    },
    SegmentedTabs({ items, value, onChange, label, size }) {
      return h('div', { role: 'tablist', 'aria-label': label, 'data-host': 'tabs', 'data-size': size },
        items.map((tab) => h('button', {
          key: tab.value, id: tab.id, type: 'button', role: 'tab', 'aria-selected': value === tab.value,
          'aria-controls': tab.panelId, onClick: () => onChange(tab.value),
        }, tab.label)))
    },
    Button: React.forwardRef(function Button({ variant, size, children, ...props }, ref) {
      return h('button', { ref, type: 'button', 'data-variant': variant, 'data-size': size, ...props }, children)
    }),
    DisclosureRow({ title, icon, open, onToggle, headerAccessory, children }) {
      return h('div', { 'data-host-disclosure': title },
        h('button', { type: 'button', 'aria-expanded': open, onClick: onToggle }, icon, title),
        headerAccessory, open ? children : null)
    },
    Tooltip(props) {
      tooltipCalls.push(props)
      const child = props.children
      const canAttachRef = typeof child?.type === 'string'
        || (child?.type != null && typeof child.type === 'object' && child.type.$$typeof === Symbol.for('react.forward_ref'))
      assert.ok(canAttachRef, `Tooltip child must accept ref (got ${String(child?.type?.name ?? child?.type)})`)
      const targetRef = React.useRef(null)
      return React.cloneElement(child, { ref: targetRef })
    },
    Tag({ tone, children }) { return h('span', { 'data-host-tag': tone }, children) },
  }
  const stubbedRequire = (id) => (id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : require(id))
  // client.js 是 ESM，重复 import 走缓存；这里用同一份源码重新实例化一个 factory，
  // 让 primitives 的 require 命中桩（只影响这个块里拿到的组件实例）
  const instantiateClient = new Function('window', source)
  const prevLoader = dom.window.__ModuleLoader__
  let stubLoaded = null
  dom.window.__ModuleLoader__ = { load(def) { stubLoaded = def } }
  try {
    instantiateClient(dom.window)
    const stubExports = stubLoaded.factory(stubbedRequire)
    const stubRegistered = new Map()
    let stubSlotName = ''
    stubExports.apply({
      effect(setup) { const dispose = setup?.(); return () => dispose?.() },
      on() {},
      remote: mockCtx.remote,
      slots: {
        inject(name, callback) { stubSlotName = name; callback() },
        register(options, component) { stubRegistered.set(`${stubSlotName}:${options.id ?? options.key}`, { options, component }) },
      },
    })
    const stubTail = stubRegistered.get('conversation.chat.turnTail:dsh-quip')
    const stubSettings = stubRegistered.get('plugins.bundle.config:@yulaiz/dsh-quip')
    assert.ok(stubTail !== undefined && stubSettings !== undefined, 'stubbed primitives instance registers both slots')

    // 尾注：Tooltip 收到原悬停文案，children 原样渲染，原生 title 不再设置
    tooltipCalls.length = 0
    const tailContainer = document.createElement('div')
    document.body.appendChild(tailContainer)
    const tailRoot = createRoot(tailContainer)
    const turn3 = { turn: 3, end: { time: Date.now() - 60_000 }, status: 'closed' }
    await actFn(async () => {
      tailRoot.render(React.createElement(stubTail.component, { sessionId: 's-fallback', turn: turn3, seq: 10, openFile: () => {} }))
    })
    await settle()
    const tip = tooltipCalls.find((candidate) => String(candidate.label).includes('兜底池'))
    assert.ok(tip !== undefined, 'host Tooltip receives the tail detail as its label')
    assert.ok(String(tip.label).includes('zai-coding-cn/glm-5.4'), 'tooltip label keeps the attempted route')
    assert.equal(tip.children.props.className, 'qp-tail', 'tooltip wraps the tail element as its single child')
    const tailEl = tailContainer.querySelector('.qp-tail')
    assert.ok(tailEl !== null, 'tooltip children render as-is')
    assert.ok(tailContainer.textContent.includes('中间手滑了一下'), 'tooltip children keep the quip text')
    assert.equal(tailEl.getAttribute('title'), null, 'native title is gone when the host Tooltip is available')
    await actFn(async () => tailRoot.unmount())

    // 面板与设置卡的悬停目标：刷新模型 / 思考等级 / 行路由 / 文件 / 模型 / meta / 打开文件夹
    tooltipCalls.length = 0
    styleFallbacksByLangMock = { zh: { playful: ['宿主组件兜底'] }, en: { playful: ['Host fallback'] } }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await actFn(async () => { root.render(React.createElement(stubSettings.component, {})) })
    await settle(2)
    const click = (node) => actFn(async () => { node.click() })
    const enabled = container.querySelector('[data-host="switch"][aria-label="启用大肥鱼碎碎念"]')
    await click(enabled)
    assert.equal(enabled.getAttribute('aria-checked'), 'false')
    assert.equal(container.querySelector('[data-host-tag]').textContent, '已停用')
    const segments = container.querySelector('[role="tablist"][aria-label="输出语言"][data-host="segments"]')
    assert.ok(segments !== null, 'host SegmentedControl renders a tablist with aria-label and no root id')
    assert.equal(segments.getAttribute('id'), null)
    const enTab = segments.querySelector('#qp-output-language-en[role="tab"]')
    assert.equal(enTab.getAttribute('aria-selected'), 'false')
    await click(enTab)
    assert.equal(enTab.getAttribute('aria-selected'), 'true')
    assert.equal(container.querySelector('.qp-prompt-view').textContent, stylePromptsByLangMock.en.playful)
    const tabs = container.querySelector('[data-host="tabs"]')
    assert.equal(tabs.getAttribute('data-size'), 'sm')
    const tab = tabs.querySelector('#qp-style-tab-fallbacks')
    await click(tab)
    assert.equal(tab.getAttribute('aria-selected'), 'true')
    assert.match(container.querySelector('#' + tab.getAttribute('aria-controls')).textContent, /Host fallback/)
    const advanced = container.querySelector('[data-host-disclosure="高级选项"] button')
    assert.equal(advanced.getAttribute('aria-expanded'), 'false')
    assert.ok(advanced.querySelector('svg[width="14"][height="14"][stroke-width="1.4"]'), 'the host disclosure receives the sliders icon')
    assert.equal(advanced.closest('.qp-group-card'), null)
    await click(advanced)
    assert.ok(container.querySelector('[data-host-disclosure="高级选项"] input[aria-label="生成超时"]'))
    assert.equal(container.querySelector('.qp-save-bar button[data-variant="primary"]').getAttribute('data-size'), 'sm')
    assert.equal(container.querySelector('.qp-save-bar button[data-variant="outline"]').textContent, '恢复默认')
    // 模型来源同样复用宿主 SegmentedControl（role=tablist、根节点不带 id）；切到「固定模型」后刷新按钮出现
    const sourceSegments = container.querySelector('[role="tablist"][aria-label="生成模型来源"][data-host="segments"]')
    assert.ok(sourceSegments !== null, 'the model source control also uses the host SegmentedControl')
    assert.equal(sourceSegments.getAttribute('id'), null, 'host SegmentedControl keeps the root free of the id for the model source too')
    const fixedTab = sourceSegments.querySelector('#qp-model-source-fixed[role="tab"]')
    assert.equal(fixedTab.getAttribute('aria-selected'), 'false')
    await click(fixedTab)
    assert.equal(fixedTab.getAttribute('aria-selected'), 'true', 'the model source switches to fixed through the host segmented control')
    await settle(1)
    const reloadBtn = container.querySelector('button[aria-label="刷新模型列表"]')
    assert.ok(reloadBtn !== null, 'reload button rendered for the tooltip check')
    assert.equal(reloadBtn.getAttribute('data-variant'), 'outline')
    assert.equal(reloadBtn.getAttribute('data-size'), 'sm')
    assert.equal(reloadBtn.getAttribute('title'), null, 'reload button carries no native title with the host Tooltip')
    assert.ok(tooltipCalls.some((candidate) => candidate.label === '刷新模型列表'), 'reload tooltip keeps its label')
    const triggerFor = (label) => [...container.querySelectorAll('button.qp-menu-trigger')]
      .find((node) => node.getAttribute('aria-label')?.startsWith(`${label}: `))
    const selectItem = async (label, id) => {
      const trigger = triggerFor(label)
      assert.ok(trigger !== undefined, `menu trigger found for ${label}`)
      assert.equal(trigger.getAttribute('aria-haspopup'), 'menu')
      assert.equal(trigger.getAttribute('aria-expanded'), 'false')
      await click(trigger)
      assert.equal(trigger.getAttribute('aria-expanded'), 'true')
      const props = menuCalls.findLast((entry) => entry.open)
      assert.equal(props.portal, true)
      assert.equal(props.align, 'end')
      const option = props.items.find((item) => item.id === id)
      assert.ok(option, `the menu offers ${id}`)
      const item = [...container.querySelectorAll('[role="menuitem"]')].find((node) => node.textContent === option.label)
      await click(item)
      assert.equal(trigger.getAttribute('aria-expanded'), 'false')
      assert.equal(trigger.querySelector('.qp-menu-label').textContent, option.label)
      assert.equal(trigger.getAttribute('aria-label'), `${label}: ${option.label}`, 'trigger aria-label announces field name and selected option')
    }
    await selectItem('风格', 'roast')
    await selectItem('生成模型', 'zai-coding-cn/glm-5.3')
    await selectItem('思考等级', 'high')
    const narrow = triggerFor('思考等级')
    assert.ok(narrow.matches('.qp-menu-trigger--narrow'))
    assert.equal(narrow.getAttribute('title'), null, 'reasoning menu uses the host Tooltip')
    const effortTip = tooltipCalls.findLast((candidate) => candidate.label === '思考等级')
    assert.equal(effortTip.children.type, 'button', 'the tooltip wraps the native trigger, not Menu')
    assert.equal(effortTip.children.props['aria-haspopup'], 'menu')
    assert.equal(container.querySelectorAll('select.qp-select').length, 0, 'the host path never renders a native select')
    for (const trigger of container.querySelectorAll('.qp-menu-trigger')) {
      assert.equal(trigger.querySelectorAll('svg').length, 1)
      assert.ok(trigger.querySelector('.qp-menu-chevron svg[data-host-chevron]'))
    }
    await click(narrow)
    assert.equal(container.querySelector('[role="menuitem"][data-selected="true"]').textContent, 'High')
    await actFn(async () => { container.querySelector('[role="menu"]').dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    assert.equal(narrow.getAttribute('aria-expanded'), 'false')
    generationListMock = [listRecord, listRecord2, listRecord3,
      ...Array.from({ length: 17 }, (_, index) => ({ ...listRecord2, ts: recordTs + 10 + index, turn: 10 + index }))]
    const hostTrigger = container.querySelector('[data-host-disclosure="查看生成记录"] button[aria-expanded]')
    assert.ok(hostTrigger, 'the generation log has a host disclosure trigger')
    assert.equal(hostTrigger.getAttribute('aria-expanded'), 'false')
    await click(hostTrigger)
    await settle(2)
    assert.equal(hostTrigger.getAttribute('aria-expanded'), 'true')
    const hostContent = document.getElementById(hostTrigger.getAttribute('aria-controls'))
    assert.ok(hostContent && !hostContent.hidden, 'the host disclosure points to its visible generation log')
    const stubRow = hostContent.querySelector('.qp-gen-row')
    assert.ok(stubRow, 'generation row rendered in the expanded log')
    const rowDetails = document.getElementById(stubRow.getAttribute('aria-controls'))
    assert.ok(rowDetails && hostContent.contains(rowDetails), 'the generation row points to its details in the log')
    assert.equal(stubRow.getAttribute('title'), null, 'generation row carries no native title with the host Tooltip')
    assert.equal(container.querySelector('.qp-gen-file').getAttribute('title'), null, 'file cell carries no native title with the host Tooltip')
    assert.equal(container.querySelector('.qp-gen-model').getAttribute('title'), null, 'model cell carries no native title with the host Tooltip')
    assert.equal(container.querySelector('.qp-gen-meta')?.getAttribute('title') ?? null, null, 'meta cell carries no native title with the host Tooltip')
    const openFolderBtn = [...container.querySelectorAll('.qp-gen-head-actions button')].find((b) => /打开记录文件夹/.test(b.textContent))
    assert.ok(openFolderBtn !== undefined, 'open-folder button rendered for the tooltip check')
    assert.equal(openFolderBtn.getAttribute('data-variant'), 'outline')
    assert.equal(openFolderBtn.getAttribute('data-size'), 'sm')
    assert.equal(openFolderBtn.getAttribute('title'), null, 'open-folder button carries no native title with the host Tooltip')
    // Tooltip 的 label 与原 title 文本一致、children 被原样渲染。
    // 整行与行内单元格的 Tooltip 是嵌套的：真实宿主靠 context 抑制嵌套双气泡
    // （内层打开时外层隐藏），桩不模拟 context 行为，这里只验证两层各自的
    // label 文本与 children——嵌套结构与文案不变
    assert.ok(
      tooltipCalls.some((candidate) => candidate.label === 'zai-coding-cn/glm-5.3-flash' && candidate.children.props.className === 'qp-gen-row'),
      'row tooltip keeps the route text and wraps the row',
    )
    assert.ok(tooltipCalls.some((candidate) => candidate.label === '/mock/quip/generations/generations-20261124-172100.jsonl'), 'file tooltip keeps the full path')
    assert.ok(tooltipCalls.some((candidate) => candidate.label === '10 进 / 2 出 · 800 毫秒'), 'meta tooltip keeps the usage summary')
    assert.ok(tooltipCalls.some((candidate) => candidate.label === '/mock/quip/generations'), 'open-folder tooltip carries the records directory')
    assert.equal(container.querySelector('.qp-gen-file').textContent, '20261124-172100', 'tooltip children keep the file cell text as-is')
    const more = container.querySelector('.qp-gen-more button')
    assert.equal(more.getAttribute('data-variant'), 'outline')
    assert.equal(more.getAttribute('data-size'), 'sm')
    await click(more)
    await settle()
    assert.ok(fetchCalls.includes('/api/quip/v1/generations?limit=40'))
    await click(stubRow)
    await settle()
    await click(container.querySelector('.qp-gen-diag button'))
    const locate = container.querySelector('.qp-gen-locate button')
    assert.equal(locate.getAttribute('data-variant'), 'outline')
    assert.equal(locate.getAttribute('data-size'), 'sm')
    assert.equal(locate.getAttribute('data-copy'), '')
    await actFn(async () => root.unmount())
  } finally {
    styleFallbacksByLangMock = undefined
    generationListMock = null
    dom.window.__ModuleLoader__ = prevLoader
  }
}

// ---- 0.3+ 把 ui-primitives 挪到 /client 子路径：仅提供它时同样解析到宿主组件 ----
{
  const h = React.createElement
  const clientOnlyStub = {
    DisclosureRow({ title, open, onToggle, headerAccessory, children }) {
      return h('div', { 'data-host-disclosure': title },
        h('button', { type: 'button', 'aria-expanded': open, onClick: onToggle }, title),
        headerAccessory, open ? children : null)
    },
    Button({ children, ...props }) {
      return h('button', { type: 'button', 'data-host-button': true, ...props }, children)
    },
  }
  // 只暴露 /client 子路径：包根 require 抛错（0.3+ 布局），原生 require 兜住 react 等其余模块
  const clientOnlyRequire = (id) => {
    if (id === '@deepseek-ai/dsh-client-ui-primitives/client') return clientOnlyStub
    if (id === '@deepseek-ai/dsh-client-ui-primitives') throw new Error('package root unavailable under the 0.3+ layout')
    return require(id)
  }
  const instantiateClient = new Function('window', source)
  const prevLoader = dom.window.__ModuleLoader__
  let clientLoaded = null
  dom.window.__ModuleLoader__ = { load(def) { clientLoaded = def } }
  try {
    instantiateClient(dom.window)
    const clientExports = clientLoaded.factory(clientOnlyRequire)
    const registeredLocal = new Map()
    let slotName = ''
    clientExports.apply({
      effect(setup) { const dispose = setup?.(); return () => dispose?.() },
      on() {},
      remote: mockCtx.remote,
      slots: {
        inject(name, callback) { slotName = name; callback() },
        register(options, component) { registeredLocal.set(`${slotName}:${options.id ?? options.key}`, { options, component }) },
      },
    })
    assert.ok(registeredLocal.get('conversation.chat.turnTail:dsh-quip'), 'the /client instance registers the tail')
    const settings = registeredLocal.get('plugins.bundle.config:@yulaiz/dsh-quip')?.component
    assert.ok(settings !== undefined, 'the /client instance registers settings')
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      await actFn(async () => { root.render(React.createElement(settings, {})) })
      await settle()
      assert.ok(
        container.querySelector('[data-host-disclosure="查看生成记录"]') !== null,
        'the generation log uses the host DisclosureRow resolved from /client')
      assert.ok(container.querySelector('[data-host-button]') !== null, 'buttons resolve to the host Button resolved from /client')
    } finally {
      await actFn(async () => root.unmount())
      container.remove()
    }
  } finally {
    dom.window.__ModuleLoader__ = prevLoader
  }
}

// ---- 输出语言分段控件联动提示词预览、保存携带 outputLanguage、恢复默认重置为 auto ----
{
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    postBodies.length = 0
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle(2)

    const languageGroup = container.querySelector('[role="radiogroup"][aria-label="输出语言"]')
    assert.ok(languageGroup, 'output language renders as a segmented radiogroup')
    const language = (label) => [...languageGroup.querySelectorAll('[role="radio"]')].find((button) => button.textContent === label)
    const clickLanguage = (label) => actFn(async () => { language(label).click() })
    assert.equal(language('自动').getAttribute('aria-checked'), 'true')
    assert.equal(container.querySelector('.qp-prompt-view').textContent, stylePromptsByLangMock.zh.playful, 'auto previews in current UI language (zh)')

    // 切到 en：内置风格只读预览立刻切到英文版
    await clickLanguage('English')
    await settle(1)
    assert.equal(container.querySelector('.qp-prompt-view').textContent, stylePromptsByLangMock.en.playful, 'selecting en switches read-only preview to English')

    // 切到 custom：显式选 en 时展示强制英文的附加输出规则；切回 auto 时展示非强制规则
    const styleSelect = container.querySelector('.qp-select[aria-label="风格"]')
    await actFn(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
      setter.call(styleSelect, 'custom')
      styleSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    await settle(1)
    assert.equal(container.querySelector('.qp-prompt-view').textContent, outputRulesByLangMock.en, 'custom appended output rules use forced rules for explicit en')

    await clickLanguage('自动')
    await settle(1)
    assert.equal(container.querySelector('.qp-prompt-view').textContent, outputRulesAutoByLangMock.zh, 'custom + auto uses non-forced output rules')

    // 切回 en 并填写 customPrompt 后保存，payload 携带 outputLanguage: 'en'
    await clickLanguage('English')
    await settle(1)
    const textarea = container.querySelector('#qp-custom-prompt')
    await changeValue(textarea, 'Write terse dev notes.')
    await settle(1)
    const saveBtn = [...container.querySelectorAll('.qp-actions button')].find((b) => b.textContent === '保存')
    await actFn(async () => { saveBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(2)
    assert.equal(postBodies.at(-1)?.body?.config?.outputLanguage, 'en', 'save payload includes selected outputLanguage')

    // 点恢复默认：outputLanguage 回到 auto
    const restoreBtn = [...container.querySelectorAll('.qp-actions button')].find((b) => b.textContent === '恢复默认')
    await actFn(async () => { restoreBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(1)
    assert.equal(language('自动').getAttribute('aria-checked'), 'true', 'restore defaults resets outputLanguage back to auto')
  } finally {
    await actFn(async () => root.unmount())
  }
}

// ---- auto 模式下提示词预览以 Host 返回的 autoLanguage 为准（即使与 <html lang> 不同） ----
{
  const prevAuto = autoLanguageMock
  autoLanguageMock = 'en'
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle(2)
    assert.equal(container.querySelector('.qp-prompt-view').textContent, stylePromptsByLangMock.en.playful, 'auto preview honors Host autoLanguage over <html lang>')
  } finally {
    await actFn(async () => root.unmount())
    autoLanguageMock = prevAuto
  }
}

// ---- 选项保存，恢复默认，以及默认关闭时的记录详情 ----
{
  const container = document.createElement('div')
  const root = createRoot(container)
  document.body.appendChild(container)
  const savedList = { ...listRecord }
  const savedList2 = { ...listRecord2 }
  const savedFull = { ...fullRecord }
  const recordedLanguage = {
    style: 'custom', outputLanguage: 'auto', effectiveLanguage: 'en',
    text: '調査が完了した。', writeSessionLog: false, recordSeq: null,
  }
  try {
    Object.assign(listRecord, recordedLanguage)
    Object.assign(fullRecord, recordedLanguage)
    postBodies.length = 0
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle()
    await actFn(async () => { container.querySelector('.qp-adv-head').click() })
    const writeToggle = container.querySelector('[role="switch"][aria-label="写入会话日志"]')
    const saveButton = [...container.querySelectorAll('button')].find((button) => button.textContent === '保存')
    const restoreButton = [...container.querySelectorAll('button')].find((button) => button.textContent === '恢复默认')
    const click = (node) => actFn(async () => { node.click() })

    assert.equal(writeToggle.getAttribute('aria-checked'), 'false', 'existing configs default to no session log writes')
    await click(writeToggle)
    assert.equal(writeToggle.getAttribute('aria-checked'), 'true')
    await click(restoreButton)
    assert.equal(writeToggle.getAttribute('aria-checked'), 'false')
    assert.equal(postBodies.length, 0, 'restore changes the draft only')
    await click(writeToggle)
    await click(saveButton)
    await settle()
    assert.equal(postBodies.at(-1).body.config.writeSessionLog, true, 'save sends the explicit opt-in')

    await click(container.querySelector('.qp-gen-head'))
    await settle()
    await click(container.querySelector('.qp-gen-row'))
    await settle()
    const detail = container.querySelector('.qp-gen-detail')
    assert.match(detail.textContent, /調査が完了した。/)
    await click(detail.querySelector('.qp-gen-diag button'))
    assert.match(detail.textContent, /写入已关闭/)
    assert.match(detail.textContent, /由自定义提示词决定/)
    assert.doesNotMatch(detail.textContent, /auto → en/)
    assert.equal(detail.querySelector('.qp-gen-locate'), null, 'no session locate command for a local-only record')

    // 同一配置下出现兜底句时，记录展示实际兜底语言。
    Object.assign(listRecord2, recordedLanguage, { source: 'fallback', text: 'Wrapped up.' })
    await click([...container.querySelectorAll('.qp-gen-head-actions button')]
      .find((button) => button.textContent === '刷新记录'))
    await settle()
    await click(container.querySelectorAll('.qp-gen-row')[1])
    await settle()
    assert.match(container.querySelector('.qp-gen-detail').textContent, /兜底语言English/)
  } finally {
    await actFn(async () => root.unmount())
    container.remove()
    for (const field of ['outputLanguage', 'effectiveLanguage', 'writeSessionLog']) {
      delete listRecord[field]
      delete listRecord2[field]
      delete fullRecord[field]
    }
    Object.assign(listRecord, savedList)
    Object.assign(listRecord2, savedList2)
    Object.assign(fullRecord, savedFull)
  }
}

// ---- 轻量前情开关：默认关闭、勾选保存、恢复默认与生成记录详情配置快照（兼容旧记录） ----
{
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const savedFull = { ...fullRecord }
  try {
    postBodies.length = 0
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle()
    const recentToggle = container.querySelector('[role="switch"][aria-label="素材带上轻量前情"]')
    const saveButton = [...container.querySelectorAll('button')].find((button) => button.textContent === '保存')
    const restoreButton = [...container.querySelectorAll('button')].find((button) => button.textContent === '恢复默认')
    const click = (node) => actFn(async () => { node.click() })

    assert.ok(recentToggle !== null, 'recent context toggle rendered')
    assert.equal(recentToggle.getAttribute('aria-checked'), 'false', 'recent context defaults to off')
    await click(recentToggle)
    assert.equal(recentToggle.getAttribute('aria-checked'), 'true', 'recent context toggle checks on click')
    await click(restoreButton)
    assert.equal(recentToggle.getAttribute('aria-checked'), 'false', 'restore defaults resets recent context to off')
    assert.equal(postBodies.length, 0, 'restore does not send save request')
    await click(recentToggle)
    await click(saveButton)
    await settle()
    assert.equal(postBodies.at(-1).body.config.includeRecentContext, true, 'save sends includeRecentContext=true')

    // 旧记录缺 includeRecentContext 时详情配置快照不误显
    delete fullRecord.includeRecentContext
    await click(container.querySelector('.qp-gen-head'))
    await settle()
    await click(container.querySelector('.qp-gen-row'))
    await settle()
    await click(container.querySelector('.qp-gen-diag button'))
    assert.doesNotMatch(container.querySelector('.qp-gen-diag-body').textContent, /轻量前情/, 'legacy record without includeRecentContext omits label')

    // 新记录带 includeRecentContext 时正确展示
    fullRecord.includeRecentContext = true
    await click([...container.querySelectorAll('.qp-gen-head-actions button')]
      .find((button) => button.textContent === '刷新记录'))
    await settle()
    assert.match(container.querySelector('.qp-gen-diag-body').textContent, /轻量前情 开/, 'new record shows includeRecentContext status in config snapshot')
  } finally {
    await actFn(async () => root.unmount())
    container.remove()
    delete fullRecord.includeRecentContext
    Object.assign(fullRecord, savedFull)
  }
}

// ---- 修改单句长度草稿时，内置提示词与自定义附加输出规则实时预览更新（保存前即生效） ----
{
  const savedStyleTpls = stylePromptTemplatesByLangMock
  const savedRuleTpls = outputRuleTemplatesByLangMock
  const savedRuleAutoTpls = outputRuleTemplatesAutoByLangMock
  stylePromptTemplatesByLangMock = {
    zh: { playful: '俏皮弹幕人设\n\n字数不超过 {{maxChars}} 个字' },
    en: { playful: 'Playful persona\n\nUse at most {{maxWords}} words' },
  }
  outputRuleTemplatesByLangMock = {
    zh: '强制中文规则：不超过 {{maxChars}} 个字',
    en: 'Forced English rules: at most {{maxWords}} words',
  }
  outputRuleTemplatesAutoByLangMock = {
    zh: '自动规则：不超过 {{maxChars}} 个字',
    en: 'Auto English rules: at most {{maxWords}} words',
  }
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle(2)
    assert.ok(container.querySelector('.qp-prompt-view').textContent.includes('字数不超过 64 个字'), 'initial template renders default 64 chars')

    const maxCharsInput = container.querySelector('input[type="number"][aria-label="单句长度设置"]')
    await changeValue(maxCharsInput, '128')
    await settle(1)
    assert.ok(container.querySelector('.qp-prompt-view').textContent.includes('字数不超过 128 个字'), 'changing maxChars draft live-updates zh built-in prompt preview')

    const langRadios = [...container.querySelectorAll('#qp-output-language [role="radio"]')]
    const clickLang = (label) => actFn(async () => {
      langRadios.find((b) => b.textContent === label).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    })
    await clickLang('English')
    await settle(1)
    assert.ok(container.querySelector('.qp-prompt-view').textContent.includes('at most 51 words'), 'en preview live-computes rounded 0.4x words (128 -> 51)')

    // 清空与越界钳制
    await changeValue(maxCharsInput, '')
    await settle(1)
    assert.ok(container.querySelector('.qp-prompt-view').textContent.includes('at most 26 words'), 'empty draft falls back to 64 -> 26 words')
    await changeValue(maxCharsInput, '999')
    await settle(1)
    assert.ok(container.querySelector('.qp-prompt-view').textContent.includes('at most 80 words'), 'over-max clamps to 200 -> 80 words')
    await changeValue(maxCharsInput, '2')
    await settle(1)
    assert.ok(container.querySelector('.qp-prompt-view').textContent.includes('at most 6 words'), 'under-min clamps to 8 -> minimum 6 words')
    await changeValue(maxCharsInput, '0')
    await settle(1)
    assert.ok(container.querySelector('.qp-prompt-view').textContent.includes('at most 6 words'), 'zero draft clamps to 8 -> minimum 6 words')

    // timeoutSeconds 为 0 时保存夹到下限 5，不回落默认 120
    const advHead = container.querySelector('.qp-adv-head')
    await actFn(async () => { advHead.click() })
    await settle(1)
    const timeoutInput = container.querySelector('input[type="number"][aria-label="生成超时"]')
    await changeValue(timeoutInput, '0')
    await settle(1)
    postBodies.length = 0
    await actFn(async () => { container.querySelector('.qp-save-bar button[data-variant="primary"]').click() })
    await settle(2)
    assert.equal(postBodies.at(-1).body.config.timeoutSeconds, 5, 'timeoutSeconds=0 clamps to 5 on save')

    // focus-visible 选择器不覆写宿主原语，且覆盖插件自绘菜单按钮；分割线与错误块样式准确
    const styleText = [...document.querySelectorAll('style')].map((node) => node.textContent).join('\n')
    assert.ok(!styleText.includes('.qp-group-card :is('), 'focus-visible selector does not override host primitives inside cards')
    assert.ok(styleText.includes('.qp-menu-trigger:focus-visible'), 'plugin menu trigger keeps explicit focus-visible styling')
    assert.ok(styleText.includes('.qp-group-card .qp-style-details + .qp-row'), 'row right after style details keeps a top divider')
    assert.ok(!/\.qp-gen-error\{[^}]*--dsw-alias-state-warning-fill/.test(styleText), 'error block background does not depend on undefined warning fill token')

    // 切到 custom，附加输出规则同样实时更新
    const styleSelect = container.querySelector('.qp-select[aria-label="风格"]')
    const selectSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
    await actFn(async () => {
      selectSetter.call(styleSelect, 'custom')
      styleSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    await changeValue(maxCharsInput, '128')
    await settle(1)
    assert.equal(container.querySelector('.qp-prompt-view').textContent, 'Forced English rules: at most 51 words', 'custom forced rules live-update with maxChars')
    await clickLang('自动')
    await settle(1)
    assert.equal(container.querySelector('.qp-prompt-view').textContent, '自动规则：不超过 128 个字', 'custom auto rules live-update with maxChars')
  } finally {
    await actFn(async () => root.unmount())
    container.remove()
    stylePromptTemplatesByLangMock = savedStyleTpls
    outputRuleTemplatesByLangMock = savedRuleTpls
    outputRuleTemplatesAutoByLangMock = savedRuleAutoTpls
  }
}

// ---- 保存错误、具体模型拆分及保存期间保留新草稿 ----
{
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const click = (node) => actFn(async () => { node.click() })
  const save = () => container.querySelector('.qp-save-bar button:last-child')
  const saveStatus = () => container.querySelector('.qp-save-bar .qp-status').textContent
  const savedFollow = statusConfig.followSessionModel
  statusConfig.followSessionModel = false
  try {
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle()
    for (const [failure, message] of [
      [async () => ({ ok: false, status: 400, json: async () => ({ error: '设置被拒绝' }) }), '设置被拒绝'],
      [async () => { throw new Error('连接中断') }, '连接中断'],
    ]) {
      nextSaveResponse = failure
      await click(save())
      await settle()
      assert.equal(saveStatus(), '保存失败：' + message)
      assert.equal(save().disabled, false)
      assert.equal(save().textContent, '保存')
    }

    const model = container.querySelector('select[aria-label="生成模型"]')
    assert.ok(model)
    await changeValue(model, 'workbuddy/hy4flash-free')
    await click(container.querySelector('.qp-adv-head'))
    const maxChars = container.querySelector('input[aria-label="单句长度设置"]')
    await changeValue(maxChars, '80')
    const { promise, resolve } = Promise.withResolvers()
    nextSaveResponse = () => promise
    await click(save())
    assert.equal(save().disabled, true)
    assert.equal(save().textContent, '…')
    const submitted = postBodies.at(-1).body.config
    assert.equal(submitted.provider, 'workbuddy')
    assert.equal(submitted.model, 'hy4flash-free')
    assert.equal(submitted.maxChars, 80)
    await changeValue(maxChars, '95')
    await actFn(async () => {
      resolve({ ok: true, json: async () => ({ config: submitted }) })
    })
    await settle()
    assert.equal(save().disabled, false)
    assert.equal(maxChars.value, '95', 'save completion preserves changes made while the request was pending')
    await click(save())
    await settle()
    assert.equal(postBodies.at(-1).body.config.maxChars, 95)
  } finally {
    if (savedFollow === undefined) delete statusConfig.followSessionModel
    else statusConfig.followSessionModel = savedFollow
    nextSaveResponse = null
    await actFn(async () => root.unmount())
    container.remove()
  }
}

// ---- 假时钟到达等待窗口的边界时，组件自行收起占位 ----
{
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const nowNormally = Date.now
  const timeoutNormally = globalThis.setTimeout
  const clearNormally = globalThis.clearTimeout
  const endedAt = nowNormally() - 1000
  let now = endedAt + 1000
  let expiry
  const handle = Symbol('wait window')
  Date.now = () => now
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay !== 14_000) return timeoutNormally(callback, delay, ...args)
    expiry = callback
    return handle
  }
  globalThis.clearTimeout = (timer) => {
    if (timer === handle) expiry = undefined
    else clearNormally(timer)
  }
  try {
    const turn = { turn: 1, end: { time: endedAt, data: { reason: { kind: 'completed' } } } }
    await actFn(async () => root.render(React.createElement(tailEntry.component, { sessionId: 's-empty-expiry', turn })))
    await settle()
    assert.ok(container.querySelector('[data-quip-waiting]'))
    assert.equal(typeof expiry, 'function', 'the remaining 14 seconds were scheduled')
    now = endedAt + 15_000
    await actFn(async () => expiry())
    assert.equal(container.querySelector('[data-quip-waiting]'), null)
  } finally {
    await actFn(async () => root.unmount())
    Date.now = nowNormally
    globalThis.setTimeout = timeoutNormally
    globalThis.clearTimeout = clearNormally
    container.remove()
  }
}

// ---- 同一组件更换 sessionId 后，旧流关闭，状态帧和尾注都由新会话驱动 ----
{
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const turn = { turn: 1, end: { time: Date.now() - 60_000 } }
  const render = (sessionId) => actFn(async () => {
    root.render(React.createElement(tailEntry.component, { sessionId, turn }))
  })
  try {
    await render('s-switch-old')
    await settle()
    const old = esInstances.find((es) => es.url.includes('session=s-switch-old'))
    await actFn(async () => old.emit({ turn: 1, text: '旧会话尾注' }))
    assert.match(container.textContent, /旧会话尾注/)
    await render('s-switch-new')
    await settle()
    const fresh = esInstances.find((es) => es.url.includes('session=s-switch-new'))
    assert.equal(old.readyState, FakeEventSource.CLOSED)
    assert.ok(fresh)
    assert.ok(!container.textContent.includes('旧会话尾注'))
    assert.ok(fetchCalls.some((url) => url.includes('/quips?session=s-switch-new')))
    await actFn(async () => fresh.emit({ state: 'generating', turn: 1 }))
    assert.ok(container.querySelector('[data-quip-waiting]'))
    await actFn(async () => fresh.emit({ turn: 1, text: '新会话尾注' }))
    assert.match(container.textContent, /新会话尾注/)
    assert.equal(container.querySelector('[data-quip-waiting]'), null)
  } finally {
    await actFn(async () => root.unmount())
    container.remove()
  }
}

// ---- 英文词典及含单引号会话 ID 的复制定位命令 ----
{
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const savedSession = fullRecord.session
  const savedLang = document.documentElement.lang
  const clipboard = Object.getOwnPropertyDescriptor(globalThis.navigator, 'clipboard')
  let copied
  const click = (node) => actFn(async () => { node.click() })
  document.documentElement.lang = 'en-US'
  fullRecord.session = "example's session"
  generationListMock = [{ ...listRecord, session: fullRecord.session }]
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true, value: { async writeText(value) { copied = value } },
  })
  try {
    await actFn(async () => {
      root.render(React.createElement(React.Fragment, null,
        React.createElement(settingsEntry.component),
        React.createElement(tailEntry.component, { sessionId: 's-fallback', turn: 3 }),
      ))
    })
    await settle()
    assert.equal(container.querySelector('.qp-save-bar button:last-child').textContent, 'Save')
    assert.match(container.querySelector('.qp-tail').title, /438 in \/ 128 out/)
    const records = container.querySelector('[aria-label="View generation log"]')
    assert.ok(records)
    await click(records)
    await settle()
    assert.ok([...container.querySelectorAll('button')].some((button) => button.textContent === 'Refresh records'))
    await click(container.querySelector('.qp-gen-row'))
    await settle()
    const diagnostics = container.querySelector('.qp-gen-diag button')
    assert.equal(diagnostics.textContent, 'Diagnostics & log lookup')
    await click(diagnostics)
    const copy = container.querySelector('.qp-gen-locate button')
    assert.equal(copy.textContent, 'Copy locate command')
    await click(copy)
    assert.equal(copied, container.querySelector('.qp-gen-cmd').textContent)
    assert.ok(copied.includes(String.raw`-name 'example'\''s session' -exec`))
    assert.ok(copied.includes("jq 'select(.seq==105)'"))
  } finally {
    generationListMock = null
    fullRecord.session = savedSession
    document.documentElement.lang = savedLang
    if (clipboard === undefined) delete globalThis.navigator.clipboard
    else Object.defineProperty(globalThis.navigator, 'clipboard', clipboard)
    await actFn(async () => root.unmount())
    container.remove()
  }
}

dom.window.close()
assert.deepEqual(unexpectedMessages, [], 'no unexpected console.error or console.warn calls')
// ---- 跟随辅助模型：三选一分段控件、三种模式下方内容、固定行刷新同步 auxiliary、保存 payload 与恢复默认 ----
{
  const savedAuxiliary = auxiliaryMock
  const savedConfig = { ...statusConfig }
  auxiliaryMock = {
    available: true, mode: 'automatic', configuredModel: 'automatic', configuredEffort: 'high',
    // providers 里有展示名（WorkBuddy · Hy4 flash，等级 high 的展示名 High）：预览优先用展示名
    resolved: { provider: 'workbuddy', model: 'hy4flash-free' },
  }
  statusConfig.modelSource = 'session'
  statusConfig.followSessionModel = true
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const click = (node) => actFn(async () => { node.click() })
  const radios = () => [...container.querySelectorAll('#qp-model-source [role="radio"]')]
  const radio = (label) => radios().find((node) => node.textContent === label)
  const save = () => [...container.querySelectorAll('button')].find((b) => b.textContent === '保存')
  const auxRow = () => container.querySelector('.qp-aux-row')
  const statusCalls = () => fetchCalls.filter((url) => url.includes('/status')).length
  try {
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle()
    // 三项：跟随会话 / 跟随辅助 / 固定模型；已保存的 session 高亮
    assert.deepEqual(radios().map((node) => node.textContent), ['跟随会话', '跟随辅助', '固定模型'], 'three sources are offered when the host supports the auxiliary model')
    assert.equal(radio('跟随会话').getAttribute('aria-checked'), 'true', 'the saved session source is checked')
    assert.ok(container.textContent.includes('与你在输入框上方选的保持一致'), 'the session hint sits under the control')
    assert.equal(auxRow(), null, 'no auxiliary row under the session source')
    assert.equal(container.querySelector('select[aria-label="生成模型"]'), null, 'no fixed model row under the session source')

    // 切到跟随辅助：仅展示精简说明（含 DSH 设置路径，无标题/预览/刷新按钮）；固定模型行不出现
    await click(radio('跟随辅助'))
    await settle(1)
    assert.equal(radio('跟随辅助').getAttribute('aria-checked'), 'true')
    assert.equal(auxRow().textContent, '跟随 DSH「设置 → 模型 → 辅助模型」里的默认辅助模型与推理等级，每次生成实时读取。', 'the auxiliary row shows only the concise hint')
    assert.equal(auxRow().querySelector('button'), null, 'no refresh button rendered in the auxiliary row')
    assert.equal(container.querySelector('select[aria-label="生成模型"]'), null, 'the fixed model row stays hidden under auxiliary')
    assert.ok(container.querySelector('.qp-status').textContent.includes('有未保存的更改'), 'switching the source marks the draft dirty')

    // 固定模型行保留刷新按钮并重新拉取 /status（顺带刷新 providers）
    await click(radio('固定模型'))
    await settle(1)
    const modelRow = container.querySelector('.qp-model-row')
    assert.ok(modelRow !== null, 'the fixed model row appears under fixed')
    assert.ok(modelRow.textContent.includes('固定模型：使用下方选择的 provider / 模型与思考等级。'), 'the fixed model hint sits in the row')
    assert.ok(!modelRow.textContent.includes('生成模型'), 'no redundant "生成模型" heading inside the fixed row')
    const refresh = [...modelRow.querySelectorAll('button')].find((b) => b.textContent === '刷新')
    assert.ok(refresh !== undefined, 'refresh button stays in the fixed model row')
    const before = statusCalls()
    await click(refresh)
    await settle(2)
    assert.equal(statusCalls(), before + 1, 'refresh re-fetches /status')
    await click(radio('跟随辅助'))
    await settle(1)

    // 保存：payload 带 modelSource 与同步后的兼容字段；保存后草稿与已保存一致
    await click(save())
    await settle(2)
    assert.equal(postBodies.at(-1).body.config.modelSource, 'auxiliary')
    assert.equal(postBodies.at(-1).body.config.followSessionModel, false, 'the legacy field is submitted in sync with modelSource')
    assert.equal(radio('跟随辅助').getAttribute('aria-checked'), 'true', 'the saved auxiliary source stays checked')
    assert.ok(!container.querySelector('.qp-status').textContent.includes('有未保存的更改'), 'saving clears the dirty note')

    // 切到固定模型：模型行出现、辅助预览消失；保存 payload 为 fixed
    await click(radio('固定模型'))
    await settle(1)
    assert.ok(container.querySelector('select[aria-label="生成模型"]') !== null, 'the fixed model row appears under fixed')
    assert.equal(auxRow(), null, 'the auxiliary preview disappears under fixed')
    await click(save())
    await settle(2)
    assert.equal(postBodies.at(-1).body.config.modelSource, 'fixed')
    assert.equal(postBodies.at(-1).body.config.followSessionModel, false)

    // 切回跟随会话并保存：兼容字段同步为 true
    await click(radio('跟随会话'))
    await settle(1)
    await click(save())
    await settle(2)
    assert.equal(postBodies.at(-1).body.config.modelSource, 'session')
    assert.equal(postBodies.at(-1).body.config.followSessionModel, true)

    // 恢复默认：来源回到 defaults.modelSource（session），只重置草稿不发请求
    await click(radio('固定模型'))
    await settle(1)
    const restore = [...container.querySelectorAll('button')].find((b) => b.textContent === '恢复默认')
    const postsBeforeRestore = postBodies.length
    await click(restore)
    await settle(1)
    assert.equal(postBodies.length, postsBeforeRestore, 'restore sends no save request')
    assert.equal(radio('跟随会话').getAttribute('aria-checked'), 'true', 'restore defaults resets the model source from defaults.modelSource')
  } finally {
    auxiliaryMock = savedAuxiliary
    for (const key of Object.keys(statusConfig)) delete statusConfig[key]
    Object.assign(statusConfig, savedConfig)
    nextSaveResponse = null
    await actFn(async () => root.unmount())
    container.remove()
  }
}

// ---- 宿主不支持 DSH 辅助模型（auxiliary.available !== true）：隐藏第三项；已保存的 auxiliary 回退高亮跟随会话并提示 ----
{
  const savedAuxiliary = auxiliaryMock
  const savedConfig = { ...statusConfig }
  auxiliaryMock = { available: false }
  statusConfig.modelSource = 'auxiliary'
  statusConfig.followSessionModel = false
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const click = (node) => actFn(async () => { node.click() })
  const radios = () => [...container.querySelectorAll('#qp-model-source [role="radio"]')]
  const radio = (label) => radios().find((node) => node.textContent === label)
  const save = () => [...container.querySelectorAll('button')].find((b) => b.textContent === '保存')
  try {
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle()
    assert.deepEqual(radios().map((node) => node.textContent), ['跟随会话', '固定模型'], 'the auxiliary option is hidden when the host has no auxiliary service')
    // 控件 value 直传草稿值（auxiliary 不在选项中）→ 两项均不高亮；降级实现以首项作为键盘停靠点
    assert.deepEqual(radios().map((node) => node.getAttribute('aria-checked')), ['false', 'false'], 'neither segment is highlighted while the saved source is unsupported on this host')
    assert.equal(radio('跟随会话').tabIndex, 0, 'the fallback implementation keeps a tab stop on the first segment when none is checked')
    const warning = container.querySelector('.qp-aux-warning')
    assert.ok(warning !== null && warning.textContent.includes('当前宿主不支持 DSH 辅助模型'), 'an explicit notice explains the fallback')
    assert.equal(container.querySelector('.qp-aux-row'), null, 'no auxiliary preview without host support')
    assert.equal(container.querySelector('select[aria-label="生成模型"]'), null, 'no fixed model row while the session hint is shown as the fallback explanation')
    assert.equal(container.querySelector('.qp-status').textContent, '', 'an untouched draft is not dirty even when its source is unsupported')
    // 改选固定模型：提示消失；保存后 payload 为 fixed
    await click(radio('固定模型'))
    await settle(1)
    assert.equal(container.querySelector('.qp-aux-warning'), null, 'the notice disappears once another source is picked')
    assert.ok(container.querySelector('select[aria-label="生成模型"]') !== null)
    await click(save())
    await settle(2)
    assert.equal(postBodies.at(-1).body.config.modelSource, 'fixed')
    assert.equal(postBodies.at(-1).body.config.followSessionModel, false)
    // 响应完全不带 auxiliary 字段的旧版 host 形态由上方「真渲染设置卡」覆盖（mock 默认不返回该字段）
  } finally {
    auxiliaryMock = savedAuxiliary
    for (const key of Object.keys(statusConfig)) delete statusConfig[key]
    Object.assign(statusConfig, savedConfig)
    nextSaveResponse = null
    await actFn(async () => root.unmount())
    container.remove()
  }
}
// ---- 宿主 SegmentedControl 点击已激活项不触发 onChange：sourceUnsupported 时点「跟随会话」必须能切走（不留交互死路） ----
{
  // 复刻宿主 primitives.SegmentedControl 的关键行为：onClick 只在 !active 时调用 onChange；其余 primitives 缺省（走降级实现）
  const h = React.createElement
  const primitivesStub = {
    SegmentedControl({ id, value, options, onChange, label, disabled }) {
      return h('div', { role: 'tablist', 'aria-label': label, 'data-host': 'segments' },
        options.map((option) => {
          const active = value === option.value
          return h('button', {
            key: option.value, id: `${id}-${option.value}`, type: 'button', role: 'tab',
            'aria-selected': active, tabIndex: active ? 0 : -1, disabled,
            onClick: () => { if (!active) onChange(option.value) },
          }, option.label)
        }))
    },
  }
  const stubbedRequire = (id) => (id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : require(id))
  // 用同一份源码重新实例化 factory，让 primitives 的 require 命中桩（只影响这个块里的组件实例）
  const instantiateClient = new Function('window', source)
  const prevLoader = dom.window.__ModuleLoader__
  let stubLoaded = null
  dom.window.__ModuleLoader__ = { load(def) { stubLoaded = def } }
  const savedAuxiliary = auxiliaryMock
  const savedConfig = { ...statusConfig }
  auxiliaryMock = { available: false }
  statusConfig.modelSource = 'auxiliary'
  statusConfig.followSessionModel = false
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  const click = (node) => actFn(async () => { node.click() })
  try {
    instantiateClient(dom.window)
    const stubExports = stubLoaded.factory(stubbedRequire)
    const stubRegistered = new Map()
    let stubSlotName = ''
    stubExports.apply({
      effect(setup) { const dispose = setup?.(); return () => dispose?.() },
      on() {},
      remote: mockCtx.remote,
      slots: {
        inject(name, callback) { stubSlotName = name; callback() },
        register(options, component) { stubRegistered.set(`${stubSlotName}:${options.id ?? options.key}`, { options, component }) },
      },
    })
    const stubSettings = stubRegistered.get('plugins.bundle.config:@yulaiz/dsh-quip')
    assert.ok(stubSettings !== undefined, 'stubbed instance registers the settings slot')
    await actFn(async () => { root.render(React.createElement(stubSettings.component, {})) })
    await settle()
    // sourceUnsupported 时来源控件不走宿主 SegmentedControl（value 不匹配 option 会让宿主版 selected=-1：
    // 指示器左溢、全部 tab 失焦），改走零构建降级实现（role=radiogroup / radio，首项为键盘停靠点）
    const sourceGroup = () => container.querySelector('#qp-model-source')
    const radios = () => [...container.querySelectorAll('#qp-model-source [role="radio"]')]
    assert.equal(sourceGroup()?.getAttribute('role'), 'radiogroup', 'the source control falls back to the built-in radiogroup while unsupported')
    assert.equal(container.querySelector('[role="tablist"][aria-label="生成模型来源"]'), null, 'the host SegmentedControl is bypassed only in this state')
    assert.deepEqual(radios().map((radio) => radio.textContent), ['跟随会话', '固定模型'], 'the auxiliary option is hidden without host support')
    assert.deepEqual(radios().map((radio) => radio.getAttribute('aria-checked')), ['false', 'false'], 'the control value is the draft source, so neither segment is checked')
    assert.equal(radios()[0].tabIndex, 0, 'the first segment keeps a keyboard tab stop')
    assert.equal(radios()[1].tabIndex, -1)
    assert.ok(container.textContent.includes('与你在输入框上方选的保持一致'), 'the session hint still renders as the fallback explanation')
    assert.ok(container.querySelector('.qp-aux-warning') !== null, 'the unsupported-source notice still renders')
    assert.equal(container.querySelector('.qp-status').textContent, '', 'the draft starts clean')
    // 关键：按提示直接点「跟随会话」（降级实现无论激活与否都触发 onChange）→ 草稿切到 session、提示消失、变脏
    await click(radios()[0])
    await settle(1)
    // 切到 session 后草稿已受支持：控件立即回到宿主 SegmentedControl（role=tab / aria-selected），降级实现退场
    const hostSelected = () => container.querySelector('[role="tablist"][aria-label="生成模型来源"] [role="tab"][aria-selected="true"]')?.textContent
    assert.equal(hostSelected(), '跟随会话', 'clicking the session segment selects it and the control switches back to the host version at once')
    assert.equal(container.querySelector('#qp-model-source [role="radio"]'), null)
    assert.equal(container.querySelector('.qp-aux-warning'), null, 'the notice disappears once the user follows it')
    assert.ok(container.querySelector('.qp-status').textContent.includes('有未保存的更改'), 'the switch marks the draft dirty')
    await click([...container.querySelectorAll('button')].find((b) => b.textContent === '保存'))
    await settle(2)
    assert.equal(postBodies.at(-1).body.config.modelSource, 'session', 'saving after the direct click writes session')
    assert.equal(postBodies.at(-1).body.config.followSessionModel, true)
    // 保存后 status.config 回填为 session：仍由宿主 SegmentedControl 承载
    assert.equal(hostSelected(), '跟随会话', 'the host SegmentedControl stays in charge after the save')
  } finally {
    dom.window.__ModuleLoader__ = prevLoader
    auxiliaryMock = savedAuxiliary
    for (const key of Object.keys(statusConfig)) delete statusConfig[key]
    Object.assign(statusConfig, savedConfig)
    nextSaveResponse = null
    await actFn(async () => root.unmount())
    container.remove()
  }
}
console.log('client jsdom render smoke: ALL OK')
