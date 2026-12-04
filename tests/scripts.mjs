import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { collectLogs } from '../scripts/maintenance-files.mjs'
import { purgeLog } from '../scripts/purge-legacy-records.mjs'
import { headerFrameOk, inspect, repairLog, repack, scanFrames } from '../scripts/repair-zstd-frames.mjs'
import { hasUserMessage, restoreMembership } from '../scripts/restore-workspace-membership.mjs'
import { verifySessionPack } from '../scripts/session-zstd.mjs'

const jsonLine = (value) => JSON.stringify(value) + '\n'
const headerFor = (cwd) => jsonLine({ type: 'session', cwd })
const header = headerFor('/fixture/workspace')
const userData = { source: { kind: 'user' }, content: [{ type: 'text', text: '测试输入' }] }
const userEvent = jsonLine({ data: userData, seq: 0, type: 'user/message' })
const legacyEvent = jsonLine({ type: 'plugin:dsh-quip/quip', seq: 1, time: 123, data: { v: 0 } })
const currentEvent = '{ "type": "plugin:dsh-quip/quip", "seq": 2, "data": {"v":1,"message":{"content":[]}} }'
const purgedEvent = jsonLine({ type: 'plugin:dsh-quip/purged', seq: 1, time: 123, data: {}, ignorable: true })
const compress = (value) => zstdCompressSync(Buffer.from(value))
const framed = (...parts) => Buffer.concat(parts.map(compress))
const withBadChecksum = (plaintext) => {
  const frame = zstdCompressSync(Buffer.from(plaintext), { params: { [constants.ZSTD_c_checksumFlag]: 1 } })
  assert.ok(frame[4] & 4, '夹具包含内容校验和')
  frame[frame.length - 1] ^= 1
  return frame
}
const merged = framed(header + userEvent + legacyEvent + currentEvent)
const original = framed(header, userEvent, legacyEvent + currentEvent)

const writeFixture = (file, data) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, data)
}

const sessionFile = (home, id) => join(home, 'sessions', id, 'session.v1.jsonl.zstd')

const runNode = (home, args) => {
  const result = spawnSync(process.execPath, args, {
    cwd: home,
    env: { ...process.env, DSH_HOME: home, HOME: home, USERPROFILE: home },
    encoding: 'utf8',
  })
  assert.ifError(result.error)
  assert.equal(result.signal, null)
  return result
}

const scriptUrl = (name) => new URL(`../scripts/${name}.mjs`, import.meta.url)
const scriptArgs = (name, args) => [fileURLToPath(scriptUrl(name)), ...args]
const runNodeExpectSuccess = (home, args) => {
  const result = runNode(home, args)
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  return result.stdout
}
const runCli = (home, name, ...args) => runNodeExpectSuccess(home, scriptArgs(name, args))
const runCliExpectFail = (home, name, ...args) => {
  const result = runNode(home, scriptArgs(name, args))
  assert.equal(result.status, 1, result.stderr || result.stdout)
  assert.ok(result.stderr.trim(), 'CLI failure reports an error on stderr')
  return result
}

const assertTwoFrames = (buffer, expectedHeader, expectedRest) => {
  const { frames, tornStart } = scanFrames(buffer)
  assert.equal(tornStart, undefined)
  assert.equal(frames.length, 2)
  assert.equal(frames[0].start, 0)
  assert.equal(frames[0].end, frames[1].start)
  assert.equal(frames[1].end, buffer.length)
  for (const [index, expected] of [expectedHeader, expectedRest].entries()) {
    const { start, end } = frames[index]
    assert.ok(buffer[start + 4] & 4, '帧应启用内容校验和')
    assert.deepEqual(zstdDecompressSync(buffer.subarray(start, end)), Buffer.from(expected))
  }
}

const assertRenameFailureCleans = (file, suffix, run) => {
  const tmp = file + suffix
  const original = readFileSync(file)
  const rename = fs.renameSync
  fs.renameSync = (from, to) => {
    if (from === tmp && to === file) {
      assert.ok(readFileSync(tmp).length > 0)
      throw new Error('injected rename failure')
    }
    return rename(from, to)
  }
  syncBuiltinESMExports()
  try {
    assert.throws(run, /injected rename failure/)
    assert.ok(!existsSync(tmp))
    assert.deepEqual(readFileSync(file), original)
  } finally {
    fs.renameSync = rename
    syncBuiltinESMExports()
  }
}

