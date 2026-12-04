import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 4247762216
const COMPRESSION_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } }

/** 与 DSH 相同：只认完整帧，遇到截断就停下，返回每帧的 [start, end) 字节区间。 */
export const scanFrames = (buffer) => {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`invalid frame magic at byte ${offset}`)
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) throw new Error(`reserved frame-header bit at byte ${offset - 1}`)
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) throw new Error(`reserved block type at byte ${offset - 3}`)
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

export const completeFrames = (buffer) => {
  const { frames, tornStart } = scanFrames(buffer)
  if (tornStart !== undefined) throw new Error(`truncated zstd frame at byte ${tornStart}`)
  if (frames.length === 0) throw new Error('no complete zstd frame')
  return frames
}

export const decompressFrame = (buffer, { start, end }) => zstdDecompressSync(buffer.subarray(start, end))

export const decompressLog = (buffer) => Buffer.concat(
  completeFrames(buffer).map((frame) => decompressFrame(buffer, frame)),
)

export const headerFrameOk = (plaintext) => {
  const newline = plaintext.indexOf(10)
  if (newline < 1 || newline !== plaintext.length - 1) return false
  try {
    return JSON.parse(plaintext.subarray(0, newline).toString('utf8'))?.type === 'session'
  } catch {
    return false
  }
}

export const decompressHeaderFrame = (buffer, frame) => {
  const header = decompressFrame(buffer, frame)
  if (!headerFrameOk(header)) throw new Error('first frame is not exactly one session header line')
  return header
}

export const validateSessionPlaintext = (plaintext) => {
  const headerEnd = plaintext.indexOf(10) + 1
  if (!headerFrameOk(plaintext.subarray(0, headerEnd))) {
    throw new Error('first plaintext line is not a complete session header')
  }
  const lines = plaintext.subarray(headerEnd).toString('utf8').split('\n')
  if (lines.at(-1) === '') lines.pop()
  for (const [index, line] of lines.entries()) {
    let event
    try {
      event = JSON.parse(line)
    } catch (error) {
      throw new Error(`invalid JSON at line ${index + 2} (seq ${index}): ${error.message}`, { cause: error })
    }
    const seq = event?.seq
    if (seq !== index) throw new Error(`seq not contiguous at line ${index + 2} (seq ${seq})`)
  }
  return headerEnd
}

export const packSession = (plaintext) => {
  const headerEnd = validateSessionPlaintext(plaintext)
  return Buffer.concat([
    zstdCompressSync(plaintext.subarray(0, headerEnd), COMPRESSION_OPTIONS),
    zstdCompressSync(plaintext.subarray(headerEnd), COMPRESSION_OPTIONS),
  ])
}

export const verifySessionPack = (buffer, expectedPlaintext) => {
  const frames = completeFrames(buffer)
  if (frames.length !== 2) throw new Error(`expected 2 zstd frames, got ${frames.length}`)
  const header = decompressHeaderFrame(buffer, frames[0])
  const plaintext = Buffer.concat([header, decompressFrame(buffer, frames[1])])
  if (!plaintext.equals(expectedPlaintext)) throw new Error('plaintext changed during repack')
  validateSessionPlaintext(plaintext)
}
