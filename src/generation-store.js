import { homedir } from 'node:os'
import { join } from 'node:path'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { describeError } from './llm-stream.js'
import { PLUGIN_TAG } from './session-record.js'

/**
 * 生成过程记录：内存保留上限与单文件滚动上限（条）。
 * 磁盘上永久保留、只追加不重写：写满一个文件就换下一个，用户可在设置卡打开
 * 记录目录自行删除；内存只留最近 GEN_MEMORY_LIMIT 条供面板查询。
 */
export const GEN_MEMORY_LIMIT = 500
const GEN_FILE_LIMIT = 500
/**
 * 生成过程记录目录（默认 $DSH_HOME/quip/；QUIP_DATA_DIR 可覆盖，测试用）。
 * 记录文件放在其下的 generations/ 子目录，每个文件最多 GEN_FILE_LIMIT 条。
 */
const DATA_DIR = process.env.QUIP_DATA_DIR
  ?? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'quip')
const GEN_DIR = join(DATA_DIR, 'generations')
/** 旧版单文件布局；首次启动时整体迁移进 GEN_DIR（不解析、不改内容）。 */
const LEGACY_GEN_FILE = join(DATA_DIR, 'generations.jsonl')
/** 文件名 = 该文件首条记录的本地时间，按名字排序即时间顺序；迁移撞名时带 -N 后缀。 */
const GEN_FILE_PREFIX = 'generations-'
const GEN_FILE_RE = /^generations-(\d{8}-\d{6})(?:-\d+)?\.jsonl$/

/** 本地时间 YYYYMMDD-HHmmss（文件名用；本地时区与用户在文件管理器里看到的一致）。 */
function generationStamp(ts) {
  const d = new Date(ts)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

/**
 * 解析一行生成记录；半行写入后紧跟完整记录时尝试恢复后缀。
 * 旧版字段归一化：raw（模型原文）/ cleaned（最终文本）合并为 text（用户最终看到的），
 * 缺 file（所属文件）时补上所在文件名。
 * @param {string} line - 一行 JSON。
 * @param {string} fileName - 所在文件名。
 * @returns {Record<string, unknown> | null}
 */
function parseGenerationLine(line, fileName) {
  let record
  try {
    record = JSON.parse(line)
  } catch {
    for (let start = line.indexOf('{', 1); start !== -1; start = line.indexOf('{', start + 1)) {
      try {
        const candidate = JSON.parse(line.slice(start))
        if (Number.isFinite(candidate?.ts) && typeof candidate.session === 'string' && candidate.session !== '') {
          record = candidate
          break
        }
      } catch { /* 继续寻找完整记录的起点 */ }
    }
  }
  if (record == null || typeof record !== 'object') return null
  if (typeof record.text !== 'string') {
    record.text = typeof record.cleaned === 'string' ? record.cleaned : typeof record.raw === 'string' ? record.raw : ''
  }
  delete record.raw
  delete record.cleaned
  // 死字段：请求层取消硬上限后 maxTokens 恒为 null，新记录不再写；旧记录加载时丢弃（磁盘文件不重写）
  delete record.maxTokens
  if (typeof record.file !== 'string' || record.file === '') record.file = fileName
  return record
}

/** 记录目录里的文件名，按时间升序（旧 → 新）；目录不存在时为空。 */
function listGenerationFiles() {
  let names
  try { names = readdirSync(GEN_DIR) } catch { return [] }
  return names.filter((name) => GEN_FILE_RE.test(name)).sort()
}

/**
 * 目录签名：文件名 + 大小 + mtime。用户在文件管理器里增删文件后签名会变，
 * 查询端点据此重载内存缓存，不必重启。
 */
function generationDirSignature() {
  try {
    return listGenerationFiles()
      .map((name) => {
        const stat = statSync(join(GEN_DIR, name))
        return `${name}:${stat.size}:${Math.trunc(stat.mtimeMs)}`
      })
      .join('|')
  } catch { return '' }
}

/** 解析一个生成记录文件，保留追加顺序。 */
function parseGenerationFile(text, name) {
  const out = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    const record = parseGenerationLine(line, name)
    if (record !== null) out.push(record)
  }
  return out
}