const testFrames = () => {
  assert.deepEqual(scanFrames(merged), { frames: [{ start: 0, end: merged.length }] })
  assert.equal(scanFrames(original).frames.length, 3)
  assert.equal(scanFrames(framed(header, userEvent)).frames.length, 2)
  assert.equal(headerFrameOk(Buffer.from(header)), true)
  for (const line of [header + userEvent, userEvent, '{}\n', 'null\n', 'bad json\n', header.trimEnd(), '\n']) {
    assert.equal(headerFrameOk(Buffer.from(line)), false)
  }

  const tail = compress(userEvent)
  for (const length of [1, 4, 5, tail.length - 1]) {
    const truncated = Buffer.concat([original, tail.subarray(0, length)])
    const { frames, tornStart } = scanFrames(truncated)
    assert.equal(frames.length, 3)
    assert.equal(tornStart, original.length)
    assert.throws(() => repack(truncated), /truncated zstd frame/)
  }
  assert.throws(() => scanFrames(Buffer.concat([original, Buffer.from('junk')])), /invalid frame magic/)

  const { rebuilt, plaintext } = repack(merged)
  assert.deepEqual(plaintext, Buffer.from(header + userEvent + legacyEvent + currentEvent))
  assertTwoFrames(rebuilt, header, userEvent + legacyEvent + currentEvent)
  assertTwoFrames(repack(framed(header)).rebuilt, header, '')
  assert.throws(() => verifySessionPack(rebuilt, Buffer.concat([plaintext, Buffer.from('\n')])), /plaintext changed/)
  assert.throws(() => verifySessionPack(original, plaintext), /expected 2 zstd frames/)
  assert.throws(() => verifySessionPack(framed(header + userEvent, legacyEvent + currentEvent), plaintext), /first frame/)
  assert.throws(() => verifySessionPack(framed(userEvent, legacyEvent), Buffer.from(userEvent + legacyEvent)), /first frame/)
  assert.throws(() => repack(framed(header, legacyEvent)), /seq not contiguous/)
  assert.throws(() => verifySessionPack(framed(header, legacyEvent), Buffer.from(header + legacyEvent)), /seq not contiguous/)
}

const testPurge = (home) => {
  const file = sessionFile(home, 'session-purge')
  const backupFile = join(home, 'backup', 'original.zstd')
  const generations = join(home, 'quip', 'generations.jsonl')
  writeFixture(file, original)
  writeFixture(generations, 'old generation\n')
  assert.match(runCli(home, 'purge-legacy-records'), /\[dry-run\].*purged 1/)
  assert.match(runCli(home, 'purge-legacy-records', '--apply', '--dry-run'), /\[dry-run\].*purged 1/)
  assert.ok(existsSync(generations))
  assert.deepEqual(readFileSync(file), original)
  assert.deepEqual(purgeLog(file, { backupFile }), { file, purged: 1, kept: 1 })
  assert.ok(!existsSync(backupFile))
  assertRenameFailureCleans(file, '.purge-tmp', () => purgeLog(file, { dryRun: false }))
  assert.match(runCli(home, 'purge-legacy-records', '--apply'), /purged 1, kept 1/)
  const backupRoot = join(home, 'quip-purge-backup')
  const [timestamp] = readdirSync(backupRoot)
  const backupDir = join(backupRoot, timestamp)
  assert.deepEqual(readFileSync(sessionFile(backupDir, 'session-purge')), original)
  assert.equal(readFileSync(join(backupDir, 'generations.jsonl'), 'utf8'), 'old generation\n')
  assert.ok(!existsSync(generations))
  assertTwoFrames(readFileSync(file), header, userEvent + purgedEvent + currentEvent)
  assert.ok(!existsSync(file + '.purge-tmp'))
  assert.deepEqual(purgeLog(file, { dryRun: false }), { file, purged: 0, kept: 1 })
}

