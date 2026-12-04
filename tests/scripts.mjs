import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { purgeLog } from '../scripts/purge-legacy-records.mjs'
import { headerFrameOk, inspect, repairLog, repack, scanFrames } from '../scripts/repair-zstd-frames.mjs'
import { hasUserMessage, restoreMembership } from '../scripts/restore-workspace-membership.mjs'
import { verifySessionPack } from '../scripts/session-zstd.mjs'

const jsonLine = (value) => JSON.stringify(value) + '\n'
const headerFor = (cwd) => jsonLine({ type: 'session', cwd })
const workspace = '/fixture/workspace'
const header = headerFor(workspace)
const userData = { source: { kind: 'user' }, content: [{ type: 'text', text: '测试输入' }] }
const userEvent = jsonLine({ data: userData, seq: 0, type: 'user/message' })
const legacyEvent = jsonLine({ type: 'plugin:dsh-quip/quip', seq: 1, time: 123, data: { v: 0 } })
const currentEvent = '{ "type": "plugin:dsh-quip/quip", "seq": 2, "data": {"v":1,"message":{"content":[]}} }'
const purgedEvent = jsonLine({ type: 'plugin:dsh-quip/purged', seq: 1, time: 123, data: {}, ignorable: true })
const compress = (value) => zstdCompressSync(Buffer.from(value))
const framed = (...parts) => Buffer.concat(parts.map(compress))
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
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  return result.stdout
}

const scriptUrl = (name) => new URL(`../scripts/${name}.mjs`, import.meta.url)
const runCli = (home, name, ...args) => runNode(home, [fileURLToPath(scriptUrl(name)), ...args])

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

  const truncated = Buffer.concat([original, compress(userEvent).subarray(0, -1)])
  writeFileSync(file, truncated)
  assert.match(runCli(home, 'repair-zstd-frames'), /\[dry-run\].*truncated zstd frame/)
  assert.equal(inspect(file).ok, false)
  assert.throws(() => repairLog(file), /truncated zstd frame/)
  assert.deepEqual(readFileSync(file), truncated)
  writeFileSync(file, Buffer.concat([original, Buffer.from('junk')]))
  assert.match(inspect(file).reason, /invalid frame magic/)
}

const testRestore = (home) => {
  const fakeUser = jsonLine({ type: 'user/message', data: { source: { kind: 'agent' }, nested: { kind: 'user' } } })
  assert.ok(hasUserMessage(userEvent))
  assert.ok(hasUserMessage(jsonLine({ type: 'user/message', data: userData })))
  assert.equal(hasUserMessage(fakeUser + 'invalid ' + userEvent), false)
  assert.equal(hasUserMessage(jsonLine({ data: { type: 'user/message', ...userData } })), false)

  const storage = join(home, 'storages', 'workspace.json')
  const opts = { storage, sessionsRoot: join(home, 'sessions'), onlyWorkspace: workspace }
  const document = {
    unit: { name: 'workspace' },
    tables: { workspaces: {
      main: { path: workspace, sessionIds: ['session-accounted'] },
      other: { path: '/fixture/other', sessionIds: [] },
    } },
    global: { archivedSessionIds: ['session-archived'] },
  }
  const before = jsonLine(document)
  writeFixture(storage, before)
  for (const id of ['session-missing', 'session-accounted', 'session-archived', 'agent-child']) {
    writeFixture(sessionFile(home, id), framed(header, userEvent))
  }
  writeFixture(sessionFile(home, 'session-empty'), framed(header))
  writeFixture(sessionFile(home, 'session-other'), framed(headerFor('/fixture/other'), userEvent))
  const report = restoreMembership(opts)
  assert.deepEqual(report, {
    scanned: 6, orphaned: 3, emptyShells: 1,
    assignments: [{ sessionId: 'session-missing', path: workspace }], unresolved: [],
  })
  assert.match(runCli(home, 'restore-workspace-membership', '--only-workspace', workspace), /1 would restore/)
  assert.equal(readFileSync(storage, 'utf8'), before)
  assertRenameFailureCleans(storage, '.restore-tmp', () => restoreMembership({ ...opts, dryRun: false }))

  assert.match(runCli(home, 'restore-workspace-membership', '--apply', '--only-workspace', workspace), /1 restored/)
  const backupRoot = join(home, 'workspace-restore-backup')
  const [timestamp] = readdirSync(backupRoot)
  assert.equal(readFileSync(join(backupRoot, timestamp, 'workspace.json.before-restore'), 'utf8'), before)
  const raw = readFileSync(storage, 'utf8')
  const after = JSON.parse(raw)
  assert.equal(raw, JSON.stringify(after, null, 2) + '\n')
  const updatedAt = after.tables.workspaces.main.updatedAt
  assert.equal(new Date(updatedAt).toISOString(), updatedAt)
  document.tables.workspaces.main.sessionIds.push('session-missing')
  document.tables.workspaces.main.updatedAt = updatedAt
  assert.deepEqual(after, document)
  assert.deepEqual(restoreMembership(opts).assignments, [])
  assert.ok(!existsSync(storage + '.restore-tmp'))
}

const root = mkdtempSync(join(tmpdir(), 'dsh-quip-scripts-'))
try {
  const importHome = join(root, 'imports')
  mkdirSync(importHome)
  const imports = ['purge-legacy-records', 'repair-zstd-frames', 'restore-workspace-membership']
    .map((name) => `import ${JSON.stringify(scriptUrl(name).href)}`)
  assert.equal(runNode(importHome, ['--input-type=module', '--eval', imports.join('\n')]), '')
  assert.deepEqual(readdirSync(importHome), [])
  testFrames()
  testPurge(join(root, 'purge'))
  testRepair(join(root, 'repair'))
  testRestore(join(root, 'restore'))
} finally {
  rmSync(root, { recursive: true, force: true })
}
assert.ok(!existsSync(root))
console.log('运维脚本测试全部通过')
