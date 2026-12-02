/**
 * Storage-backed TaskStore for the MCP Tasks extension.
 *
 * The SDK's InMemoryTaskStore loses every task when a Durable Object is evicted
 * between polls, so task state lives in DO storage instead. Implements the
 * `TaskStore` interface from `@modelcontextprotocol/sdk/experimental/tasks`.
 */
const TASK_PREFIX = 'task:'
const PAGE_SIZE = 10

export class StorageTaskStore {
  constructor(storage) {
    this.storage = storage
  }

  generateTaskId() {
    return [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('')
  }

  async createTask({ ttl, pollInterval }) {
    const taskId = this.generateTaskId()
    const createdAt = new Date().toISOString()
    const task = {
      taskId,
      status: 'working',
      ttl: ttl ?? null,
      createdAt,
      lastUpdatedAt: createdAt,
      pollInterval: pollInterval ?? 1000,
    }
    await this.storage.put(TASK_PREFIX + taskId, { task })
    return { ...task }
  }

  async getTask(taskId) {
    const entry = await this.live(taskId)
    return entry ? { ...entry.task } : null
  }

  async updateTaskStatus(taskId, status, statusMessage) {
    const entry = await this.require(taskId)
    if (isTerminal(entry.task.status)) {
      throw new Error(`Cannot update task ${taskId} from terminal status '${entry.task.status}' to '${status}'.`)
    }
    entry.task.status = status
    if (statusMessage) entry.task.statusMessage = statusMessage
    entry.task.lastUpdatedAt = new Date().toISOString()
    await this.storage.put(TASK_PREFIX + taskId, entry)
  }

  async storeTaskResult(taskId, status, result) {
    const entry = await this.require(taskId)
    if (isTerminal(entry.task.status)) {
      throw new Error(`Cannot store result for task ${taskId} in terminal status '${entry.task.status}'.`)
    }
    entry.result = result
    entry.task.status = status
    entry.task.lastUpdatedAt = new Date().toISOString()
    await this.storage.put(TASK_PREFIX + taskId, entry)
  }

  async getTaskResult(taskId) {
    const entry = await this.require(taskId)
    if (!entry.result) throw new Error(`Task ${taskId} has no result stored`)
    return entry.result
  }

  async listTasks(cursor) {
    const entries = await this.storage.list({ prefix: TASK_PREFIX })
    const now = Date.now()
    const ids = [...entries].filter(([, entry]) => !isExpired(entry.task, now)).map(([key]) => key.slice(TASK_PREFIX.length))
    const start = cursor ? ids.indexOf(cursor) + 1 : 0
    if (cursor && start === 0) throw new Error(`Invalid cursor: ${cursor}`)
    const page = ids.slice(start, start + PAGE_SIZE)
    const tasks = page.map(taskId => ({ ...entries.get(TASK_PREFIX + taskId).task }))
    const nextCursor = start + PAGE_SIZE < ids.length ? page.at(-1) : undefined
    return { tasks, nextCursor }
  }

  /** The stored entry, or null once it is missing or past its ttl (an expired row is deleted). */
  async live(taskId) {
    const entry = await this.storage.get(TASK_PREFIX + taskId)
    if (!entry) return null
    if (isExpired(entry.task, Date.now())) {
      await this.storage.delete([TASK_PREFIX + taskId, `progress:${taskId}`])
      return null
    }
    return entry
  }

  /** Deletes every task past its ttl, with its progress row. */
  async sweepExpired() {
    const now = Date.now()
    const entries = await this.storage.list({ prefix: TASK_PREFIX })
    const keys = []
    for (const [key, entry] of entries) {
      if (isExpired(entry.task, now)) keys.push(key, `progress:${key.slice(TASK_PREFIX.length)}`)
    }
    if (keys.length > 0) await this.storage.delete(keys)
  }

  async require(taskId) {
    const entry = await this.live(taskId)
    if (!entry) throw new Error(`Task with ID ${taskId} not found`)
    return entry
  }
}

export function isExpired(task, now) {
  return typeof task.ttl === 'number' && Date.parse(task.createdAt) + task.ttl < now
}

export function isTerminal(status) {
  return status === 'completed' || status === 'failed' || status === 'cancelled'
}