const testPurgeFailures = (home) => {
  const badFile = sessionFile(home, 'session-bad')
  const goodFile = sessionFile(home, 'session-good')
  const withoutTime = jsonLine({ type: 'plugin:dsh-quip/quip', seq: 2, data: { v: 0 } })
  // 先遇到一条能替换的记录，再遇到缺 time 的旧记录，整个坏文件应保持原样。
  const badLog = framed(header, userEvent + legacyEvent + withoutTime)
  writeFixture(badFile, badLog)
  writeFixture(goodFile, original)
  const generations = join(home, 'quip', 'generations.jsonl')
  writeFixture(generations, 'old generation\n')

  for (const mode of ['--dry-run', '--apply']) {
    const { stdout, stderr } = runCliExpectFail(home, 'purge-legacy-records', mode)
    assert.ok(stderr.includes(badFile), '失败输出标出坏文件路径')
    assert.match(stderr, /legacy record at seq 2 must have a finite numeric time/)
    assert.match(stdout, /session-good.*purged 1, kept 1/)
    assert.match(stdout, /scanned 2 session logs: purged 1 legacy records, kept 1 current records, 1 failed/)
    assert.deepEqual(readFileSync(badFile), badLog, '坏文件保持原字节，未写入占位行')
    assert.ok(!existsSync(badFile + '.purge-tmp'))
    assert.equal(readFileSync(generations, 'utf8'), 'old generation\n', '部分清理失败时保留生成记录')
    if (mode === '--dry-run') assert.deepEqual(readFileSync(goodFile), original)
    else assertTwoFrames(readFileSync(goodFile), header, userEvent + purgedEvent + currentEvent)
  }

  const malformed = framed(header, userEvent + legacyEvent + '{"seq":\n')
  writeFixture(badFile, malformed)
  assert.throws(() => purgeLog(badFile), /invalid JSON at line 4 \(seq 2\)/)
  const { stderr } = runCliExpectFail(home, 'purge-legacy-records', '--apply')
  assert.match(stderr, /session-bad.*invalid JSON at line 4 \(seq 2\)/)
  assert.deepEqual(readFileSync(badFile), malformed)
}

const testRepair = (home) => {
  const file = sessionFile(home, 'session-repair')
  writeFixture(file, merged)
  assert.equal(inspect(file).ok, false)
  assert.match(runCli(home, 'repair-zstd-frames'), /\[dry-run\].*first frame/)
  assert.deepEqual(readFileSync(file), merged)
  assertRenameFailureCleans(file, '.repair-tmp', () => repairLog(file))
  assert.match(runCli(home, 'repair-zstd-frames', '--apply'), /1 repaired, 0 failed/)
  const backupRoot = join(home, 'zstd-frame-repair-backup')
  const [timestamp] = readdirSync(backupRoot)
  assert.deepEqual(readFileSync(join(backupRoot, timestamp, 'session-repair', 'session.v1.jsonl.zstd')), merged)
  assertTwoFrames(readFileSync(file), header, userEvent + legacyEvent + currentEvent)
  assert.deepEqual(inspect(file), { ok: true, reason: '', frames: 2 })
  assert.ok(!existsSync(file + '.repair-tmp'))

  const truncated = readFileSync(file).subarray(0, -1)
  const badChecksum = Buffer.concat([compress(header), withBadChecksum(userEvent + legacyEvent + currentEvent)])
  assert.equal(scanFrames(badChecksum).frames.length, 2, '校验和错误的文件仍有两个完整帧')
  for (const [badLog, reason] of [[truncated, /truncated zstd frame/], [badChecksum, /checksum/i]]) {
    writeFileSync(file, badLog)
    const report = inspect(file)
    assert.equal(report.ok, false)
    assert.match(report.reason, reason)
    assert.match(runCli(home, 'repair-zstd-frames'), reason)
    assert.throws(() => repairLog(file), reason)
    const { stdout, stderr } = runCliExpectFail(home, 'repair-zstd-frames', '--apply')
    assert.match(stderr, /session-repair.*FAILED/)
    assert.match(stderr, reason)
    assert.match(stdout, /1 need repair, 0 repaired, 1 failed/)
    assert.deepEqual(readFileSync(file), badLog)
    assert.ok(!existsSync(file + '.repair-tmp'))
  }
  writeFileSync(file, Buffer.concat([original, Buffer.from('junk')]))
  assert.match(inspect(file).reason, /invalid frame magic/)
}

