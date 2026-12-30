/**
 * dsh-quip（大肥鱼碎碎念）Client 半边。
 *
 * 注册点：
 * 1. conversation.chat.turnTail 在已完成的轮次末尾渲染碎碎念。
 * 2. plugins.bundle.config 在插件详情页「设置」Tab 提供生成配置、提示词、兜底池与生成记录。
 * 3. conversation.input.dock 提前订阅，在第一轮完成前上报界面语言。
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
    try { primitives = require('@deepseek-ai/dsh-client-ui-primitives/client') } catch {
      try { primitives = require('@deepseek-ai/dsh-client-ui-primitives') } catch { primitives = null }
    }
    const DisclosureRow = primitives?.DisclosureRow ?? null
    const HostButton = primitives?.Button ?? null
    const HostMenu = primitives?.Menu ?? null
    const HostChevronDown = primitives?.IconChevronDownOutlineRegular ?? null
    const HostTag = primitives?.Tag ?? null
    /** 宿主悬停提示（label prop + 单个可接 ref 的 children）；聚焦时也显示，键盘可达。 */
    const HostTooltip = primitives?.Tooltip ?? null
    function makeButton({ variant = 'outline', ...props }, label) {
      return HostButton !== null
        ? h(HostButton, { variant, size: 'sm', ...props }, label)
        : h('button', { type: 'button', className: 'qp-btn', 'data-variant': variant, ...props }, label)
    }

    /** 降级分段控件保留方向键、Home/End 和单一 Tab 停靠点。 */
    function segmentKeys(event, items, index, onChange) {
      let next
      switch (event.key) {
        case 'ArrowRight':
        case 'ArrowDown': next = (index + 1) % items.length; break
        case 'ArrowLeft':
        case 'ArrowUp': next = (index + items.length - 1) % items.length; break
        case 'Home': next = 0; break
        case 'End': next = items.length - 1; break
        default: return
      }
      event.preventDefault()
      event.currentTarget.parentElement.children[next].focus()
      onChange(items[next].value)
    }

    const Switch = primitives?.Switch ?? function SwitchFallback({ checked, onChange, label, disabled }) {
      return h('button', {
        className: 'qp-switch', type: 'button', role: 'switch', disabled,
        'aria-checked': checked, 'aria-label': label, onClick: () => onChange(!checked),
      }, h('span', { 'aria-hidden': true }))
    }

    /** 零构建降级实现：无滑动指示器；value 不在选项中时以首项作为键盘停靠点（宿主版此时 selected=-1 会左溢且全部失焦）。 */
    const SegmentedControlFallback = function SegmentedControlFallback({ id, value, options, onChange, label, disabled }) {
      // value 不在选项中时（如已保存的来源在当前宿主不可用）以第一项作为键盘停靠点，不让整个控件失去 Tab 停靠
      const hasActive = options.some((option) => option.value === value)
      return h('div', { id, className: 'qp-segments', role: 'radiogroup', 'aria-label': label, 'aria-disabled': disabled },
        options.map((option, index) => h('button', {
          key: option.value, type: 'button', role: 'radio', disabled,
          'aria-checked': option.value === value, tabIndex: option.value === value || (index === 0 && !hasActive) ? 0 : -1,
          onClick: () => onChange(option.value),
          onKeyDown: (event) => segmentKeys(event, options, index, onChange),
        }, option.label)))
    }
    const SegmentedControl = primitives?.SegmentedControl ?? SegmentedControlFallback

    const SegmentedTabs = primitives?.SegmentedTabs ?? function SegmentedTabsFallback({ items, value, onChange, label }) {
      return h('div', { className: 'qp-segments', role: 'tablist', 'aria-label': label },
        items.map((item, index) => h('button', {
          key: item.value, id: item.id, type: 'button', role: 'tab', 'aria-controls': item.panelId,
          'aria-selected': item.value === value, tabIndex: item.value === value ? 0 : -1,
          onClick: () => onChange(item.value),
          onKeyDown: (event) => segmentKeys(event, items, index, onChange),
        }, item.label)))
    }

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
    /** plugins.bundle.config 槽位 key，必须与 package.json 包名严格一致。 */
    const PACKAGE_NAME = '@yulaiz/dsh-quip'
    /** 未传入 localeWatch 时的稳定空订阅源。 */
    const NOOP_LOCALE_WATCH = { subscribe: () => () => {}, getSnapshot: () => 0, getLanguage: () => null }

    // ---- 文案（zh 为主，en 兜底；meta 部分由 locale/*.json 提供） ----
    const DICTS = {
      zh: {
        personaGroup: '人设与表达',
        modelGroup: '模型与生成',
        materialGroup: '素材与隐私',
        styleDetails: '风格内容',
        promptTab: '提示词',
        fallbackTab: '兜底池',
        styleFallbackLabel: '{name}的兜底池',
        styleFallbackHint: '模型调用失败或无输出时，从以下兜底句中随机抽取一句。',
        unitChars: '字',
        unitSeconds: '秒',
        unitItems: '条',
        fallbackTabCount: '兜底池 ({count})',
        customFallbacks: '自定义兜底池',
        customFallbacksHint: '每行一句，空行会自动略过。',
        fallbackDisabled: '已关闭兜底，模型失败时不会使用兜底池。',
        neutralFallbackHint: '留空时，使用当前预览语言的默认中性兜底句。',
        neutralFallbacks: '默认中性兜底池',
        unsaved: '有未保存的更改',
        waiting: '大肥鱼正在碎碎念…',
        enabled: '启用大肥鱼碎碎念',
        disabledStatus: '已停用',
        style: '风格',
        styles: { bigfish: '大肥鱼', playful: '俏皮弹幕', roast: '毒舌自嘲', narrator: '旁白解说', calm: '冷静复盘', custom: '自定义' },
        outputLanguage: '输出语言',
        outputLanguageAuto: '自动',
        outputLanguageHint: '控制碎碎念与兜底句使用的语言；自定义风格选「自动」时尊重提示词自身语言。插件界面文字仍跟随宿主语言。',
        outputLanguages: { auto: '自动（跟随 DSH 界面语言）', zh: '中文', en: 'English' },
        customPrompt: '自定义提示词',
        customPromptHint: '描述人设、视角与语气（无需写字数上限、禁换行等格式规则，系统会自动附加在末尾）。',
        customRulesLabel: '自动附加的输出规则',
        customRulesHint: '系统会把这些规则拼接在自定义提示词末尾，随输出语言与长度设置实时预览。',
        customPromptRequired: '自定义风格的提示词不能为空',
        stylePromptLabel: '{name}的提示词',
        stylePromptViewHint: '内置风格的完整提示词，随长度设置实时预览。',
        includeReasoning: '素材带上思考过程',
        includeReasoningHint: '带上本轮第一个和最近一个思考（全文）；关闭可省输入 token。',
        includeRecentContext: '素材带上轻量前情',
        includeRecentContextHint: '带上本会话最近 3 轮的简短摘要（不含全文与思考，始终脱敏），增强跨轮连贯感；默认关闭。',
        redact: '素材脱敏',
        redactHint: '把素材里疑似密钥、token、密码替换为 [redacted] 后再发给模型。关闭后密钥会原样进模型，也会明文写进生成记录。',
        writeSessionLog: '写入会话日志',
        writeSessionLogHint: '开启后，将新生成的碎碎念和 token 用量写入会话日志，随 fork / 导出携带并供支持 plugin:* 的统计插件读取。',
        timeoutSeconds: '生成超时',
        timeoutSecondsHint: '超过这个时间没生成完就按超时处理并走兜底。范围 5–600。',
        modelSource: '生成模型来源',
        modelSources: { session: '跟随会话', auxiliary: '跟随辅助', fixed: '固定模型' },
        followSessionHint: '用本会话当前选中的模型生成（含思考等级），与你在输入框上方选的保持一致。',
        auxiliaryHint: '跟随 DSH「设置 → 模型 → 辅助模型」里的默认辅助模型与推理等级，每次生成实时读取。',
        auxiliaryUnavailable: '当前宿主不支持 DSH 辅助模型（需 DSH 0.4+），生成时已回退为跟随会话模型；可改选「跟随会话」或「固定模型」后保存。',
        model: '生成模型',
        modelAuto: '自动（第一个已注册）',
        modelFixedHint: '固定模型：使用下方选择的 provider / 模型与思考等级。',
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
        genDiagnostics: '诊断与日志定位',
        genFolderHint: '记录按 500 条一个文件永久保存在记录目录，不再自动清理；要删历史直接删文件。',
        genOpenFolder: '打开记录文件夹',
        genOpened: '已打开',
        genRefresh: '刷新',
        genOpenFailed: '无法打开文件夹',
        genEmpty: '还没有生成记录（每轮回复后出现）',
        genTurn: '第 {n} 轮',
        genSource: { model: '模型', fallback: '兜底池', skip: '素材不足跳过', error: '失败', empty: '模型无输出', timeout: '超时', aborted: '中止', 'no-provider': '无 provider' },
        genTokens: '{in} 进 / {out} 出',
        genEffortSeparator: '、',
        genDefaultEffortSuffix: '，默认 {effort}',
        genDefaultOutput: '默认输出上限 {tokens}',
        genConfigSummary: '长度设置 {maxChars} · 带思考 {reasoning}{context} · 兜底 {fallback}',
        genRecentContextSuffix: ' · 轻量前情 {state}',
        genReasoningYes: '是',
        genReasoningNo: '否',
        genConfigOn: '开',
        genConfigOff: '关',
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
        advMaxCharsHint: '范围 8–200，修改后会实时更新上方提示词预览。中文按字数，英文按 0.4 倍四舍五入为词数，上限最少 6 词。',
        advTemperature: '生成温度',
        advTemperatureHint: '控制说话的随机和脑洞程度：越低越稳重克制，越高越跳脱爱整活（过高可能跑偏）。范围 0–2，步长 0.1。',
        advFallback: '失败时用兜底句',
        advFallbackHint: '模型调用失败或无输出时，改用所选风格的兜底池。',
        advIncludeInterrupted: '中断的轮次也生成',
        advIncludeInterruptedHint: '被中断的轮次也尝试生成（素材为已输出的部分）。',
        advHistoryPerSession: '每会话保留条数',
        advHistoryPerSessionHint: '单个会话最多显示最近多少条碎碎念，更早的会自动隐藏（不影响已保存的记录）；调大后重新打开会话即可显示更多。范围 4–512。',
      },
      en: {
        personaGroup: 'Persona and expression',
        modelGroup: 'Model and generation',
        materialGroup: 'Material and privacy',
        styleDetails: 'Style details',
        promptTab: 'Prompt',
        fallbackTab: 'Fallback pool',
        styleFallbackLabel: '{name} fallback pool',
        styleFallbackHint: 'If the model call fails or returns no output, a line is picked at random from this pool.',
        unitChars: 'chars',
        unitSeconds: 's',
        unitItems: 'items',
        fallbackTabCount: 'Fallback pool ({count})',
        customFallbacks: 'Custom fallback pool',
        customFallbacksHint: 'Enter one line per fallback. Blank lines are ignored.',
        fallbackDisabled: 'Fallbacks are off. The pool is unused when the model fails.',
        neutralFallbackHint: 'Leave this blank to use the neutral pool in the current preview language.',
        neutralFallbacks: 'Default neutral fallback pool',
        unsaved: 'Unsaved changes',
        waiting: 'Whale-chan is mumbling…',
        enabled: 'Enable Whale-chan Quips',
        disabledStatus: 'Off',
        style: 'Style',
        styles: { bigfish: 'Whale-chan', playful: 'Playful', roast: 'Self-roasting', narrator: 'Narrator', calm: 'Calm review', custom: 'Custom' },
        outputLanguage: 'Output language',
        outputLanguageAuto: 'Auto',
        outputLanguageHint: 'Language for generated quips and fallbacks; under Custom + Auto, the persona prompt controls its own language. Plugin UI still follows the host.',
        outputLanguages: { auto: 'Auto (follow DSH interface language)', zh: '中文', en: 'English' },
        customPrompt: 'Custom prompt',
        customPromptHint: 'Describe the persona, perspective, and tone (no need to repeat length or formatting rules; they are appended automatically).',
        customRulesLabel: 'Appended output rules',
        customRulesHint: 'Appended to your custom prompt, updated live with output language and line length.',
        customPromptRequired: 'Custom prompt cannot be empty when style is Custom.',
        stylePromptLabel: '{name} prompt',
        stylePromptViewHint: 'The full prompt built into this style, updated live with the line length setting.',
        includeReasoning: 'Include reasoning in material',
        includeReasoningHint: 'Include the first and the latest reasoning of the turn (full text); off saves input tokens.',
        includeRecentContext: 'Include recent turn context',
        includeRecentContextHint: 'Include brief redacted summaries of up to the 3 previous turns in this session (no full text or reasoning) for cross-turn continuity; off by default.',
        redact: 'Redact secrets in material',
        redactHint: 'Replace suspected keys, tokens and passwords in the material with [redacted] before sending. Off sends them as-is and stores them in plain text in the generation log.',
        writeSessionLog: 'Write to session log',
        writeSessionLogHint: 'Write new quips and their token usage to the session log for usage trackers that support plugin:* records.',
        timeoutSeconds: 'Generation timeout',
        timeoutSecondsHint: 'Give up and fall back after this many seconds. Range 5–600.',
        modelSource: 'Model source',
        modelSources: { session: 'Follow session', auxiliary: 'Follow auxiliary', fixed: 'Fixed model' },
        followSessionHint: 'Generate with the model the session currently uses (including its reasoning effort), matching what you picked above the composer.',
        auxiliaryHint: 'Follow the default auxiliary model and reasoning effort configured in DSH "Settings → Models → Auxiliary model", read live for every generation.',
        auxiliaryUnavailable: 'This host has no DSH auxiliary model service (DSH 0.4+ required); generation falls back to the session model. Pick "Follow session" or "Fixed model" and save.',
        model: 'Generation model',
        modelAuto: 'Auto (first registered)',
        modelFixedHint: 'Fixed model: uses the provider / model and reasoning effort chosen below.',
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
        genDiagnostics: 'Diagnostics & log lookup',
        genFolderHint: 'Records are kept forever, 500 per file, in the records folder; nothing is pruned automatically—delete files to clear history.',
        genOpenFolder: 'Open records folder',
        genOpened: 'Opened',
        genRefresh: 'Refresh',
        genOpenFailed: 'Could not open the folder',
        genEmpty: 'No generations yet (they appear after each reply)',
        genTurn: 'Turn {n}',
        genSource: { model: 'model', fallback: 'fallback pool', skip: 'skipped (thin material)', error: 'failed', empty: 'model returned nothing', timeout: 'timed out', aborted: 'aborted', 'no-provider': 'no provider' },
        genTokens: '{in} in / {out} out',
        genEffortSeparator: ', ',
        genDefaultEffortSuffix: ', default {effort}',
        genDefaultOutput: 'default output {tokens}',
        genConfigSummary: 'length setting {maxChars} · reasoning {reasoning}{context} · fallback {fallback}',
        genRecentContextSuffix: ' · recent context {state}',
        genReasoningYes: 'on',
        genReasoningNo: 'off',
        genConfigOn: 'on',
        genConfigOff: 'off',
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
        advMaxCharsHint: 'Range 8–200; updates the prompt preview above live. Chinese uses characters. English uses 0.4× this value, rounded to the nearest word, with a minimum budget of 6 words.',
        advTemperature: 'Generation temperature',
        advTemperatureHint: 'Controls how predictable or spontaneous the wording is: lower is steadier and safer, higher is more playful (too high may drift). Range 0–2, step 0.1.',
        advFallback: 'Fallback line on failure',
        advFallbackHint: 'When the model call fails or returns nothing, use the selected style’s fallback pool.',
        advIncludeInterrupted: 'Generate for interrupted turns',
        advIncludeInterruptedHint: 'Also try interrupted turns (the material is what was already output).',
        advHistoryPerSession: 'Kept per session',
        advHistoryPerSessionHint: 'Maximum recent quips shown per session; older ones are hidden without deleting saved logs. Raise this and reopen the session to show more. Range 4–512.',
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
      '.qp-wait i{display:block;width:4px;height:4px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-label-tertiary);',
      'animation:qp-wait-bounce 1.2s ease-in-out infinite}',
      '.qp-wait i:nth-child(2){animation-delay:.15s}',
      '.qp-wait i:nth-child(3){animation-delay:.3s}',
      '@keyframes qp-wait-bounce{0%,80%,100%{opacity:.25;transform:none}40%{opacity:1;transform:translateY(-2px)}}',
      '@media (prefers-reduced-motion: reduce){.qp-wait i{animation:none;opacity:.5}}',
    ].join('')

    /** 「查看生成记录」标题行前的列表图标（宿主没有 DisclosureRow 时用）。 */
    const GEN_LIST_ICON = h('svg', { viewBox: '0 0 16 16', width: 14, height: 14, 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' },
      h('path', { d: 'M5.5 4h8M5.5 8h8M5.5 12h8' }), h('circle', { cx: 2.8, cy: 4, r: 0.6, fill: 'currentColor', stroke: 'none' }), h('circle', { cx: 2.8, cy: 8, r: 0.6, fill: 'currentColor', stroke: 'none' }), h('circle', { cx: 2.8, cy: 12, r: 0.6, fill: 'currentColor', stroke: 'none' }))
    const ADV_SLIDERS_ICON = h('svg', { viewBox: '0 0 14 14', width: 14, height: 14, 'aria-hidden': 'true', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round' },
      h('path', { d: 'M2 3h3m2 0h5M5 1.5v3M2 7h6m2 0h2M10 5.5v3M2 11h2m2 0h6M4 9.5v3' }))
    /** 折叠行右侧的 chevron（展开时旋转 180°）。 */
    const CHEVRON_ICON = h('svg', { viewBox: '0 0 12 12', width: 12, height: 12, fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' },
      h('path', { d: 'M2.5 4.5 6 8l3.5-3.5' }))

    function SelectMenu({ label, options, value, onChange, narrow = false, tip }) {
      const [open, setOpen] = React.useState(false)
      if (HostMenu === null) {
        return withTip(h('select', {
          className: narrow ? 'qp-select qp-select--narrow' : 'qp-select',
          value, 'aria-label': label,
          onChange: (event) => onChange(event.target.value),
        }, options.map((option) => h('option', { key: option.value, value: option.value }, option.label))), tip)
      }

      const activeLabel = options.find((option) => option.value === value)?.label ?? value
      const anchor = h('button', {
        type: 'button',
        className: narrow ? 'qp-menu-trigger qp-menu-trigger--narrow' : 'qp-menu-trigger',
        'aria-label': `${label}: ${activeLabel}`, 'aria-haspopup': 'menu', 'aria-expanded': open,
        onClick: () => setOpen((current) => !current),
      },
        h('span', { className: 'qp-menu-label' }, activeLabel),
        h('span', { className: 'qp-menu-chevron', 'aria-hidden': true },
          HostChevronDown === null ? CHEVRON_ICON : h(HostChevronDown)))
      return h(HostMenu, {
        open,
        onClose: () => setOpen(false),
        items: options.map((option) => ({ id: option.value, label: option.label })),
        selectedId: value,
        onSelect: (id) => {
          onChange(id)
          setOpen(false)
        },
        align: 'end',
        portal: true,
        anchor: withTip(anchor, tip),
      })
    }

    const SECTION_CSS = [
      '.qp-settings{display:flex;flex-direction:column;gap:16px;padding:0;',
      'font-size:13px;line-height:22px;color:var(--dsw-alias-label-primary)}',
      '.qp-banner{display:block;width:100%;height:auto;aspect-ratio:3/1;box-sizing:border-box;',
      'border-radius:var(--dsw-radius-xl,14px);border:1px solid var(--dsw-alias-settings-card-stroke,#8884)}',
      // 面板自身做容器查询的锚：列表按面板宽度（不是视口）决定列的取舍
      '.qp-card{container-type:inline-size;display:flex;flex-direction:column;gap:4px;padding:12px 16px;',
      'border:0.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);',
      'background:var(--dsw-alias-settings-card-fill)}',
      '.qp-row{display:flex;align-items:center;justify-content:space-between;gap:16px;',
      'min-height:40px;padding:6px 0;box-sizing:border-box}',
      // 标签区弹性吸收宽度，控件区不收缩：否则控件区被挤到内部换行（刷新按钮掉到下一行）
      '.qp-row-copy{display:flex;flex-direction:column;min-width:0;flex:1 1 auto}',
      '.qp-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.qp-settings-groups,.qp-group{display:flex;flex-direction:column}',
      '.qp-settings-groups{gap:20px}',
      '.qp-group{gap:8px}',
      '.qp-group-title{margin:0 0 0 2px;font-size:13px;line-height:20px;font-weight:600;',
      'color:var(--dsw-alias-label-secondary)}',
      '.qp-settings-groups[data-disabled] .qp-group-title,.qp-settings-groups[data-disabled] .qp-group-card{opacity:.85}',
      '.qp-group-card{gap:0;padding-block:4px}',
      '.qp-group-card .qp-row,.qp-advanced-body .qp-row{min-height:46px;padding-block:10px}',
      '.qp-group-card .qp-row + .qp-row,.qp-group-card .qp-style-details + .qp-row,.qp-advanced-body > .qp-row,.qp-style-details{',
      'border-top:0.5px solid var(--dsw-alias-border-l2)}',
      '.qp-adv-head{background:transparent;border:0;color:inherit;font:inherit;text-align:start}',
      '.qp-model-row{flex-direction:column;align-items:stretch;gap:8px}',
      '.qp-actions.qp-model-actions{flex-wrap:nowrap;justify-content:flex-start}',
      '.qp-actions.qp-model-actions > :not(.qp-model-refresh){min-width:0;flex:0 1 auto}',
      '.qp-model-refresh{flex:none;margin-inline-start:auto}',
      '.qp-aux-warning{margin:0;padding:6px 0 2px;color:var(--dsw-alias-state-warn-primary, var(--dsw-alias-label-secondary))}',
      '.qp-switch{display:inline-flex;align-items:center;flex:none;width:34px;height:20px;padding:2px;',
      'border:1px solid var(--dsw-alias-border-l3);border-radius:999px;corner-shape:round;',
      'background:var(--dsw-alias-interactive-bg-hover);cursor:pointer}',
      '.qp-switch span{width:14px;height:14px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-label-tertiary);',
      'transition:transform .16s ease}',
      '.qp-switch[aria-checked="true"]{background:var(--dsw-alias-button-primary-fill);border-color:transparent}',
      '.qp-switch[aria-checked="true"] span{transform:translateX(14px);background:var(--dsw-alias-switch-thumb)}',
      '.qp-switch:disabled,.qp-segments button:disabled{opacity:.55;cursor:default}',
      '.qp-segments{display:inline-flex;align-self:flex-start;flex:none;gap:2px;padding:2px;',
      'border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm);',
      'background:var(--dsw-alias-interactive-bg-hover)}',
      '.qp-segments button{min-height:26px;padding:2px 10px;border:1px solid transparent;',
      'border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);',
      'font:inherit;line-height:18px;white-space:nowrap;cursor:pointer}',
      '.qp-segments button[aria-checked="true"],.qp-segments button[aria-selected="true"]{',
      'background:var(--dsw-alias-settings-card-fill);border-color:var(--dsw-alias-border-l2);',
      'color:var(--dsw-alias-label-primary);font-weight:600}',
      '.qp-style-details{display:flex;flex-direction:column;align-items:stretch;gap:10px;padding-block:12px}',
      '.qp-style-details .qp-prompt-view,.qp-style-details .qp-area{margin-top:6px}',
      '.qp-pool p{margin:0 0 6px}.qp-pool p:not(:first-child){margin-top:8px}',
      '.qp-fallback-list{margin:0;padding:4px 12px 4px 32px;border:1px solid var(--dsw-alias-border-l2);',
      'border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-hover)}',
      '.qp-pool .qp-row-copy + .qp-fallback-list{margin-top:6px}',
      '.qp-fallback-list li{padding:4px 0;overflow-wrap:anywhere}',
      '.qp-fallback-list li + li{border-top:0.5px solid var(--dsw-alias-border-l2)}',
      '.qp-pool[data-fallback-disabled] .qp-fallback-list{color:var(--dsw-alias-label-secondary)}',
      '.qp-disabled-tag{padding:0 6px;border-radius:var(--dsw-radius-sm);font-size:12px;',
      'color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-interactive-bg-hover)}',
      '.qp-save-bar{flex-wrap:wrap}.qp-save-bar .qp-status{margin-inline-end:auto}',
      // 窄面板：三选一分段控件放不下时整行下沉并允许自身换行，不挤压标签
      '@container (max-width: 520px){.qp-source-row{flex-direction:column;align-items:stretch;gap:8px}',
      '.qp-source-row .qp-segments{align-self:stretch;flex-wrap:wrap}}',
      '@container (max-width: 420px){.qp-language-row{flex-direction:column;align-items:stretch;gap:8px}}',
      '@media (prefers-reduced-motion: reduce){.qp-switch span{transition:none}}',
      '.qp-select,.qp-number-field{box-sizing:border-box;height:30px;',
      'border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-md, var(--dsw-radius-sm));',
      'color:var(--dsw-alias-label-primary);font:inherit}',
      '.qp-select,.qp-menu-trigger{width:200px;max-width:100%;min-width:0}',
      '.qp-select{padding:0 8px;background-color:var(--dsw-alias-bg-layer-1, transparent)}',
      '.qp-select:disabled{opacity:.55;cursor:default}',
      '.qp-select--narrow,.qp-menu-trigger--narrow{width:130px}',
      '.qp-model-actions .qp-select,.qp-model-actions .qp-menu-trigger{width:auto;max-width:100%;min-width:0}',
      '.qp-menu-trigger{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:space-between;',
      'gap:8px;height:30px;padding:0 10px;border:0;border-radius:var(--dsw-radius-md, var(--dsw-radius-sm));',
      'background:var(--dsw-alias-bg-module-platform, var(--dsw-alias-interactive-bg-hover));',
      'color:var(--dsw-alias-label-primary);font:inherit;text-align:start;cursor:pointer}',
      '@media (hover: hover){.qp-menu-trigger:hover{background:var(--dsw-alias-interactive-bg-hover)}}',
      '.qp-menu-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.qp-menu-chevron{display:flex;flex:none;color:var(--dsw-alias-label-secondary)}',
      '.qp-menu-chevron svg{width:12px;height:12px}',
      '.qp-number-field{display:inline-flex;align-items:center;gap:4px;flex:none;width:96px;padding:0 8px}',
      '.qp-number-field input{flex:1;min-width:0;padding:0;border:0;outline:none;',
      'background:transparent;color:inherit;font:inherit;text-align:right}',
      '.qp-unit{flex:none;font-size:12px;color:var(--dsw-alias-label-tertiary)}',
      '.qp-area{box-sizing:border-box;width:100%;min-height:64px;padding:6px 8px;resize:vertical;',
      'border:0.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);',
      'background:transparent;color:var(--dsw-alias-label-primary);font:inherit}',
      '.qp-area[aria-invalid="true"]{border-color:var(--dsw-alias-state-error-primary, #e5484d)}',
      '.qp-error{display:block;margin-top:4px;font-size:12px;line-height:18px;',
      'color:var(--dsw-alias-state-error-primary, #e5484d)}',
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
      '.qp-btn[data-variant="primary"]{background:var(--dsw-alias-button-primary-fill);border-color:transparent;',
      'color:var(--dsw-alias-label-primary-inverted);font-weight:600}',
      '.qp-btn[disabled]{opacity:.55;cursor:default}',
      '@media (hover: hover){.qp-btn:hover:not([disabled]){background:var(--dsw-alias-interactive-bg-hover)}',
      '.qp-btn[data-variant="primary"]:hover:not([disabled]){background:var(--dsw-alias-button-primary-hover)}}',
      '.qp-select:focus-visible,.qp-menu-trigger:focus-visible,.qp-area:focus-visible,.qp-prompt-view:focus-visible,.qp-btn:focus-visible,.qp-switch:focus-visible,.qp-segments button:focus-visible,.qp-style-details [role="tabpanel"]:focus-visible,.qp-number-field:focus-within,.qp-gen-head:focus-visible,.qp-adv-head:focus-visible{',
      'outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));',
      'outline-offset:2px}',
      '.qp-area[aria-invalid="true"]:focus-visible{outline-color:var(--dsw-alias-state-error-primary, #e5484d)}',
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
      '.qp-gen-chevron,.qp-gen-row-chevron{display:inline-flex;color:var(--dsw-alias-label-tertiary);transition:transform .2s ease}',
      '.qp-gen-chevron[data-open="true"],.qp-gen-row[aria-expanded="true"] .qp-gen-row-chevron{transform:rotate(180deg)}',
      '@media (prefers-reduced-motion: reduce){.qp-gen-chevron,.qp-gen-row-chevron{transition:none}}',
      '.qp-gen-hint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.qp-gen-retention{margin:10px 2px 2px}',
      '.qp-gen-empty{padding:20px 12px;text-align:center;border:1px dashed var(--dsw-alias-border-l3);',
      'border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-hover);',
      'color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}',
      // 折叠标题行与内容之间的呼吸空间（宿主 DisclosureRow 与自绘版共用）
      '.qp-gen-body{margin-top:6px}',
      // 列表：一张紧凑的表，行之间用分割线而不是每条一个卡片
      '.qp-gen-list{display:flex;flex-direction:column;border:0.5px solid var(--dsw-alias-border-l3);',
      'border-radius:var(--dsw-radius-sm);overflow:hidden}',
      '.qp-gen-item{border-bottom:0.5px solid var(--dsw-alias-border-l3)}',
      '.qp-gen-item:last-child{border-bottom:0}',
      '.qp-gen-row{display:flex;align-items:center;gap:10px;width:100%;min-width:0;padding:8px 10px;',
      'border:0;background:transparent;color:var(--dsw-alias-label-primary);font:inherit;',
      'font-size:12px;line-height:20px;text-align:left;cursor:pointer}',
      '.qp-gen-row:hover,.qp-gen-row[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover)}',
      '.qp-gen-row-chevron{flex:none}',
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
      '.qp-gen-badge{flex:none;padding:1px 7px;border-radius:999px;corner-shape:round;',
      'background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-tertiary);',
      'font-size:11px;line-height:16px}',
      '.qp-gen-badge[data-src="model"]{color:var(--dsw-alias-label-secondary)}',
      '.qp-gen-badge[data-outcome]{color:var(--dsw-alias-state-warn-primary, var(--dsw-alias-state-warning-primary, var(--dsw-alias-label-secondary)));',
      'background:var(--dsw-alias-state-warn-tertiary, var(--dsw-alias-state-warning-fill, var(--dsw-alias-interactive-bg-hover)))}',
      '.qp-gen-text{flex:1 1 80px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      // 窄面板给正文让位，路由与文件路径仍可在详情中查看。
      '@container (max-width: 640px){.qp-gen-model,.qp-gen-session,.qp-gen-turn,.qp-gen-file{display:none}}',
      // 时间列在窄面板下只留时分：日期部分（.qp-gen-when-date）单独隐藏，列宽收窄到时分所需
      '@container (max-width: 640px){.qp-gen-when{width:44px}.qp-gen-when-date{display:none}}',
      '.qp-gen-meta{flex:none;margin-left:auto;color:var(--dsw-alias-label-tertiary);font-size:11px;',
      'font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.qp-gen-detail{display:flex;flex-direction:column;gap:12px;padding:12px;',
      'border-top:0.5px solid var(--dsw-alias-border-l3)}',
      '.qp-gen-kv{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:2px 14px;margin:0;',
      'font-size:12px;line-height:20px}',
      '.qp-gen-quote{margin:0;padding:8px 12px;border-inline-start:2px solid var(--dsw-alias-state-business-primary);',
      'border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-hover)}',
      '.qp-gen-kv.qp-gen-summary{grid-template-columns:repeat(auto-fit,minmax(min(100%, 144px),1fr));',
      'gap:6px 14px;padding:6px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm)}',
      '.qp-gen-summary > div{min-width:0}',
      '.qp-gen-process,.qp-gen-error,.qp-gen-diag-body{display:flex;flex-direction:column;gap:8px}',
      '.qp-gen-error{padding:8px 10px;border:1px solid var(--dsw-alias-border-l3);',
      'border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary, transparent) 35%, var(--dsw-alias-border-l3));',
      'border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-interactive-bg-hover);',
      'background:color-mix(in srgb, var(--dsw-alias-state-error-primary, transparent) 6%, var(--dsw-alias-interactive-bg-hover))}',
      '.qp-gen-error .qp-gen-block-label{color:var(--dsw-alias-state-error-primary, var(--dsw-alias-label-secondary))}',
      '.qp-gen-detail .qp-gen-error pre{background:transparent;padding:0}',
      '.qp-gen-diag{padding:2px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-sm)}',
      '.qp-gen-diag .qp-gen-block-toggle{width:100%;min-height:30px;gap:6px;font-size:12px;color:var(--dsw-alias-label-secondary)}',
      '.qp-gen-diag-body{padding:4px 4px 8px}',
      '.qp-gen-kv dt{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:20px}',
      '.qp-gen-kv dd{margin:0;min-width:0;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere;',
      'font-variant-numeric:tabular-nums}',
      '.qp-gen-kv dd.qp-mono{font-family:var(--dsh-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);font-size:11.5px}',
      '.qp-gen-block-label{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);margin-bottom:3px}',
      // 系统提示词和诊断区共用折叠控件。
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
     *            frameVersion: number,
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

    /** 恢复当前分支的尾注与等待态，跳过 SSE 已更新后的旧快照。 */
    async function refresh(sessionId, store, language = detectLocale()) {
      const frameVersion = store.frameVersion
      try {
        const data = await apiGet(`${API}/quips?session=${encodeURIComponent(sessionId)}&uiLanguage=${language}`)
        if (!Array.isArray(data?.quips) || frameVersion !== store.frameVersion) return
        const entries = new Map()
        for (const entry of data.quips) {
          if (entry && typeof entry.turn === 'number' && typeof entry.text === 'string') {
            entries.set(entry.turn, entry)
          }
        }
        // watch 是 host 的状态源（总开关 / 子代理标记 / includeInterrupted / 此刻在生成的轮次）；
        // 旧版 host 或请求失败时没有这个字段，等待态回退到纯时间窗判断
        if (data.watch !== null && typeof data.watch === 'object') {
          store.watch = data.watch
          if (Array.isArray(data.watch.generating)) {
            store.pending = new Set(data.watch.generating.filter((turn) => typeof turn === 'number'))
            for (const turn of store.pending) {
              store.settled.delete(turn)
              entries.delete(turn)
            }
          }
        }
        store.entries = entries
        notify(store)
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
          if (entry?.state === 'rewind' && typeof entry.turn === 'number') {
            store.frameVersion += 1
            for (const turn of store.entries.keys()) {
              if (turn >= entry.turn) store.entries.delete(turn)
            }
            for (const turns of [store.pending, store.settled]) {
              for (const turn of turns) {
                if (turn >= entry.turn) turns.delete(turn)
              }
            }
            notify(store)
            return
          }
          if (entry?.state === 'generating' && typeof entry.turn === 'number') {
            store.frameVersion += 1
            store.settled.delete(entry.turn)
            store.entries.delete(entry.turn)
            store.pending.add(entry.turn)
            notify(store)
            return
          }
          if (entry?.state === 'done' && typeof entry.turn === 'number') {
            store.frameVersion += 1
            store.pending.delete(entry.turn)
            store.settled.add(entry.turn)
            notify(store)
            return
          }
          if (entry && typeof entry.turn === 'number' && typeof entry.text === 'string') {
            store.frameVersion += 1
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
          frameVersion: 0, watch: null, pending: new Set(), settled: new Set(),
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
      }, [valid, sessionId])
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
      }, [valid, sessionId])
      const getSnapshot = React.useCallback(() => storeRef.current?.status ?? null, [])
      const status = React.useSyncExternalStore(subscribe, getSnapshot, () => null)
      return valid ? status : null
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
      // 悬停明细优先用宿主 Tooltip。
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
        detailBits.push(tr('genTokens', { in: usage.inputTokens ?? 0, out: usage.outputTokens ?? 0 }))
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
      // modelSource 优先；旧版 host 的 /status 或老配置只有 followSessionModel 时据此推导
      const modelSource = source?.modelSource === 'session' || source?.modelSource === 'auxiliary' || source?.modelSource === 'fixed'
        ? source.modelSource
        : (source?.followSessionModel !== false ? 'session' : 'fixed')
      return {
        enabled: source?.enabled !== false,
        style: source?.style ?? 'bigfish',
        outputLanguage: source?.outputLanguage === 'zh' || source?.outputLanguage === 'en' ? source.outputLanguage : 'auto',
        customPrompt: source?.customPrompt ?? '',
        customFallbacks: typeof source?.customFallbacks === 'string' ? source.customFallbacks : '',
        model: source?.provider === 'auto' && source?.model === 'auto'
          ? 'auto'
          : `${source?.provider ?? ''}/${source?.model ?? ''}`.replace(/\/$/, ''),
        reasoningEffort: source?.reasoningEffort ?? 'auto',
        includeReasoning: source?.includeReasoning !== false,
        includeRecentContext: source?.includeRecentContext === true,
        modelSource,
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

    /** 宿主折叠行自行渲染触发器，没有转发 ARIA 属性的接口。 */
    function HostDisclosure({ controls, children, ...props }) {
      const root = React.useRef(null)
      React.useLayoutEffect(() => {
        const trigger = root.current?.querySelector('[data-disclosure-row][aria-expanded], button[aria-expanded]')
        trigger?.setAttribute('aria-controls', controls)
      }, [controls, props.open])
      return h('div', { ref: root },
        h(DisclosureRow, props, props.open ? children : null),
        props.open ? null : h('div', { id: controls, hidden: true }))
    }

    function GenDisclosure({ className, label, children }) {
      const [open, setOpen] = React.useState(false)
      const detailId = React.useId()
      return h('div', { className },
        h('button', {
          type: 'button', className: 'qp-gen-block-toggle', 'aria-expanded': open, 'aria-controls': detailId,
          onClick: () => setOpen((current) => !current),
        },
          h('span', { className: 'qp-gen-chevron', 'data-open': open ? 'true' : undefined, 'aria-hidden': 'true' }, CHEVRON_ICON),
          label),
        h('div', { id: detailId, hidden: !open }, open ? children : null))
    }

    /** 系统提示词默认折叠，给本轮素材和输出让位。 */
    function CollapsibleBlock({ label, value }) {
      if (value === null || value === undefined || value === '') return null
      return h(GenDisclosure, { className: 'qp-gen-block', label },
        h('pre', null, typeof value === 'string' ? value : JSON.stringify(value, null, 2)))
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
      const quotedSession = "'" + session.replace(/'/g, "'\\''") + "'"
      return `f=$(find ~/.dsh/sessions -type d -name ${quotedSession} -exec find {} -name 'session.v*.jsonl.zstd' \\;); `
        + `zstd -dc "$f" | jq 'select(${filter})'`
    }

    function detailOf(record, key, filePath, { tr, copyState, detailCache, failedDetailKeys, onCopyLocate }) {
      const command = locateCommandOf(record)
      const buttonState = copyState === `${key}:ok` ? 'ok' : copyState === `${key}:fail` ? 'fail' : ''
      // ---- 详情字段：新契约下列表只带字数，全文（素材/系统提示词/思考等）按需取 ----
      // 单条全文：按行键查缓存；拿到后与列表字段合并渲染，新字段空值经 genKv/genBlock 自然不渲染
      const cachedFull = detailCache.get(key)
      const hasFull = cachedFull !== null && cachedFull !== undefined
      const merged = hasFull ? { ...record, ...cachedFull } : record
      const materialBlock = hasFull
        ? genBlock(merged.redacted === false ? tr('genMaterialRaw') : tr('genMaterial'), merged.material)
        : h('span', { className: 'qp-gen-hint', role: 'status' },
            failedDetailKeys[key] === true || detailCache.has(key) ? tr('loadFailed') : tr('loading'))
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
        offeredText = merged.effortsOffered.join(tr('genEffortSeparator'))
        if (merged.providerDefaultEffort !== null && merged.providerDefaultEffort !== undefined) {
          offeredText += tr('genDefaultEffortSuffix', { effort: merged.providerDefaultEffort })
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
            ? ' · ' + tr('genDefaultOutput', { tokens: merged.modelDefaultMaxTokens })
            : '')
        : null
      const hostText = merged.hostVersion !== null && merged.hostVersion !== undefined
        ? `${merged.hostVersion}`
          + (merged.pluginVersion !== null && merged.pluginVersion !== undefined ? ` · plugin ${merged.pluginVersion}` : '')
        : null
      const configState = (enabled) => tr(enabled ? 'genConfigOn' : 'genConfigOff')
      const configText = merged.maxChars !== null && merged.maxChars !== undefined
        ? tr('genConfigSummary', {
            maxChars: merged.maxChars,
            reasoning: tr(merged.includeReasoning === false ? 'genReasoningNo' : 'genReasoningYes'),
            context: typeof merged.includeRecentContext === 'boolean'
              ? tr('genRecentContextSuffix', { state: configState(merged.includeRecentContext) })
              : '',
            fallback: configState(merged.fallbackEnabled !== false),
          })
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
      const detailUsage = merged.usage
      const summary = [
        [tr('genRoute'), routeText, true],
        [tr('genEffort'), effortText],
        [tr('genUsage'), detailUsage && typeof detailUsage === 'object'
          ? tr('genUsageFull', {
              in: detailUsage.inputTokens ?? 0,
              out: detailUsage.outputTokens ?? 0,
              total: detailUsage.totalTokens ?? ((detailUsage.inputTokens ?? 0) + (detailUsage.outputTokens ?? 0)),
            })
          : null],
        [tr('genDurationLabel'), Number.isFinite(merged.durationMs) ? tr('genDuration', { ms: merged.durationMs }) : null],
        [tr('genOutcome'), outcomeLabel(merged.outcome)],
        [outputLangLabel, outputLangText],
      ]
      const errorBlock = genBlock(tr('genError'), merged.error)
      const failureBlock = genBlock(tr('genFailure'), failureText)
      const quoteText = String(merged.text ?? '')

      return h('div', { className: 'qp-gen-detail' },
        quoteText !== ''
          ? h('blockquote', { className: 'qp-gen-quote' },
              h('div', { className: 'qp-gen-block-label' }, tr('genText')),
              h('div', { className: 'qp-gen-main' }, quoteText))
          : null,
        h('dl', { className: 'qp-gen-kv qp-gen-summary' },
          summary.map(([label, value, mono]) => {
            const entry = genKv(label, value, mono)
            return entry === null ? null : h('div', { key: label }, entry)
          })),
        errorBlock !== null || failureBlock !== null
          ? h('div', { className: 'qp-gen-error' }, errorBlock, failureBlock)
          : null,
        h('div', { className: 'qp-gen-process' },
          materialBlock,
          genBlock(tr('genRawText'), rawTextDuplicate ? null : merged.rawText),
          genBlock(tr('genReasoning'), merged.reasoningText),
          h(CollapsibleBlock, { label: tr('genPrompt'), value: merged.systemPrompt })),
        h(GenDisclosure, { className: 'qp-gen-diag', label: tr('genDiagnostics') },
          h('div', { className: 'qp-gen-diag-body' },
            h('dl', { className: 'qp-gen-kv' },
              genKv(tr('genTurnLabel'), record.turn),
              genKv(tr('genSeq'), record.recordSeq ?? tr(record.writeSessionLog === false ? 'genSessionWriteDisabled' : 'genNotPersisted')),
              genKv(tr('genStep'), record.step),
              genKv(tr('genMsgId'), record.messageId, true),
              genKv(tr('genAfterSeq'), record.afterSeq),
              genKv(tr('genFile'), filePath, true),
              ...extraUsage.map(([name, value]) => genKv(name, value)),
              genKv(tr('genEffortsOffered'), offeredText),
              genKv(tr('genRouteSource'), merged.routeSource),
              genKv(tr('genFinishKind'), finishText),
              genKv(tr('genChunks'), merged.chunks),
              genKv(tr('genTiming'), timingText),
              genKv(tr('genTimeout'), timeoutText),
              genKv(tr('genTurnReason'), merged.turnReason),
              genKv(tr('genContextWindow'), contextText),
              genKv(tr('genConfig'), configText),
              genKv(tr('genHostVersion'), hostText),
              genKv('session', record.session, true)),
            command !== ''
              ? h('div', { className: 'qp-gen-locate' },
                  h('code', { className: 'qp-gen-cmd' }, command),
                  makeButton({
                    'data-copy': buttonState,
                    onClick: () => { onCopyLocate(key, command) },
                  }, buttonState === 'ok' ? tr('genCopied') : buttonState === 'fail' ? tr('genCopyFailed') : tr('genLocate')))
              : null)))
    }

    /** useSyncExternalStore 的安全空订阅：无 desktopFilesWatch 时版本号恒为 0（直渲染 QuipSettings 也成立）。 */
    const emptyOpenerSubscribe = () => () => {}
    const emptyOpenerSnapshot = () => 0
    /**
     * 会话 Remote 上「打开本地目录」的统一入口：0.3+ 优先 remote.desktopFiles
     * （经 readDesktopFiles 的合法通道获取，不直读父作用域 proxy——Cordis 会拦截
     * 未注入的属性访问并抛 without inject），0.2.x 回退 remote.session 的 workspace
     * 路径能力；两者都不可用时返回 null，面板据此禁用「打开记录文件夹」。
     */
    function desktopOpenerOf(remote, readDesktopFiles) {
      const desktop = typeof readDesktopFiles === 'function' ? readDesktopFiles() : null
      if (typeof desktop?.canOpen === 'function' && typeof desktop?.open === 'function') {
        return { canOpen: () => desktop.canOpen(), open: (request) => desktop.open(request) }
      }
      const session = remote?.session
      if (typeof session?.canOpenWorkspacePath === 'function' && typeof session?.openWorkspacePath === 'function') {
        return { canOpen: () => session.canOpenWorkspacePath(), open: (request) => session.openWorkspacePath(request) }
      }
      return null
    }

    /**
     * 生成记录面板：紧凑列表（时间 / 所属文件 / 模型 / 来源 / 文本 / 用量），展开看定位坐标与素材。
     * 折叠时零请求；展开后按需分页。「打开记录文件夹」走宿主 Remote——0.3+ 优先
     * remote.desktopFiles，0.2.x 回退 remote.session；两者都省略 action 直接进入
     * 目录（不是在父目录里选中它）。
     * @param {{ status?: object, remote?: object | null, desktopFilesWatch?: { subscribe: Function, getSnapshot: Function, getDesktopFiles?: Function } | null }} props -
     *   设置卡已拉取的 status（含 dataDir）、会话 Remote 与 desktopFiles 就绪/撤下的订阅源（含可选服务的合法读取，可选）。
     */
    function GenLogPanel(props) {
      const remote = props.remote ?? null
      const desktopFilesWatch = props.desktopFilesWatch ?? null
      const dataDir = typeof props.status?.dataDir === 'string' && props.status.dataDir !== '' ? props.status.dataDir : null
      const [open, setOpen] = React.useState(false)
      const panelId = React.useId()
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

      // openerRev：desktopFiles 异步晚到就绪或被宿主撤下时版本号递增，触发下面的探测重跑
      const openerRev = React.useSyncExternalStore(
        desktopFilesWatch?.subscribe ?? emptyOpenerSubscribe,
        desktopFilesWatch?.getSnapshot ?? emptyOpenerSnapshot,
        emptyOpenerSnapshot,
      )
      React.useEffect(() => {
        let alive = true
        // 探测经 desktopFilesWatch.getDesktopFiles 的合法通道拿可选服务；
        // 万一宿主环境仍抛异常，兜底置空不让错误逃逸到渲染树
        let opener = null
        try {
          opener = desktopOpenerOf(remote, desktopFilesWatch?.getDesktopFiles)
        } catch {
          opener = null
        }
        if (opener === null) { setCanOpen(false); return () => { alive = false } }
        Promise.resolve()
          .then(() => opener.canOpen())
          .then((result) => { if (alive) setCanOpen(result?.ok === true && result?.value === true) })
          .catch(() => { if (alive) setCanOpen(false) })
        return () => { alive = false }
      }, [remote, desktopFilesWatch, openerRev])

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
        let opener = null
        try {
          opener = desktopOpenerOf(remote, desktopFilesWatch?.getDesktopFiles)
        } catch {
          opener = null
        }
        if (opener === null) { setCanOpen(false); return }
        setFolderState('opening')
        try {
          const opened = await opener.open({ path: dataDir })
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
        const detailId = panelId + '-record-' + key
        const filePath = dataDir !== null && typeof record.file === 'string' ? `${dataDir}/${record.file}` : (record.file ?? null)
        // 结局徽章的失败原因（error）做悬停提示，徽章本身只有短词放不下
        const outcomeBadge = record.outcome !== undefined && record.outcome !== 'ok'
          ? withTip(h('span', { className: 'qp-gen-badge', 'data-outcome': record.outcome }, outcomeLabel(record.outcome)),
              String(record.error ?? ''))
          : null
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
            type: 'button', className: 'qp-gen-row', 'aria-expanded': isOpen, 'aria-controls': detailId,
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
            h('span', { className: 'qp-gen-text' }, String((record.text || record.error) ?? '')),
            metaBits.length > 0
              ? withTip(h('span', { className: 'qp-gen-meta' }, metaBits.join(' · ')), metaTitle.join(' · '))
              : null,
            h('span', { className: 'qp-gen-row-chevron', 'aria-hidden': true }, CHEVRON_ICON)),
            (String(record.provider ?? '?') + '/' + String(record.model ?? '')).replace(/\/$/, '')),
          h('div', { id: detailId, hidden: !isOpen }, isOpen
            ? detailOf(record, key, filePath, { tr, copyState, detailCache: detailCacheRef.current, failedDetailKeys, onCopyLocate })
            : null))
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
              ? h('div', { className: 'qp-gen-empty', role: 'status' }, tr('loadFailed'))
              : records === null
                ? h('div', { className: 'qp-gen-empty', role: 'status' }, tr('loading'))
                : records.length === 0
                  ? h('div', { className: 'qp-gen-empty', role: 'status' }, tr('genEmpty'))
                  : h('div', { className: 'qp-gen-list' },
                      records.map(itemOf),
                      records.length >= limit
                        ? h('div', { className: 'qp-gen-more' },
                            makeButton({ onClick: onMore }, tr('genShowMore')))
                        : null))
          : null
      // 展开后说明保留策略：不会自动清理，想删就去目录里删文件
      const hint = open && !failed && records !== null && records.length > 0 ? h('p', { className: 'qp-gen-hint qp-gen-retention' }, tr('genFolderHint')) : null

      // 标题行：有宿主的 DisclosureRow 就用它（和对话里「思考过程」折叠行同一套交互与样式），
      // 整行可点、折叠时图标 hover 出 chevron、展开时 chevron 朝上；没有则用本包自绘的等价结构
      const panelBody = h('div', { id: panelId, className: open ? 'qp-gen-body' : undefined, hidden: !open }, body, hint)
      if (DisclosureRow !== null) {
        return h('div', { className: 'qp-card' },
          h(HostDisclosure, {
            icon: GEN_LIST_ICON, title: tr('genToggle'), open, expandable: true, expandOnRowClick: true,
            onToggle, controls: panelId,
            // 包一层 span 并挡冒泡：DisclosureRow 是否接受数组 children 不确定；
            // 点「刷新记录 / 打开记录文件夹」不应顺手把面板收起
            headerAccessory: open
              ? h('span', { className: 'qp-gen-head-actions', role: 'presentation', onClick: (event) => event.stopPropagation() },
                  refreshButton, folderButton)
              : null,
          }, panelBody))
      }
      return h('div', { className: 'qp-card' },
        h('div', {
          className: 'qp-gen-head', role: 'button', tabIndex: 0, 'aria-expanded': open ? 'true' : 'false',
          'aria-label': tr('genToggle'), 'aria-controls': panelId,
          onClick: onToggle,
          onKeyDown: (event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onToggle() } },
        },
          h('span', { className: 'qp-gen-head-title' }, GEN_LIST_ICON, tr('genToggle')),
          // 右侧按钮组不冒泡到标题行，否则点「刷新记录 / 打开记录文件夹」会顺手把面板收起
          h('div', { className: 'qp-gen-head-actions', role: 'presentation', onClick: (event) => event.stopPropagation() },
            open ? refreshButton : null,
            open ? folderButton : null,
            h('span', { className: 'qp-gen-chevron', 'data-open': open ? 'true' : undefined, 'aria-hidden': 'true' }, CHEVRON_ICON))),
        panelBody)
    }
    /**
     * 「风格」行正下方的提示词区：两种风格共用同一款容器——外层 div →
     * 标签 + 说明 → 通栏内容块，只是内容块分别是可编辑 textarea（custom，
     * 即用户在草稿里编辑的自定义提示词）或只读 pre（内置风格，展示完整
     * 系统提示词）。同一款布局避免一个左栏一个通栏两副长相；内置风格拿
     * 不到 stylePrompts 时整块不渲染——少展示一块，不能让设置卡崩掉。
     */
    /** 按草稿单句长度设置实时替换提示词模板里的 {{maxChars}} / {{maxWords}}，口径与 Host buildOutputRules 一致。 */
    function renderLengthTemplate(template, rawMaxChars) {
      const maxChars = Math.min(200, Math.max(8, Math.round(draftNumber(rawMaxChars, 64))))
      const maxWords = Math.max(6, Math.min(80, Math.round(maxChars * 0.4)))
      return template.split('{{maxChars}}').join(String(maxChars)).split('{{maxWords}}').join(String(maxWords))
    }

    function promptSection(draft, status, patch, previewLang, explicitLang, promptInvalid) {
      if (draft.style === 'custom') {
        const templateByLang = explicitLang !== null
          ? status?.outputRuleTemplatesByLang
          : status?.outputRuleTemplatesAutoByLang
        const ruleTemplate = typeof templateByLang?.[previewLang] === 'string' ? templateByLang[previewLang] : null
        const rulesByLang = explicitLang !== null ? status?.outputRulesByLang : status?.outputRulesAutoByLang
        const outputRules = ruleTemplate !== null
          ? renderLengthTemplate(ruleTemplate, draft.maxChars)
          : ((typeof rulesByLang?.[previewLang] === 'string' ? rulesByLang[previewLang] : null)
            ?? (typeof status?.outputRulesByLang?.[previewLang] === 'string' ? status.outputRulesByLang[previewLang] : null)
            ?? (typeof status?.outputRules === 'string' ? status.outputRules : null))
        return h('div', null,
            h('div', { className: 'qp-row-copy' },
              h('label', { htmlFor: 'qp-custom-prompt' }, tr('customPrompt')),
              h('span', { className: 'qp-hint', id: 'qp-custom-prompt-hint' }, tr('customPromptHint'))),
            // rows 取 8：初始观感接近只读块的常用高度；.qp-area 已有 resize:vertical 可拖拽调整
            h('textarea', {
              id: 'qp-custom-prompt', className: 'qp-area', rows: 8,
              value: draft.customPrompt,
              'aria-invalid': promptInvalid || undefined,
              'aria-describedby': promptInvalid ? 'qp-custom-prompt-hint qp-custom-prompt-error' : 'qp-custom-prompt-hint',
              onChange: (event) => patch({ customPrompt: event.target.value }),
            }),
            promptInvalid ? h('span', { className: 'qp-error', role: 'alert', id: 'qp-custom-prompt-error' },
              tr('customPromptRequired')) : null,
            outputRules === null
              ? null
              : h('div', { className: 'qp-row-copy', style: { marginTop: '10px' } },
                h('span', null, tr('customRulesLabel')),
                h('span', { className: 'qp-hint' }, tr('customRulesHint'))),
            outputRules === null
              ? null
              : h('pre', { className: 'qp-prompt-view', tabIndex: 0, 'aria-label': tr('customRulesLabel') }, outputRules))
      }
      const promptTemplate = status?.stylePromptTemplatesByLang?.[previewLang]?.[draft.style]
      const stylePrompts = (status?.stylePromptsByLang?.[previewLang] !== null && typeof status?.stylePromptsByLang?.[previewLang] === 'object'
        ? status.stylePromptsByLang[previewLang]
        : null) ?? status?.stylePrompts
      const promptText = typeof promptTemplate === 'string'
        ? renderLengthTemplate(promptTemplate, draft.maxChars)
        : (stylePrompts !== null && typeof stylePrompts === 'object' ? stylePrompts[draft.style] : undefined)
      if (typeof promptText !== 'string') return null
      return h('div', null,
          h('div', { className: 'qp-row-copy' },
            h('span', null, tr('stylePromptLabel', { name: tr('styles')[draft.style] ?? draft.style })),
            h('span', { className: 'qp-hint' }, tr('stylePromptViewHint'))),
          // 只读 pre 是文本容器、无内部文本节点语义：可编程关联的名称挂 aria-label
          h('pre', { className: 'qp-prompt-view', tabIndex: 0, 'aria-label': tr('stylePromptLabel', { name: tr('styles')[draft.style] ?? draft.style }) }, promptText))
    }

    function styleDetails(draft, status, patch, selected, onChange, promptInvalid) {
      const explicitLang = draft.outputLanguage === 'auto' ? null : draft.outputLanguage
      const autoLang = (status?.autoLanguage === 'zh' || status?.autoLanguage === 'en') ? status.autoLanguage : detectLocale()
      const previewLang = explicitLang ?? autoLang
      const prompt = promptSection(draft, status, patch, previewLang, explicitLang, promptInvalid)
      const custom = draft.style === 'custom'
      // 与 Host 的 parseCustomFallbacks 使用相同的分行、trim 和过滤规则。
      const customCount = custom ? draft.customFallbacks.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).length : 0
      const lines = custom
        ? status?.neutralFallbacksByLang?.[previewLang] ?? status?.neutralFallbacks
        : (status?.styleFallbacksByLang?.[previewLang] ?? status?.styleFallbacks)?.[draft.style]
      const hasPool = Array.isArray(lines)
      const count = custom ? customCount : (hasPool ? lines.length : 0)
      const fallbacks = custom || hasPool
        ? h('div', { className: 'qp-pool', 'data-fallback-disabled': !draft.fallback || undefined },
            !custom ? h('div', { className: 'qp-row-copy' },
              h('span', null, tr('styleFallbackLabel', { name: tr('styles')[draft.style] ?? draft.style })),
              h('span', { className: 'qp-hint' }, tr('styleFallbackHint'))) : null,
            !draft.fallback ? h('p', { className: 'qp-hint' }, tr('fallbackDisabled')) : null,
            custom ? h('div', { className: 'qp-row-copy' },
              h('label', { htmlFor: 'qp-custom-fallbacks' }, tr('customFallbacks')),
              h('span', { className: 'qp-hint', id: 'qp-custom-fallbacks-hint' }, tr('customFallbacksHint')),
              h('textarea', {
                id: 'qp-custom-fallbacks', className: 'qp-area', rows: 6, value: draft.customFallbacks,
                'aria-describedby': 'qp-custom-fallbacks-hint',
                onChange: (event) => patch({ customFallbacks: event.target.value }),
              })) : null,
            custom && count === 0 ? h('p', { className: 'qp-hint' }, tr('neutralFallbackHint')) : null,
            hasPool && (!custom || count === 0) ? h('ol', { className: 'qp-fallback-list', 'aria-label': tr(custom ? 'neutralFallbacks' : 'fallbackTab') },
              lines.map((line, index) => h('li', { key: index }, line))) : null)
        : null

      const tabs = [
        { value: 'prompt', label: tr('promptTab'), body: prompt },
        { value: 'fallbacks', label: tr('fallbackTabCount', { count }), body: fallbacks },
      ].filter(({ body }) => body !== null)
      if (tabs.length === 0) return null
      if (tabs.length === 1) return h('div', { className: 'qp-style-details' }, tabs[0].body)
      const items = tabs.map(({ value, label }) => ({
        value, label, id: `qp-style-tab-${value}`, panelId: `qp-style-panel-${value}`,
      }))
      const active = items.some((item) => item.value === selected) ? selected : items[0].value
      return h('div', { className: 'qp-style-details' },
        h(SegmentedTabs, { items, value: active, onChange, label: tr('styleDetails'), size: 'sm' }),
        ...items.map(({ value, id, panelId }, index) => h('div', {
          key: value, id: panelId, role: 'tabpanel', 'aria-labelledby': id, hidden: value !== active,
          tabIndex: value === 'fallbacks' && !custom ? 0 : undefined,
        }, value === active ? tabs[index].body : null)))
    }

    function focusCustomPrompt() {
      queueMicrotask(() => document.getElementById('qp-custom-prompt')?.focus())
    }

    /** 设置卡组件。 */
    function QuipSettings(props) {
      const localeWatch = props.localeWatch ?? NOOP_LOCALE_WATCH
      const localeRev = React.useSyncExternalStore(localeWatch.subscribe, localeWatch.getSnapshot, localeWatch.getSnapshot)
      const [status, setStatus] = React.useState(null)
      const [bannerFailed, setBannerFailed] = React.useState(false)
      const [failed, setFailed] = React.useState(false)
      const [draft, setDraft] = React.useState(null)
      const [saving, setSaving] = React.useState(false)
      const [saveNote, setSaveNote] = React.useState(null)
      const [promptInvalid, setPromptInvalid] = React.useState(false)
      // 高级选项折叠区默认收起：低频项不与常用项抢位置
      const advancedId = React.useId()
      const [advancedOpen, setAdvancedOpen] = React.useState(false)
      const [detailTab, setDetailTab] = React.useState('prompt')
      const focusPromptOnOpen = React.useRef(false)
      const lastLocaleRev = React.useRef(localeRev)
      const hasLocaleChanged = React.useRef(false)

      const mergeStatus = React.useCallback((current, updated, startRev) => {
        if (updated === null || typeof updated !== 'object') return current
        const next = { ...updated }
        if (hasLocaleChanged.current || localeWatch.getSnapshot() !== startRev) {
          const liveLang = localeWatch.getLanguage()
          if (liveLang !== null && liveLang !== undefined) next.autoLanguage = liveLang
          else if (current?.autoLanguage !== undefined) next.autoLanguage = current.autoLanguage
        }
        return next
      }, [localeWatch])

      React.useEffect(() => {
        if (detailTab !== 'prompt' || !focusPromptOnOpen.current) return
        focusPromptOnOpen.current = false
        focusCustomPrompt()
      }, [detailTab])

      const reload = React.useCallback(() => {
        const startRev = localeWatch.getSnapshot()
        setFailed(false)
        loadStatus().then((data) => {
          setStatus((current) => mergeStatus(current, data, startRev))
          setDraft(draftFrom(data?.config))
        }).catch(() => setFailed(true))
      }, [localeWatch, mergeStatus])
      React.useEffect(reload, [reload])

      // 宿主语言变化后，直接按新语言更新 autoLanguage（新版宿主已下发中英双语提示词与兜底池），
      // 避免宿主异步写入 settings.locale.preference 前发出的 /status 返回陈旧语言覆盖预览；
      // 仅在旧版单语宿主（缺少 stylePromptsByLang）时才降级重新拉取 /status
      React.useEffect(() => {
        if (localeRev === lastLocaleRev.current) return
        lastLocaleRev.current = localeRev
        hasLocaleChanged.current = true
        const nextLang = localeWatch.getLanguage() ?? detectLocale()
        setStatus((current) => current === null ? null : { ...current, autoLanguage: nextLang })
        if (status?.stylePromptsByLang != null) return
        let cancelled = false
        loadStatus().then((data) => {
          if (cancelled || data === null || typeof data !== 'object') return
          setStatus((current) => current === null ? data : { ...current, ...data, autoLanguage: nextLang, config: current.config })
        }).catch(() => {})
        return () => { cancelled = true }
      }, [localeRev, localeWatch, status?.stylePromptsByLang])

      const banner = !bannerFailed && h('img', {
        className: 'qp-banner',
        src: API + '/banner',
        alt: '',
        onError: () => setBannerFailed(true),
      })
      if (draft === null) {
        return h('div', { className: 'qp-settings' },
          h('style', null, SECTION_CSS),
          banner,
          h('div', { className: 'qp-card' }, h('span', { className: 'qp-hint' },
            failed ? tr('loadFailed') : tr('loading'))))
      }

      const patch = (part) => {
        setDraft((current) => ({ ...current, ...part }))
        if ('customPrompt' in part || 'style' in part) setPromptInvalid(false)
        setSaveNote(null)
      }
      const refreshModels = () => loadStatus().then((data) => {
        // 刷新同时更新 providers 与 auxiliary（两者同来自一次 /status，保持一致）
        setStatus((current) => ({ ...current, providers: data.providers, ...(data.auxiliary === undefined ? {} : { auxiliary: data.auxiliary }) }))
      }).catch(() => setSaveNote({ key: 'loadFailed' }))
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
          setSaveNote({ key: 'customPromptRequired' })
          setPromptInvalid(true)
          if (detailTab === 'fallbacks') {
            focusPromptOnOpen.current = true
            setDetailTab('prompt')
          } else {
            focusCustomPrompt()
          }
          return
        }
        const next = {
          enabled: draft.enabled,
          style: draft.style,
          outputLanguage: draft.outputLanguage,
          customPrompt: draft.customPrompt,
          customFallbacks: draft.customFallbacks,
          reasoningEffort: draft.reasoningEffort ?? 'auto',
          includeReasoning: draft.includeReasoning !== false,
          includeRecentContext: draft.includeRecentContext === true,
          // 模型来源与兼容字段一起提交（host 以 modelSource 为准并同步 followSessionModel）
          modelSource: draft.modelSource ?? 'session',
          followSessionModel: (draft.modelSource ?? 'session') === 'session',
          redact: draft.redact !== false,
          writeSessionLog: draft.writeSessionLog === true,
          // 超时按 5 秒步长取整并夹到 5–600，非法输入回落到 120。
          timeoutSeconds: Math.min(600, Math.max(5, Math.round(draftNumber(draft.timeoutSeconds, 120) / 5) * 5)),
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
        setSaveNote(null)
        fetch(`${API}/config`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ config: next }),
        }).then(async (res) => {
          const body = await res.json().catch(() => null)
          if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`)
          const config = body?.config ?? next
          const statusStartRev = localeWatch.getSnapshot()
          const updated = await loadStatus().catch(() => null)
          setStatus((current) => ({ ...(updated === null ? current : mergeStatus(current, updated, statusStartRev)), config }))
          setDraft((current) => current === draft ? draftFrom(config) : current)
          setSaveNote((note) => note ?? { key: 'saved' })
        }).catch((error) => {
          setSaveNote({ key: 'saveFailed', params: { msg: error instanceof Error ? error.message : String(error) } })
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
        setPromptInvalid(false)
        setSaveNote({ key: 'defaultsRestored' })
      }
      // 旧版 host 的 /status 不带 defaults：不渲染按钮、不报错
      const restoreButton = status?.defaults !== null && typeof status?.defaults === 'object'
        ? makeButton({ onClick: onResetDefaults, 'aria-label': tr('restoreDefaults') }, tr('restoreDefaults'))
        : null

      const styleIds = Array.isArray(status?.styles) ? status.styles : ['bigfish', 'playful', 'roast', 'narrator', 'calm', 'custom']
      const styleSelect = h(SelectMenu, {
        label: tr('style'), value: draft.style,
        options: styleIds.map((id) => ({ value: id, label: tr('styles')[id] ?? id })),
        onChange: (value) => patch({ style: value }),
      })
      const outputLanguageIds = Array.isArray(status?.outputLanguages) ? status.outputLanguages : ['auto', 'zh', 'en']
      const outputLanguageControl = h(SegmentedControl, {
        id: 'qp-output-language', value: draft.outputLanguage, label: tr('outputLanguage'), disabled: false,
        options: outputLanguageIds.map((id) => ({
          value: id, label: id === 'auto' ? tr('outputLanguageAuto') : tr('outputLanguages')[id] ?? id,
        })),
        onChange: (value) => patch({ outputLanguage: value }),
      })

      const modelSelect = modelOptions.length === 0
        ? h('span', { className: 'qp-hint' }, tr('noProviders'))
        : h(SelectMenu, {
          label: tr('model'), value: draft.model,
          options: [{ value: 'auto', label: tr('modelAuto') }, ...modelOptions],
          onChange: (value) => {
            if (value === draft.model) return
            // 只要切换了模型，思考等级一律重置回 auto。
            patch({ model: value, reasoningEffort: 'auto' })
          },
        })

      const reasoningSelect = selectedEfforts !== null && selectedEfforts.length > 0
        ? h(SelectMenu, {
          label: tr('reasoning'), value: draft.reasoningEffort ?? 'auto', narrow: true, tip: tr('reasoning'),
          options: [
            { value: 'auto', label: tr('reasoningAuto') },
            ...selectedEfforts.map((effort) => ({ value: effort.id, label: effort.name ?? effort.id })),
          ],
          onChange: (value) => patch({ reasoningEffort: value }),
        })
        : null

      /**
       * 模型来源（三选一分段控件）：宿主支持 DSH 辅助模型（status.auxiliary.available）时才有「跟随辅助」。
       * 草稿仍是 auxiliary 但宿主不支持（旧版宿主运行新配置）时：控件的 value 仍传草稿值——它不在选项中，两项均不高亮，
       * 这样点「跟随会话」或「固定模型」都能正常触发 onChange（宿主 SegmentedControl 点击已激活项不触发 onChange，
       * 若强行高亮「跟随会话」会让用户按提示点它却毫无反应）；下方给出提示，并以 session 的说明作为回落解释。
       * 用户改选后保存即切换，直接保存则保留 auxiliary（host 侧安全回落）。
       */
      const auxiliaryAvailable = status?.auxiliary?.available === true
      const sourceOptions = [
        { value: 'session', label: tr('modelSources').session },
        ...(auxiliaryAvailable ? [{ value: 'auxiliary', label: tr('modelSources').auxiliary }] : []),
        { value: 'fixed', label: tr('modelSources').fixed },
      ]
      const sourceUnsupported = draft.modelSource === 'auxiliary' && !auxiliaryAvailable
      // 下方内容按「实际展示的来源」渲染：不支持的 auxiliary 以 session 的说明作为回落解释
      const shownSource = sourceUnsupported ? 'session' : draft.modelSource
      // 宿主 SegmentedControl 在 value 不匹配任何 option 时 selected=-1（指示器左溢、全部 tab 失焦），
      // 因此仅在不支持 auxiliary 的回退态改走零构建降级实现；其余情况与输出语言一样复用宿主组件
      const SourceControl = sourceUnsupported ? SegmentedControlFallback : SegmentedControl
      const modelSourceControl = h(SourceControl, {
        id: 'qp-model-source', value: draft.modelSource, label: tr('modelSource'), disabled: false,
        options: sourceOptions,
        onChange: (value) => patch({ modelSource: value }),
      })
      const row = (label, control, hint, className = '') => h('div', { className: `qp-row ${className}` },
        h('div', { className: 'qp-row-copy' },
          h('span', null, tr(label)),
          hint ? h('span', { className: 'qp-hint' }, tr(hint)) : null),
        control)
      const switchOf = (key, label) => h(Switch, {
        checked: draft[key], onChange: (value) => patch({ [key]: value }), label: tr(label), disabled: false,
      })
      const toggleRow = (key, label, hint) => row(label, switchOf(key, label), hint)
      const numberRow = (key, label, hint, min, max, step, unit) => {
        const unitId = unit ? `qp-${key}-unit` : undefined
        return row(label, h('label', { className: 'qp-number-field' },
          h('input', {
            type: 'number', min, max, step, value: draft[key],
            'aria-label': tr(label), 'aria-describedby': unitId,
            onChange: (event) => patch({ [key]: event.target.value === '' ? '' : Number(event.target.value) }),
          }),
          unit ? h('span', { className: 'qp-unit', id: unitId }, tr(unit)) : null), hint)
      }
      const group = (id, label, ...children) => h('section', { className: 'qp-group', 'aria-labelledby': id },
        h('h3', { className: 'qp-group-title', id }, tr(label)),
        h('div', { className: 'qp-card qp-group-card' }, ...children))

      const advancedToggle = () => setAdvancedOpen((current) => !current)
      const advancedBody = h('div', { id: advancedId, className: advancedOpen ? 'qp-advanced-body' : undefined, hidden: !advancedOpen }, advancedOpen ? h(React.Fragment, null,
        numberRow('temperature', 'advTemperature', 'advTemperatureHint', 0, 2, 0.1),
        numberRow('timeoutSeconds', 'timeoutSeconds', 'timeoutSecondsHint', 5, 600, 5, 'unitSeconds'),
        toggleRow('includeInterrupted', 'advIncludeInterrupted', 'advIncludeInterruptedHint'),
        toggleRow('writeSessionLog', 'writeSessionLog', 'writeSessionLogHint'),
        numberRow('historyPerSession', 'advHistoryPerSession', 'advHistoryPerSessionHint', 4, 512, 1, 'unitItems')) : null)
      const advanced = DisclosureRow !== null
        ? h(HostDisclosure, {
          icon: ADV_SLIDERS_ICON, title: tr('advanced'), open: advancedOpen, expandable: true, expandOnRowClick: true, onToggle: advancedToggle, controls: advancedId,
        }, advancedBody)
        : h(React.Fragment, null,
          h('button', {
            type: 'button', className: 'qp-adv-head', 'aria-expanded': advancedOpen,
            'aria-label': tr('advanced'), 'aria-controls': advancedId, onClick: advancedToggle,
          },
            h('span', { className: 'qp-gen-head-title' }, ADV_SLIDERS_ICON, tr('advanced')),
            h('span', { className: 'qp-gen-chevron', 'data-open': advancedOpen ? 'true' : undefined, 'aria-hidden': true }, CHEVRON_ICON)),
          advancedBody)

      const disabledTag = draft.enabled ? null : HostTag !== null
        ? h(HostTag, { tone: 'neutral' }, tr('disabledStatus'))
        : h('span', { className: 'qp-disabled-tag' }, tr('disabledStatus'))
      const savedDraft = draftFrom(status?.config)
      const dirty = Object.keys(savedDraft).some((key) => draft[key] !== savedDraft[key])
      const statusNote = dirty && saveNote?.key === 'saved'
        ? tr('unsaved')
        : saveNote !== null ? tr(saveNote.key, saveNote.params) : (dirty ? tr('unsaved') : '')
      return h('div', { className: 'qp-settings' },
        h('style', null, SECTION_CSS),
        banner,
        h('div', { className: 'qp-card qp-group-card' },
          row('enabled', h('div', { className: 'qp-actions' }, disabledTag, switchOf('enabled', 'enabled')))),
        h('div', { className: 'qp-settings-groups', 'data-disabled': !draft.enabled || undefined },
          group('qp-persona-heading', 'personaGroup',
            row('style', styleSelect),
            row('outputLanguage', outputLanguageControl, 'outputLanguageHint', 'qp-language-row'),
            styleDetails(draft, status, patch, detailTab, setDetailTab, promptInvalid),
            toggleRow('fallback', 'advFallback', 'advFallbackHint'),
            numberRow('maxChars', 'advMaxChars', 'advMaxCharsHint', 8, 200, 1, 'unitChars')),
          group('qp-model-heading', 'modelGroup',
            row('modelSource', modelSourceControl, null, 'qp-source-row'),
            sourceUnsupported
              ? h('p', { className: 'qp-hint qp-aux-warning', role: 'status' }, tr('auxiliaryUnavailable'))
              : null,
            shownSource === 'session'
              ? h('div', { className: 'qp-row' },
                h('div', { className: 'qp-row-copy' }, h('span', { className: 'qp-hint' }, tr('followSessionHint'))))
              : null,
            shownSource === 'auxiliary'
              ? h('div', { className: 'qp-row qp-aux-row' },
                h('div', { className: 'qp-row-copy' }, h('span', { className: 'qp-hint' }, tr('auxiliaryHint'))))
              : null,
            shownSource === 'fixed' ? h('div', { className: 'qp-row qp-model-row' },
              h('span', { className: 'qp-hint' }, tr('modelFixedHint')),
              h('div', { className: 'qp-actions qp-model-actions' },
                modelSelect, reasoningSelect,
                h('span', { className: 'qp-model-refresh' },
                  withTip(makeButton({ onClick: refreshModels, 'aria-label': tr('reload') }, tr('genRefresh')), tr('reload'))))) : null),
          group('qp-material-heading', 'materialGroup',
            toggleRow('includeReasoning', 'includeReasoning', 'includeReasoningHint'),
            toggleRow('includeRecentContext', 'includeRecentContext', 'includeRecentContextHint'),
            toggleRow('redact', 'redact', 'redactHint')),
          h('section', { className: 'qp-card qp-advanced', 'aria-label': tr('advanced') }, advanced)),
        h('div', { className: 'qp-actions qp-save-bar' },
          h('span', { className: 'qp-status', role: 'status' }, statusNote),
          restoreButton,
          makeButton({ variant: 'primary', disabled: saving, onClick: onSave }, saving ? '…' : tr('save'))),
        h(GenLogPanel, { status, remote: props.remote ?? null, desktopFilesWatch: props.desktopFilesWatch ?? null }))
    }

    return {
      // remote：面板「打开记录文件夹」的宿主入口。0.3+ 的 remote.desktopFiles 是可选能力，
      // 不进硬依赖 inject（避免阻塞旧宿主激活），由 apply 里的 inject 订阅感知就绪/撤下；
      // 0.2.x 回退 remote.session 的 workspace 路径入口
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

        // remote.desktopFiles 可能在面板挂载后才异步就绪，或被宿主撤下：
        // 只维护「变过了」的版本号订阅源，面板订阅它重跑 canOpen 探测。
        // Cordis 拦截约束：父作用域 proxy 上直读 remote.desktopFiles 会抛
        // without inject，所以缓存注入回调给到的服务快照，面板探测一律走
        // getDesktopFiles 的合法通道（注入快照或 ctx.get），绝不直读父作用域
        const desktopFilesListeners = new Set()
        let desktopFilesRev = 0
        let injectedDesktopFiles = null
        const notifyDesktopFiles = () => {
          desktopFilesRev += 1
          for (const listener of [...desktopFilesListeners]) listener()
        }
        const getDesktopFiles = () => {
          if (injectedDesktopFiles !== null) return injectedDesktopFiles
          // Cordis 合法的可选服务读取：服务未注册时返回空值，不触发 without inject
          if (typeof ctx.get === 'function') return ctx.get('remote.desktopFiles') ?? null
          // 非 Cordis 的普通对象环境（旧宿主 mock 等）才直读
          return ctx.remote?.desktopFiles ?? null
        }
        const desktopFilesWatch = {
          subscribe(listener) {
            desktopFilesListeners.add(listener)
            return () => { desktopFilesListeners.delete(listener) }
          },
          getSnapshot() { return desktopFilesRev },
          getDesktopFiles,
        }
        ctx.effect(() => () => {
          injectedDesktopFiles = null
          desktopFilesListeners.clear()
        }, 'dsh-quip: desktopFiles listeners release')

        // 界面语言变更版本号订阅源：供设置页订阅后实时重渲染中英文文案
        const localeListeners = new Set()
        let localeRev = 0
        let lastLocale = null
        const localeWatch = {
          subscribe(listener) {
            localeListeners.add(listener)
            return () => { localeListeners.delete(listener) }
          },
          getSnapshot() { return localeRev },
          getLanguage() { return lastLocale },
        }
        ctx.effect(() => () => {
          localeListeners.clear()
        }, 'dsh-quip: locale listeners release')
        // 旧宿主没有 ctx.inject：跳过订阅，面板走 remote.session 回退
        if (typeof ctx.inject === 'function') {
          ctx.inject(['remote.desktopFiles'], (child) => {
            injectedDesktopFiles = (typeof child?.get === 'function'
              ? child.get('remote.desktopFiles')
              : child?.remote?.desktopFiles) ?? null
            notifyDesktopFiles()
            child.effect(() => () => {
              injectedDesktopFiles = null
              notifyDesktopFiles()
            }, 'dsh-quip: desktopFiles watch')
          })
        }

        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register(
          { name: 'conversation.input.dock', id: 'dsh-quip-session' },
          SessionQuipSubscription,
        ))
        ctx.on?.('locale/change', (snapshot) => {
          const language = detectLocale(snapshot?.active)
          lastLocale = language
          localeRev += 1
          for (const listener of [...localeListeners]) listener()
          let refreshed = 0
          for (const [sessionId, store] of stores) {
            if (store.refCount > 0) {
              refreshed += 1
              void refresh(sessionId, store, language)
            }
          }
          // 当前没有打开的会话（停在首页等）：没有 /quips 会带上新语言，补发一次 /status 让宿主跟上这次切换
          if (refreshed === 0 && typeof fetch === 'function') {
            void apiGet(`${API}/status?uiLanguage=${language}`).catch(() => {})
          }
        })

        // 回复末尾的一句小字
        ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register(
          { name: 'conversation.chat.turnTail', id: TAIL_ID, order: 20, label: 'Quip' },
          QuipTail,
        ))

        // 插件详情页「设置」Tab（key 必须严格等于 package.json 包名）
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register(
          { name: 'plugins.bundle.config', key: PACKAGE_NAME },
          (ownerProps = {}) => (ownerProps.view === 'summary'
            ? null
            : h(QuipSettings, { ...ownerProps, remote: ctx.remote, desktopFilesWatch, localeWatch })),
        ))

        // 启动即报到：客户端是立即加载的，哪怕停在首页、没打开任何会话或设置卡，也让宿主记下
        // 当前界面语言，供未在前端打开的会话（CLI / HTTP / MCP / 后台运行）在 auto 下回退；
        // 失败静默，不打扰页面启动。
        if (typeof fetch === 'function') void loadStatus().catch(() => {})
      },
    }
  },
})
