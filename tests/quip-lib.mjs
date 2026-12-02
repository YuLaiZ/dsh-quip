/**
 * quip-lib 纯函数单元测试（不进发布包）：
 * redactSecrets 五条脱敏规则的必须脱敏 / 必须原样 / 幂等 / 入参防御，
 * 以及 freshTurnMaterial / foldEvent / renderMaterial 的【本轮耗时】取时——
 * 耗时的终点应取 turn/end 事件自己的 time，而不是把生成前的路由查询也算进本轮。
 */
import assert from 'node:assert/strict'
import { redactSecrets, freshTurnMaterial, foldEvent, renderMaterial } from '../src/quip-lib.js'
import {
  buildOutputRules,
  buildSystemPrompt,
  fallbackPoolOf,
  isSkipSentinel,
  resolveOutputLanguage,
} from '../src/styles.js'

// ---- 必须脱敏 + 幂等：期望输出按「键 + 原分隔符 + [redacted]」或整串 [redacted] ----
const redactCases = [
  // 规则 1：键值形态，键与分隔符保留、值整段抹
  ['token=abc123secret 请查', 'token=[redacted] 请查'],
  ['API_KEY: sk-xxxxxxxxxxxxxxxxxxxxxxxx token=zzz', 'API_KEY: [redacted] token=[redacted]'],
  ['password: hunter2', 'password: [redacted]'],
  ['"password": "abc"', '"password": [redacted]'],
  ["PASSWORD='p@ss w0rd'", 'PASSWORD=[redacted]'],
  ['password = "a b c"', 'password = [redacted]'],
  ['SECRET_KEY=abc', 'SECRET_KEY=[redacted]'],
  ['ACCESS_KEY=abc', 'ACCESS_KEY=[redacted]'],
  ['PRIVATE_KEY=abc', 'PRIVATE_KEY=[redacted]'],
  ['AUTH_TOKEN=abc', 'AUTH_TOKEN=[redacted]'],
  ['access_token=abc', 'access_token=[redacted]'],
  ['db_password=abc', 'db_password=[redacted]'],
  ['apikey=abc', 'apikey=[redacted]'],
  ['apiKey: abc', 'apiKey: [redacted]'],
  ['x-api-key=abc', 'x-api-key=[redacted]'],
  ['AWS_SECRET_ACCESS_KEY=abc', 'AWS_SECRET_ACCESS_KEY=[redacted]'],
  ['Authorization: Bearer abc', 'Authorization: [redacted]'],
  ['curl -H "Authorization: Bearer abc" https://x', 'curl -H "Authorization: [redacted]" https://x'],
  // 规则 2：带前缀的 token（前缀后必须有分隔符）整串抹
  ['sk-live-abcdefghijklmnop', '[redacted]'],
  ['ghp_abcdefghijklmnop', '[redacted]'],
  ['AKIAABCDEFGHIJKLMNOP', '[redacted]'],
  ['xoxb-123456789012-abcdefgh', '[redacted]'],
  ['sk-abcdefghijklmnopqrstuvwx', '[redacted]'],
  // 规则 3 / 4 / 5
  ['Bearer abcdefghijklmnop', 'Bearer [redacted]'],
  ['commit 0123456789abcdef0123456789abcdef', 'commit [redacted]'],
  ['ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789==', '[redacted]'],
  // 数字在 / 之后的形态：前瞻必须能跨过分隔符找到数字，长串才整段抹
  ['AAAAAAAAAAAAAAAA/abcdefghijklmnop012345678901', '[redacted]'],
  // 规则 1 回归：URL 里的键值对——键不敏感（https、user、h）不得把整段当值吃掉，
  // 查询串里的 api_key / token 才有机会被检查；`&` 与闭引号是值的结束字符
  ['https://api.example.com/v1?api_key=supersecret123456', 'https://api.example.com/v1?api_key=[redacted]'],
  ['https://user:pass@host/path?token=abc&x=1', 'https://user:pass@host/path?token=[redacted]&x=1'],
  ['curl "https://h/v1?api_key=abc"', 'curl "https://h/v1?api_key=[redacted]"'],
  // 带反斜杠转义引号的值：转义引号不提前闭合，值整串抹掉（此前后半段会泄漏）
  ['"password": "abc\\"def-secret-part2"', '"password": [redacted]'],
  // 以引号开头但同一行没有闭合的值（被截断的 JSON 行）：开引号连同其后的裸值一起抹，
  // 不能因为引号是裸值的结束字符就整段放行
  ['token="abc', 'token=[redacted]'],
  ['"token": "abc', '"token": [redacted]'],
  ["password='x", "password=[redacted]"],
  // 幂等回归：裸值不得把值后的逗号吞进占位符（吞了会让二次脱敏丢逗号）
  ['{"api_key": "abcd1234", "model": "gpt"}', '{"api_key": [redacted], "model": "gpt"}'],
  // 中文紧贴赋值：非 ASCII 是值的结束字符，后面的正文原样保留
  ['把 DATABASE_PASSWORD=abc123，然后重启服务', '把 DATABASE_PASSWORD=[redacted]，然后重启服务'],
  // 连写形态与多段对称：以 token / secret / password 结尾的单段键同样命中
  ['dbpassword=abc123value', 'dbpassword=[redacted]'],
  ['accesstoken=abc', 'accesstoken=[redacted]'],
  ['mypassword: abc', 'mypassword: [redacted]'],
  // 值的结束字符让 shell 语法与调用括号原样保留
  ['export SECRET=abc && echo ok', 'export SECRET=[redacted] && echo ok'],
  ['f(token=abc)', 'f(token=[redacted])'],
  // 整数豁免只给 token 类：secret / password / key 类的纯整数值可能是弱凭据，一律抹
  ['password=123456', 'password=[redacted]'],
  ['secret: 123456', 'secret: [redacted]'],
  ['api_key: 123456', 'api_key: [redacted]'],
]
for (const [input, expected] of redactCases) {
  const once = redactSecrets(input)
  assert.equal(once, expected, `脱敏：${JSON.stringify(input)} → ${JSON.stringify(expected)}`)
  assert.equal(redactSecrets(once), once, `幂等：对 ${JSON.stringify(once)} 再脱敏一次结果不变`)
}