/** 不可读的生成记录文件按空文件处理。 */
function readGenerationFile(name) {
  try { return parseGenerationFile(readFileSync(join(GEN_DIR, name), 'utf8'), name) } catch { return [] }
}

/** 从磁盘加载最近 GEN_MEMORY_LIMIT 条（最近在前）：从最新文件倒着读，跨文件凑数。 */
function loadGenerations() {
  const out = []
  for (const name of listGenerationFiles().reverse()) {
    const records = readGenerationFile(name)
    for (let i = records.length - 1; i >= 0 && out.length < GEN_MEMORY_LIMIT; i--) out.push(records[i])
    if (out.length >= GEN_MEMORY_LIMIT) break
  }
  return out
}

/**
 * 旧版单文件 generations.jsonl → 迁移进 GEN_DIR，文件名取首条记录的时间
 * （首行损坏则取文件 mtime）；目标撞名时带 -N 后缀。只 rename，不解析内容。
 * @returns {boolean} 是否发生了迁移。
 */
function migrateLegacyGenerationFile() {
  if (!existsSync(LEGACY_GEN_FILE)) return false
  mkdirSync(GEN_DIR, { recursive: true })
  let stamp = null
  try {
    const firstLine = readFileSync(LEGACY_GEN_FILE, 'utf8').split('\n').find((line) => line.trim() !== '')
    const ts = firstLine === undefined ? NaN : JSON.parse(firstLine)?.ts
    if (Number.isFinite(ts)) stamp = generationStamp(ts)
  } catch { /* 首行损坏：下面退回 mtime */ }
  if (stamp === null) stamp = generationStamp(statSync(LEGACY_GEN_FILE).mtimeMs)
  let target = join(GEN_DIR, `${GEN_FILE_PREFIX}${stamp}.jsonl`)
  for (let n = 2; existsSync(target); n++) target = join(GEN_DIR, `${GEN_FILE_PREFIX}${stamp}-${n}.jsonl`)
  renameSync(LEGACY_GEN_FILE, target)
  return true
}

/**
 * 列表接口每条记录不带的大字段：点开某条时按 `session + ts` 另取全文。
 * 响应形状仍是每条一个普通对象，只是改带四个字数，面板据此提示「有全文可看」。
 */
const GENERATION_LARGE_FIELDS = ['material', 'systemPrompt', 'rawText', 'reasoningText', 'replayState']

/**
 * 一条生成记录的列表形态：去掉大字段，改带四个字数。
 * 记录不截断后一条长轮次约 60 KB，20 条的列表响应一次可达 1 MB，而面板每次展开都会拉——
 * 内存里仍是完整记录，只在出接口时裁剪。
 * @param {Record<string, unknown>} record - 完整生成记录（不被修改）。
 * @returns {Record<string, unknown>}
 */
export function slimGeneration(record) {
  const slim = { ...record }
  for (const field of GENERATION_LARGE_FIELDS) delete slim[field]
  const chars = (text) => (typeof text === 'string' ? text.length : 0)
  slim.materialChars = chars(record.material)
  slim.systemPromptChars = chars(record.systemPrompt)
  slim.rawTextChars = chars(record.rawText)
  slim.reasoningTextChars = chars(record.reasoningText)
  return slim
}

