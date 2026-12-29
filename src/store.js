/** Bounded, owner-scoped snapshot store for original model-visible result text. */
import { createHash, randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { charLength } from './catalog.js'

const ID_PATTERN = /^[0-9a-f]{24}$/
const FILE_PATTERN = /^([0-9a-f]{24})\.json$/
const PREFIX_READ_BYTES = 1200
const CALIBRATE_EVERY = 64

// Serialize capacity checks, eviction, and commits for one directory even when
// several store instances share it in this process.
const locks = new Map()
function withLock(key, task) {
  const previous = locks.get(key) ?? Promise.resolve()
  const run = previous.then(task, task)
  locks.set(key, run.then(() => undefined, () => undefined))
  return run
}

// One index per directory for every store instance in this process. Capacity
// checks, eviction and reads then observe the same sibling writes without a
// full rescan, while the lock above still serializes each mutation.
const directoryIndexes = new Map()
function sharedIndex(dir) {
  let state = directoryIndexes.get(dir)
  if (state === undefined) {
    state = { index: null, opsSinceCalibrate: 0 }
    directoryIndexes.set(dir, state)
  }
  return state
}

/** Default directory: $DSH_HOME/tool-budget/snapshots, else the OS temp directory. */
export function defaultStorageDir(env = process.env) {
  const base = env.DSH_HOME
    ? path.resolve(env.DSH_HOME)
    : path.join(os.tmpdir(), 'dsh-tool-budget')
  return path.join(base, 'tool-budget', 'snapshots')
}

function coded(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function validMeta(record, id) {
  return record !== null && typeof record === 'object' && !Array.isArray(record)
    && record.version === 1 && record.id === id
    && typeof record.agentId === 'string' && record.agentId.length > 0
    && typeof record.tool === 'string'
    && Number.isFinite(record.createdAt) && Number.isFinite(record.expiresAt)
    && Number.isSafeInteger(record.chars) && record.chars >= 0
    && Number.isSafeInteger(record.bytes) && record.bytes >= 0
    && typeof record.sha256 === 'string'
}

function validRecord(record, id) {
  return validMeta(record, id) && typeof record.text === 'string'
}

/**
 * Parse only the metadata prefix of a snapshot file. The text is the last
 * property, so cleanup can validate a file without loading its body.
 */
function parseHead(head, id) {
  const cut = head.lastIndexOf(',"text":')
  if (cut < 0) return null
  try {
    const record = JSON.parse(head.slice(0, cut) + '}')
    return validMeta(record, id) ? record : null
  } catch {
    return null
  }
}

/**
 * @param options.dir - resolved absolute directory
 * @param options.retentionHours - snapshot lifetime in hours
 * @param options.maxSnapshotBytes - largest accepted snapshot on disk
 * @param options.maxRetentionBytes - total snapshot bytes kept
 * @param options.now - clock, injectable for tests
 */
export function createSnapshotStore(options) {
  const dir = path.resolve(options.dir)
  const retentionMs = options.retentionHours * 3600_000
  const maxSnapshotBytes = options.maxSnapshotBytes
  const maxRetentionBytes = options.maxRetentionBytes
  const now = options.now ?? (() => Date.now())
  let ready
  const cache = sharedIndex(dir)
  let initialized = false

  async function ensureDir() {
    if (ready === undefined) {
      ready = fs.mkdir(dir, { recursive: true, mode: 0o700 }).catch(error => {
        ready = undefined
        throw error
      })
    }
    return ready
  }

  function fileOf(id) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
      throw coded('SNAPSHOT_INVALID_ID', 'snapshot id is not valid')
    }
    return path.join(dir, `${id}.json`)
  }

  /**
   * Enumerate files that are provably this plugin's snapshots: exact name
   * pattern, valid metadata prefix, matching version and record id. Anything
   * else in the directory is ignored, never counted and never deleted.
   */
  async function calibrate() {
    const found = new Map()
    let names
    try {
      names = await fs.readdir(dir)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        cache.index = found
        cache.opsSinceCalibrate = 0
        return
      }
      throw error
    }
    for (const name of names) {
      const match = FILE_PATTERN.exec(name)
      if (match === null) continue
      const full = path.join(dir, name)
      let handle
      try {
        const stat = await fs.stat(full)
        if (!stat.isFile()) continue
        handle = await fs.open(full, 'r')
        const buffer = Buffer.alloc(PREFIX_READ_BYTES)
        const { bytesRead } = await handle.read(buffer, 0, PREFIX_READ_BYTES, 0)
        const meta = parseHead(buffer.subarray(0, bytesRead).toString('utf8'), match[1])
        if (meta === null) continue
        found.set(match[1], { id: match[1], full, size: stat.size, expiresAt: meta.expiresAt })
      } catch {
        // Unreadable, vanishing, or not ours: skip it.
      } finally {
        await handle?.close().catch(() => {})
      }
    }
    cache.index = found
    cache.opsSinceCalibrate = 0
  }

  async function ensureIndex() {
    // A store instance calibrates once before it relies on the shared index, so
    // snapshots that appeared since a sibling's last scan are still observed.
    if (!initialized || cache.index === null) {
      await calibrate()
      initialized = true
    }
  }

  async function unlinkEntry(entry) {
    const outcome = await fs.unlink(entry.full).then(() => 'removed', error => error?.code === 'ENOENT' ? 'gone' : 'error')
    if (outcome !== 'error') cache.index?.delete(entry.id)
    return outcome
  }

  /** Preflight the exact on-disk bytes, evict to fit, then write; the returned id is immediately readable. */
  async function write({ agentId, sessionId, tool, text }) {
    if (typeof agentId !== 'string' || agentId.length === 0) {
      throw coded('SNAPSHOT_INVALID_OWNER', 'snapshot owner is missing')
    }
    if (typeof text !== 'string') throw coded('SNAPSHOT_INVALID_TEXT', 'snapshot text must be a string')
    const bytes = Buffer.byteLength(text, 'utf8')
    const id = randomBytes(12).toString('hex')
    const createdAt = now()
    const record = {
      version: 1,
      id,
      agentId,
      sessionId: sessionId ?? null,
      tool,
      createdAt,
      expiresAt: createdAt + retentionMs,
      chars: charLength(text),
      bytes,
      sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
      text,
    }
    const serialized = JSON.stringify(record)
    const serializedBytes = Buffer.byteLength(serialized, 'utf8')
    if (bytes > maxSnapshotBytes || serializedBytes > maxSnapshotBytes) {
      throw coded('SNAPSHOT_TOO_LARGE', `snapshot would be ${serializedBytes} bytes on disk (text ${bytes} bytes), exceeding max_snapshot_bytes=${maxSnapshotBytes}; result kept unpruned`)
    }
    if (serializedBytes > maxRetentionBytes) {
      throw coded('SNAPSHOT_CAPACITY', `snapshot needs ${serializedBytes} bytes, exceeding max_retention_bytes=${maxRetentionBytes}; result kept unpruned`)
    }
    await ensureDir()
    return withLock(dir, async () => {
      cache.opsSinceCalibrate += 1
      if (!initialized || cache.index === null || cache.opsSinceCalibrate >= CALIBRATE_EVERY) {
        await calibrate()
        initialized = true
      }
      const current = now()
      const alive = []
      let total = 0
      for (const entry of [...cache.index.values()]) {
        if (entry.expiresAt <= current) {
          const outcome = await unlinkEntry(entry)
          if (outcome === 'error') {
            alive.push(entry)
            total += entry.size
          }
        } else {
          alive.push(entry)
          total += entry.size
        }
      }
      alive.sort((left, right) => left.expiresAt - right.expiresAt)
      while (total + serializedBytes > maxRetentionBytes && alive.length > 0) {
        const victim = alive.shift()
        const outcome = await unlinkEntry(victim)
        if (outcome !== 'error') total -= victim.size
      }
      if (total + serializedBytes > maxRetentionBytes) {
        throw coded('SNAPSHOT_CAPACITY', `snapshot needs ${serializedBytes} bytes but only ${total} of ${maxRetentionBytes} retention bytes are reclaimable`)
      }
      const target = fileOf(id)
      const temporary = `${target}.${randomBytes(4).toString('hex')}.tmp`
      try {
        await fs.writeFile(temporary, serialized, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
        await fs.rename(temporary, target)
      } catch (error) {
        await fs.unlink(temporary).catch(() => {})
        throw error
      }
      try {
        const stat = await fs.stat(target)
        if (!stat.isFile() || stat.size !== serializedBytes) {
          throw new Error('snapshot did not round-trip to disk')
        }
      } catch (error) {
        await fs.unlink(target).catch(() => {})
        throw coded('SNAPSHOT_WRITE_FAILED', `snapshot could not be verified after writing: ${String(error?.message ?? error)}; result kept unpruned`)
      }
      cache.index.set(id, { id, full: target, size: serializedBytes, expiresAt: record.expiresAt })
      return { id, chars: record.chars, bytes, sha256: record.sha256, expiresAt: record.expiresAt }
    })
  }

  /** Read one snapshot owned by agentId; absent, expired and foreign ids look identical. */
  async function read(id, { agentId }) {
    const target = fileOf(id)
    let raw
    try {
      raw = await fs.readFile(target, 'utf8')
    } catch (error) {
      if (cache.index !== null) cache.index.delete(id)
      if (error?.code === 'ENOENT') throw coded('SNAPSHOT_NOT_FOUND', 'snapshot not found')
      throw error
    }
    let record
    try {
      record = JSON.parse(raw)
    } catch {
      throw coded('SNAPSHOT_NOT_FOUND', 'snapshot not found')
    }
    if (!validRecord(record, id) || record.agentId !== agentId) {
      throw coded('SNAPSHOT_NOT_FOUND', 'snapshot not found')
    }
    if (!(record.expiresAt > now())) {
      throw coded('SNAPSHOT_EXPIRED', 'snapshot has expired')
    }
    const digest = createHash('sha256').update(record.text, 'utf8').digest('hex')
    if (record.sha256 !== digest || record.bytes !== Buffer.byteLength(record.text, 'utf8') || record.chars !== charLength(record.text)) {
      throw coded('SNAPSHOT_CORRUPT', 'snapshot content is not readable')
    }
    return record
  }

  /** Delete only confirmed, expired snapshots; never touches anything else in the directory. */
  async function prune() {
    return withLock(dir, async () => {
      await ensureIndex()
      const current = now()
      let removed = 0
      let total = 0
      for (const entry of [...cache.index.values()]) {
        if (entry.expiresAt <= current) {
          const outcome = await unlinkEntry(entry)
          if (outcome === 'removed') removed += 1
        } else {
          total += entry.size
        }
      }
      return { removed, bytes: total }
    })
  }

  return { dir, write, read, prune }
}
