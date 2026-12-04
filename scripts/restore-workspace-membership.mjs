#!/usr/bin/env node
/**
 * 把“磁盘上有会话文件、但不在任何工作区账本里且未归档”的会话重新挂回所属工作区。
 *
 * 背景：DSH 的工作区记录（~/.dsh/storages/workspace.json 的 tables.workspaces[*].sessionIds）
 * 是界面列表的唯一来源。会话一旦因会话文件判读失败而不在内存索引里，任意一次工作区写入
 * （新建会话、改名等）都会把它当作“不再归属”剪掉。文件本身不会删，但界面上就消失了。
 *
 * 本脚本按会话 header 里的 cwd 找到所属工作区，把缺失的 id 补回 sessionIds 末尾，
 * 并写回同一份 JSON（2 空格缩进 + 末尾换行，与 DSH 的存储格式一致）。
 *
 * 前提：DSH 必须已退出。工作区记录在 DSH 内存里，运行中改文件会被它下一次写入覆盖。
 *
 * 用法：
 *   node scripts/restore-workspace-membership.mjs --dry-run   # 默认只报告差异
 *   node scripts/restore-workspace-membership.mjs --apply    # 执行
 *   可选：--sessions-root <dir>  --storage <workspace.json 路径>  --only-workspace <路径>  --no-backup
 *
 * 写回前会把原 workspace.json 备份到 ~/.dsh/workspace-restore-backup/<时间戳>/。
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { collectLogs, replaceFile, writeBackup } from './maintenance-files.mjs'
import { decompressLog, headerFrameOk } from './session-zstd.mjs'

export const hasUserMessage = (events) => events.split('\n').some((line) => {
  let event
  try { event = JSON.parse(line) } catch { return false }
  return event?.type === 'user/message' && event.data?.source?.kind === 'user'
})

/** 空会话没有真人输入，不加入工作区列表。 */
export const readSummary = (file) => {
  const plaintext = decompressLog(readFileSync(file))
  const headerEnd = plaintext.indexOf(10) + 1
  const headerLine = plaintext.subarray(0, headerEnd)
  if (!headerFrameOk(headerLine)) throw new Error('first plaintext line is not a complete session header')
  const header = JSON.parse(headerLine.toString('utf8'))
  return { header, hasUserMessage: hasUserMessage(plaintext.subarray(headerEnd).toString('utf8')) }
}

export const restoreMembership = ({ storage, sessionsRoot, onlyWorkspace, dryRun = true, backupFile }) => {
  const original = readFileSync(storage)
  const document = JSON.parse(original.toString('utf8'))
  if (document?.unit?.name !== 'workspace') throw new Error(`${storage}: not a workspace storage document`)
  const workspaces = document.tables?.workspaces ?? {}
  const archived = new Set(document.global?.archivedSessionIds ?? [])
  const accounted = new Set()
  // 用账本里所有工作区的原始路径精确匹配 cwd，不检查路径是否仍存在。
  const byPath = new Map()
  for (const [workspaceId, record] of Object.entries(workspaces)) {
    for (const sessionId of record.sessionIds ?? []) accounted.add(sessionId)
    byPath.set(record.path, workspaceId)
  }

  const files = collectLogs(sessionsRoot)
  let orphaned = 0
  let emptyShells = 0
  const assignments = []
  const unresolved = []
  for (const file of files) {
    const sessionId = basename(dirname(file))
    // 子代理会话（无 session- 前缀）本就不进账本，跳过。
    if (!sessionId.startsWith('session-') || accounted.has(sessionId) || archived.has(sessionId)) continue
    orphaned += 1
    let summary
    try { summary = readSummary(file) } catch (error) {
      unresolved.push({ sessionId, reason: `header unreadable: ${error.message}` })
      continue
    }
    const { header, hasUserMessage: hasMessage } = summary
    if (!hasMessage) {
      emptyShells += 1
      continue
    }
    const workspaceId = header.cwd === undefined ? undefined : byPath.get(header.cwd)
    if (workspaceId === undefined) {
      unresolved.push({ sessionId, reason: `no workspace owns cwd ${JSON.stringify(header.cwd)}` })
      continue
    }
    const record = workspaces[workspaceId]
    if (onlyWorkspace !== undefined && record.path !== onlyWorkspace) continue
    if (!dryRun) {
      record.sessionIds = [...(record.sessionIds ?? []), sessionId]
      record.updatedAt = new Date().toISOString()
    }
    accounted.add(sessionId)
    assignments.push({ sessionId, path: record.path })
  }

  if (!dryRun && assignments.length > 0) {
    if (backupFile !== undefined) writeBackup(backupFile, original)
    const expected = Buffer.from(`${JSON.stringify(document, null, 2)}\n`)
    replaceFile(storage, '.restore-tmp', expected, (tmp) => {
      const actual = readFileSync(tmp)
      if (!actual.equals(expected) || JSON.parse(actual.toString('utf8'))?.unit?.name !== 'workspace') {
        throw new Error('refusing to write: workspace document verification failed')
      }
    })
  }
  return { scanned: files.length, orphaned, emptyShells, assignments, unresolved }
}

const main = () => {
  const { values } = parseArgs({ options: {
    'dry-run': { type: 'boolean' },
    apply: { type: 'boolean' },
    'no-backup': { type: 'boolean' },
    'sessions-root': { type: 'string' },
    storage: { type: 'string' },
    'only-workspace': { type: 'string' },
  } })
  const dryRun = !values.apply || values['dry-run'] === true
  const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  const backupRoot = join(dshHome, 'workspace-restore-backup', new Date().toISOString().replace(/[:.]/g, '-'))
  const backupFile = values['no-backup'] ? undefined : join(backupRoot, 'workspace.json.before-restore')
  const { scanned, orphaned, emptyShells, assignments, unresolved } = restoreMembership({
    storage: values.storage ?? join(dshHome, 'storages', 'workspace.json'),
    sessionsRoot: values['sessions-root'] ?? join(dshHome, 'sessions'),
    onlyWorkspace: values['only-workspace'],
    dryRun,
    backupFile,
  })
  const prefix = dryRun ? '[dry-run] ' : ''
  const restoredByPath = new Map()
  for (const { sessionId, path } of assignments) {
    console.log(`${prefix}${sessionId} -> ${path}`)
    restoredByPath.set(path, (restoredByPath.get(path) ?? 0) + 1)
  }
  for (const item of unresolved) console.error(`cannot restore ${item.sessionId}: ${item.reason}`)
  if (!dryRun && assignments.length > 0 && backupFile !== undefined) console.log(`backup: ${backupRoot}`)

  console.log('')
  console.log(`${prefix}scanned ${scanned} session logs: ${orphaned} unaccounted, ${emptyShells} empty shells skipped, ${assignments.length} ${dryRun ? 'would restore' : 'restored'}, ${unresolved.length} unresolved`)
  if (!dryRun) {
    for (const [path, count] of restoredByPath) console.log(`  ${path}: +${count}`)
  }
  if (unresolved.length > 0) process.exitCode = 1
}

if (fileURLToPath(import.meta.url) === process.argv[1]) main()
