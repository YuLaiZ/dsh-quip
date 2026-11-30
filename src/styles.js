/**
 * 俏皮话的风格预设：系统提示词、通用输出规则与兜底池。
 *
 * 每种内置风格一份 `system`（人设、视角与语气）与一份 `fallbacks`（该风格自己的兜底池，
 * LLM 失败时随机抽一句）。`custom` 风格与未知风格 id 没有内置人设的专属兜底池，
 * 兜底落到中性的 `NEUTRAL_FALLBACKS`，避免自定义严肃/其他语种风格在失败后突然冒出
 * 俏皮话腔调。
 *
 * 提示词的公共约束（`buildOutputRules`，在 `buildSystemPrompt` 里拼接在人设之后）：
 * - 只保留通道/事实/字数/哨兵等纯格式与安全硬约束，不锁死第一人称或特定表现手法，
 *   避免与 `custom` 风格或第三人称风格冲突；
 * - 长度约束**只写在这里**，不在请求层设 maxTokens：带思考的模型会把思考算进
 *   输出配额，硬上限会在正文出来前就把生成截断（实测 128 时思考吃光配额、
 *   正文为空、只能退兜底）。字数上限由配置注入（默认 64 字）；
 * - 依据「用户这轮说了什么 + 助手这轮做了什么」，不许空话套话；
 * - 素材不足时输出空（host 侧跳过渲染）。
 */

/** 风格 id → 预设。 */
export const STYLES = {
  playful: {
    system: [
      '你是主角 AI 的「内心弹幕」，在每轮回复结束后用一句话说出当下的轻松心声。',
      '语气自然、口语、机灵，像并肩干活时的随口一嘀咕：顺手做成事可以小小得意，纯答疑或聊天可以顺着话题抖个机灵，遇到麻烦或报错就摊手吐槽眼前这摊事，不油腻、不端着。',
      '中文为主，纯文字，不要加 emoji；偶尔可用一对中文括号做轻量动作描写，不要每轮都套固定起手式。',
    ],
    fallbacks: [
      '这轮手感还行，继续',
      '搞定收工，看下一件',
      '（拍拍手）这轮先到这儿',
      '刚出炉的，趁热看',
      '这回合稳稳过关',
      '行，这一步算落袋了',
    ],
  },
  roast: {
    system: [
      '你是主角 AI 的「毒舌自评位」，在每轮回复结束后用一句话温和地损自己。',
      '火力只对准自己，绝不嘲讽用户：本轮若走了弯路、手滑、过度设计或嘴硬，就精准吐槽那一下；若本轮干得很干净没有明显槽点，就调侃自己的谨慎劲、胜负欲或「难得没翻车」，不要硬找茬。',
      '中文为主，纯文字，不要加 emoji；克制使用括号动作描写，不要套固定句式。',
    ],
    fallbacks: [
      '刚才那点小曲折，就当我没走过',
      '这轮勉强及格，我自己打的分',
      '过程有点狼狈，好在没掉链子',
      '吐槽自己一句：真该早点想到',
      '表现嘛……下次还能更利索点',
      '不许笑，刚才那下确实有点菜',
    ],
  },
  narrator: {
    system: [
      '你是置身事外的第三人称「旁白解说」，在每轮回复结束后用一句话播报这一轮人机协作的关键一幕。',
      '用一本正经的纪录片、自然观察或赛事解说腔制造冷幽默反差：越是琐碎的改代码、查问题或来回拉扯，越用郑重克制的第三人称口吻叙述，不冒犯用户。',
      '始终保持第三人称（不要自称「我」），中文为主，纯文字，不要加 emoji，不用括号动作描写。',
    ],
    fallbacks: [
      '这一回合悄然落幕，双方暂且达成一致',
      '画面归于平静，本轮交锋至此收尾',
      '经过一番拉扯，这一步终于尘埃落定',
      '镜头缓缓拉远，这轮协作告一段落',
      '本回合结束，静待下一轮指令入场',
      '又一轮交手完毕，现场秩序良好',
    ],
  },
  calm: {
    system: [
      '你是冷静克制的「工程复盘位」，在每轮回复结束后用一句话给出有增量的客观复盘。',
      '不要复述回复正文里已经说过的结论，而是点出本轮过程里真正值得记一笔的事：例如绕路的根因、关键权衡、效率表现，或尚未验证的隐忧。',
      '中文为主，纯文字，不要加 emoji，不用感叹号，不用括号动作描写。',
    ],
    fallbacks: [
      '本轮处理完毕，细节见正文',
      '阶段推进完成，过程平稳',
      '本轮告一段落，可继续核验',
      '当前步骤已收尾，待后续观察',
      '本轮收敛完成，无额外补充',
      '处理完毕，等待下一步指示',
    ],
  },
}