/** 恢复未写入会话日志的有效记录，按轮去重后返回。 */
async function loadLocalQuips(sessionId, createdAt, limit, isCurrent) {
  const byTurn = new Map()
  for (const name of listGenerationFiles().reverse()) {
    let records
    const path = join(GEN_DIR, name)
    try {
      if (statSync(path).mtimeMs < createdAt) continue
      records = parseGenerationFile(await readFile(path, 'utf8'), name)
    } catch { continue }
    for (let index = records.length - 1; index >= 0 && byTurn.size < limit; index--) {
      const trace = records[index]
      if (trace.session !== sessionId || trace.messageId == null || byTurn.has(trace.turn)) continue
      if ((trace.writeSessionLog === true && trace.recordSeq != null) || !isCurrent(trace)) continue
      byTurn.set(trace.turn, trace)
    }
    if (byTurn.size >= limit) break
  }
  return [...byTurn.values()].reverse()
}

/** 宿主打开目录时要求传入解析后的真实路径。 */
function generationDirectory() {
  try {
    mkdirSync(GEN_DIR, { recursive: true })
    return realpathSync(GEN_DIR)
  } catch {
    return null
  }
}

export function createGenerationStore(ctx) {
  /** 当前写入文件 { name, count }；首次写入时从目录恢复。 */
  let generationSink = null
  // 旧版单文件先整体搬进记录目录（只 rename），再加载；迁移失败不阻塞，旧文件原样保留
  let migratedLegacy = false
  try {
    migratedLegacy = migrateLegacyGenerationFile()
  } catch (error) {
    ctx.logger.warn(`${PLUGIN_TAG}: legacy generation log not migrated (%s): %s`,
      describeError(error).name, describeError(error).message)
  }
  // 内存保留最新记录；用户增删文件后，下次查询时重载。
  let generations = loadGenerations()
  let generationSignature = generationDirSignature()
  ctx.logger.info(`${PLUGIN_TAG}: loaded ${generations.length} generation records from ${listGenerationFiles().length} file(s)${migratedLegacy ? ' (legacy file migrated)' : ''}`)

  /** 当前写入文件：接着目录里最新的文件写（不足 GEN_FILE_LIMIT 条），否则下一条新建。 */
  function resolveGenerationSink() {
    const latest = listGenerationFiles().at(-1)
    if (latest !== undefined) {
      const count = readGenerationFile(latest).length
      if (count < GEN_FILE_LIMIT) return { name: latest, count }
    }
    return { name: null, count: GEN_FILE_LIMIT }
  }

  /**
   * 追加一条生成记录：写进当前文件，写满就换一个新文件（文件名 = 这条记录的时间）。
   * 磁盘只追加、不重写；内存只留最近 GEN_MEMORY_LIMIT 条。
   * 落盘失败必须可见——它和会话日志写入失败一样，是「用户要的数据没写进去」。
   * @param {Record<string, unknown>} record - 完整生成过程；写入前补上 file（所属文件名）。
   */
  function recordGeneration(record) {
    try {
      mkdirSync(GEN_DIR, { recursive: true })
      generationSink ??= resolveGenerationSink()
      if (generationSink.name === null || generationSink.count >= GEN_FILE_LIMIT) {
        generationSink = { name: `${GEN_FILE_PREFIX}${generationStamp(record.ts)}.jsonl`, count: 0 }
      }
      record.file = generationSink.name
      appendFileSync(join(GEN_DIR, generationSink.name), `${JSON.stringify(record)}\n`)
      generationSink.count += 1
      generations.unshift(record)
      if (generations.length > GEN_MEMORY_LIMIT) generations.length = GEN_MEMORY_LIMIT
      generationSignature = generationDirSignature()
    } catch (error) {
      ctx.logger.warn(`${PLUGIN_TAG}: generation log append failed (%s): %s`,
        describeError(error).name, describeError(error).message)
    }
  }

  /** 目录变了（用户在文件管理器里增删文件）就从磁盘重载内存缓存；写入游标一并重解析。 */
  function reconcileGenerations() {
    const signature = generationDirSignature()
    if (signature === generationSignature) return
    generations = loadGenerations()
    generationSignature = signature
    generationSink = null
  }

  return {
    record: recordGeneration,
    recent() {
      reconcileGenerations()
      return generations
    },
    loadLocalQuips,
    directory: generationDirectory,
  }
}
