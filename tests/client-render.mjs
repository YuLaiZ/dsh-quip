/**
 * Client 半边的 jsdom 真渲染冒烟：真实 client render（含异步 fetch、状态
 * 更新与重渲染），覆盖设置卡「控件态」与生成记录面板——崩溃（设置卡空白
 * 类 bug）会以 React 错误直接抛出。
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'

const require = createRequire(import.meta.url)
const React = require('react')
const { createRoot } = require('react-dom/client')
const actUtils = require('react-dom/test-utils')
const actFn = typeof React.act === 'function' ? React.act : actUtils.act

// ---- jsdom 全局 ----
const dom = new JSDOM('<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>', { url: 'http://127.0.0.1:65412/' })
globalThis.window = dom.window
globalThis.document = dom.window.document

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
  modelContextWindow: 128000, modelDefaultMaxTokens: 8192,
  maxChars: 64, includeReasoning: true, fallbackEnabled: true,
  redacted: true, pluginVersion: '0.1.0', hostVersion: '0.2.2-rc.5',
}
// 故障注入：只让下一次对应请求失败（各场景块置位，消费一次自动复位）
let failListOnce = false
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
// /status 的 defaults：host 从 schema 现算的全量默认值，「恢复默认」按钮的数据来源；
// 整体置 null 可模拟旧版 host（响应不带该字段），用完恢复
let defaultsMock = {
  enabled: true, style: 'bigfish', outputLanguage: 'auto', customPrompt: '', followSessionModel: true,
  provider: 'auto', model: 'auto', reasoningEffort: 'auto',
  maxChars: 64, temperature: 1.2, timeoutSeconds: 120,
  includeInterrupted: false, includeReasoning: true, includeRecentContext: false, redact: true,
  fallback: true, historyPerSession: 32, writeSessionLog: false,
}
// 状态驱动等待态的 watch 夹具：按 session 前缀 s-(gen|sub|…) 的 /quips 响应返回它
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
        // custom 风格末尾自动附加的公共输出规则（旧版 host 场景由 outputRulesMock = null 模拟）
        outputRules: outputRulesMock,
        outputRulesByLang: outputRulesByLangMock,
        outputRulesAutoByLang: outputRulesAutoByLangMock,
        // 全部配置字段的默认值（旧版 host 场景由 defaultsMock = null 模拟）
        defaults: defaultsMock,
        // 记录目录的真实路径：面板「打开记录文件夹」把它交给宿主
        dataDir: '/tmp/dsh-quip-test/generations',
      }),
    }
  }
  if (target.includes('/config') && init?.method === 'POST') {
    // 记录保存请求的 body：设置卡测试断言写回的 timeoutSeconds / redact
    fetchCalls.push(target)
    postBodies.push({ url: target, body: JSON.parse(init.body) })
    return { ok: true, json: async () => ({ config: postBodies[postBodies.length - 1]?.body?.config ?? {} }) }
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
    return { ok: true, json: async () => ({ generations: [listRecord, listRecord2, listRecord3] }) }
  }
  if (target.includes('/quips')) {
    // 计数进 fetchCalls（现有断言都按 /generations 过滤，不受影响）：
    // SSE onopen 补拉全量的测试要数 /quips 的请求次数
    fetchCalls.push(target)
    // s-empty / s-stale：该轮没有俏皮话、响应不带 watch（旧版 host 形态，等待态回退时间窗）
    if (/session=s-(empty|stale)/.test(target)) {
      return { ok: true, json: async () => ({ quips: [] }) }
    }
    // 状态驱动等待态的夹具会话：响应带 watch（对象每次浅拷贝，测试块改 watchFixture 不影响已返回的旧值）
    if (/session=s-(gen|dock|sub|restore|aborted-off|aborted-on|off|gap|degraded|reconnect)/.test(target)) {
      return {
        ok: true,
        json: async () => ({
          quips: [],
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
    register(options, component) { registered.set(`${currentSlotName}:${options.id}`, { options, component }) },
  },
}
moduleExports.apply(mockCtx)
for (const [name, callback] of injected.entries()) { currentSlotName = name; callback() }

const tailEntry = registered.get('conversation.chat.turnTail:dsh-quip')
const settingsEntry = registered.get('settings.section:dsh-quip-settings')
const settingsIconEntry = registered.get('settings.section.icon:dsh-quip-settings')
const inputEntry = registered.get('conversation.input.dock:dsh-quip-session')
assert.ok(tailEntry, 'tail component registered')
assert.ok(settingsEntry, 'settings component registered')
assert.ok(settingsIconEntry, 'settings nav icon component registered under the same id')
assert.equal(settingsEntry.options.label(), '大肥鱼碎碎念', 'settings nav label uses the Chinese plugin title')
// 两个槽登记 id 必须不同（同 id 会互相干扰，见 0.2.2 修复）
assert.notEqual(tailEntry.options.id, settingsEntry.options.id, 'tail and settings ids differ')
{
  const iconContainer = document.createElement('div')
  const iconRoot = createRoot(iconContainer)
  try {
    await actFn(async () => { iconRoot.render(React.createElement(settingsIconEntry.component, { size: 16 })) })
    const svg = iconContainer.querySelector('svg')
    assert.ok(svg !== null, 'settings nav icon renders an svg')
    assert.equal(svg.getAttribute('width'), '16', 'settings nav icon honors size prop')
  } finally {
    await actFn(async () => iconRoot.unmount())
  }
}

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
  root.unmount()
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
  assert.ok(title.includes('兜底池'), 'hover detail names the fallback pool: ' + title)
  assert.ok(title.includes('zai-coding-cn/glm-5.4'), 'hover detail keeps the attempted route: ' + title)
  root.unmount()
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
  root.unmount()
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
  root.unmount()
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

  // 控件态：风格下拉 + 风格标签
  assert.ok(html.includes('qp-select'), 'selects rendered')
  assert.ok(html.includes('俏皮'), 'style labels rendered')
  // 默认跟随会话模型：固定模型行不出现，模型选项也不渲染
  assert.ok(!html.includes('glm-5.3-flash'), 'fixed model row hidden while following the session')
  const followToggle = container.querySelector('input[aria-label="跟随会话模型"]')
  assert.ok(followToggle !== null, 'follow-session toggle rendered')
  assert.equal(followToggle.checked, true, 'follow-session defaults on')

  // 关掉跟随：固定模型行出现，模型选项可见
  await actFn(async () => { followToggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  const afterUnfollow = container.innerHTML
  assert.ok(afterUnfollow.includes('glm-5.3-flash'), 'model options rendered once not following')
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
  assert.ok(narrow !== null, 'reasoning effort select rendered for a model with efforts')
  assert.ok(narrow.closest('.qp-actions')?.querySelector('.qp-select:not(.qp-select--narrow)') !== null, 'reasoning select sits in the model row')
  assert.ok(narrow.textContent.includes('High'), 'effort options rendered')
  assert.equal(narrow.value, 'auto', 'effort defaults to auto')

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
  assert.ok([...container.querySelectorAll('button')].some((b) => /刷新|Refresh/.test(b.textContent)), 'refresh is a labelled button')
  assert.ok(afterOpen.includes('（叉腰）稳了'), 'generation record text visible')

  // 点开一条记录详情（素材全文来自单条 ?ts= 请求，点击后等它落地再断言）
  const row = container.querySelector('.qp-gen-row')
  assert.ok(row !== null, 'generation row exists')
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

  // 会话日志定位：详情列出 turn / seq / step / message.id / after 锚点，并给出可复制的定位命令
  const locate = container.querySelector('.qp-gen-locate')
  assert.ok(locate !== null, 'locate block rendered for a record with a session')
  const command = locate.querySelector('.qp-gen-cmd').textContent
  assert.ok(command.includes("-name 's1'"), 'locate command finds the session directory: ' + command)
  assert.ok(command.includes('.seq==105'), 'locate command hits the exact record seq: ' + command)
  assert.ok(command.includes('zstd -dc'), 'locate command decodes the zstd log')
  const copyBtn = locate.querySelector('button[data-copy]')
  assert.ok(copyBtn !== null, 'copy button exists')
  assert.ok(/复制|Copy/.test(copyBtn.textContent), 'copy button is labelled: ' + copyBtn.textContent)
  const detailText = container.querySelector('.qp-gen-detail').textContent
  for (const expected of ['1', '105', '8', 'quip-s1-1-8-abc', '102']) {
    assert.ok(detailText.includes(expected), 'detail shows locate coordinate ' + expected)
  }
  // 合并后的文本字段：详情只有「文本」一项，不再有「结果 / 模型原始输出」两份
  assert.ok(detailText.includes('文本'), 'detail shows the merged text field')
  assert.ok(!detailText.includes('模型原始输出'), 'raw output row is gone')
  assert.ok(!detailText.includes('结果'), 'result row is gone')
  assert.ok(detailText.includes('（叉腰）稳了'), 'detail text is the shown line')
  // 每条记录显示所属文件：行内一处、详情里带完整路径一处
  assert.equal(container.querySelectorAll('.qp-gen-file').length, 1, 'row shows the record file name')
  // 行内只显示时间戳部分（窄面板下省宽度），完整文件名在 hover title 里
  assert.equal(container.querySelector('.qp-gen-file').textContent, '20261124-172100')
  assert.equal(container.querySelector('.qp-gen-file').getAttribute('title'), '/tmp/dsh-quip-test/generations/generations-20261124-172100.jsonl')
  assert.ok(detailText.includes('/tmp/dsh-quip-test/generations/generations-20261124-172100.jsonl'), 'detail shows the full record path')
  // 「打开记录文件夹」：宿主能打开 → 按钮可用；点击把目录路径交给 session Remote（不带 action = 直接进入目录）
  const openBtn = [...container.querySelectorAll('.qp-gen-head-actions .qp-btn')].find((b) => /打开记录文件夹/.test(b.textContent))
  assert.ok(openBtn !== null, 'open-folder button rendered when the panel is open')
  assert.equal(openBtn.disabled, false, 'open-folder button is enabled when the host can open paths')
  await actFn(async () => { openBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.deepEqual(openedPaths, [{ path: '/tmp/dsh-quip-test/generations' }], 'open-folder hands the records dir to session.openWorkspacePath without an action')
  // 保留策略提示：告诉用户不会自动清理、想删就删文件
  assert.ok(/永久保存/.test(container.querySelector('.qp-gen-hint:last-of-type')?.textContent ?? ''), 'retention hint is shown')
  // jsdom 没有 clipboard：点复制应落到「复制失败，请手动选中复制」而不是抛错
  await actFn(async () => { copyBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  assert.ok(/复制失败|Copy failed/.test(container.querySelector('.qp-gen-locate button').textContent), 'missing clipboard degrades to a hint')
  root.unmount()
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

  // 设置卡新控件：超时数字输入（初值来自 /status config）与脱敏开关（默认开）
  const timeoutInput = container.querySelector('input[type="number"][aria-label="生成超时（秒）"]')
  assert.ok(timeoutInput !== null, 'timeout number input rendered')
  assert.equal(timeoutInput.value, '120', 'timeout input reflects the status config')
  assert.equal(timeoutInput.getAttribute('min'), '5', 'timeout input has min=5')
  assert.equal(timeoutInput.getAttribute('max'), '600', 'timeout input has max=600')
  const redactToggle = container.querySelector('input[type="checkbox"][aria-label="素材脱敏"]')
  assert.ok(redactToggle !== null, 'redact toggle rendered')
  assert.equal(redactToggle.checked, true, 'redact toggle defaults on')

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
    .find((b) => /刷新记录|Refresh records/.test(b.textContent))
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
  for (const expected of ['素材正文', '先想想这轮干了啥', '（叉腰）稳了', 'auto → low', 'stop', '0.2.2-rc.5', '128000', '已脱敏']) {
    assert.ok(detailText.includes(expected), `full detail shows ${expected}: ${detailText.slice(0, 300)}`)
  }

  // 收起该行再展开：用缓存，单条请求不再增加
  await actFn(async () => { row.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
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

  root.unmount()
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
  // 超时输入中间态：清空输入框要保留空串（Number('') 是 0，不能把框顶成 0 再出现「05」）
  const timeoutInput = container.querySelector('input[type="number"][aria-label="生成超时（秒）"]')
  assert.ok(timeoutInput !== null, 'timeout input found in the save block')
  // jsdom + react-dom 18.3 下，text input 的 onChange 事件通路（input/change 派发 +
  // value tracker 检测）不生效，而 select/checkbox 通路正常；这里直接调用 React 绑定
  // 的 onChange（等价于 fireEvent，白盒通路），验证处理器的行为而不是平台事件系统
  const propsKey = Object.keys(timeoutInput).find((k) => k.startsWith('__reactProps$'))
  assert.ok(propsKey !== undefined, 'react props bound to the timeout input')
  await actFn(async () => { timeoutInput[propsKey].onChange({ target: { value: '' } }) })
  assert.equal(timeoutInput.value, '', 'cleared timeout input keeps the empty string mid-state')
  // 空串点保存：Number('') || 120 落回默认 120
  await actFn(async () => { saveButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.equal(postBodies.length, 1, 'save POST captured once')
  const sentConfig = postBodies[0]?.body?.config
  assert.equal(sentConfig?.timeoutSeconds, 120, 'save sends timeoutSeconds')
  assert.equal(sentConfig?.redact, true, 'save sends redact')
  root.unmount()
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
  assert.ok(container.textContent.includes('读取失败'), 'failed list load shows the failure hint')
  const refreshRecordsBtn = [...container.querySelectorAll('.qp-gen-head-actions .qp-btn')]
    .find((b) => /刷新记录|Refresh records/.test(b.textContent))
  assert.ok(refreshRecordsBtn !== undefined, 'refresh-records button stays available on failure')
  await actFn(async () => { refreshRecordsBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  await actFn(async () => { await new Promise((resolve) => setImmediate(resolve)) })
  assert.ok(container.querySelector('.qp-gen-list') !== null, 'retrying via refresh shows the list again')
  root.unmount()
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
  root.unmount()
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
    root.unmount()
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
    .find((b) => /刷新记录|Refresh records/.test(b.textContent))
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

  root.unmount()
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
    root.unmount()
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
    root.unmount()
  } finally {
    watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
  }
}

// ---- SSE 不可用（降级轮询）时回退 15 秒窗口：现状行为保留 ----
{
  watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
  try {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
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
    await actFn(async () => { es.failClosed() })
    await settle()
    assert.ok(container.innerHTML.includes('data-quip-waiting="true"'), 'degraded polling keeps the 15s fallback window')
    root.unmount()
  } finally {
    watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
  }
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
  offRoot.unmount()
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
  onRoot.unmount()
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
  offWatchRoot.unmount()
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
    root.unmount()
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
    root.unmount()
  } finally {
    watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
  }
}

// ---- done 帧把轮次记为已落定：即使仍在窗口内也不再占位 ----
{
  watchFixture = { enabled: true, subagent: false, includeInterrupted: true, generating: [] }
  try {
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    // 刚结束 0.5 秒：正常时间窗内没有 done 帧会显示占位
    const turn11 = { turn: 11, end: { time: Date.now() - 500, data: { reason: { kind: 'completed' } } }, status: 'closed' }
    await actFn(async () => {
      root.render(React.createElement(tailEntry.component, { sessionId: 's-settled', turn: turn11, seq: 10, openFile: () => {} }))
    })
    await settle()
    const es = esInstances.find((instance) => instance.url.includes('session=s-settled'))
    assert.ok(es !== undefined, 'settled session opens the watch stream')
    await actFn(async () => { es.onopen?.() })
    await settle(1)
    assert.ok(container.innerHTML.includes('data-quip-waiting="true"'), 'freshly ended turn inside the window shows the placeholder before done')
    await actFn(async () => { es.emit({ state: 'done', turn: 11 }) })
    assert.ok(!container.innerHTML.includes('data-quip-waiting'), 'done frame keeps the placeholder away even inside the window')
    root.unmount()
  } finally {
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
    root.unmount()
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
    assert.ok(container.querySelector('input[aria-label="单句长度设置"]') === null, 'advanced inputs stay hidden while collapsed')
    await actFn(async () => { advHead.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(1)
    const maxCharsInput = container.querySelector('input[type="number"][aria-label="单句长度设置"]')
    const temperatureInput = container.querySelector('input[type="number"][aria-label="生成温度"]')
    const fallbackToggle = container.querySelector('input[type="checkbox"][aria-label="失败时用兜底句"]')
    const interruptedToggle = container.querySelector('input[type="checkbox"][aria-label="中断的轮次也生成"]')
    const historyInput = container.querySelector('input[type="number"][aria-label="每会话保留条数"]')
    for (const [name, node] of [
      ['maxChars', maxCharsInput], ['temperature', temperatureInput], ['fallback', fallbackToggle],
      ['includeInterrupted', interruptedToggle], ['historyPerSession', historyInput],
    ]) {
      assert.ok(node !== null, `advanced ${name} control rendered`)
    }
    // /status 的 config 回填初值
    assert.equal(maxCharsInput.value, '80', 'maxChars input reflects the status config')
    assert.equal(temperatureInput.value, '0.7', 'temperature input reflects the status config')
    assert.equal(fallbackToggle.checked, false, 'fallback toggle reflects the status config')
    assert.equal(interruptedToggle.checked, true, 'includeInterrupted toggle reflects the status config')
    assert.equal(historyInput.value, '16', 'historyPerSession input reflects the status config')
    // 数字输入走 React 绑定的 onChange（jsdom + react-dom 18.3 的 text input 事件通路不生效，见前）
    const inputProps = (node) => {
      const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'))
      assert.ok(key !== undefined, 'react props bound to the advanced number input')
      return node[key]
    }
    await actFn(async () => { inputProps(maxCharsInput).onChange({ target: { value: '100' } }) })
    await actFn(async () => { inputProps(temperatureInput).onChange({ target: { value: '1.5' } }) })
    await actFn(async () => { inputProps(historyInput).onChange({ target: { value: '8' } }) })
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
    await actFn(async () => { inputProps(maxCharsInput2).onChange({ target: { value: '' } }) })
    await actFn(async () => { inputProps(temperatureInput2).onChange({ target: { value: '5' } }) })
    await actFn(async () => { saveButton.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(2)
    const sent2 = postBodies[1]?.body?.config
    assert.equal(sent2?.maxChars, 64, 'cleared maxChars falls back to the default, not an empty payload')
    assert.equal(sent2?.temperature, 2, 'out-of-range temperature clamps to the schema max')
    assert.ok(!JSON.stringify(sent2).includes('NaN'), 'no NaN reaches the save payload')
    root.unmount()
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
    const langRow = container.querySelector('.qp-select[aria-label="输出语言"]')?.closest('.qp-row') ?? null
    assert.ok(langRow !== null && styleRow.nextElementSibling === langRow, 'the output language row sits below the style row')
    // 默认 playful（内置）：只读块紧跟风格/输出语言行，文本取 mock 的该风格提示词；textarea 不出现
    let promptBlock = langRow.nextElementSibling
    assert.ok(promptBlock !== null && promptBlock.querySelector('.qp-prompt-view') !== null, 'the read-only prompt view sits directly below the style/language rows')
    assert.equal(promptBlock.querySelector('.qp-prompt-view').textContent, stylePromptsMock.playful, 'the read-only view shows the current style prompt')
    assert.ok(container.querySelector('#qp-custom-prompt') === null, 'no custom prompt textarea for a built-in style')
    assert.equal(promptBlock.querySelector('.qp-prompt-view').getAttribute('tabindex'), '0', 'the read-only pre is focusable for keyboard scrolling')
    // 只读 pre 是文本容器、无内部文本节点语义：可编程关联的名称挂 aria-label（与可见标签同文本）
    assert.equal(promptBlock.querySelector('.qp-prompt-view').getAttribute('aria-label'), '俏皮弹幕 的提示词', 'the read-only pre carries an accessible name for the style prompt')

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
    const customTextarea = Array.from(promptBlock.children).find((child) => child.tagName === 'TEXTAREA') ?? null
    assert.ok(customTextarea !== null && customTextarea.id === 'qp-custom-prompt', 'the textarea is a direct child of the prompt block, full-width like the read-only pre')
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
    root.unmount()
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
    root.unmount()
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
    const restoreBtn = [...container.querySelectorAll('.qp-actions button')].find((b) => /恢复默认|Restore defaults/.test(b.textContent))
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
    const reactProps = (node) => {
      const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'))
      assert.ok(key !== undefined, 'react props bound to the control')
      return node[key]
    }
    await actFn(async () => { reactProps(customTextarea).onChange({ target: { value: '我自己的提示词XYZ' } }) })
    const timeoutInput = container.querySelector('input[type="number"][aria-label="生成超时（秒）"]')
    await actFn(async () => { reactProps(timeoutInput).onChange({ target: { value: '300' } }) })
    // 展开高级选项并改两项（展开状态后面要核对「恢复默认」不动它）
    await actFn(async () => { container.querySelector('.qp-adv-head').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(1)
    const maxCharsInput = container.querySelector('input[type="number"][aria-label="单句长度设置"]')
    const fallbackToggle = container.querySelector('input[type="checkbox"][aria-label="失败时用兜底句"]')
    await actFn(async () => { reactProps(maxCharsInput).onChange({ target: { value: '100' } }) })
    await actFn(async () => { fallbackToggle.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(1)
    // 前置确认：草稿确实已是非默认值
    assert.equal(styleSelect.value, 'custom', 'style draft was changed to custom')
    assert.equal(timeoutInput.value, '300', 'timeout draft was changed away from the default')
    assert.equal(maxCharsInput.value, '100', 'maxChars draft was changed away from the default')
    assert.equal(fallbackToggle.checked, false, 'fallback draft was toggled off')

    // 点「恢复默认」：不发请求、提示出现、控件回到 defaults
    const postsBefore = postBodies.length
    await actFn(async () => { restoreBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(1)
    assert.equal(postBodies.length, postsBefore, 'restoring defaults sends no save request')
    const note = container.querySelector('.qp-status')
    assert.ok(note !== null && note.textContent.includes('已恢复默认值'), 'the restored-defaults note shows in the save status slot')
    assert.equal(container.querySelector('.qp-select[aria-label="风格"]').value, 'bigfish', 'style resets to the default')
    assert.equal(container.querySelector('input[type="number"][aria-label="生成超时（秒）"]').value, '120', 'timeout resets to the default')
    assert.equal(container.querySelector('input[type="number"][aria-label="单句长度设置"]').value, '64', 'maxChars resets to the default')
    assert.equal(container.querySelector('input[type="checkbox"][aria-label="失败时用兜底句"]').checked, true, 'fallback resets to the default')
    // 只重置草稿值：高级选项仍保持展开
    assert.equal(container.querySelector('.qp-adv-head').getAttribute('aria-expanded'), 'true', 'restore keeps the advanced section expanded (draft values only)')

    // 再点保存才发请求，payload 逐字段等于 defaults（customPrompt 的重置由这里核对）
    const saveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === '保存')
    await actFn(async () => { saveBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(2)
    assert.equal(postBodies.length, postsBefore + 1, 'only the explicit save after restore sends a request')
    assert.deepEqual(postBodies[postBodies.length - 1]?.body?.config, defaultsMock, 'the save after restore sends exactly the defaults as the payload')
  } finally {
    root.unmount()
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
    assert.equal(container.querySelector('input[type="number"][aria-label="生成超时（秒）"]').value, '300', 'config non-boolean fields still fill the draft (timeout)')
    // 「失败时用兜底句」在高级选项里：先展开再断言
    await actFn(async () => { container.querySelector('.qp-adv-head').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(1)
    assert.equal(container.querySelector('input[type="number"][aria-label="单句长度设置"]').value, '100', 'config non-boolean fields still fill the draft (maxChars)')
    const booleanOnLabels = ['启用大肥鱼碎碎念', '跟随会话模型', '素材带上思考过程', '素材脱敏', '失败时用兜底句']
    for (const label of booleanOnLabels) {
      const box = container.querySelector(`input[type="checkbox"][aria-label="${label}"]`)
      assert.ok(box !== null, `boolean checkbox rendered for ${label}`)
      assert.equal(box.checked, true, `config missing boolean fields falls back to on (${label})`)
    }
    const interruptedBox = container.querySelector('input[type="checkbox"][aria-label="中断的轮次也生成"]')
    assert.ok(interruptedBox !== null, 'includeInterrupted checkbox rendered')
    assert.equal(interruptedBox.checked, false, 'config missing boolean fields falls back to off (includeInterrupted)')
    const recentContextBox = container.querySelector('input[type="checkbox"][aria-label="素材带上轻量前情"]')
    assert.ok(recentContextBox !== null, 'includeRecentContext checkbox rendered')
    assert.equal(recentContextBox.checked, false, 'config missing boolean fields falls back to off (includeRecentContext)')

    // 恢复默认路径：defaults 缺布尔字段同样安全（两条路径共用 draftFrom，只验一处来源也各自锁一遍）
    const restoreBtn = [...container.querySelectorAll('.qp-actions button')].find((b) => /恢复默认|Restore defaults/.test(b.textContent))
    assert.ok(restoreBtn !== undefined, 'restore-defaults button rendered for a boolean-less defaults object')
    await actFn(async () => { restoreBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(1)
    assert.equal(container.querySelector('.qp-select[aria-label="风格"]').value, 'roast', 'restore applies the boolean-less defaults (style)')
    assert.equal(container.querySelector('input[type="number"][aria-label="生成超时（秒）"]').value, '240', 'restore applies the boolean-less defaults (timeout)')
    assert.equal(container.querySelector('input[type="number"][aria-label="单句长度设置"]').value, '48', 'restore applies the boolean-less defaults (maxChars)')
    for (const label of booleanOnLabels) {
      assert.equal(container.querySelector(`input[type="checkbox"][aria-label="${label}"]`).checked, true, `defaults missing boolean fields falls back to on (${label})`)
    }
    assert.equal(container.querySelector('input[type="checkbox"][aria-label="中断的轮次也生成"]').checked, false, 'defaults missing boolean fields falls back to off (includeInterrupted)')
    assert.equal(container.querySelector('input[type="checkbox"][aria-label="素材带上轻量前情"]').checked, false, 'defaults missing boolean fields falls back to off (includeRecentContext)')
    assert.equal(container.querySelector('input[type="checkbox"][aria-label="写入会话日志"]').checked, false, 'missing defaults keep session writing off')
    assert.equal(postBodies.length, 0, 'restore of a boolean-less defaults still sends no save request')
  } finally {
    root.unmount()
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
      [...container.querySelectorAll('button')].some((b) => /恢复默认|Restore defaults/.test(b.textContent)),
      false,
      'no restore-defaults button without defaults',
    )
    root.unmount()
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
    assert.ok(historyHint.includes('只保留最近'), 'the kept-per-session hint states the count-based retention: ' + historyHint)
    assert.ok(historyHint.includes('不影响会话日志与生成记录') || historyHint.includes('会话日志与生成记录不受影响'), 'the hint states logs are unaffected')
    assert.ok(historyHint.includes('重新打开会话才会读回更多'), 'the hint states raising the limit needs a session reopen to read more back')
    assert.ok(historyHint.includes('范围 4–512'), 'the hint keeps the range')
    root.unmount()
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
  assert.ok(detailText.includes('cacheReadTokens'), 'extra usage keys reach the detail grid')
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
  root.unmount()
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
    root.unmount()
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
    root.unmount()
  } finally {
    fullRecord.text = previousText
    fullRecord.rawText = previousRaw
  }
}

// ---- Tooltip 桩路径：注入最小 primitives，验证宿主 Tooltip 用法与原生 title 的移除 ----
{
  const tooltipCalls = []
  const primitivesStub = {
    DisclosureRow: null,
    Button: null,
    Tooltip(props) { tooltipCalls.push(props); return props.children },
  }
  const stubbedRequire = (id) => (id === '@deepseek-ai/dsh-client-ui-primitives' ? primitivesStub : require(id))
  // client.js 是 ESM，重复 import 走缓存；这里用同一份源码重新实例化一个 factory，
  // 让 primitives 的 require 命中桩（只影响这个块里拿到的组件实例）
  const source = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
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
        register(options, component) { stubRegistered.set(`${stubSlotName}:${options.id}`, { options, component }) },
      },
    })
    const stubTail = stubRegistered.get('conversation.chat.turnTail:dsh-quip')
    const stubSettings = stubRegistered.get('settings.section:dsh-quip-settings')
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
    tailRoot.unmount()

    // 面板与设置卡的悬停目标：刷新模型 / 思考等级 / 行路由 / 文件 / 模型 / meta / 打开文件夹
    tooltipCalls.length = 0
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    await actFn(async () => { root.render(React.createElement(stubSettings.component, {})) })
    await settle(2)
    await actFn(async () => { container.querySelector('input[aria-label="跟随会话模型"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(1)
    const reloadBtn = container.querySelector('button[aria-label="刷新模型列表"]')
    assert.ok(reloadBtn !== null, 'reload button rendered for the tooltip check')
    assert.equal(reloadBtn.getAttribute('title'), null, 'reload button carries no native title with the host Tooltip')
    assert.ok(tooltipCalls.some((candidate) => candidate.label === '刷新模型列表'), 'reload tooltip keeps its label')
    const modelSelect = container.querySelector('.qp-select[aria-label="生成模型"]')
    await actFn(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
      setter.call(modelSelect, 'zai-coding-cn/glm-5.3')
      modelSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    await settle(1)
    const narrow = container.querySelector('.qp-select--narrow')
    assert.ok(narrow !== null, 'reasoning select rendered for the tooltip check')
    assert.equal(narrow.getAttribute('title'), null, 'reasoning select carries no native title with the host Tooltip')
    assert.ok(tooltipCalls.some((candidate) => candidate.label === '思考等级'), 'reasoning tooltip keeps its label')
    await actFn(async () => { container.querySelector('.qp-gen-head[role="button"]').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(2)
    const stubRow = container.querySelector('.qp-gen-row')
    assert.ok(stubRow !== null, 'generation row rendered for the tooltip check')
    assert.equal(stubRow.getAttribute('title'), null, 'generation row carries no native title with the host Tooltip')
    assert.equal(container.querySelector('.qp-gen-file').getAttribute('title'), null, 'file cell carries no native title with the host Tooltip')
    assert.equal(container.querySelector('.qp-gen-model').getAttribute('title'), null, 'model cell carries no native title with the host Tooltip')
    assert.equal(container.querySelector('.qp-gen-meta')?.getAttribute('title') ?? null, null, 'meta cell carries no native title with the host Tooltip')
    const openFolderBtn = [...container.querySelectorAll('.qp-gen-head-actions .qp-btn')].find((b) => /打开记录文件夹/.test(b.textContent))
    assert.ok(openFolderBtn !== undefined, 'open-folder button rendered for the tooltip check')
    assert.equal(openFolderBtn.getAttribute('title'), null, 'open-folder button carries no native title with the host Tooltip')
    // Tooltip 的 label 与原 title 文本一致、children 被原样渲染。
    // 整行与行内单元格的 Tooltip 是嵌套的：真实宿主靠 context 抑制嵌套双气泡
    // （内层打开时外层隐藏），桩不模拟 context 行为，这里只验证两层各自的
    // label 文本与 children——嵌套结构与文案不变
    assert.ok(
      tooltipCalls.some((candidate) => candidate.label === 'zai-coding-cn/glm-5.3-flash' && candidate.children.props.className === 'qp-gen-row'),
      'row tooltip keeps the route text and wraps the row',
    )
    assert.ok(tooltipCalls.some((candidate) => candidate.label === '/tmp/dsh-quip-test/generations/generations-20261124-172100.jsonl'), 'file tooltip keeps the full path')
    assert.ok(tooltipCalls.some((candidate) => candidate.label === '10 进 / 2 出 · 800 毫秒'), 'meta tooltip keeps the usage summary')
    assert.ok(tooltipCalls.some((candidate) => candidate.label === '/tmp/dsh-quip-test/generations'), 'open-folder tooltip carries the records directory')
    assert.equal(container.querySelector('.qp-gen-file').textContent, '20261124-172100', 'tooltip children keep the file cell text as-is')
    root.unmount()
  } finally {
    dom.window.__ModuleLoader__ = prevLoader
  }
}

// ---- 输出语言下拉联动提示词预览、保存携带 outputLanguage、恢复默认重置为 auto ----
{
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    postBodies.length = 0
    await actFn(async () => { root.render(React.createElement(settingsEntry.component, {})) })
    await settle(2)

    const langSelect = container.querySelector('.qp-select[aria-label="输出语言"]')
    assert.ok(langSelect !== null, 'outputLanguage select is rendered')
    assert.equal(langSelect.value, 'auto', 'outputLanguage select defaults to auto')
    assert.match(langSelect.selectedOptions[0].textContent, /跟随 DSH 界面语言/)
    assert.equal(container.querySelector('.qp-prompt-view').textContent, stylePromptsByLangMock.zh.playful, 'auto previews in current UI language (zh)')

    // 切到 en：内置风格只读预览立刻切到英文版
    await actFn(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
      setter.call(langSelect, 'en')
      langSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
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

    await actFn(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
      setter.call(langSelect, 'auto')
      langSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    await settle(1)
    assert.equal(container.querySelector('.qp-prompt-view').textContent, outputRulesAutoByLangMock.zh, 'custom + auto uses non-forced output rules')

    // 切回 en 并填写 customPrompt 后保存，payload 携带 outputLanguage: 'en'
    await actFn(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
      setter.call(langSelect, 'en')
      langSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
    })
    await settle(1)
    const textarea = container.querySelector('#qp-custom-prompt')
    const rpKey = Object.keys(textarea).find((k) => k.startsWith('__reactProps$'))
    await actFn(async () => {
      textarea[rpKey].onChange({ target: { value: 'Write terse dev notes.' } })
    })
    await settle(1)
    const saveBtn = [...container.querySelectorAll('.qp-actions button')].find((b) => b.textContent === '保存')
    await actFn(async () => { saveBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(2)
    assert.equal(postBodies.at(-1)?.body?.config?.outputLanguage, 'en', 'save payload includes selected outputLanguage')

    // 点恢复默认：outputLanguage 回到 auto
    const restoreBtn = [...container.querySelectorAll('.qp-actions button')].find((b) => /恢复默认|Restore defaults/.test(b.textContent))
    await actFn(async () => { restoreBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    await settle(1)
    assert.equal(container.querySelector('.qp-select[aria-label="输出语言"]').value, 'auto', 'restore defaults resets outputLanguage back to auto')
  } finally {
    root.unmount()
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
    root.unmount()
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
    const writeToggle = container.querySelector('input[type="checkbox"][aria-label="写入会话日志"]')
    const saveButton = [...container.querySelectorAll('button')].find((button) => button.textContent === '保存')
    const restoreButton = [...container.querySelectorAll('button')].find((button) => button.textContent === '恢复默认')
    const click = (node) => actFn(async () => { node.click() })

    assert.equal(writeToggle.checked, false, 'existing configs default to no session log writes')
    await click(writeToggle)
    assert.equal(writeToggle.checked, true)
    await click(restoreButton)
    assert.equal(writeToggle.checked, false)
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
    assert.match(detail.textContent, /写入已关闭/)
    assert.match(detail.textContent, /由自定义提示词决定/)
    assert.doesNotMatch(detail.textContent, /auto → en/)
    assert.equal(detail.querySelector('.qp-gen-locate'), null, 'no session locate command for a local-only record')

    // 同一配置下出现兜底句时，记录展示实际兜底语言。
    Object.assign(listRecord2, recordedLanguage, { source: 'fallback', text: 'Wrapped up.' })
    await click([...container.querySelectorAll('.qp-gen-head-actions button')]
      .find((button) => /刷新记录|Refresh records/.test(button.textContent)))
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
    const recentToggle = container.querySelector('input[type="checkbox"][aria-label="素材带上轻量前情"]')
    const saveButton = [...container.querySelectorAll('button')].find((button) => button.textContent === '保存')
    const restoreButton = [...container.querySelectorAll('button')].find((button) => button.textContent === '恢复默认')
    const click = (node) => actFn(async () => { node.click() })

    assert.ok(recentToggle !== null, 'recent context toggle rendered')
    assert.equal(recentToggle.checked, false, 'recent context defaults to off')
    await click(recentToggle)
    assert.equal(recentToggle.checked, true, 'recent context toggle checks on click')
    await click(restoreButton)
    assert.equal(recentToggle.checked, false, 'restore defaults resets recent context to off')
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
    assert.doesNotMatch(container.querySelector('.qp-gen-detail').textContent, /轻量前情/, 'legacy record without includeRecentContext omits label')

    // 新记录带 includeRecentContext 时正确展示
    fullRecord.includeRecentContext = true
    await click([...container.querySelectorAll('.qp-gen-head-actions button')]
      .find((button) => /刷新记录|Refresh records/.test(button.textContent)))
    await settle()
    assert.match(container.querySelector('.qp-gen-detail').textContent, /轻量前情 开/, 'new record shows includeRecentContext status in config snapshot')
  } finally {
    await actFn(async () => root.unmount())
    container.remove()
    delete fullRecord.includeRecentContext
    Object.assign(fullRecord, savedFull)
  }
}

console.log('client jsdom render smoke: ALL OK')
process.exit(0)