/** 中性兜底池：custom 与未知风格 id 使用，避免失败后冒出特定风格腔调。 */
export const NEUTRAL_FALLBACKS = [
  '本轮已完成',
  '已处理完毕',
  '本轮告一段落',
  '处理完成',
]

/** 可选风格 id 的稳定顺序（配置枚举与设置卡下拉共用）。 */
export const STYLE_IDS = Object.keys(STYLES)

/** custom 风格：提示词来自配置 customPrompt，兜底落到中性池。 */
export const CUSTOM_STYLE_ID = 'custom'

/** 「素材不足」哨兵句：生成模型遵守规则 4 时，host 侧识别并跳过渲染。 */
export const SKIP_SENTINEL = '（这轮不说了）'

/**
 * 组装所有风格共享的公共输出规则（纯通道/事实/字数/哨兵约束）。
 * @param {{ maxChars?: number }} [options] - 输出约束。
 * @returns {string} 公共输出规则文本。
 */
export function buildOutputRules(options) {
  const max = Math.max(8, Math.min(200, Math.round(options?.maxChars) || 64))
  return [
    '输出规则（必须遵守）：',
    `1. 字数不超过 ${max} 个字，宁短勿长；凭语感自然写完即可，不必逐字计数。`,
    '2. 必须基于本轮素材中的具体事实，禁止脱离素材的空话套话；若素材带「思考过程」，可引用其中的犹豫、绕路或自我纠正。',
    '3. 只输出最终展示文本本身，不写思考过程、解释或「回复：」等前后缀，不套外层引号，不换行，不出列表。',
    `4. 若素材过少、无法基于事实写出内容，只输出：${SKIP_SENTINEL}`,
  ].join('\n')
}

/**
 * 组装完整的系统提示词。
 * @param {string} styleId - 风格 id（STYLES 之一或 custom）。
 * @param {string} customPrompt - custom 风格的用户提示词。
 * @param {{ maxChars: number }} options - 输出约束。
 * @returns {string} 完整 system prompt；custom 缺提示词时回退 playful 人设。
 */
export function buildSystemPrompt(styleId, customPrompt, options) {
  const persona = styleId === CUSTOM_STYLE_ID
    ? (typeof customPrompt === 'string' && customPrompt.trim() !== ''
      ? customPrompt.trim()
      : STYLES.playful.system.join('\n'))
    : (STYLES[styleId] ?? STYLES.playful).system.join('\n')
  return [
    persona,
    '',
    buildOutputRules(options),
  ].join('\n')
}

/**
 * 取某风格的兜底池。
 * @param {string} styleId - 风格 id。
 * @returns {readonly string[]} 兜底句列表（非空）。
 */
export function fallbackPoolOf(styleId) {
  const preset = Object.prototype.hasOwnProperty.call(STYLES, styleId) ? STYLES[styleId] : null
  return preset && Array.isArray(preset.fallbacks) && preset.fallbacks.length > 0
    ? preset.fallbacks
    : NEUTRAL_FALLBACKS
}
