#!/usr/bin/env node
/**
 * 修复被“整文件重压成单一 zstd 帧”破坏的 DSH 会话日志（一次性运维脚本）。
 *
 * 背景：DSH 的会话日志是**多帧** zstd 文件，第一帧必须**恰好只有 session header 那一行**，
 * 之后每个持久化批次追加一帧。若有工具把整个文件解压、改内容后用 `zstd -c` 一次压回去，
 * header 和所有事件就被压进同一帧。DSH 扫描会话时会在这个断言上失败：
 *   corrupt Zstandard session log: first frame is not exactly one header line
 * 该会话随即被静默跳过（不报错、不纳入索引），之后任意一次工作区写入都会把它当作
 * “不再归属”从 sessionIds 里剪掉，界面上就表现为会话消失（文件其实还在）。
 *
 * 本脚本只重新打包帧结构：帧 1 = header 行、帧 2 = 其余全部内容，并逐字节校验明文未变。
 * 不修改任何事件内容，也不删除任何行。
 *
 * 用法（必须先退出 DSH）：
 *   node scripts/repair-zstd-frames.mjs --dry-run   # 默认只体检，报告哪些文件需要修
 *   node scripts/repair-zstd-frames.mjs --apply     # 执行修复
 *   可选：--sessions-root <dir>  --no-backup
 *
 * 为什么要求退出 DSH：工作区账本在 DSH 内存里，替换文件后它不会重新索引；
 * 而且运行中的会话仍可能继续 append，重启一次再修最稳。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { collectLogs, replaceFile, requireDirectory, writeBackup } from './maintenance-files.mjs'
import { completeFrames, decompressFrame, decompressHeaderFrame, decompressLog, packSession, verifySessionPack } from './session-zstd.mjs'

export { scanFrames, headerFrameOk } from './session-zstd.mjs'

export const inspect = (file) => {
  let frameCount = 0
  try {
    const buffer = readFileSync(file)
    const frames = completeFrames(buffer)
    frameCount = frames.length
    decompressHeaderFrame(buffer, frames[0])
    for (const frame of frames.slice(1)) decompressFrame(buffer, frame)
    return { ok: true, reason: '', frames: frameCount }
  } catch (error) {
    return { ok: false, reason: error.message, frames: frameCount }
  }
}

export const repack = (original) => {
  const plaintext = decompressLog(original)
  const rebuilt = packSession(plaintext)
  verifySessionPack(rebuilt, plaintext)
  return { rebuilt, plaintext }
}

export const repairLog = (file, { backupFile } = {}) => {
  const original = readFileSync(file)
  const { rebuilt, plaintext } = repack(original)
  if (backupFile !== undefined) writeBackup(backupFile, original)
  replaceFile(file, '.repair-tmp', rebuilt, (tmp) => verifySessionPack(readFileSync(tmp), plaintext))
  return { frames: 2, originalBytes: original.length, rebuiltBytes: rebuilt.length }
}

const main = () => {
  const { values } = parseArgs({ options: {
    'dry-run': { type: 'boolean' },
    apply: { type: 'boolean' },
    'no-backup': { type: 'boolean' },
    'sessions-root': { type: 'string' },
  } })
  const dryRun = !values.apply || values['dry-run'] === true
  requireDirectory(values['sessions-root'], '--sessions-root')
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const sessionsRoot = values['sessions-root'] ?? join(dshHome, 'sessions')
  const backupRoot = join(dshHome, 'zstd-frame-repair-backup', new Date().toISOString().replace(/[:.]/g, '-'))
  const files = collectLogs(sessionsRoot)
  let broken = 0
  let repaired = 0
  let failed = 0
  for (const file of files) {
    const result = inspect(file)
    if (result.ok) continue
    broken += 1
    const label = relative(sessionsRoot, file)
    if (dryRun) {
      console.log(`[dry-run] ${label} | ${result.reason}`)
      continue
    }
    try {
      const backupFile = values['no-backup'] ? undefined : join(backupRoot, label)
      const { frames, originalBytes, rebuiltBytes } = repairLog(file, { backupFile })
      repaired += 1
      console.log(`${label} | repaired: ${originalBytes} -> ${rebuiltBytes} bytes, ${frames} frames`)
    } catch (error) {
      failed += 1
      console.error(`${label} | FAILED: ${error.message}`)
    }
  }
  console.log('')
  console.log(`${dryRun ? '[dry-run] ' : ''}scanned ${files.length} session logs: ${broken} need repair, ${repaired} repaired, ${failed} failed`)
  if (repaired > 0 && !values['no-backup']) console.log(`backup: ${backupRoot}`)
  if (failed > 0) process.exitCode = 1
}

if (fileURLToPath(import.meta.url) === process.argv[1]) main()
