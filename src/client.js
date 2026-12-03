/**
 * dsh-quip（俏皮话）Client 半边。
 *
 * 注册点：
 * 1. `conversation.chat.turnTail`（list 槽，replaceRisk none）：每个完成的
 *    Turn 末尾渲染一句俏皮话小字。组件收 session 作用域标准 prop
 *    `sessionId` 与 owner props `{ turn, seq }`。
 * 2. `settings.section`（list 槽）：设置页「俏皮话」卡片——开关、风格、
 *    模型（下拉列出已注册 provider/model）与自定义提示词；经
 *    /api/quip/v1/status 读取、/api/quip/v1/config 写回。卡片下方是生成记录
 *    面板：紧凑列表（时间 / 所属文件 / 模型 / 来源 / 文本 / 用量），展开看
 *    定位坐标与素材；「打开记录文件夹」经宿主的 session Remote 在系统文件
 *    管理器里打开记录目录（省略 action = 直接进入目录，不是在父目录选中）。
 * 3. `conversation.input.dock` 提前订阅会话，在第一轮完成前向宿主提供界面语言。
 *
 * 数据层：每会话一份 store——首挂 fetch 全量，EventSource 订阅增量；
 * SSE 因认证或网络失败进入 CLOSED 时降级为 8s 轮询。连接与订阅随引用
 * 计数释放；会话数据缓存保留到页面刷新（host 内存态本来就随重启清空）。
 */

