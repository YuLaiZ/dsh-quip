#!/usr/bin/env node
/**
 * 清除 dsh-quip 的旧版大肥鱼碎碎念记录（一次性迁移工具，record 格式重置为 v1 时用过）。
 *
 * 做两件事：
 *  1. 会话日志里不是当前格式的 `plugin:dsh-quip/quip` record → 原地替换为 `plugin:dsh-quip/purged`
 *     空记录，外层 seq / time 保留。DSH 读回要求每个事件的 seq 严格等于行号，直接删行会让会话
 *     打不开，所以只能原位清空内容。当前格式（`data.v === 1` 且 `message.content` 是数组）保留。
 *  2. 插件自有的生成过程记录（旧版单文件 `generations.jsonl`、新版目录 `generations/`）→ 整体移入备份。
 *
 * 先备份原文件；重写后再解压读一遍，逐字节核对预期明文和 seq 连续性。
 *
 * 关键：DSH 的会话日志是**多帧** zstd 文件，第一帧必须恰好只有 session header 那一行。
 * 所以重写时必须把 header 行和其余内容**分别压成两帧**再拼接；用单次 `zstd -c` 把整个文件
 * 压成一帧会让 DSH 判读失败（first frame is not exactly one header line），随后该会话
 * 会被静默跳过并从工作区列表里消失。写完必须校验帧结构，不能只校验行数。
 *
 * 用法（必须先退出 DSH）：
 *   node scripts/purge-legacy-records.mjs --dry-run          # 默认只报告
 *   node scripts/purge-legacy-records.mjs --apply            # 执行
 *   可选：--sessions-root <dir>  --data-dir <dir>  --no-backup
 */
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { collectLogs, replaceFile, requireDirectory, writeBackup } from './maintenance-files.mjs'
import { decompressLog, packSession, validateSessionPlaintext, verifySessionPack } from './session-zstd.mjs'

const QUIP_TYPE = 'plugin:dsh-quip/quip'
const PURGED_TYPE = 'plugin:dsh-quip/purged'

const isCurrent = (data) => data?.v === 1 && Array.isArray(data.message?.content)

export const purgeRecords = (plaintext) => {
  let purged = 0
  let kept = 0
  let unchangedStart = 0
  const chunks = []
  for (let start = validateSessionPlaintext(plaintext); start < plaintext.length;) {
    const newline = plaintext.indexOf(10, start)
    const end = newline === -1 ? plaintext.length : newline + 1
    const event = JSON.parse(plaintext.subarray(start, end).toString('utf8'))
    if (event?.type === QUIP_TYPE) {
      if (isCurrent(event.data)) kept += 1
      else {
        purged += 1
        const { seq, time } = event
        if (!Number.isFinite(time)) throw new Error(`legacy record at seq ${seq} must have a finite numeric time`)
        const placeholder = JSON.stringify({ type: PURGED_TYPE, seq, time, data: {}, ignorable: true })
        chunks.push(plaintext.subarray(unchangedStart, start), Buffer.from(placeholder))
        unchangedStart = newline === -1 ? end : newline
      }
    }
    start = end
  }
  chunks.push(plaintext.subarray(unchangedStart))
  return { plaintext: purged === 0 ? plaintext : Buffer.concat(chunks), purged, kept }
}

export const purgeLog = (file, { dryRun = true, backupFile } = {}) => {
  const original = readFileSync(file)
  const { plaintext, purged, kept } = purgeRecords(decompressLog(original))
  if (purged > 0 && !dryRun) {
    const rebuilt = packSession(plaintext)
    if (backupFile !== undefined) writeBackup(backupFile, original)
    replaceFile(file, '.purge-tmp', rebuilt, (tmp) => verifySessionPack(readFileSync(tmp), plaintext))
  }
  return { file, purged, kept }
}

const main = () => {
  const { values } = parseArgs({ options: {
    'dry-run': { type: 'boolean' },
    apply: { type: 'boolean' },
    'no-backup': { type: 'boolean' },
    'sessions-root': { type: 'string' },
    'data-dir': { type: 'string' },
  } })
  const dryRun = !values.apply || values['dry-run'] === true
  requireDirectory(values['sessions-root'], '--sessions-root')
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const sessionsRoot = values['sessions-root'] ?? join(dshHome, 'sessions')
  const dataDir = values['data-dir'] ?? join(dshHome, 'quip')
  const backupRoot = join(dshHome, 'quip-purge-backup', new Date().toISOString().replace(/[:.]/g, '-'))
  const files = collectLogs(sessionsRoot)
  let totalPurged = 0
  let totalKept = 0
  let failed = 0
  for (const file of files) {
    try {
      const backupFile = values['no-backup'] ? undefined : join(backupRoot, relative(dirname(sessionsRoot), file))
      const { purged, kept } = purgeLog(file, { dryRun, backupFile })
      totalPurged += purged
      totalKept += kept
      if (purged > 0) console.log(`${dryRun ? '[dry-run] ' : ''}${relative(sessionsRoot, file)}: purged ${purged}, kept ${kept}`)
    } catch (error) {
      failed += 1
      console.error(`${file} | FAILED: ${error.message}`)
    }
  }

  // 会话扫描全部成功后，再整体移走生成记录。
  let moved = 0
  if (failed === 0) {
    for (const name of ['generations.jsonl', 'generations']) {
      const genPath = join(dataDir, name)
      if (!existsSync(genPath)) continue
      if (dryRun) { console.log(`[dry-run] would remove ${genPath}`); continue }
      if (!values['no-backup']) mkdirSync(backupRoot, { recursive: true })
      const target = values['no-backup'] ? genPath + '.trash' : join(backupRoot, name)
      if (existsSync(target)) throw new Error(`refusing to overwrite ${target}`)
      renameSync(genPath, target)
      moved += 1
      console.log(`removed ${genPath}`)
    }
  }

  console.log('')
  console.log(`${dryRun ? '[dry-run] ' : ''}scanned ${files.length} session logs: purged ${totalPurged} legacy records, kept ${totalKept} current records, ${failed} failed`)
  if (!dryRun && !values['no-backup'] && (totalPurged > 0 || moved > 0)) console.log(`backup: ${backupRoot}`)
  if (failed > 0) process.exitCode = 1
}

if (fileURLToPath(import.meta.url) === process.argv[1]) main()
