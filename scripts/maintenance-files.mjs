import { closeSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const requireDirectory = (path, option) => {
  if (path === undefined) return
  let stat
  try { stat = statSync(path) } catch (error) {
    throw new Error(`${option}: cannot access directory ${JSON.stringify(path)} (${error.code ?? error.message})`, { cause: error })
  }
  if (!stat.isDirectory()) throw new Error(`${option}: not a directory: ${JSON.stringify(path)}`)
}

export const collectLogs = (dir, out = []) => {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch (error) {
    if (error.code === 'ENOENT') return out
    throw error
  }
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) collectLogs(path, out)
    else if (/^session\.v\d+\.jsonl\.zstd$/.test(entry.name)) out.push(path)
  }
  return out
}

export const writeBackup = (file, original) => {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, original, { flag: 'wx', mode: 0o600 })
}

export const replaceFile = (file, suffix, contents, verify) => {
  const tmp = file + suffix
  // 独占创建，避免覆盖上次残留文件或跟随同名符号链接。
  const fd = openSync(tmp, 'wx', statSync(file).mode & 0o777)
  let renamed = false
  try {
    try {
      writeFileSync(fd, contents)
    } finally {
      closeSync(fd)
    }
    verify(tmp)
    renameSync(tmp, file)
    renamed = true
  } finally {
    if (!renamed) rmSync(tmp, { force: true })
  }
}