const testRestore = (home) => {
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const alias = join(home, 'workspace-link')
  symlinkSync(workspace, alias, 'junction')
  const storedPath = alias + '/'
  const header = headerFor(workspace + '/')
  const fakeUser = jsonLine({ type: 'user/message', data: { source: { kind: 'agent' }, nested: { kind: 'user' } } })
  assert.ok(hasUserMessage(userEvent))
  assert.ok(hasUserMessage(jsonLine({ type: 'user/message', data: userData })))
  assert.equal(hasUserMessage(fakeUser + 'invalid ' + userEvent), false)
  assert.equal(hasUserMessage(jsonLine({ data: { type: 'user/message', ...userData } })), false)

  const storage = join(home, 'storages', 'workspace.json')
  const opts = { storage, sessionsRoot: join(home, 'sessions'), onlyWorkspace: workspace + '/' }
  const document = {
    unit: { name: 'workspace' },
    tables: { workspaces: {
      main: { path: storedPath, sessionIds: ['session-accounted'] },
      other: { path: '/fixture/other', sessionIds: [] },
    } },
    global: { archivedSessionIds: ['session-archived'] },
  }
  const before = jsonLine(document)
  writeFixture(storage, before)
  for (const id of ['session-missing', 'session-accounted', 'session-archived', 'agent-child']) {
    writeFixture(sessionFile(home, id), framed(id === 'session-archived' ? headerFor(alias) : header, userEvent))
  }
  writeFixture(sessionFile(home, 'session-empty'), framed(header))
  writeFixture(sessionFile(home, 'session-other'), framed(headerFor('/fixture/other'), userEvent))
  const report = restoreMembership(opts)
  const { assignments, ...counts } = report
  assert.deepEqual(counts, {
    scanned: 6, orphaned: 4, emptyShells: 1, archivedRestored: 1, needsRepair: 0, unresolved: [],
  })
  assert.deepEqual(new Set(assignments.map(({ sessionId, path }) => {
    assert.equal(path, storedPath)
    return sessionId
  })), new Set(['session-archived', 'session-missing']))
  assert.match(runCli(home, 'restore-workspace-membership', '--only-workspace', workspace + '/'), /2 would restore \(1 archived\)/)
  assert.equal(readFileSync(storage, 'utf8'), before)
  assertRenameFailureCleans(storage, '.restore-tmp', () => restoreMembership({ ...opts, dryRun: false }))

  assert.match(runCli(home, 'restore-workspace-membership', '--apply', '--only-workspace', alias), /2 restored \(1 archived\)/)
  const backupRoot = join(home, 'workspace-restore-backup')
  const [timestamp] = readdirSync(backupRoot)
  assert.equal(readFileSync(join(backupRoot, timestamp, 'workspace.json.before-restore'), 'utf8'), before)
  const raw = readFileSync(storage, 'utf8')
  const after = JSON.parse(raw)
  assert.equal(raw, JSON.stringify(after, null, 2) + '\n')
  const updatedAt = after.tables.workspaces.main.updatedAt
  assert.equal(new Date(updatedAt).toISOString(), updatedAt)
  document.tables.workspaces.main.sessionIds.push(...assignments.map(({ sessionId }) => sessionId))
  document.tables.workspaces.main.updatedAt = updatedAt
  assert.deepEqual(after, document)
  assert.deepEqual(restoreMembership(opts).assignments, [])
  assert.ok(!existsSync(storage + '.restore-tmp'))

  // 已不存在的目录在账本与会话日志尾斜杠不一致时同样归一化匹配
  const goneStorage = join(home, 'storages', 'workspace-gone.json')
  writeFixture(goneStorage, jsonLine({
    unit: { name: 'workspace' },
    tables: { workspaces: { gone: { path: '/fixture/gone-dir/', sessionIds: [] } } },
  }))
  const goneSessions = join(home, 'sessions-gone')
  writeFixture(join(goneSessions, 'bucket', 'session-gone', 'session.v4.jsonl.zstd'), framed(headerFor('/fixture/gone-dir'), userEvent))
  const goneReport = restoreMembership({ storage: goneStorage, sessionsRoot: goneSessions })
  assert.deepEqual(goneReport.unresolved, [])
  assert.deepEqual(goneReport.assignments.map(({ sessionId, path }) => ({ sessionId, path })), [
    { sessionId: 'session-gone', path: '/fixture/gone-dir/' },
  ])
}