window.__ModuleLoader__.load({
  id: '@yulaiz/dsh-quip',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    /**
     * 宿主的 UI 原子组件（可选依赖）：能 require 到就用宿主同一套折叠行 / 按钮，风格与设置页其他卡片一致；
     * require 不到（例如 jsdom 测试）退回本包自绘的等价结构。
     */
    let primitives = null
    try { primitives = require('@deepseek-ai/dsh-client-ui-primitives') } catch { primitives = null }
    const DisclosureRow = primitives?.DisclosureRow ?? null
    const HostButton = primitives?.Button ?? null
    /** 宿主悬停提示（label prop + 单个可接 ref 的 children）；聚焦时也显示，键盘可达。 */
    const HostTooltip = primitives?.Tooltip ?? null
    /** 统一按钮工厂：优先宿主 Button，否则原生 button.qp-btn；调用方只关心 props 与文字。 */
    const makeButton = (props, label) => (HostButton !== null
      ? h(HostButton, { variant: 'outline', size: 'sm', ...props }, label)
      : h('button', { type: 'button', className: 'qp-btn', ...props }, label))

    /** API 前缀（与 host 半边一致）。 */
    const API = '/api/quip/v1'
    /** SSE 失败后的轮询间隔。 */
    const POLL_FALLBACK_MS = 8000
    /**
     * SSE 未连通时的等待态窗口：轮次结束时刻距今在此之内、且该轮还没有俏皮话时，
     * 显示占位。超过窗口仍没有（host 关闭、空轮跳过、生成失败且无兜底）就不再占位；
     * 翻历史时旧轮次早已超出窗口，不会闪占位。SSE 连通时改用更短的小窗（见 LIVE_WINDOW_MS）。
     */
    const WAIT_WINDOW_MS = 15_000
    /**
     * SSE 连通时的等待态窗口：turn/end 与 generating 状态帧之间只有几毫秒的事件
     * 间隙，host 明确说在生成（pending）时占位不受窗口限制；这个短窗只兜住
     * 「帧还没到」的间隙，长耗时不靠它硬撑——等待点何时消失由 done / quip 帧决定。
     */
    const LIVE_WINDOW_MS = 3_000
    /** turnTail 槽登记 id：新 id 与宿主条目并列。 */
    const TAIL_ID = 'dsh-quip'
    /** settings.section 槽登记 id（与 tail 分开，避免同 id 注册互相干扰；宿主插件页 order 15，本分区排其后）。 */
    const SECTION_ID = 'dsh-quip-settings'
    const SECTION_ORDER = 40

    // ---- 文案（zh 为主，en 兜底；meta 部分由 locale/*.json 提供） ----
    const DICTS = {
      zh: {
        settingsNav: '大肥鱼碎碎念',
        settingsHint: '每轮回复结束后，让大肥鱼（或其他风格）在回复末尾顺嘴嘀咕一句心里话，不占主对话上下文。',
        waiting: '大肥鱼正在碎碎念…',
        enabled: '启用大肥鱼碎碎念',
        style: '风格',
        styles: { bigfish: '大肥鱼', playful: '俏皮弹幕', roast: '毒舌自嘲', narrator: '旁白解说', calm: '冷静复盘', custom: '自定义' },
        outputLanguage: '输出语言',
        outputLanguageHint: '控制碎碎念与兜底句使用的语言；自定义风格选「自动」时尊重提示词自身语言。插件界面文字仍跟随宿主语言。',
        outputLanguages: { auto: '自动（跟随 DSH 界面语言）', zh: '中文', en: 'English' },
        customPrompt: '自定义提示词',
        customPromptHint: '描述人设、视角与语气（无需写字数上限、禁换行等格式规则，系统会自动附加在末尾）。',
        customRulesLabel: '自动附加的输出规则',
        customRulesHint: '系统会把这些规则拼接在自定义提示词末尾。长度设置在保存后更新。',
        customPromptRequired: '自定义风格的提示词不能为空',
        stylePromptLabel: '{name} 的提示词',
        stylePromptViewHint: '内置风格的完整提示词。长度设置在保存后更新。',
        includeReasoning: '素材带上思考过程',
        includeReasoningHint: '带上本轮第一个和最近一个思考（全文）；关闭可省输入 token。',
        includeRecentContext: '素材带上轻量前情',
        includeRecentContextHint: '带上本会话最近 3 轮的简短摘要（不含全文与思考，始终脱敏），增强跨轮连贯感；默认关闭。',
        redact: '素材脱敏',
        redactHint: '把素材里疑似密钥、token、密码替换为 [redacted] 后再发给模型。关闭后密钥会原样进模型，也会明文写进生成记录。',
        writeSessionLog: '写入会话日志',
        writeSessionLogHint: '开启后，将新生成的碎碎念和 token 用量写入会话日志，随 fork / 导出携带并供支持 plugin:* 的统计插件读取。',
        timeoutSeconds: '生成超时（秒）',
        timeoutSecondsHint: '超过这个时间没生成完就按超时处理并走兜底。范围 5–600。',
        followSession: '跟随会话模型',
        followSessionHint: '用本会话当前选中的模型生成（含思考等级），与你在输入框上方选的保持一致。',
        model: '生成模型',
        modelAuto: '自动（第一个已注册）',
        modelFixedHint: '固定模型：不跟随会话时使用。',
        reasoning: '思考等级',
        reasoningAuto: '自动（该模型最低等级）',
        reasoningNone: '（该模型无思考等级）',
        reload: '刷新模型列表',
        save: '保存',
        saved: '已保存',
        saveFailed: '保存失败：{msg}',
        restoreDefaults: '恢复默认',
        defaultsRestored: '已恢复默认值，点「保存」后生效',
        loading: '读取中…',
        loadFailed: '读取失败，稍后重试',
        noProviders: '没有已注册的模型 provider',
        genToggle: '查看生成记录',
        genFolderHint: '记录按 500 条一个文件永久保存在记录目录，不再自动清理；要删历史直接删文件。',
        genOpenFolder: '打开记录文件夹',
        genOpened: '已打开',
        genRefresh: '刷新',
        genOpenFailed: '无法打开文件夹',
        genEmpty: '还没有生成记录（每轮回复后出现）',
        genTurn: '第 {n} 轮',
        genSource: { model: '模型', fallback: '兜底池', skip: '素材不足跳过', error: '失败', empty: '模型无输出', timeout: '超时', aborted: '中止', 'no-provider': '无 provider' },
        genTokens: '{in} 进 / {out} 出',
        genDuration: '{ms} 毫秒',
        genMetaTokens: '{in}/{out}',
        genMetaDuration: '{s}s',
        genDurationLabel: '耗时',
        genText: '文本',
        genMaterial: '素材（已脱敏）',
        genPrompt: '系统提示词',
        genUsage: 'token 用量',
        genUsageFull: '{in} 进 / {out} 出 / 共 {total}',
        genError: '错误',
        genFile: '记录文件',
        genShowMore: '载入更多',
        genTurnLabel: '轮次',
        genSeq: '会话日志 seq',
        genStep: '虚拟步 step',
        genMsgId: 'message.id',
        genAfterSeq: '所评论回复的 seq',
        genNotPersisted: '未写入会话日志',
        genSessionWriteDisabled: '写入已关闭',
        genLocate: '复制定位命令',
        genCopied: '已复制',
        genCopyFailed: '复制失败，请手动选中复制',
        genRefreshRecords: '刷新记录',
        genMaterialRaw: '素材（未脱敏）',
        genRoute: '路由',
        genEffort: '思考等级',
        genEffortsOffered: '模型公布的等级',
        genRouteSource: '路由来源',
        genOutcome: '结局',
        genFinishKind: '结束原因',
        genNoFinish: '未拿到 finish',
        genFailure: '失败码',
        genChunks: 'chunk 数',
        genTiming: '耗时明细',
        genTimingLabels: { route: '路由', rebuild: '补折', firstChunk: '首块', firstText: '首字', stream: '流', persist: '写入' },
        genTimedOut: '已超时（阈值 {ms} ms）',
        genTimeoutThreshold: '阈值 {ms} ms',
        genTimeout: '超时',
        genTurnReason: '轮次结束原因',
        genContextWindow: '模型窗口',
        genHostVersion: '宿主版本',
        genRawText: '输出原文',
        genReasoning: '碎碎念模型的思考',
        genConfig: '配置快照',
        genOutputLanguage: '目标输出语言',
        genLanguageFromPrompt: '由自定义提示词决定',
        genFallbackLanguage: '兜底语言',
        advanced: '高级选项',
        advMaxChars: '单句长度设置',
        advMaxCharsHint: '范围 8–200。中文按字数，英文按 0.4 倍四舍五入为词数，上限最少 6 词。',
        advTemperature: '生成温度',
        advTemperatureHint: '越高越发散。范围 0–2，步长 0.1。',
        advFallback: '失败时用兜底句',
        advFallbackHint: '模型调用失败或无输出时，改用内置兜底池（按风格）。',
        advIncludeInterrupted: '中断的轮次也生成',
        advIncludeInterruptedHint: '被中断的轮次也尝试生成（素材为已输出的部分）。',
        advHistoryPerSession: '每会话保留条数',
        advHistoryPerSessionHint: '每个会话只保留最近这么多条碎碎念，超出的最早条目停止显示；会话日志与生成记录不受影响。调大后需重新打开会话才会读回更多。范围 4–512。',
      },
      en: {
        settingsNav: 'Whale-chan Quips',
        settingsHint: 'After each completed reply, Whale-chan (or another persona) drops a one-line inner monologue at the turn tail without touching the main context.',
        waiting: 'Whale-chan is mumbling…',
        enabled: 'Enable Whale-chan Quips',
        style: 'Style',
        styles: { bigfish: 'Whale-chan', playful: 'Playful', roast: 'Self-roasting', narrator: 'Narrator', calm: 'Calm review', custom: 'Custom' },
        outputLanguage: 'Output language',
        outputLanguageHint: 'Language for generated quips and fallbacks; under Custom + Auto, the persona prompt controls its own language. Plugin UI still follows the host.',
        outputLanguages: { auto: 'Auto (follow DSH interface language)', zh: '中文', en: 'English' },
        customPrompt: 'Custom prompt',
        customPromptHint: 'Describe the persona, perspective, and tone (no need to repeat length or formatting rules; they are appended automatically).',
        customRulesLabel: 'Appended output rules',
        customRulesHint: 'Appended to your custom prompt. The length setting updates after saving.',
        customPromptRequired: 'Custom prompt cannot be empty when style is Custom.',
        stylePromptLabel: '{name} prompt',
        stylePromptViewHint: 'The full prompt built into this style. The length setting updates after saving.',
        includeReasoning: 'Include reasoning in material',
        includeReasoningHint: 'Include the first and the latest reasoning of the turn (full text); off saves input tokens.',
        includeRecentContext: 'Include recent turn context',
        includeRecentContextHint: 'Include brief redacted summaries of up to the 3 previous turns in this session (no full text or reasoning) for cross-turn continuity; off by default.',
        redact: 'Redact secrets in material',
        redactHint: 'Replace suspected keys, tokens and passwords in the material with [redacted] before sending. Off sends them as-is and stores them in plain text in the generation log.',
        writeSessionLog: 'Write to session log',
        writeSessionLogHint: 'Write new quips and their token usage to the session log for usage trackers that support plugin:* records.',
        timeoutSeconds: 'Generation timeout (s)',
        timeoutSecondsHint: 'Give up and fall back after this many seconds. Range 5–600.',
        followSession: 'Follow the session model',
        followSessionHint: 'Generate with the model the session currently uses (including its reasoning effort), matching what you picked above the composer.',
        model: 'Generation model',
        modelAuto: 'Auto (first registered)',
        modelFixedHint: 'Fixed model, used only when not following the session.',
        reasoning: 'Reasoning effort',
        reasoningAuto: 'Auto (lowest level the model offers)',
        reasoningNone: '(this model has no reasoning levels)',
        reload: 'Reload model list',
        save: 'Save',
        saved: 'Saved',
        saveFailed: 'Save failed: {msg}',
        restoreDefaults: 'Restore defaults',
        defaultsRestored: 'Defaults restored — click Save to apply',
        loading: 'Loading…',
        loadFailed: 'Load failed; retrying later',
        noProviders: 'No registered model provider',
        genToggle: 'View generation log',
        genFolderHint: 'Records are kept forever, 500 per file, in the records folder; nothing is pruned automatically—delete files to clear history.',
        genOpenFolder: 'Open records folder',
        genOpened: 'Opened',
        genRefresh: 'Refresh',
        genOpenFailed: 'Could not open the folder',
        genEmpty: 'No generations yet (they appear after each reply)',
        genTurn: 'Turn {n}',
        genSource: { model: 'model', fallback: 'fallback pool', skip: 'skipped (thin material)', error: 'failed', empty: 'model returned nothing', timeout: 'timed out', aborted: 'aborted', 'no-provider': 'no provider' },
        genTokens: '{in} in / {out} out',
        genDuration: '{ms} ms',
        genMetaTokens: '{in}/{out}',
        genMetaDuration: '{s}s',
        genDurationLabel: 'Duration',
        genText: 'Text',
        genMaterial: 'Material (redacted)',
        genPrompt: 'System prompt',
        genUsage: 'Token usage',
        genUsageFull: '{in} in / {out} out / {total} total',
        genError: 'Error',
        genFile: 'Record file',
        genShowMore: 'Load more',
        genTurnLabel: 'Turn',
        genSeq: 'Session log seq',
        genStep: 'Virtual step',
        genMsgId: 'message.id',
        genAfterSeq: 'seq of the reviewed reply',
        genNotPersisted: 'not persisted',
        genSessionWriteDisabled: 'Writing disabled',
        genLocate: 'Copy locate command',
        genCopied: 'Copied',
        genCopyFailed: 'Copy failed; select and copy manually',
        genRefreshRecords: 'Refresh records',
        genMaterialRaw: 'Material (not redacted)',
        genRoute: 'Route',
        genEffort: 'Reasoning effort',
        genEffortsOffered: 'Levels offered',
        genRouteSource: 'Route source',
        genOutcome: 'Outcome',
        genFinishKind: 'Finish reason',
        genNoFinish: 'no finish chunk',
        genFailure: 'Failure',
        genChunks: 'Chunks',
        genTiming: 'Timing',
        genTimingLabels: { route: 'route', rebuild: 'rebuild', firstChunk: 'first chunk', firstText: 'first text', stream: 'stream', persist: 'persist' },
        genTimedOut: 'Timed out (threshold {ms} ms)',
        genTimeoutThreshold: 'Threshold {ms} ms',
        genTimeout: 'Timeout',
        genTurnReason: 'Turn end reason',
        genContextWindow: 'Context window',
        genHostVersion: 'Host version',
        genRawText: 'Raw output',
        genReasoning: 'Quip model\'s reasoning',
        genConfig: 'Config snapshot',
        genOutputLanguage: 'Target output language',
        genLanguageFromPrompt: 'Determined by the custom prompt',
        genFallbackLanguage: 'Fallback language',
        advanced: 'Advanced options',
        advMaxChars: 'Line length setting',
        advMaxCharsHint: 'Range 8–200. Chinese uses characters. English uses 0.4× this value, rounded to the nearest word, with a minimum budget of 6 words.',
        advTemperature: 'Generation temperature',
        advTemperatureHint: 'Higher is more creative. Range 0–2, step 0.1.',
        advFallback: 'Fallback line on failure',
        advFallbackHint: 'When the model call fails or returns nothing, use the built-in fallback pool (by style).',
        advIncludeInterrupted: 'Generate for interrupted turns',
        advIncludeInterruptedHint: 'Also try interrupted turns (the material is what was already output).',
        advHistoryPerSession: 'Kept per session',
        advHistoryPerSessionHint: 'Each session keeps only this many of its most recent quips in memory; older ones stop showing. Session logs and the generation log are unaffected. Raise it and reopen the session to read more back. Range 4–512.',
      },
    }

    /** 当前语言（宿主在 <html lang> 上维护；en 兜底）。 */
    function detectLocale(language) {
      const lang = typeof language === 'string'
        ? language
        : (typeof document !== 'undefined' && document.documentElement ? (document.documentElement.lang || '') : '')
      return /^zh(?:-|$)/i.test(lang.trim()) ? 'zh' : 'en'
    }

    function tr(key, params) {
      const dict = DICTS[detectLocale()] ?? DICTS.zh
      let text = dict[key] ?? DICTS.en[key] ?? key
      if (params) {
        for (const [name, value] of Object.entries(params)) text = text.split(`{${name}}`).join(String(value))
      }
      return text
    }

    // 生成来源 / 模型调用结局的文案（QuipTail 悬停明细与生成记录面板共用）
    const sourceLabel = (source) => (tr('genSource')[source] ?? source ?? '')
    // outcome 说明模型调用本身怎么了（与文本来源 source 不同）：额度耗尽/超时/无输出
    const outcomeLabel = (outcome) => (tr('genSource')[outcome] ?? outcome ?? '')

    // ---- 样式（仅主题 token；类名前缀 qp-） ----
    /**
     * 回复末尾的俏皮话：按「旁白」处理——左侧一条品牌色细竖线 + 小一号的灰字，
     * 不斜体（中文斜体是伪斜体，发歪）、不放图标（竖线本身就是标记）。
     * 竖线颜色取主题 brand 色再降透明度，浅色 / 深色主题下都只做提示不抢正文。
     */
    const TAIL_CSS = [
      '.qp-tail{position:relative;display:flex;align-items:baseline;gap:8px;max-width:100%;margin:4px 0 8px;',
      'padding:1px 0 1px 10px;color:var(--dsw-alias-label-tertiary);',
      'font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);',
      'line-height:calc(18px + var(--dsh-content-font-delta-secondary,0px));',
      'animation:qp-in .45s ease both}',
      '.qp-tail::before{content:"";position:absolute;left:0;top:4px;bottom:4px;width:2px;border-radius:1px;',
      'background:var(--dsw-alias-brand-primary, var(--dsw-alias-label-tertiary));opacity:.38}',
      '@keyframes qp-in{from{opacity:0;transform:translateY(2px)}to{opacity:1;transform:none}}',
      '@media (prefers-reduced-motion: reduce){.qp-tail{animation:none}}',
      '.qp-tail-text{min-width:0;overflow-wrap:anywhere}',
      // 等待态：轮次刚结束、俏皮话还在生成时的占位（三个跳动的点）
      '.qp-wait{display:inline-flex;align-items:center;gap:3px;height:12px}',
      '.qp-wait i{display:block;width:4px;height:4px;border-radius:50%;background:var(--dsw-alias-label-tertiary);',
      'animation:qp-wait-bounce 1.2s ease-in-out infinite}',
      '.qp-wait i:nth-child(2){animation-delay:.15s}',
      '.qp-wait i:nth-child(3){animation-delay:.3s}',
      '@keyframes qp-wait-bounce{0%,80%,100%{opacity:.25;transform:none}40%{opacity:1;transform:translateY(-2px)}}',
      '@media (prefers-reduced-motion: reduce){.qp-wait i{animation:none;opacity:.5}}',
    ].join('')

    /** 「查看生成记录」标题行前的列表图标（宿主没有 DisclosureRow 时用）。 */
    const GEN_LIST_ICON = h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' },
      h('path', { d: 'M5.5 4h8M5.5 8h8M5.5 12h8' }), h('circle', { cx: 2.8, cy: 4, r: 0.6, fill: 'currentColor', stroke: 'none' }), h('circle', { cx: 2.8, cy: 8, r: 0.6, fill: 'currentColor', stroke: 'none' }), h('circle', { cx: 2.8, cy: 12, r: 0.6, fill: 'currentColor', stroke: 'none' }))
    /** 折叠行右侧的 chevron（展开时旋转 180°）。 */
    const CHEVRON_ICON = h('svg', { viewBox: '0 0 12 12', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' },
      h('path', { d: 'M2.5 4.5 6 8l3.5-3.5' }))

    const SECTION_CSS = [
      '.qp-settings{display:flex;flex-direction:column;gap:16px;padding:8px 0;',
      'font-size:13px;line-height:22px;color:var(--dsw-alias-label-primary)}',
      // 面板自身做容器查询的锚：列表按面板宽度（不是视口）决定列的取舍
      '.qp-card{container-type:inline-size;display:flex;flex-direction:column;gap:4px;padding:12px 16px;',
      'border:0.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);',
      'background:var(--dsw-alias-settings-card-fill)}',
      '.qp-row{display:flex;align-items:center;justify-content:space-between;gap:16px;',
      'min-height:40px;padding:6px 0;box-sizing:border-box}',
      // 标签区弹性吸收宽度，控件区不收缩：否则控件区被挤到内部换行（刷新按钮掉到下一行）
      '.qp-row-copy{display:flex;flex-direction:column;min-width:0;flex:1 1 auto}',
      '.qp-row--top{align-items:flex-start}',
      '.qp-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.qp-divider{border-top:0.5px solid var(--dsw-alias-border-l2)}',
      '.qp-row input[type="checkbox"]{flex:0 0 auto;width:16px;height:16px;margin:0;',
      'accent-color:var(--dsw-alias-brand-primary);cursor:pointer}',
      '.qp-select,.qp-text{box-sizing:border-box;width:200px;max-width:100%;height:28px;padding:0 8px;',
      'border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);',
      'background:transparent;color:var(--dsw-alias-label-primary);font:inherit;}',
      '.qp-select:disabled,.qp-text:disabled{opacity:.55;cursor:default}',
      '.qp-select--narrow{width:130px}',
      '.qp-area{box-sizing:border-box;width:100%;min-height:64px;padding:6px 8px;resize:vertical;',
      'border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);',
      'background:transparent;color:var(--dsw-alias-label-primary);font:inherit}',
      // 内置风格提示词的只读展示块：视觉与 .qp-area 一致（同样的边框/内边距/继承字体），
      // 但不可编辑；max-height + overflow 让长提示词在块内滚动，pre 保留提示词里的换行
      '.qp-prompt-view{box-sizing:border-box;width:100%;max-height:280px;overflow:auto;margin:0;padding:6px 8px;',
      'white-space:pre-wrap;overflow-wrap:anywhere;border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);',
      'background:transparent;color:var(--dsw-alias-label-primary);font:inherit}',
      '.qp-actions{display:flex;justify-content:flex-end;align-items:center;gap:8px;flex:none;white-space:nowrap}',
      '.qp-btn{display:inline-flex;justify-content:center;align-items:center;box-sizing:border-box;',
      'height:28px;min-width:58px;padding:0 12px;border:0.5px solid var(--dsw-alias-border-l3);',
      'border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);',
      'font-size:12px;line-height:20px;white-space:nowrap;cursor:pointer}',
      '.qp-btn[disabled]{opacity:.55;cursor:default}',
      '@media (hover: hover){.qp-btn:hover:not([disabled]){background:var(--dsw-alias-interactive-bg-hover)}}',
      '.qp-select:focus-visible,.qp-text:focus-visible,.qp-area:focus-visible,.qp-prompt-view:focus-visible,.qp-btn:focus-visible,.qp-gen-head:focus-visible,.qp-adv-head:focus-visible{',
      'outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));',
      'outline-offset:2px}',
      '.qp-status{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      // 折叠标题行（宿主没有 DisclosureRow 时的自绘版）：整行可点，右侧按钮 + chevron
      // qp-gen-head 是生成记录面板的标题行、qp-adv-head 是高级选项分区——共用一套布局样式，
      // 类名分开是为了选择器互不干扰（面板标题行有专属的 role=button 测试与交互路径）
      '.qp-gen-head,.qp-adv-head{display:flex;justify-content:space-between;align-items:center;gap:12px;',
      'min-height:36px;padding:4px 0;cursor:pointer;border-radius:var(--dsw-radius-sm)}',
      '.qp-gen-head-title{display:flex;align-items:center;gap:8px;min-width:0;color:var(--dsw-alias-label-primary);',
      'font-size:13px;line-height:22px}',
      '.qp-gen-head-title svg{flex:none;color:var(--dsw-alias-label-tertiary)}',
      '.qp-gen-head-actions{display:flex;align-items:center;gap:8px}',
      '.qp-gen-chevron{display:inline-flex;color:var(--dsw-alias-label-tertiary);transition:transform .2s ease}',
      '.qp-gen-chevron[data-open="true"]{transform:rotate(180deg)}',
      '@media (prefers-reduced-motion: reduce){.qp-gen-chevron{transition:none}}',
      '.qp-gen-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);margin:0 0 8px}',
      // 折叠标题行与内容之间的呼吸空间（宿主 DisclosureRow 与自绘版共用）
      '.qp-gen-body{margin-top:6px}',
      // 列表：一张紧凑的表，行之间用分割线而不是每条一个卡片
      '.qp-gen-list{display:flex;flex-direction:column;border:0.5px solid var(--dsw-alias-border-l3);',
      'border-radius:var(--dsw-radius-sm);overflow:hidden}',
      '.qp-gen-item{border-bottom:0.5px solid var(--dsw-alias-border-l3)}',
      '.qp-gen-item:last-child{border-bottom:0}',
      '.qp-gen-row{display:flex;align-items:center;gap:10px;width:100%;min-width:0;padding:5px 10px;',
      'border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;',
      'font-size:12px;line-height:20px;text-align:left;cursor:pointer}',
      '.qp-gen-row:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.qp-gen-row:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));',
      'outline-offset:-2px}',
      // 时间列带月日：记录跨天保存，只看时分像乱序；窄面板（容器查询）下日期部分单独隐藏、列宽收窄
      '.qp-gen-when{flex:none;width:84px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}',
      // 轮次与会话列：定位一条记录用的短标识（窄面板下与模型列一起让位）
      '.qp-gen-turn{flex:none;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.qp-gen-session{flex:none;max-width:76px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
      'color:var(--dsw-alias-label-quaternary, var(--dsw-alias-label-tertiary));',
      'font-family:var(--dsh-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);font-size:11px}',
      '.qp-gen-file{flex:0 1 120px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
      'color:var(--dsw-alias-label-quaternary, var(--dsw-alias-label-tertiary));',
      'font-family:var(--dsh-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);font-size:11px}',
      // 模型列收缩优先级最高（flex-shrink 3）：窄面板下先把空间让给文件名和文本
      '.qp-gen-model{flex:0 3 150px;min-width:0;overflow:hidden;text-overflow:ellipsis;',
      'white-space:nowrap;color:var(--dsw-alias-label-secondary)}',
      '.qp-gen-badge{flex:none;padding:0 6px;border-radius:var(--dsw-radius-sm);',
      'background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-tertiary);',
      'font-size:11px;line-height:16px}',
      '.qp-gen-badge[data-src="model"]{color:var(--dsw-alias-label-secondary)}',
      '.qp-gen-badge[data-outcome]{color:var(--dsw-alias-state-warning-primary, var(--dsw-alias-label-secondary));',
      'background:var(--dsw-alias-state-warning-fill, var(--dsw-alias-interactive-bg-hover))}',
      '.qp-gen-text{flex:1 1 80px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      // 窄面板（web 版设置弹窗约 560px）：模型列让位给文本；完整路由仍在 Tooltip 与详情里
      '@container (max-width: 640px){.qp-gen-model{display:none}}',
      '@container (max-width: 640px){.qp-gen-session{display:none}}',
      '@container (max-width: 640px){.qp-gen-turn{display:none}}',
      // 时间列在窄面板下只留时分：日期部分（.qp-gen-when-date）单独隐藏，列宽收窄到时分所需
      '@container (max-width: 640px){.qp-gen-when{width:44px}.qp-gen-when-date{display:none}}',
      '.qp-gen-meta{flex:none;margin-left:auto;color:var(--dsw-alias-label-tertiary);font-size:11px;',
      'font-variant-numeric:tabular-nums;white-space:nowrap}',
      // 详情：缩进 + 顶部分割线，坐标走两列网格，多行内容走带标签的块
      '.qp-gen-detail{display:flex;flex-direction:column;gap:10px;padding:10px 12px 12px 20px;',
      'border-top:0.5px solid var(--dsw-alias-border-l3)}',
      '.qp-gen-kv{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:2px 14px;margin:0;',
      'font-size:12px;line-height:20px}',
      '.qp-gen-kv dt{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:20px}',
      '.qp-gen-kv dd{margin:0;min-width:0;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;',
      'font-variant-numeric:tabular-nums}',
      '.qp-gen-kv dd.qp-mono{font-family:var(--dsh-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);font-size:11.5px}',
      '.qp-gen-block-label{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);margin-bottom:3px}',
      // 默认折叠的内容块（系统提示词）：标签行可点展开，chevron 随开合旋转
      '.qp-gen-block-toggle{display:inline-flex;align-items:center;gap:4px;padding:0;border:0;',
      'background:transparent;color:var(--dsw-alias-label-tertiary);font:inherit;font-size:11px;',
      'line-height:16px;cursor:pointer}',
      '.qp-gen-block-toggle .qp-gen-chevron svg{width:10px;height:10px}',
      '.qp-gen-block-toggle:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));',
      'outline-offset:2px}',
      '.qp-gen-main{font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}',
      '.qp-gen-detail pre{margin:0;padding:8px 10px;border-radius:var(--dsw-radius-sm);',
      'background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);',
      'font-size:12px;line-height:18px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:180px;overflow:auto}',
      '.qp-gen-more{display:flex;justify-content:center;padding:6px 0 8px}',
      '.qp-gen-locate{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
      '.qp-gen-cmd{flex:1 1 240px;min-width:0;margin:0;padding:6px 10px;border-radius:var(--dsw-radius-sm);',
      'background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);',
      'font-family:var(--dsh-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);',
      'font-size:11px;line-height:16px;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}',
    ].join('')

    // ---- 每会话数据 store ----
    /**
     * @typedef {{ v?: number, turn: number, text: string, style?: string, source?: string, provider?: string | null, model?: string | null, usage?: Record<string, number> | null, time?: number }} QuipEntry
     * @typedef {{ enabled?: boolean, subagent?: boolean, includeInterrupted?: boolean, generating?: number[] }} WatchInfo
     * @typedef {{ watch: WatchInfo | null, pending: Set<number>, settled: Set<number>, streamLive: boolean }} StatusSnapshot
     * @typedef {{ refCount: number, es: EventSource | null, pollTimer: number | null,
     *            entries: Map<number, QuipEntry>, listeners: Set<() => void>,
     *            snapshotVersion: number,
     *            watch: WatchInfo | null, pending: Set<number>, settled: Set<number>,
     *            streamLive: boolean, status: StatusSnapshot }} SessionStore
     */
    const stores = new Map()

    /** JSON fetch 小工具（同源带凭证）。 */
    async function apiGet(path) {
      const res = await fetch(path, { credentials: 'same-origin' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res.json()
    }

    /** 全量拉取并合并进 store。 */
    async function refresh(sessionId, store, language = detectLocale()) {
      try {
        const data = await apiGet(`${API}/quips?session=${encodeURIComponent(sessionId)}&uiLanguage=${language}`)
        if (!Array.isArray(data?.quips)) return
        let changed = false
        // watch 是 host 的状态源（总开关 / 子代理标记 / includeInterrupted / 此刻在生成的轮次）；
        // 旧版 host 或请求失败时没有这个字段，等待态回退到纯时间窗判断
        if (data.watch !== null && typeof data.watch === 'object') {
          store.watch = data.watch
          if (Array.isArray(data.watch.generating)) {
            // 页面刷新 / 切换会话后从这里恢复 pending；host 列表是权威——已收到 done 的轮次不再拉回
            store.pending = new Set(data.watch.generating.filter(
              (turn) => typeof turn === 'number' && !store.settled.has(turn)))
          }
          changed = true
        }
        for (const entry of data.quips) {
          if (entry && typeof entry.turn === 'number' && typeof entry.text === 'string'
            && store.entries.get(entry.turn)?.text !== entry.text) {
            store.entries.set(entry.turn, entry)
            changed = true
          }
        }
        if (changed) notify(store)
      } catch { /* 下次轮询/订阅重试 */ }
    }

    /** 通知全部订阅者。 */
    function notify(store) {
      // status 是订阅方的不可变快照：Set/对象每次重建新引用，useSyncExternalStore 才能感知变化
      store.status = {
        watch: store.watch,
        pending: new Set(store.pending),
        settled: new Set(store.settled),
        streamLive: store.streamLive,
      }
      store.snapshotVersion += 1
      for (const listener of [...store.listeners]) listener()
    }

    /** 打开 SSE；失败到 CLOSED 时安排轮询兜底。 */
    function openStream(sessionId, store) {
      // 子代理会话 host 不推俏皮话：不订阅也不轮询（watch.subagent 由 /quips 响应给出）
      if (store.watch?.subagent === true) return
      if (store.es !== null || typeof EventSource !== 'function') {
        if (store.es === null) startPolling(sessionId, store)
        return
      }
      const es = new EventSource(`${API}/watch?session=${encodeURIComponent(sessionId)}`)
      store.es = es
      es.onopen = () => {
        if (store.es === es) {
          store.streamLive = true
          notify(store)
          // 连接建立（含 EventSource 自动重连）期间 host 可能已发过 generating 帧：
          // 补拉一次全量，用响应里的 watch.generating 把漏掉的 pending 补回来。
          // refresh 内部吞掉所有错误，reject 不会冒出来。
          void refresh(sessionId, store)
        }
      }
      es.onmessage = (message) => {
        try {
          const entry = JSON.parse(message.data)
          // 状态帧只迁移等待态，不带文本；quip 帧（有 text 无 state）写尾注并顺带清理 pending
          if (entry?.state === 'generating' && typeof entry.turn === 'number') {
            store.pending.add(entry.turn)
            notify(store)
            return
          }
          if (entry?.state === 'done' && typeof entry.turn === 'number') {
            store.pending.delete(entry.turn)
            store.settled.add(entry.turn)
            notify(store)
            return
          }
          if (entry && typeof entry.turn === 'number' && typeof entry.text === 'string') {
            store.entries.set(entry.turn, entry)
            store.pending.delete(entry.turn)
            notify(store)
          }
        } catch { /* 跳过坏帧 */ }
      }
      es.onerror = () => {
        // CLOSED（服务不可达/认证失败）时 EventSource 不再自动重连
        if (es.readyState === EventSource.CLOSED) {
          if (store.es === es) {
            store.es = null
            es.close()
            store.streamLive = false
            notify(store)
            startPolling(sessionId, store)
          }
        }
      }
    }

    /** 轮询兜底（SSE 不可用时）。 */
    function startPolling(sessionId, store) {
      if (store.watch?.subagent === true) return
      if (store.pollTimer !== null) return
      store.pollTimer = setInterval(() => {
        void refresh(sessionId, store)
      }, POLL_FALLBACK_MS)
    }

    /** 引用计数获取 store。 */
    function acquireStore(sessionId) {
      let store = stores.get(sessionId)
      if (store === undefined) {
        store = {
          refCount: 0, es: null, pollTimer: null, entries: new Map(), listeners: new Set(),
          snapshotVersion: 0, watch: null, pending: new Set(), settled: new Set(),
          streamLive: false,
          status: { watch: null, pending: new Set(), settled: new Set(), streamLive: false },
        }
        stores.set(sessionId, store)
      }
      store.refCount += 1
      if (store.refCount === 1) {
        // 先拉全量再订阅：是否建 SSE / 轮询要看 /quips 的 watch（子代理会话两者都不做），
        // 请求失败时 watch 保持未知 → 按普通会话照常订阅，维持旧行为
        void refresh(sessionId, store).then(() => {
          if (store.refCount > 0) openStream(sessionId, store)
        })
      }
      return store
    }

    /** 释放引用；归零后关闭连接（缓存数据保留）。 */
    function releaseStore(sessionId, store) {
      store.refCount -= 1
      if (store.refCount > 0) return
      if (store.es !== null) {
        const es = store.es
        store.es = null
        es.close()
      }
      if (store.pollTimer !== null) {
        clearInterval(store.pollTimer)
        store.pollTimer = null
      }
    }

    /** 输入区在空白会话也会挂载，与尾注共用会话订阅。 */
    function SessionQuipSubscription({ sessionId }) {
      React.useEffect(() => {
        if (typeof sessionId !== 'string') return
        const store = acquireStore(sessionId)
        return () => releaseStore(sessionId, store)
      }, [sessionId])
      return null
    }

    /**
     * 订阅一句俏皮话。
     * store 的 acquire/release 必须在 effect 里成对执行：`useMemo` 在渲染期运行，
     * StrictMode 下会重复调用，放在那里会让引用计数只增不减（SSE 连接永不释放）。
     * 这里 effect 先于 `useSyncExternalStore` 的订阅 effect 执行（同一组件内按
     * 声明顺序），所以订阅时 store 已就绪。
     */
    function useQuip(sessionId, turn) {
      const valid = sessionId !== null && turn >= 0
      const storeRef = React.useRef(null)
      React.useEffect(() => {
        if (!valid) return
        const store = acquireStore(sessionId)
        storeRef.current = store
        return () => {
          releaseStore(sessionId, store)
          storeRef.current = null
        }
      }, [valid, sessionId])
      const subscribe = React.useCallback((listener) => {
        const store = storeRef.current
        if (store === null) return () => {}
        store.listeners.add(listener)
        return () => store.listeners.delete(listener)
      }, [])
      const getSnapshot = React.useCallback(
        () => (storeRef.current === null ? null : storeRef.current.entries.get(turn) ?? null),
        [turn],
      )
      const quip = React.useSyncExternalStore(subscribe, getSnapshot, () => null)
      return valid ? quip : null
    }

    /**
     * 订阅会话的生成状态快照（watch / pending / settled / streamLive）。
     * acquire/release 与 useQuip 各自成对执行：同一 store 引用计数 +2/-2，
     * 幂等且不重复开连接（refCount === 1 才 refresh + openStream）。
     */
    function useSessionStatus(sessionId) {
      const valid = sessionId !== null
      const storeRef = React.useRef(null)
      React.useEffect(() => {
        if (!valid) return
        const store = acquireStore(sessionId)
        storeRef.current = store
        return () => {
          releaseStore(sessionId, store)
          storeRef.current = null
        }
      }, [valid, sessionId])
      const subscribe = React.useCallback((listener) => {
        const store = storeRef.current
        if (store === null) return () => {}
        store.listeners.add(listener)
        return () => store.listeners.delete(listener)
      }, [])
      const getSnapshot = React.useCallback(() => storeRef.current?.status ?? null, [])
      return valid ? React.useSyncExternalStore(subscribe, getSnapshot, () => null) : null
    }

    // ---- turnTail 渲染 ----
    /**
     * 从 owner props 解析轮次号。
     * ui-chat 的 TurnTailOwnerProps.turn 是 TurnLocation 对象（{ turn, start,
     * end, status, steps, data }），其中的 `turn` 才是轮次号；兼容直接传数字
     * 的形态，其余视为无效坐标返回 -1。
     */
    function turnOf(props) {
      const raw = props.turn
      if (typeof raw === 'number') return raw
      if (raw !== null && typeof raw === 'object' && typeof raw.turn === 'number') return raw.turn
      return -1
    }

    /**
     * 窗口到期后的自动收起：占位由状态（pending / 无尾注 + 窗口内）决定，
     * 这里只在「过了窗口」那一刻补一次重渲染，让条件自然变 false。
     * 不留 expired 这类不会复位的标志——占位的出现与消失都有确定的状态迁移
     * （generating 帧 / done 帧 / quip 帧 / 窗口到期）。
     */
    function useWaitWindow(active, endedAt, windowMs) {
      const [, tick] = React.useState(0)
      React.useEffect(() => {
        if (!active || !Number.isFinite(endedAt)) return
        const remain = endedAt + windowMs - Date.now()
        if (remain <= 0) {
          tick((current) => current + 1)
          return
        }
        const timer = setTimeout(() => tick((current) => current + 1), remain)
        return () => clearTimeout(timer)
      }, [active, endedAt, windowMs])
    }

    /** turnTail 条目组件：props 收 session 作用域 sessionId 与 owner { turn, seq }。 */
    function QuipTail(props) {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : null
      const turn = turnOf(props)
      const quip = useQuip(sessionId, turn)
      const status = useSessionStatus(sessionId)
      const end = turn >= 0 && props.turn !== null && typeof props.turn === 'object' ? props.turn.end : null
      const endedAt = Number.isFinite(end?.time) ? end.time : NaN
      // 轮次结束原因：owner 的 turn/end 事件携带（end.data.reason.kind）；没拿到时按正常完成对待
      const reason = typeof end?.data?.reason?.kind === 'string' ? end.data.reason.kind : 'completed'
      // /quips 没带 watch（旧版 host 或请求失败）时回退现状：只按结束原因放行、走 15 秒窗口
      const watch = status?.watch ?? null
      const streamLive = watch !== null && status.streamLive === true
      const gate = watch === null || (watch.enabled === true && watch.subagent !== true)
      const interruptedOk = watch === null || watch.includeInterrupted === true
      const kindOk = reason === 'completed'
        || ((reason === 'aborted' || reason === 'interrupted') && interruptedOk)
      const windowMs = streamLive ? LIVE_WINDOW_MS : WAIT_WINDOW_MS
      const waiting = gate && kindOk && Number.isFinite(endedAt)
        && quip === null
        && !(status?.settled.has(turn) ?? false)
        && ((status?.pending.has(turn) ?? false) || Date.now() - endedAt < windowMs)
      useWaitWindow(waiting, endedAt, windowMs)
      if (quip === null) {
        return waiting
          ? h('div', { className: 'qp-tail', 'data-quip-turn': turn, 'data-quip-waiting': 'true', 'aria-label': tr('waiting') },
              h('span', { className: 'qp-wait', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')))
          : null
      }
      // 悬停明细（Web 版原生 title 生效；桌面版静默无提示）
      const usage = quip.usage
      const detailBits = []
      // 路由优先取原生 message.source（与 assistant/message 同构），兼容 request / 扁平字段
      const routeOf = (entry) => {
        const src = entry?.message?.source
        if (src !== null && src !== undefined && typeof src === 'object') {
          return {
            provider: src.provider ?? entry?.request?.provider ?? null,
            model: src.model ?? entry?.request?.model ?? null,
          }
        }
        return {
          provider: entry?.provider ?? entry?.request?.provider ?? null,
          model: entry?.model ?? entry?.request?.model ?? null,
        }
      }
      // 兜底句不是模型生成的（record 里 message.source.kind 是插件自有 kind，不挂模型）：
      // 明细先标来源，再显示尝试过的路由——用户要能一眼看出「这句是兜底」以及「当时想用哪个模型」
      const quipSource = quip.source ?? quip.plugin?.source ?? null
      if (quipSource !== null && quipSource !== 'model') detailBits.push(sourceLabel(quipSource))
      const quipRoute = routeOf(quip)
      if (quipRoute.model !== null) {
        const label = (quipRoute.provider === null ? '' : quipRoute.provider + '/') + quipRoute.model
        detailBits.push(label)
      }
      if (usage && typeof usage === 'object') {
        detailBits.push(`${usage.inputTokens ?? 0} in / ${usage.outputTokens ?? 0} out`)
      }
      if (Number.isFinite(quip.time)) {
        const date = new Date(quip.time)
        detailBits.push(Number.isFinite(date.getTime())
          ? `${date.getMonth() + 1}-${String(date.getDate()).padStart(2, '0')} ${clockOf(quip.time)}`
          : '')
      }
      // 悬停明细经宿主 Tooltip（不可用时回退原生 title，文案一致）
      return withTip(h('div', {
        className: 'qp-tail',
        'data-quip-turn': turn,
        'data-quip-source': quip.source ?? '',
      },
        h('span', { className: 'qp-tail-text' }, String(quip.text ?? ''))),
        detailBits.filter(Boolean).join(' · ') || null)
    }

    /**
     * 悬停提示统一入口。原生 title 在桌面版（Electron）不弹提示：宿主 Tooltip
     * 可用时用它（label prop + 单个可接 ref 的 children；聚焦时也显示，键盘可达），
     * 且不再设置原生 title，避免双重提示；不可用（jsdom / 旧宿主）回退原生 title，
     * 文案不变。
     */
    function withTip(element, text) {
      if (text === null || text === undefined) return element
      if (HostTooltip !== null) {
        // 空 label 会让气泡空白：空串与无提示等价，直接不包
        return String(text) === '' ? element : h(HostTooltip, { label: String(text) }, element)
      }
      return React.cloneElement(element, { title: text })
    }

    // ---- 设置卡 ----
    /** 读取一次状态。 */
    function loadStatus() {
      return apiGet(`${API}/status?uiLanguage=${detectLocale()}`)
    }

    /**
     * 草稿数字 → 安全数字：数字原样返回；空串/非数字落回 fallback。
     * 保存前用它兜底，保证不把 NaN / 空串发给 host（与 timeoutSeconds 的 || 默认同思路，
     * 但区分了「合法的 0」与空串——温度 0 是合法值）。
     */
    function draftNumber(raw, fallback) {
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw
      const text = String(raw ?? '').trim()
      if (text === '') return fallback
      const value = Number(text)
      return Number.isFinite(value) ? value : fallback
    }

    /**
     * /status 的 config（或 defaults）→ 设置卡草稿。两种来源共用这一份
     * 形态转换：布尔缺省回正（`!== false`）或回负（`=== true`）、数字给
     * 兜底、provider/model 组合成下拉用的 `provider/model` 字符串或 'auto'。
     * 「恢复默认」把 defaults 喂进来即可得到合法草稿——每个字段都是控件
     * 能直接显示的值，不存在空串等输入中间态。
     */
    function draftFrom(source) {
      return {
        enabled: source?.enabled !== false,
        style: source?.style ?? 'bigfish',
        outputLanguage: source?.outputLanguage === 'zh' || source?.outputLanguage === 'en' ? source.outputLanguage : 'auto',
        customPrompt: source?.customPrompt ?? '',
        model: source?.provider === 'auto' && source?.model === 'auto'
          ? 'auto'
          : `${source?.provider ?? ''}/${source?.model ?? ''}`.replace(/\/$/, ''),
        reasoningEffort: source?.reasoningEffort ?? 'auto',
        includeReasoning: source?.includeReasoning !== false,
        includeRecentContext: source?.includeRecentContext === true,
        followSessionModel: source?.followSessionModel !== false,
        timeoutSeconds: source?.timeoutSeconds ?? 120,
        redact: source?.redact !== false,
        writeSessionLog: source?.writeSessionLog === true,
        // 高级选项：缺省用各自默认
        maxChars: source?.maxChars ?? 64,
        temperature: source?.temperature ?? 1.2,
        fallback: source?.fallback !== false,
        includeInterrupted: source?.includeInterrupted === true,
        historyPerSession: source?.historyPerSession ?? 32,
      }
    }

    /** HH:MM 时间格式。 */
    function clockOf(ts) {
      const date = new Date(ts)
      return Number.isFinite(date.getTime())
        ? `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
        : ''
    }

    /**
     * MM-dd HH:mm：生成记录列表的时间列。记录会跨天分散在同一个文件里（500 条一个文件），
     * 只显示时分时，昨天 18:36 会排在今天 15:56 之后，看起来像乱序——所以带上月日。
     * 窄面板下日期部分由容器查询单独隐藏（见 SECTION_CSS 的 .qp-gen-when-date）。
     */
    function whenOf(ts) {
      const date = new Date(ts)
      if (!Number.isFinite(date.getTime())) return ''
      const pad = (value) => String(value).padStart(2, '0')
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    /** 紧凑键值网格里的一行（dt + dd）；空值不渲染。 */
    function genKv(label, value, mono = false) {
      if (value === null || value === undefined || value === '') return null
      return [
        h('dt', { key: label + ':dt' }, label),
        h('dd', { key: label + ':dd', className: mono ? 'qp-mono' : undefined }, typeof value === 'string' ? value : JSON.stringify(value)),
      ]
    }

    /** 多行内容块：小标签 + 可滚动的 pre。 */
    function genBlock(label, value) {
      if (value === null || value === undefined || value === '') return null
      return h('div', { className: 'qp-gen-block' },
        h('div', { className: 'qp-gen-block-label' }, label),
        h('pre', null, typeof value === 'string' ? value : JSON.stringify(value, null, 2)))
    }

    /**
     * 默认折叠的内容块（系统提示词用）：标签行可点展开。系统提示词是最长且
     * 变化最少的一块，展开看的人少，默认收起、排在内容块最后，给素材与结论让位置。
     */
    function CollapsibleBlock(props) {
      const [open, setOpen] = React.useState(false)
      if (props.value === null || props.value === undefined || props.value === '') return null
      return h('div', { className: 'qp-gen-block' },
        h('button', {
          type: 'button', className: 'qp-gen-block-toggle',
          'aria-expanded': open ? 'true' : 'false',
          onClick: () => setOpen((current) => !current),
        },
          h('span', { className: 'qp-gen-chevron', 'data-open': open ? 'true' : undefined, 'aria-hidden': 'true' }, CHEVRON_ICON),
          props.label),
        open ? h('pre', null, typeof props.value === 'string' ? props.value : JSON.stringify(props.value, null, 2)) : null)
    }

    /** 用量里已知的三键之外，其余键也要原样展示（host 加字段不丢信息）。 */
    const KNOWN_USAGE_KEYS = new Set(['inputTokens', 'outputTokens', 'totalTokens'])

    /** 行内显示的文件名：去掉 generations- 前缀与 .jsonl 后缀，只留时间戳（完整名在 title 与详情里）。 */
    function fileLabel(file) {
      return String(file).replace(/^generations-/, '').replace(/\.jsonl$/, '')
    }

    /**
     * 一条生成记录 → 会话文件里那一行的定位命令（zstd + jq）。
     * 有 recordSeq 时按 seq 精确命中；写入失败没有 seq 时按 turn 兜底（每轮只写一条 record）。
     * @param {Record<string, any>} record - 生成记录。
     * @returns {string} 命令文本；缺 session 时为空串。
     */
    function locateCommandOf(record) {
      const session = String(record?.session ?? '')
      if (session === '' || record.writeSessionLog === false) return ''
      const seq = record.recordSeq
      const filter = Number.isInteger(seq)
        ? `.seq==${seq}`
        : `.type=="plugin:dsh-quip/quip" and .data.turn==${Number(record.turn)}`
      return `f=$(find ~/.dsh/sessions -type d -name '${session}' -exec find {} -name 'session.v*.jsonl.zstd' \\;); `
        + `zstd -dc "$f" | jq 'select(${filter})'`
    }

    /**
     * 生成记录面板：紧凑列表（时间 / 所属文件 / 模型 / 来源 / 文本 / 用量），展开看定位坐标与素材。
     * 折叠时零请求；展开后按需分页。「打开记录文件夹」走宿主的 session Remote——
     * 省略 action 是直接进入目录（不是在父目录里选中它）。
     * @param {{ status?: object, remote?: object | null }} props - 设置卡已拉取的 status（含 dataDir）与会话 Remote。
     */
    function GenLogPanel(props) {
      const remote = props.remote ?? null
      const dataDir = typeof props.status?.dataDir === 'string' && props.status.dataDir !== '' ? props.status.dataDir : null
      const [open, setOpen] = React.useState(false)
      const [records, setRecords] = React.useState(null)
      const [failed, setFailed] = React.useState(false)
      const [limit, setLimit] = React.useState(20)
      const [expanded, setExpanded] = React.useState('')
      /** 复制定位命令后的按钮态：`${key}:ok` 已复制 / `${key}:fail` 复制失败；空串为空闲。 */
      const [copyState, setCopyState] = React.useState('')
      /** 打开文件夹按钮态：'' 空闲 / opening / ok / fail。 */
      const [folderState, setFolderState] = React.useState('')
      /** 宿主是否能打开本地路径（Remote 探测）。 */
      const [canOpen, setCanOpen] = React.useState(false)
      // ---- 单条全文：按需请求 + 缓存 + 竞态防护 ----
      /**
       * 详情全文缓存：行键 → 完整记录（null = 请求成功但没这条）。放 ref 是为了
       * 不把大对象挂进 state：写入后只用 detailNonce 触发一次重渲染。
       */
      const detailCacheRef = React.useRef(new Map())
      /** 在途单条请求：行键 → 发起时的代数号；过期回调只清自己的标记，不误删刷新后新请求的。 */
      const detailInflightRef = React.useRef(new Map())
      /** 竞态代数号：「刷新记录」清缓存时 +1；返回时代数已变的响应是过期结果，直接丢弃。 */
      const detailEpochRef = React.useRef(0)
      /** 面板是否仍挂载：卸载后的回调不再写缓存、不再 setState。 */
      const aliveRef = React.useRef(true)
      React.useEffect(() => {
        aliveRef.current = true
        return () => { aliveRef.current = false }
      }, [])
      /** 单条请求失败过的行键：详情显示失败提示；失败不进缓存，收起再展开即自然重试。 */
      const [failedDetailKeys, setFailedDetailKeys] = React.useState({})
      /** 缓存写入计数：作为重渲染信号（缓存本体在 ref 里，state 只记「变过了」）。 */
      const [, setDetailNonce] = React.useState(0)

      React.useEffect(() => {
        let alive = true
        const probe = remote?.session?.canOpenWorkspacePath
        if (typeof probe !== 'function') { setCanOpen(false); return () => { alive = false } }
        Promise.resolve()
          .then(() => probe.call(remote.session))
          .then((result) => { if (alive) setCanOpen(result?.ok === true && result?.value === true) })
          .catch(() => { if (alive) setCanOpen(false) })
        return () => { alive = false }
      }, [remote])

      const reload = React.useCallback((nextLimit) => {
        setFailed(false)
        apiGet(`${API}/generations?limit=${nextLimit}`)
          .then((data) => { setRecords(Array.isArray(data?.generations) ? data.generations : []) })
          .catch(() => setFailed(true))
      }, [])

      // 展开即请求：每次从收起变为展开都重新拉列表（旧逻辑只在 records === null
      // 的首次展开请求）。依赖只留 open：「载入更多」自己带着新 limit 请求，
      // limit / reload 进依赖会让同一次「载入更多」触发两次请求。
      React.useEffect(() => {
        if (open) reload(limit)
      }, [open])

      /** 该行还没有缓存全文时发起单条请求；成功写缓存并重渲染，失败只记失败键。 */
      const ensureDetail = React.useCallback((record, key) => {
        if (detailCacheRef.current.has(key) || detailInflightRef.current.has(key)) return
        const epoch = detailEpochRef.current
        detailInflightRef.current.set(key, epoch)
        apiGet(`${API}/generations?session=${encodeURIComponent(String(record.session))}&ts=${encodeURIComponent(String(record.ts))}`)
          .then((data) => {
            if (detailInflightRef.current.get(key) === epoch) detailInflightRef.current.delete(key)
            // 面板已卸载，或「刷新记录」已把缓存清空（代数号变了）：过期结果不写回
            if (!aliveRef.current || detailEpochRef.current !== epoch) return
            const full = Array.isArray(data?.generations) ? (data.generations[0] ?? null) : null
            detailCacheRef.current.set(key, full)
            setDetailNonce((current) => current + 1)
          })
          .catch(() => {
            if (detailInflightRef.current.get(key) === epoch) detailInflightRef.current.delete(key)
            if (!aliveRef.current || detailEpochRef.current !== epoch) return
            setFailedDetailKeys((current) => ({ ...current, [key]: true }))
          })
      }, [])

      // 点开的行（含刷新后列表重建）缺全文时按需请求
      React.useEffect(() => {
        if (!open || expanded === '' || records === null) return
        const record = records.find((item) => `${item.ts}:${item.turn}` === expanded)
        if (record !== undefined) ensureDetail(record, expanded)
      }, [open, expanded, records, ensureDetail])

      /** 「刷新记录」：清详情缓存（代数号递增作废在途响应、在途标记一并作废）并重新请求列表；
       * 加载失败时点它就是重试。行仍展开时列表更新会立刻按新代数号重发单条请求。 */
      const onRefreshRecords = () => {
        detailCacheRef.current.clear()
        detailInflightRef.current.clear()
        detailEpochRef.current += 1
        setFailedDetailKeys({})
        reload(limit)
      }

      const onToggle = () => {
        setOpen((current) => !current)
      }
      const onMore = () => {
        const nextLimit = limit + 20
        setLimit(nextLimit)
        reload(nextLimit)
      }
      const openable = canOpen && dataDir !== null && folderState !== 'opening'
      const onOpenFolder = async () => {
        if (!openable) return
        setFolderState('opening')
        try {
          const opened = await remote.session.openWorkspacePath({ path: dataDir })
          if (opened?.ok !== true) throw new Error('open failed')
          setFolderState('ok')
          setTimeout(() => setFolderState(''), 1500)
        } catch {
          setFolderState('fail')
          setTimeout(() => setFolderState(''), 3000)
        }
      }

      const onCopyLocate = (key, command) => {
        const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
        if (clipboard === undefined || typeof clipboard.writeText !== 'function') {
          setCopyState(`${key}:fail`)
          return
        }
        clipboard.writeText(command)
          .then(() => {
            setCopyState(`${key}:ok`)
            setTimeout(() => { setCopyState('') }, 1500)
          })
          .catch(() => setCopyState(`${key}:fail`))
      }

      const itemOf = (record) => {
        const key = `${record.ts}:${record.turn}`
        const usage = record.usage
        const whenText = whenOf(record.ts)
        // 行内用缩短格式（1153/892 · 6.5s）把宽度让给文本；完整格式进 hover title
        const metaBits = []
        const metaTitle = []
        if (usage !== null && typeof usage === 'object') {
          metaBits.push(tr('genMetaTokens', { in: usage.inputTokens ?? 0, out: usage.outputTokens ?? 0 }))
          metaTitle.push(tr('genTokens', { in: usage.inputTokens ?? 0, out: usage.outputTokens ?? 0 }))
        }
        if (Number.isFinite(record.durationMs) && record.durationMs > 0) {
          metaBits.push(tr('genMetaDuration', { s: (record.durationMs / 1000).toFixed(1) }))
          metaTitle.push(tr('genDuration', { ms: record.durationMs }))
        }
        const isOpen = expanded === key
        const command = locateCommandOf(record)
        const buttonState = copyState === `${key}:ok` ? 'ok' : copyState === `${key}:fail` ? 'fail' : ''
        const filePath = dataDir !== null && typeof record.file === 'string' ? `${dataDir}/${record.file}` : (record.file ?? null)
        // 结局徽章的失败原因（error）做悬停提示，徽章本身只有短词放不下
        const outcomeBadge = record.outcome !== undefined && record.outcome !== 'ok'
          ? withTip(h('span', { className: 'qp-gen-badge', 'data-outcome': record.outcome }, outcomeLabel(record.outcome)),
              String(record.error ?? ''))
          : null
        // ---- 详情字段：新契约下列表只带字数，全文（素材/系统提示词/思考等）按需取 ----
        // 单条全文：按行键查缓存；拿到后与列表字段合并渲染，新字段空值经 genKv/genBlock 自然不渲染
        const cachedFull = detailCacheRef.current.get(key)
        const hasFull = cachedFull !== null && cachedFull !== undefined
        const merged = hasFull ? { ...record, ...cachedFull } : record
        const isZh = detectLocale() === 'zh'
        // 全文未到时的占位：失败过（或拿到了但没这条）显示失败提示，否则显示读取中
        // 系统提示词不再放在这里：它是默认折叠块，排在内容块最后（见下方 CollapsibleBlock）
        const bigContent = hasFull
          ? [
              // 素材标题随脱敏状态变化（旧记录缺 redacted 字段时保持「已脱敏」默认）
              h('div', { key: 'qp-gen-material' }, genBlock(merged.redacted === false ? tr('genMaterialRaw') : tr('genMaterial'), merged.material)),
            ]
          : h('span', { className: 'qp-gen-hint' },
              failedDetailKeys[key] === true || detailCacheRef.current.has(key) ? tr('loadFailed') : tr('loading'))
        // 思考等级：配置值与实际值不同 → 「auto → high」；否则只显示实际值
        const configuredEffort = merged.configuredReasoningEffort
        const actualEffort = merged.reasoningEffort
        const effortText = configuredEffort !== null && configuredEffort !== undefined
          && actualEffort !== null && actualEffort !== undefined && configuredEffort !== actualEffort
          ? `${configuredEffort} → ${actualEffort}`
          : (actualEffort ?? configuredEffort ?? null)
        // 模型公布的等级：zh 顿号、en 逗号；provider 有默认等级时追加
        let offeredText = null
        if (Array.isArray(merged.effortsOffered) && merged.effortsOffered.length > 0) {
          offeredText = merged.effortsOffered.join(isZh ? '、' : ', ')
          if (merged.providerDefaultEffort !== null && merged.providerDefaultEffort !== undefined) {
            offeredText += isZh ? `，默认 ${merged.providerDefaultEffort}` : `, default ${merged.providerDefaultEffort}`
          }
        }
        const routeText = (merged.provider !== null && merged.provider !== undefined)
          || (merged.model !== null && merged.model !== undefined)
          ? `${merged.provider ?? ''}/${merged.model ?? ''}`.replace(/\/$/, '')
          : null
        // finishKind：完整记录里键存在但为 null → 没拿到 finish chunk；旧记录键缺失 → 不渲染
        const finishText = Object.prototype.hasOwnProperty.call(merged, 'finishKind')
          ? (merged.finishKind !== null && merged.finishKind !== undefined ? merged.finishKind : tr('genNoFinish'))
          : null
        // 失败码块：code 一行，message 另起一行（带 status 时追加 HTTP 状态）
        const failure = merged.failure
        let failureText = null
        if (failure !== null && failure !== undefined && typeof failure === 'object') {
          const lines = []
          if (failure.code !== null && failure.code !== undefined && failure.code !== '') lines.push(String(failure.code))
          if (failure.message !== null && failure.message !== undefined && failure.message !== '') {
            lines.push(String(failure.message)
              + (failure.status !== null && failure.status !== undefined ? ` · HTTP ${failure.status}` : ''))
          }
          if (lines.length > 0) failureText = lines.join('\n')
        }
        // 耗时明细：null 项写「-」；补折只在有值时出现
        let timingText = null
        if (merged.timing !== null && typeof merged.timing === 'object') {
          const labels = tr('genTimingLabels')
          const fmtMs = (label, value) => `${label} ${value === null || value === undefined ? '-' : `${value} ms`}`
          const parts = [fmtMs(labels.route, merged.timing.routeMs)]
          if (merged.timing.rebuildMs !== null && merged.timing.rebuildMs !== undefined) {
            parts.push(`${labels.rebuild} ${merged.timing.rebuildMs} ms`)
          }
          parts.push(
            fmtMs(labels.firstChunk, merged.timing.firstChunkMs),
            fmtMs(labels.firstText, merged.timing.firstTextMs),
            fmtMs(labels.stream, merged.timing.streamMs),
            fmtMs(labels.persist, merged.timing.persistMs))
          timingText = parts.join(' · ')
        }
        const timeoutText = merged.timeoutMs !== null && merged.timeoutMs !== undefined
          ? tr(merged.timedOut === true ? 'genTimedOut' : 'genTimeoutThreshold', { ms: merged.timeoutMs })
          : null
        const contextText = merged.modelContextWindow !== null && merged.modelContextWindow !== undefined
          ? `${merged.modelContextWindow}`
            + (merged.modelDefaultMaxTokens !== null && merged.modelDefaultMaxTokens !== undefined
              ? (isZh ? ` · 默认输出上限 ${merged.modelDefaultMaxTokens}` : ` · default output ${merged.modelDefaultMaxTokens}`)
              : '')
          : null
        const hostText = merged.hostVersion !== null && merged.hostVersion !== undefined
          ? `${merged.hostVersion}`
            + (merged.pluginVersion !== null && merged.pluginVersion !== undefined ? ` · plugin ${merged.pluginVersion}` : '')
          : null
        const configText = merged.maxChars !== null && merged.maxChars !== undefined
          ? (isZh
            ? `长度设置 ${merged.maxChars} · 带思考 ${merged.includeReasoning === false ? '否' : '是'}${typeof merged.includeRecentContext === 'boolean' ? ` · 轻量前情 ${merged.includeRecentContext ? '开' : '关'}` : ''} · 兜底 ${merged.fallbackEnabled === false ? '关' : '开'}`
            : `length setting ${merged.maxChars} · reasoning ${merged.includeReasoning === false ? 'off' : 'on'}${typeof merged.includeRecentContext === 'boolean' ? ` · recent context ${merged.includeRecentContext ? 'on' : 'off'}` : ''} · fallback ${merged.fallbackEnabled === false ? 'off' : 'on'}`)
          : null
        let outputLangLabel = tr('genOutputLanguage')
        let outputLangText = merged.effectiveLanguage || merged.outputLanguage
          ? (merged.outputLanguage === 'auto' && merged.effectiveLanguage
            ? `auto → ${merged.effectiveLanguage}`
            : (merged.effectiveLanguage ?? merged.outputLanguage))
          : null
        if (merged.style === 'custom' && merged.outputLanguage === 'auto') {
          if (merged.source === 'fallback' || merged.source === 'no-provider' && merged.text) {
            outputLangLabel = tr('genFallbackLanguage')
            outputLangText = tr('outputLanguages')[merged.effectiveLanguage] ?? merged.effectiveLanguage
          } else {
            outputLangText = tr('genLanguageFromPrompt')
          }
        }
        // 用量的扩展字段：三个已知键之外全部按「键: 值」进键值网格，host 加字段不丢。
        // 用 merged.usage——扩展字段随单条全文回来，列表响应里没有
        const extraUsage = merged.usage !== null && typeof merged.usage === 'object'
          ? Object.entries(merged.usage).filter(([name]) => !KNOWN_USAGE_KEYS.has(name))
          : []
        // 输出原文与展示文本去掉首尾空白后相同 → 同一句话，不再重复渲染一块。
        // 比较对象用 merged.text（全文记录与列表项的合并结果）：列表瘦身后的 text 与全文
        // 响应里的 text 短暂不一致时，按展示的那份（merged）判断才不会误判重复
        const rawTextDuplicate = typeof merged.rawText === 'string'
          && merged.rawText.trim() === String(merged.text ?? record.text ?? '').trim()
        // 会话短标识：id 取稳定的前 8 位（uuid 前缀本身稳定）；没有会话 id 就不给这一格
        const sessionTag = typeof record.session === 'string' && record.session !== '' ? record.session.slice(0, 8) : null
        return h('div', { className: 'qp-gen-item', key },
          // 整行的路由 Tooltip 与行内文件/模型/meta 各自的 Tooltip 是嵌套的。宿主 Tooltip
          // 用 pointerenter/pointerleave（React 合成事件，enter/leave 语义：进入后代单元格
          // 不会触发整行的 leave，也不 stopPropagation），并通过模块内 context 向 Tooltip
          // 祖先报告自己的打开状态——父层的气泡渲染条件是「自己打开且没有更内层打开」，
          // 所以内层打开时外层气泡自动隐藏，同一时刻最多一个气泡（原生 title 时代浏览器
          // 同样只显示最内层）。嵌套结构因此保留：行空白处悬停看路由，单元格悬停看细节。
          withTip(h('button', {
            type: 'button', className: 'qp-gen-row', 'aria-expanded': isOpen ? 'true' : 'false',
            // 整行悬停显示路由：模型列在窄面板下隐藏时仍能看到
            onClick: () => { setExpanded(isOpen ? '' : key) },
          },
            // 时间列：宽面板带月日（跨天记录只看时分像乱序）；窄面板下日期部分由容器查询单独隐藏
            h('span', { className: 'qp-gen-when' },
              whenText !== ''
                ? [
                    // slice(0, 6) 是「MM-dd 」——尾随空格一起放进日期 span，隐藏后不留双空格
                    h('span', { className: 'qp-gen-when-date', key: 'date' }, whenText.slice(0, 6)),
                    whenText.slice(6),
                  ]
                : whenText),
            Number.isFinite(record.turn) ? h('span', { className: 'qp-gen-turn' }, tr('genTurn', { n: record.turn })) : null,
            sessionTag !== null ? h('span', { className: 'qp-gen-session' }, sessionTag) : null,
            record.file ? withTip(h('span', { className: 'qp-gen-file' }, fileLabel(record.file)), filePath ?? record.file) : null,
            withTip(h('span', { className: 'qp-gen-model' },
              `${record.provider ?? record.request?.provider ?? '?'}/${record.model ?? record.request?.model ?? ''}`.replace(/\/$/, '')),
              `${record.provider ?? ''}/${record.model ?? ''}`),
            h('span', { className: 'qp-gen-badge', 'data-src': record.source ?? '' }, sourceLabel(record.source)),
            outcomeBadge,
            h('span', { className: 'qp-gen-text' }, String(record.text ?? record.error ?? '')),
            metaBits.length > 0
              ? withTip(h('span', { className: 'qp-gen-meta' }, metaBits.join(' · ')), metaTitle.join(' · '))
              : null),
            (String(record.provider ?? '?') + '/' + String(record.model ?? '')).replace(/\/$/, '')),
          isOpen ? h('div', { className: 'qp-gen-detail' },
            // 主内容：用户最终看到的那句（模型原文或兜底句），来源看行内徽章
            h('div', { className: 'qp-gen-block' },
              h('div', { className: 'qp-gen-block-label' }, tr('genText')),
              h('div', { className: 'qp-gen-main' }, String(record.text ?? ''))),
            // 定位坐标：紧凑两列网格
            h('dl', { className: 'qp-gen-kv' },
              genKv(tr('genTurnLabel'), record.turn),
              genKv(tr('genSeq'), record.recordSeq ?? tr(record.writeSessionLog === false ? 'genSessionWriteDisabled' : 'genNotPersisted')),
              genKv(tr('genStep'), record.step),
              genKv(tr('genMsgId'), record.messageId, true),
              genKv(tr('genAfterSeq'), record.afterSeq),
              genKv(tr('genFile'), filePath, true),
              genKv(tr('genUsage'), usage && typeof usage === 'object'
                ? tr('genUsageFull', { in: usage.inputTokens ?? 0, out: usage.outputTokens ?? 0, total: usage.totalTokens ?? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)) })
                : null),
              ...extraUsage.map(([name, value]) => genKv(name, value)),
              genKv(tr('genDurationLabel'), Number.isFinite(record.durationMs) ? tr('genDuration', { ms: record.durationMs }) : null),
              genKv(tr('genRoute'), routeText, true),
              genKv(tr('genEffort'), effortText),
              genKv(tr('genEffortsOffered'), offeredText),
              genKv(tr('genRouteSource'), merged.routeSource),
              genKv(outputLangLabel, outputLangText),
              genKv(tr('genOutcome'), outcomeLabel(merged.outcome)),
              genKv(tr('genFinishKind'), finishText),
              genKv(tr('genChunks'), merged.chunks),
              genKv(tr('genTiming'), timingText),
              genKv(tr('genTimeout'), timeoutText),
              genKv(tr('genTurnReason'), merged.turnReason),
              genKv(tr('genContextWindow'), contextText),
              genKv(tr('genConfig'), configText),
              genKv(tr('genHostVersion'), hostText),
              genKv('session', record.session, true)),
            // 全文块：未到时占位提示（列表已有的字段已在上面照常渲染）；到货后包一层
            // div 是为了给数组 children 一个稳定 key
            bigContent,
            genBlock(tr('genRawText'), rawTextDuplicate ? null : merged.rawText),
            genBlock(tr('genReasoning'), merged.reasoningText),
            genBlock(tr('genError'), record.error),
            genBlock(tr('genFailure'), failureText),
            // 系统提示词默认折叠、排在内容块最后：最长且最少展开看的一块
            h(CollapsibleBlock, { label: tr('genPrompt'), value: merged.systemPrompt }),
            command !== ''
              ? h('div', { className: 'qp-gen-locate' },
                  h('code', { className: 'qp-gen-cmd' }, command),
                  h('button', {
                    type: 'button', className: 'qp-btn', 'data-copy': buttonState,
                    onClick: () => { onCopyLocate(key, command) },
                  }, buttonState === 'ok' ? tr('genCopied') : buttonState === 'fail' ? tr('genCopyFailed') : tr('genLocate')))
              : null)
          : null)
      }

      /** 「刷新记录」：清缓存重新拉列表；加载失败时点它就是重试。 */
      const refreshButton = makeButton({ onClick: onRefreshRecords }, tr('genRefreshRecords'))
      const folderButton = withTip(makeButton({
        disabled: !openable,
        onClick: () => { void onOpenFolder() },
      }, folderState === 'opening' ? '…' : folderState === 'ok' ? tr('genOpened') : folderState === 'fail' ? tr('genOpenFailed') : tr('genOpenFolder')),
        // 悬停时给出将打开的目录（或上次失败的原因）
        dataDir ?? tr('genOpenFailed'))

      const body = open
          ? (failed
              ? h('span', { className: 'qp-gen-hint' }, tr('loadFailed'))
              : records === null
                ? h('span', { className: 'qp-gen-hint' }, tr('loading'))
                : records.length === 0
                  ? h('span', { className: 'qp-gen-hint' }, tr('genEmpty'))
                  : h('div', { className: 'qp-gen-list' },
                      records.map(itemOf),
                      records.length >= limit
                        ? h('div', { className: 'qp-gen-more' },
                            h('button', { type: 'button', className: 'qp-btn', onClick: onMore }, tr('genShowMore')))
                        : null))
          : null
      // 展开后说明保留策略：不会自动清理，想删就去目录里删文件
      const hint = open && records !== null && records.length > 0 ? h('div', { className: 'qp-gen-hint' }, tr('genFolderHint')) : null

      // 标题行：有宿主的 DisclosureRow 就用它（和对话里「思考过程」折叠行同一套交互与样式），
      // 整行可点、折叠时图标 hover 出 chevron、展开时 chevron 朝上；没有则用本包自绘的等价结构
      if (DisclosureRow !== null) {
        return h('div', { className: 'qp-card' },
          h(DisclosureRow, {
            icon: GEN_LIST_ICON, title: tr('genToggle'), open, expandable: true, expandOnRowClick: true,
            onToggle,
            // 包一层 span 并挡冒泡：DisclosureRow 是否接受数组 children 不确定；
            // 点「刷新记录 / 打开记录文件夹」不应顺手把面板收起
            headerAccessory: open
              ? h('span', { className: 'qp-gen-head-actions', role: 'presentation', onClick: (event) => event.stopPropagation() },
                  refreshButton, folderButton)
              : null,
          }, body === null && hint === null ? null : h('div', { className: 'qp-gen-body' }, body, hint)))
      }
      return h('div', { className: 'qp-card' },
        h('div', {
          className: 'qp-gen-head', role: 'button', tabIndex: 0, 'aria-expanded': open ? 'true' : 'false',
          'aria-label': tr('genToggle'),
          onClick: onToggle,
          onKeyDown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onToggle() } },
        },
          h('span', { className: 'qp-gen-head-title' }, GEN_LIST_ICON, tr('genToggle')),
          // 右侧按钮组不冒泡到标题行，否则点「刷新记录 / 打开记录文件夹」会顺手把面板收起
          h('div', { className: 'qp-gen-head-actions', role: 'presentation', onClick: (event) => event.stopPropagation() },
            open ? refreshButton : null,
            open ? folderButton : null,
            h('span', { className: 'qp-gen-chevron', 'data-open': open ? 'true' : undefined, 'aria-hidden': 'true' }, CHEVRON_ICON))),
        body === null && hint === null ? null : h('div', { className: 'qp-gen-body' }, body, hint))
    }
    /**
     * 「风格」行正下方的提示词区：两种风格共用同一款容器——外层 div →
     * 标签 + 说明 → 通栏内容块，只是内容块分别是可编辑 textarea（custom，
     * 即用户在草稿里编辑的自定义提示词）或只读 pre（内置风格，展示完整
     * 系统提示词）。同一款布局避免一个左栏一个通栏两副长相；内置风格拿
     * 不到 stylePrompts 时整块不渲染——少展示一块，不能让设置卡崩掉。
     */
    function promptSectionNodes(draft, status, patch) {
      const explicitLang = (draft.outputLanguage === 'zh' || draft.outputLanguage === 'en') ? draft.outputLanguage : null
      const autoLang = (status?.autoLanguage === 'zh' || status?.autoLanguage === 'en') ? status.autoLanguage : detectLocale()
      const previewLang = explicitLang ?? autoLang
      if (draft.style === 'custom') {
        const rulesByLang = explicitLang !== null ? status?.outputRulesByLang : status?.outputRulesAutoByLang
        const outputRules = (typeof rulesByLang?.[previewLang] === 'string' ? rulesByLang[previewLang] : null)
          ?? (typeof status?.outputRulesByLang?.[previewLang] === 'string' ? status.outputRulesByLang[previewLang] : null)
          ?? (typeof status?.outputRules === 'string' ? status.outputRules : null)
        return [
          h('div', { key: 'qp-prompt-section' },
            h('div', { className: 'qp-row-copy' },
              h('label', { htmlFor: 'qp-custom-prompt' }, tr('customPrompt')),
              h('span', { className: 'qp-hint' }, tr('customPromptHint'))),
            // rows 取 8：初始观感接近只读块的常用高度；.qp-area 已有 resize:vertical 可拖拽调整
            h('textarea', {
              id: 'qp-custom-prompt', className: 'qp-area', rows: 8,
              value: draft.customPrompt,
              onChange: (event) => patch({ customPrompt: event.target.value }),
            }),
            outputRules === null
              ? null
              : h('div', { className: 'qp-row-copy', style: { marginTop: '10px' } },
                h('span', null, tr('customRulesLabel')),
                h('span', { className: 'qp-hint' }, tr('customRulesHint'))),
            outputRules === null
              ? null
              : h('pre', { className: 'qp-prompt-view', tabIndex: 0, 'aria-label': tr('customRulesLabel') }, outputRules)),
        ]
      }
      const stylePrompts = (status?.stylePromptsByLang?.[previewLang] !== null && typeof status?.stylePromptsByLang?.[previewLang] === 'object'
        ? status.stylePromptsByLang[previewLang]
        : null) ?? status?.stylePrompts
      const promptText = stylePrompts !== null && typeof stylePrompts === 'object'
        ? stylePrompts[draft.style]
        : undefined
      if (typeof promptText !== 'string') return []
      return [
        h('div', { key: 'qp-prompt-section' },
          h('div', { className: 'qp-row-copy' },
            h('span', null, tr('stylePromptLabel', { name: tr('styles')[draft.style] ?? draft.style })),
            h('span', { className: 'qp-hint' }, tr('stylePromptViewHint'))),
          // 只读 pre 是文本容器、无内部文本节点语义：可编程关联的名称挂 aria-label
          h('pre', { className: 'qp-prompt-view', tabIndex: 0, 'aria-label': tr('stylePromptLabel', { name: tr('styles')[draft.style] ?? draft.style }) }, promptText)),
      ]
    }

    /** 设置卡组件。 */
    function QuipSettings(props) {
      const [status, setStatus] = React.useState(null)
      const [failed, setFailed] = React.useState(false)
      const [draft, setDraft] = React.useState(null)
      const [saving, setSaving] = React.useState(false)
      const [saveNote, setSaveNote] = React.useState('')
      // 高级选项折叠区默认收起：低频项不与常用项抢位置
      const [advancedOpen, setAdvancedOpen] = React.useState(false)

      const reload = React.useCallback(() => {
        setFailed(false)
        loadStatus().then((data) => {
          setStatus(data)
          setDraft(draftFrom(data?.config))
        }).catch(() => setFailed(true))
      }, [])
      React.useEffect(reload, [reload])

      if (draft === null) {
        return h('div', { className: 'qp-settings' },
          h('div', { className: 'qp-card' }, h('span', { className: 'qp-hint' },
            failed ? tr('loadFailed') : tr('loading'))))
      }

      const patch = (part) => setDraft((current) => ({ ...current, ...part }))
      const modelOptions = []
      /** provider/model → 该模型声明的思考等级（容错旧形态：纯字符串 id）。 */
      const effortsByModel = new Map()
      const providers = Array.isArray(status?.providers) ? status.providers : []
      for (const provider of providers) {
        for (const model of provider.models ?? []) {
          const entry = typeof model === 'object' && model !== null
            ? model
            : { id: String(model), name: String(model), efforts: [] }
          const value = `${provider.id}/${entry.id}`
          modelOptions.push({ value, label: `${provider.name ?? provider.id} · ${entry.name ?? entry.id}` })
          effortsByModel.set(value, Array.isArray(entry.efforts) ? entry.efforts : [])
        }
      }
      /** 选中模型（provider/model）的思考等级；auto 或未知模型时为 null。 */
      const selectedEfforts = effortsByModel.get(draft.model) ?? null

      const onSave = () => {
        if (draft.style === 'custom' && (typeof draft.customPrompt !== 'string' || draft.customPrompt.trim() === '')) {
          setSaveNote(tr('customPromptRequired'))
          return
        }
        const next = {
          enabled: draft.enabled,
          style: draft.style,
          outputLanguage: draft.outputLanguage,
          customPrompt: draft.customPrompt,
          reasoningEffort: draft.reasoningEffort ?? 'auto',
          includeReasoning: draft.includeReasoning !== false,
          includeRecentContext: draft.includeRecentContext === true,
          followSessionModel: draft.followSessionModel !== false,
          redact: draft.redact !== false,
          writeSessionLog: draft.writeSessionLog === true,
          // 数字输入的中间态可能是数字字符串：夹到 5–600 并取整，非法输入落回默认 120
          timeoutSeconds: Math.min(600, Math.max(5, Math.round(Number(draft.timeoutSeconds) || 120))),
          // 高级项同样不把 NaN / 空串发给 host：非法（空、非数字）落回各自默认，越界夹回范围
          maxChars: Math.min(200, Math.max(8, Math.round(draftNumber(draft.maxChars, 64)))),
          temperature: Math.min(2, Math.max(0, Math.round(draftNumber(draft.temperature, 1.2) * 10) / 10)),
          fallback: draft.fallback !== false,
          includeInterrupted: draft.includeInterrupted === true,
          historyPerSession: Math.min(512, Math.max(4, Math.round(draftNumber(draft.historyPerSession, 32)))),
        }
        if (draft.model === 'auto') {
          next.provider = 'auto'
          next.model = 'auto'
        } else if (draft.model.includes('/')) {
          const index = draft.model.indexOf('/')
          next.provider = draft.model.slice(0, index)
          next.model = draft.model.slice(index + 1)
        }
        setSaving(true)
        setSaveNote('')
        fetch(`${API}/config`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ config: next }),
        }).then(async (res) => {
          const body = await res.json().catch(() => null)
          if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`)
          setSaveNote(tr('saved'))
          reload()
        }).catch((error) => {
          setSaveNote(tr('saveFailed', { msg: error instanceof Error ? error.message : String(error) }))
        }).finally(() => setSaving(false))
      }

      /**
       * 「恢复默认」：把整张卡的草稿重置成 /status 的 defaults（来源是
       * host 的 schema 本身），只改草稿、不发保存请求——用户需要再点
       * 「保存」才写入。展开 / 收起等 UI 状态不动，只重置草稿值。
       */
      const onResetDefaults = () => {
        const defaults = status?.defaults
        if (defaults === null || typeof defaults !== 'object') return
        setDraft(draftFrom(defaults))
        setSaveNote(tr('defaultsRestored'))
      }
      // 旧版 host 的 /status 不带 defaults：不渲染按钮、不报错
      const restoreButton = status?.defaults !== null && typeof status?.defaults === 'object'
        ? makeButton({ onClick: onResetDefaults, 'aria-label': tr('restoreDefaults') }, tr('restoreDefaults'))
        : null

      const styleIds = Array.isArray(status?.styles) ? status.styles : ['bigfish', 'playful', 'roast', 'narrator', 'calm', 'custom']
      const styleSelect = h('select', {
        className: 'qp-select', value: draft.style, 'aria-label': tr('style'),
        onChange: (event) => patch({ style: event.target.value }),
      }, styleIds.map((id) => h('option', { key: id, value: id }, tr('styles')[id] ?? id)))
      const outputLanguageIds = Array.isArray(status?.outputLanguages) ? status.outputLanguages : ['auto', 'zh', 'en']
      const outputLanguageSelect = h('select', {
        className: 'qp-select', value: draft.outputLanguage ?? 'auto', 'aria-label': tr('outputLanguage'),
        onChange: (event) => patch({ outputLanguage: event.target.value }),
      }, outputLanguageIds.map((id) => h('option', { key: id, value: id }, tr('outputLanguages')[id] ?? id)))

      const modelSelect = modelOptions.length === 0
        ? h('span', { className: 'qp-hint' }, tr('noProviders'))
        : h('select', {
          className: 'qp-select', value: draft.model, 'aria-label': tr('model'),
          onChange: (event) => {
            const value = event.target.value
            const efforts = effortsByModel.get(value) ?? []
            // 之前为别的模型选的等级在新模型上不存在：回到 auto，避免保存一个无效等级
            const keep = draft.reasoningEffort === 'auto' || efforts.some((effort) => effort.id === draft.reasoningEffort)
            patch(keep ? { model: value } : { model: value, reasoningEffort: 'auto' })
          },
        }, [
          h('option', { key: 'auto', value: 'auto' }, tr('modelAuto')),
          ...modelOptions.map((option) => h('option', { key: option.value, value: option.value }, option.label)),
        ])

      // 思考等级：与模型同一行；只在选中了具体模型且该模型声明了等级时出现，否则不占位
      const reasoningSelect = selectedEfforts !== null && selectedEfforts.length > 0
        ? withTip(h('select', {
            className: 'qp-select qp-select--narrow', value: draft.reasoningEffort ?? 'auto', 'aria-label': tr('reasoning'),
            onChange: (event) => patch({ reasoningEffort: event.target.value }),
          }, [
            h('option', { key: 'auto', value: 'auto' }, tr('reasoningAuto')),
            ...selectedEfforts.map((effort) => h('option', { key: effort.id, value: effort.id }, effort.name ?? effort.id)),
          ]), tr('reasoning'))
        : null
      // 提示词区：固定紧跟「风格」行（同一组，中间不加分隔线）。
      // 两种风格同一款布局：custom 在此编辑自定义提示词（通栏 textarea），
      // 内置风格只读展示完整提示词（通栏 pre）
      const promptSection = promptSectionNodes(draft, status, patch)

      const saveButton = h('button', {
        type: 'button', className: 'qp-btn', disabled: saving, onClick: onSave,
      }, saving ? '…' : tr('save'))

      // ---- 高级选项：低频配置收进默认折叠的分区，控件风格与卡片其它行一致 ----
      const advancedToggle = () => setAdvancedOpen((current) => !current)
      const advancedBody = advancedOpen
        ? h('div', { className: 'qp-gen-body' },
            // 数字输入的中间态允许数字字符串/空串（清空保留空串，Number('') 是 0 会顶框）；
            // 非法值在保存时落回默认，不把 NaN / 空串发给 host
            h('div', { className: 'qp-row', key: 'qp-adv-maxchars' },
              h('div', { className: 'qp-row-copy' },
                h('span', null, tr('advMaxChars')),
                h('span', { className: 'qp-hint' }, tr('advMaxCharsHint'))),
              h('input', {
                type: 'number', min: 8, max: 200, step: 1,
                className: 'qp-text', style: { width: '120px' },
                value: draft.maxChars, 'aria-label': tr('advMaxChars'),
                onChange: (event) => patch({ maxChars: event.target.value === '' ? '' : Number(event.target.value) }),
              })),
            h('div', { className: 'qp-row', key: 'qp-adv-temperature' },
              h('div', { className: 'qp-row-copy' },
                h('span', null, tr('advTemperature')),
                h('span', { className: 'qp-hint' }, tr('advTemperatureHint'))),
              h('input', {
                type: 'number', min: 0, max: 2, step: 0.1,
                className: 'qp-text', style: { width: '120px' },
                value: draft.temperature, 'aria-label': tr('advTemperature'),
                onChange: (event) => patch({ temperature: event.target.value === '' ? '' : Number(event.target.value) }),
              })),
            h('div', { className: 'qp-row', key: 'qp-adv-fallback' },
              h('div', { className: 'qp-row-copy' },
                h('span', null, tr('advFallback')),
                h('span', { className: 'qp-hint' }, tr('advFallbackHint'))),
              h('input', {
                type: 'checkbox', checked: draft.fallback, 'aria-label': tr('advFallback'),
                onChange: (event) => patch({ fallback: event.target.checked }),
              })),
            h('div', { className: 'qp-row', key: 'qp-adv-interrupted' },
              h('div', { className: 'qp-row-copy' },
                h('span', null, tr('advIncludeInterrupted')),
                h('span', { className: 'qp-hint' }, tr('advIncludeInterruptedHint'))),
              h('input', {
                type: 'checkbox', checked: draft.includeInterrupted, 'aria-label': tr('advIncludeInterrupted'),
                onChange: (event) => patch({ includeInterrupted: event.target.checked }),
              })),
            h('div', { className: 'qp-row', key: 'qp-adv-history' },
              h('div', { className: 'qp-row-copy' },
                h('span', null, tr('advHistoryPerSession')),
                h('span', { className: 'qp-hint' }, tr('advHistoryPerSessionHint'))),
              h('input', {
                type: 'number', min: 4, max: 512, step: 1,
                className: 'qp-text', style: { width: '120px' },
                value: draft.historyPerSession, 'aria-label': tr('advHistoryPerSession'),
                onChange: (event) => patch({ historyPerSession: event.target.value === '' ? '' : Number(event.target.value) }),
              })))
        : null
      // 折叠行：宿主 DisclosureRow 与生成记录面板同一套；没有时用自绘标题行
      const advancedNodes = DisclosureRow !== null
        ? [h(DisclosureRow, {
            title: tr('advanced'), open: advancedOpen, expandable: true, expandOnRowClick: true,
            onToggle: advancedToggle,
          }, advancedBody)]
        : [
            h('div', {
              className: 'qp-adv-head', role: 'button', tabIndex: 0, key: 'qp-adv-head',
              'aria-expanded': advancedOpen ? 'true' : 'false', 'aria-label': tr('advanced'),
              onClick: advancedToggle,
              onKeyDown: (event) => {
                if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); advancedToggle() }
              },
            },
              h('span', { className: 'qp-gen-head-title' }, tr('advanced')),
              h('span', { className: 'qp-gen-chevron', 'data-open': advancedOpen ? 'true' : undefined, 'aria-hidden': 'true' }, CHEVRON_ICON)),
            advancedBody,
          ]

      return h('div', { className: 'qp-settings' },
        h('style', null, SECTION_CSS),
        h('div', { className: 'qp-card' },
          h('div', { className: 'qp-row' },
            h('div', { className: 'qp-row-copy' },
              h('span', null, tr('settingsNav')),
              h('span', { className: 'qp-hint' }, tr('settingsHint'))),
            h('input', {
              type: 'checkbox', checked: draft.enabled,
              'aria-label': tr('enabled'),
              onChange: (event) => patch({ enabled: event.target.checked }),
            })),
          h('div', { className: 'qp-divider' }),
          h('div', { className: 'qp-row' }, h('span', null, tr('style')), styleSelect),
          h('div', { className: 'qp-row' },
            h('div', { className: 'qp-row-copy' },
              h('span', null, tr('outputLanguage')),
              h('span', { className: 'qp-hint' }, tr('outputLanguageHint'))),
            outputLanguageSelect),
          // 提示词区固定在风格/语言下方：custom 在此编辑，内置风格只读展示完整提示词
          ...promptSection,
          // 跟随会话模型（默认）：用会话当前选中的模型生成，口径与用户看到的一致
          h('div', { className: 'qp-row' },
            h('div', { className: 'qp-row-copy' },
              h('span', null, tr('followSession')),
              h('span', { className: 'qp-hint' }, tr('followSessionHint'))),
            h('input', {
              type: 'checkbox', checked: draft.followSessionModel !== false,
              'aria-label': tr('followSession'),
              onChange: (event) => patch({ followSessionModel: event.target.checked }),
            })),
          // 固定模型行只在关闭跟随时出现（跟随时由会话决定，配置值不参与）
          draft.followSessionModel === false
            ? h('div', { className: 'qp-row qp-row--top' },
                h('div', { className: 'qp-row-copy' },
                  h('span', null, tr('model')),
                  h('span', { className: 'qp-hint' }, tr('modelFixedHint'))),
                h('div', { className: 'qp-actions' },
                  modelSelect,
                  reasoningSelect,
                  withTip(makeButton({ onClick: reload, 'aria-label': tr('reload') }, tr('genRefresh')), tr('reload'))))
            : null,
          h('div', { className: 'qp-divider' }),
          h('div', { className: 'qp-row' },
            h('div', { className: 'qp-row-copy' },
              h('span', null, tr('includeReasoning')),
              h('span', { className: 'qp-hint' }, tr('includeReasoningHint'))),
            h('input', {
              type: 'checkbox', checked: draft.includeReasoning !== false,
              'aria-label': tr('includeReasoning'),
              onChange: (event) => patch({ includeReasoning: event.target.checked }),
            })),
          h('div', { className: 'qp-row' },
            h('div', { className: 'qp-row-copy' },
              h('span', null, tr('includeRecentContext')),
              h('span', { className: 'qp-hint' }, tr('includeRecentContextHint'))),
            h('input', {
              type: 'checkbox', checked: draft.includeRecentContext === true,
              'aria-label': tr('includeRecentContext'),
              onChange: (event) => patch({ includeRecentContext: event.target.checked }),
            })),
          // 脱敏开关：疑似密钥替换成 [redacted] 再发模型；关了会明文进模型与生成记录
          h('div', { className: 'qp-row' },
            h('div', { className: 'qp-row-copy' },
              h('span', null, tr('redact')),
              h('span', { className: 'qp-hint' }, tr('redactHint'))),
            h('input', {
              type: 'checkbox', checked: draft.redact !== false,
              'aria-label': tr('redact'),
              onChange: (event) => patch({ redact: event.target.checked }),
            })),
          h('div', { className: 'qp-row' },
            h('div', { className: 'qp-row-copy' },
              h('span', null, tr('writeSessionLog')),
              h('span', { className: 'qp-hint' }, tr('writeSessionLogHint'))),
            h('input', {
              type: 'checkbox', checked: draft.writeSessionLog,
              'aria-label': tr('writeSessionLog'),
              onChange: (event) => patch({ writeSessionLog: event.target.checked }),
            })),
          // 生成超时（秒）：超时就按超时处理走兜底；输入中间态允许数字或数字字符串
          h('div', { className: 'qp-row' },
            h('div', { className: 'qp-row-copy' },
              h('span', null, tr('timeoutSeconds')),
              h('span', { className: 'qp-hint' }, tr('timeoutSecondsHint'))),
            h('input', {
              type: 'number', min: 5, max: 600, step: 5,
              className: 'qp-text', style: { width: '120px' },
              value: draft.timeoutSeconds,
              'aria-label': tr('timeoutSeconds'),
              // 清空输入时保留空串（Number('') 是 0，会把框顶成 0、出现「05」这类中间态）
              onChange: (event) => patch({ timeoutSeconds: event.target.value === '' ? '' : Number(event.target.value) }),
            })),
          h('div', { className: 'qp-divider' }),
          ...advancedNodes,
          h('div', { className: 'qp-divider' }),
          h('div', { className: 'qp-actions' },
            saveNote !== '' ? h('span', { className: 'qp-status', role: 'status' }, saveNote) : null,
            restoreButton,
            saveButton)),
        // 必须作为元素渲染而不是直接调用：GenLogPanel 自带 hooks，直接调用
        // 会让它的 hooks 挂进 QuipSettings 的渲染，loading 态提前 return 时
        // hooks 缺失 → 顺序违规 → 设置卡崩溃空白（0.2.2 修复）
        h(GenLogPanel, { status, remote: props.remote ?? null }))
    }

    return {
      // remote / remote.session：面板「打开记录文件夹」经宿主的 session Remote 打开本地目录
      inject: ['slots', 'remote', 'remote.session'],
      apply(ctx) {
        // 样式常驻（挂 document.head，随插件卸载移除），不随组件挂载/卸载
        ctx.effect(() => {
          const tag = document.createElement('style')
          tag.dataset.plugin = 'dsh-quip'
          tag.dataset.pluginCss = 'dsh-quip/tail'
          tag.textContent = TAIL_CSS
          document.head.appendChild(tag)
          return () => { tag.remove() }
        }, 'dsh-quip: tail stylesheet')

        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register(
          { name: 'conversation.input.dock', id: 'dsh-quip-session' },
          SessionQuipSubscription,
        ))
        ctx.on?.('locale/change', (snapshot) => {
          const language = detectLocale(snapshot?.active)
          for (const [sessionId, store] of stores) {
            if (store.refCount > 0) void refresh(sessionId, store, language)
          }
        })

        // 回复末尾的一句小字
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register(
          { name: 'conversation.chat.turnTail', id: TAIL_ID, order: 20, label: 'Quip' },
          QuipTail,
        ))

        // 设置页卡片（label 用 thunk，跟随活跃语言重读）
        ctx.slots.inject('settings.section', () => ctx.slots.register(
          { name: 'settings.section', id: SECTION_ID, order: SECTION_ORDER, label: () => tr('settingsNav') },
          (slotProps) => h(QuipSettings, { ...slotProps, remote: ctx.remote }),
        ))

        // 设置页侧栏图标（DSH 0.2.2+ 的 settings.section.icon 槽位；与 SECTION_ID 同 id）
        // 极简线性「气泡引号」（MessageSquareQuote 风格，匹配宿主 Lucide 侧栏图标）
        const SettingsNavQuipIcon = (iconProps) => {
          const edge = typeof iconProps?.size === 'number' ? iconProps.size : 16
          return h('svg', {
            width: edge,
            height: edge,
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            strokeWidth: '1.8',
            strokeLinecap: 'round',
            strokeLinejoin: 'round',
            'aria-hidden': 'true',
            style: { display: 'block', flexShrink: 0 },
          },
          h('path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }),
          h('path', { d: 'M9 12V9.5c0-.8.6-1.5 1.5-1.5' }),
          h('path', { d: 'M14 12V9.5c0-.8.6-1.5 1.5-1.5' }))
        }
        try {
          ctx.slots.inject('settings.section.icon', () => ctx.slots.register(
            { name: 'settings.section.icon', id: SECTION_ID },
            SettingsNavQuipIcon,
          ))
        } catch {
          /* 旧版宿主无 settings.section.icon 槽位：静默回退默认齿轮图标 */
        }
      },
    }
  },
})