// ---- 必须原样不动：普通单词、计数字段、普通键与文件路径 ----
const keepCases = [
  '路径 /Users/yulaiz/IdeaProjects/personal/deepseek-harness/src/index.js 改了',
  'skill-management-system-design 已完成',
  'skip-integration-tests-when-flag-set',
  'pkce-authorization-code-flow-with-pkce',
  'const cacheKey = buildKey(a)',
  'const primaryKey = 1',
  "const sortKey = 'x'",
  'const monkey = 1',
  'tokenCount: 24',
  'inputTokens: 2396',
  'cacheReadTokens: 1234',
  'tokens: 6006',
  'tokenizer: fn',
  'NODE_ENV=production',
  "key: 'value'",
  'step: 3',
  'model: glm-5.4',
  'publicKey: pem',
  'git diff /Users/yulaiz/IdeaProjects/personal/dsh-quip/tests',
  // token 类键的纯整数值是计数 / 限流字段：豁免按「键类别 + 值形态」共同判定
  'cacheReadToken=5',
  'maxToken: 128',
  'token: 6006',
  '"token": "6006"',
  'inputToken: 2396',
]
for (const input of keepCases) {
  assert.equal(redactSecrets(input), input, `非凭据内容原样保留：${input}`)
}

// ---- 入参防御：非字符串与空串一律返回空串 ----
assert.equal(redactSecrets(''), '', '空串返回空串')
assert.equal(redactSecrets(null), '', 'null 入参返回空串')
assert.equal(redactSecrets(123), '', '非字符串入参返回空串')