const testRestoreFailure = (home) => {
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const storage = join(home, 'storages', 'workspace.json')
  const before = jsonLine({
    unit: { name: 'workspace' },
    tables: { workspaces: { main: { path: workspace, sessionIds: [] } } },
  })
  writeFixture(storage, before)
  const file = sessionFile(home, 'session-corrupt')
  // 压缩字节有效，但 header 与事件被错误地压在同一帧，宿主无法按首帧读 header。
  const badLog = framed(headerFor(workspace) + userEvent)
  assert.equal(scanFrames(badLog).frames.length, 1)
  writeFixture(file, badLog)
  const report = restoreMembership({ storage, sessionsRoot: join(home, 'sessions') })
  assert.deepEqual(report.assignments, [])
  assert.equal(report.needsRepair, 1)
  assert.equal(report.unresolved[0]?.sessionId, 'session-corrupt')

  for (const mode of ['--dry-run', '--apply']) {
    const { stdout, stderr } = runCliExpectFail(home, 'restore-workspace-membership', mode)
    assert.ok(stderr.includes(file), '失败输出标出损坏的单帧文件')
    assert.match(stderr, /first frame is not exactly one session header line/)
    assert.match(stderr, /run repair-zstd-frames\.mjs first/)
    assert.match(stdout, /0 (?:would restore|restored) \(0 archived\), 1 unresolved \(1 need repair\)/)
    assert.equal(readFileSync(storage, 'utf8'), before, '损坏会话未补回账本')
    assert.deepEqual(readFileSync(file), badLog)
    assert.ok(!existsSync(storage + '.restore-tmp'))
  }
}

const scripts = ['purge-legacy-records', 'repair-zstd-frames', 'restore-workspace-membership']
const testInvalidPaths = (home) => {
  const missing = join(home, 'missing')
  const regularFile = join(home, 'regular-file')
  writeFixture(regularFile, '')
  for (const script of scripts) {
    const options = script === 'restore-workspace-membership'
      ? ['--sessions-root', '--only-workspace']
      : ['--sessions-root']
    for (const option of options) {
      for (const [path, message] of [[missing, 'cannot access directory'], [regularFile, 'not a directory']]) {
        const { stdout, stderr } = runCliExpectFail(home, script, option, path)
        assert.ok(stderr.includes(`${option}: ${message}`))
        assert.ok(stderr.includes(path))
        assert.equal(stdout, '')
      }
    }
  }
}

const root = mkdtempSync(join(tmpdir(), 'dsh-quip-scripts-'))
try {
  const importHome = join(root, 'imports')
  mkdirSync(importHome)
  const imports = scripts.map((name) => `import ${JSON.stringify(scriptUrl(name).href)}`)
  assert.equal(runNodeExpectSuccess(importHome, ['--input-type=module', '--eval', imports.join('\n')]), '')
  assert.deepEqual(readdirSync(importHome), [])
  testFrames()
  testPurge(join(root, 'purge'))
  testPurgeFailures(join(root, 'purge-failures'))
  testRepair(join(root, 'repair'))
  testRestore(join(root, 'restore'))
  testRestoreFailure(join(root, 'restore-failure'))
  testInvalidPaths(join(root, 'invalid-paths'))
  const plainFile = join(root, 'not-a-log-directory')
  writeFileSync(plainFile, '')
  assert.deepEqual(collectLogs(join(root, 'missing-log-directory')), [])
  assert.throws(() => collectLogs(plainFile), { code: 'ENOTDIR' })
} finally {
  rmSync(root, { recursive: true, force: true })
}
assert.ok(!existsSync(root))
console.log('运维脚本测试全部通过')