// ---- 【本轮耗时】用 turn/end 事件的 time，不再把生成前的路由查询算进本轮 ----
{
  const startedAt = 1_700_000_000_000
  const material = freshTurnMaterial()
  assert.equal(material.endedAt, 0, 'endedAt 初始为 0：轮次尚未结束')
  foldEvent(material, { type: 'turn/start', seq: 1, time: startedAt, data: { turn: 1 } })
  foldEvent(material, {
    type: 'user/message', seq: 2, time: startedAt + 100,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '帮我看下' }] },
  })
  foldEvent(material, {
    type: 'assistant/message', seq: 3, time: startedAt + 2_000,
    data: { turn: 1, step: 1, message: { id: 'asst-1', source: { kind: 'model', provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: '看完了' }] } },
  })
  foldEvent(material, { type: 'turn/end', seq: 4, time: startedAt + 4_600, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.equal(material.endedAt, startedAt + 4_600, 'endedAt 记下 turn/end 自己的 time')
  const rendered = renderMaterial(material)
  assert.ok(rendered.includes('【本轮耗时】约 5 秒'), '耗时按 turn/end 的 time 算：4.6 秒取整为约 5 秒')
}
{
  // 没有 turn/end：endedAt 保持 0，渲染退回当前时刻，不得抛错
  const material = freshTurnMaterial()
  foldEvent(material, { type: 'turn/start', seq: 1, time: 1_700_000_000_000, data: { turn: 1 } })
  const rendered = renderMaterial(material)
  assert.ok(rendered.includes('【本轮耗时】约 '), '没有 turn/end 时仍渲染耗时行且不抛错')
}
{
  // 附加段（本会话最近用过的俏皮话）排在固定指令行之前：素材保持「内容 → 指令」的收尾结构
  const material = freshTurnMaterial()
  foldEvent(material, { type: 'turn/start', seq: 1, time: 1_700_000_000_000, data: { turn: 1 } })
  const instruction = '请依据以上素材，按系统指令输出最终文本。'
  const withAppendix = renderMaterial(material, { appendix: '【最近用过的俏皮话】\n上一句' })
  const appendixAt = withAppendix.indexOf('【最近用过的俏皮话】\n上一句')
  // 先单独断言附加段存在：indexOf 找不到时返回 -1，直接比较位置会恒真
  assert.ok(appendixAt >= 0, '附加段原样出现在素材里')
  assert.ok(appendixAt < withAppendix.lastIndexOf(instruction), '附加段排在固定指令行之前')
  assert.ok(withAppendix.trimEnd().endsWith(instruction), '素材仍以固定指令行收尾')
  // 没有 turn/end 时耗时行随当前时刻变化，比较时剔除
  const seconds = /【本轮耗时】约 \d+ 秒/
  const emptyAppendix = renderMaterial(material, { appendix: '' })
  const noAppendix = renderMaterial(material)
  assert.ok(!emptyAppendix.includes('【最近用过的俏皮话】') && emptyAppendix.replace(seconds, '') === noAppendix.replace(seconds, ''), '空附加段与不传附加段的输出一致')
}
{
  // turn/end 缺 time：endedAt 回落到当前时刻而不是停在 0
  const material = freshTurnMaterial()
  foldEvent(material, { type: 'turn/end', seq: 1, data: { turn: 1, reason: { kind: 'completed' } } })
  assert.ok(material.endedAt > 0, 'turn/end 缺 time 时 endedAt 回落到当前时刻')
}
{
  // 英文素材渲染、界面语言映射及双语提示词、兜底池与跳过哨兵。
  const material = freshTurnMaterial()
  const startedAt = 1_700_000_000_000
  foldEvent(material, { type: 'turn/start', seq: 1, time: startedAt, data: { turn: 1 } })
  foldEvent(material, {
    type: 'user/message', seq: 2, time: startedAt + 100,
    data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Please fix the login scrollbar' }] },
  })
  foldEvent(material, {
    type: 'assistant/message', seq: 3, time: startedAt + 2_000,
    data: { turn: 1, step: 1, message: { id: 'asst-en', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'Updated CSS overflow rules.' }] } },
  })
  foldEvent(material, { type: 'turn/end', seq: 4, time: startedAt + 3_000, data: { turn: 1, reason: { kind: 'completed' } } })
  const renderedEn = renderMaterial(material, { lang: 'en' })
  assert.ok(renderedEn.includes('[User message]\nPlease fix the login scrollbar'), 'en renderMaterial uses [User message]')
  assert.ok(renderedEn.includes('[Assistant reply]\nStep 1: Updated CSS overflow rules.'), 'en renderMaterial uses Step N')
  assert.ok(renderedEn.includes('[Turn duration] ~3s, 1 model step(s), end reason: completed'), 'en renderMaterial formats duration')
  assert.ok(renderedEn.endsWith('Based on the material above, follow the system instructions and output the final line.'), 'en renderMaterial ends with English instruction')
  assert.equal(resolveOutputLanguage('auto', 'zh-CN'), 'zh', 'auto follows the Chinese UI')
  assert.equal(resolveOutputLanguage('auto', 'ja'), 'en', 'auto falls back to en for other UI languages')
  assert.equal(resolveOutputLanguage('auto'), 'en', 'auto defaults to en without a UI language')
  assert.equal(resolveOutputLanguage('zh', 'en'), 'zh', 'explicit zh overrides the UI')
  assert.equal(resolveOutputLanguage('en', 'zh'), 'en', 'explicit en overrides the UI')
  assert.ok(buildOutputRules({ maxChars: 64, lang: 'en' }).includes('at most 26 words'), 'en output rules converts the budget to words')
  assert.ok(buildOutputRules({ maxChars: 8, lang: 'en' }).includes('at most 6 words'), 'English word budget has a minimum of 6')
  assert.ok(!buildOutputRules({ lang: 'en' }).includes('even if the persona specifies another language'), 'default en output rules do not override persona language')
  assert.ok(!buildOutputRules({ lang: 'zh' }).includes('即使人设指定了其他语言'), 'default zh output rules do not override persona language')
  assert.ok(buildOutputRules({ lang: 'en', forceLanguage: true }).includes('Write in English even if the persona specifies another language'), 'forceLanguage en output rules override persona language')
  assert.ok(buildOutputRules({ lang: 'zh', forceLanguage: true }).includes('即使人设指定了其他语言，也用中文'), 'forceLanguage zh output rules override persona language')
  assert.ok(buildSystemPrompt('playful', '', { maxChars: 64, lang: 'en' }).includes('Write in English'), 'en system prompt selects English persona')
  assert.ok(!buildSystemPrompt('playful', '', { maxChars: 64, lang: 'en' }).includes('even if the persona specifies another language'), 'built-in style prompt omits redundant language override clause')
  const customAuto = buildSystemPrompt('custom', '日本語で一言コメントして。', { maxChars: 64, lang: 'zh', forceLanguage: false })
  assert.ok(customAuto.startsWith('日本語で一言コメントして。'), 'custom style preserves other-language persona')
  assert.ok(!customAuto.includes('即使人设指定了其他语言'), 'custom + auto respects persona language')
  const customEnglish = buildSystemPrompt('custom', '用中文写一句。', { maxChars: 64, lang: 'en', forceLanguage: true })
  assert.ok(customEnglish.startsWith('用中文写一句。'), 'custom style preserves the configured persona')
  assert.ok(customEnglish.includes('Write in English even if the persona specifies another language'), 'explicit en overrides the custom persona language')
  assert.ok(fallbackPoolOf('playful', 'en').every((line) => !/[\u4e00-\u9fff]/.test(line)), 'en fallback pool contains English lines')
  assert.ok(isSkipSentinel('（这轮不说了）') && isSkipSentinel('(skipping this turn)') && !isSkipSentinel('normal line'), 'isSkipSentinel matches both languages')
}

console.log('quip-lib unit: ALL OK')
