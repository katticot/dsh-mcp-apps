import type { Task } from '@modelcontextprotocol/sdk/types.js'
import { stripControlAndBidiCharacters } from './text-safety'

/** Task status as defined by the MCP Tasks extension. */
export type TaskStatus = Task['status']

/** Server-authored status text is truncated to this many characters before it reaches the browser. */
export const MAX_TASK_STATUS_MESSAGE_LENGTH = 300

/** Upper bound on concurrent active tasks tracked host-side. */
export const MAX_ACTIVE_TASKS = 64

const TERMINAL_STATUSES = new Set<TaskStatus>(['completed', 'failed', 'cancelled'])

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.has(status)
}

/**
 * One task as the browser sees it: opaque task id, owning server/tool, and
 * the status the server last reported. Never carries arguments or results.
 */
export interface ActiveTaskSnapshot {
  taskId: string
  serverName: string
  /** Public (namespaced) tool name, as registered with the host. */
  toolName: string
  rawToolName: string
  status: TaskStatus
  statusMessage?: string
  createdAt: number
  updatedAt: number
  cancellable: boolean
}

interface ActiveTask extends ActiveTaskSnapshot {
  cancel: () => Promise<void>
  /** True while a `tasks/cancel` round-trip is in flight, so a second click cannot duplicate it. */
  cancelPending?: boolean
}

export interface TaskStoreOptions {
  /** Called after any change to the active set, so the host can push `tasks/changed`. */
  onChanged?: () => void
  now?: () => number
  maxActive?: number
}

/** Strips control/bidi characters and bounds server-authored status text. */
export function sanitizeTaskStatusMessage(message: string | undefined): string | undefined {
  if (message === undefined) return undefined
  const stripped = stripControlAndBidiCharacters(message)
  if (stripped === '') return undefined
  return stripped.length > MAX_TASK_STATUS_MESSAGE_LENGTH
    ? `${stripped.slice(0, MAX_TASK_STATUS_MESSAGE_LENGTH)}…`
    : stripped
}

function taskKey(serverName: string, taskId: string): string {
  return `${serverName}\u0000${taskId}`
}

/**
 * Host-side registry of in-flight MCP tasks (the experimental Tasks
 * extension). A task is registered when the server answers a tool call with
 * `CreateTaskResult`, updated on every polled status, and removed when the
 * call settles (result, error, cancellation, or the server going away).
 *
 * The store never owns the tool call itself: `tool-manager.ts` drives the
 * stream and calls into this store, and `tasks/cancel` here asks the server
 * to cancel through the callback captured at registration.
 */
export class TaskStore {
  private tasks = new Map<string, ActiveTask>()
  private onChanged?: () => void
  private now: () => number
  private maxActive: number

  constructor(options: TaskStoreOptions = {}) {
    this.onChanged = options.onChanged
    this.now = options.now ?? (() => Date.now())
    this.maxActive = options.maxActive ?? MAX_ACTIVE_TASKS
  }

  /**
   * Records a task the server just created. Returns `false` when the active
   * set is already at its cap (the tool call still runs; it just is not
   * offered a Cancel button or a status row).
   */
  register(entry: {
    taskId: string
    serverName: string
    toolName: string
    rawToolName: string
    status: TaskStatus
    statusMessage?: string
    createdAt?: string
    cancel: () => Promise<void>
  }): boolean {
    if (this.tasks.has(taskKey(entry.serverName, entry.taskId))) return true
    if (this.tasks.size >= this.maxActive) return false

    const createdAt = entry.createdAt ? Date.parse(entry.createdAt) : Number.NaN
    this.tasks.set(taskKey(entry.serverName, entry.taskId), {
      taskId: entry.taskId,
      serverName: entry.serverName,
      toolName: entry.toolName,
      rawToolName: entry.rawToolName,
      status: entry.status,
      statusMessage: sanitizeTaskStatusMessage(entry.statusMessage),
      createdAt: Number.isFinite(createdAt) ? createdAt : this.now(),
      updatedAt: this.now(),
      cancellable: !isTerminalTaskStatus(entry.status),
      cancel: entry.cancel,
    })
    this.emitChanged()
    return true
  }

  /** Applies a polled status update to a tracked task. Unknown task ids are ignored. */
  update(serverName: string, taskId: string, status: TaskStatus, statusMessage?: string): void {
    const task = this.tasks.get(taskKey(serverName, taskId))
    if (!task) return
    task.status = status
    task.statusMessage = sanitizeTaskStatusMessage(statusMessage)
    task.updatedAt = this.now()
    task.cancellable = !isTerminalTaskStatus(status) && !task.cancelPending
    this.emitChanged()
  }

  /** Removes a task once its call has settled. */
  finish(serverName: string, taskId: string): void {
    if (this.tasks.delete(taskKey(serverName, taskId))) this.emitChanged()
  }

  /** Drops every task for a server that disconnected or was evicted; there is nothing left to cancel. */
  removeServer(serverName: string): void {
    let removed = false
    for (const [key, task] of this.tasks) {
      if (task.serverName === serverName) {
        this.tasks.delete(key)
        removed = true
      }
    }
    if (removed) this.emitChanged()
  }

  /** Alias for `removeServer`: drops all tracked tasks when a server is stopped or hot-reloaded. */
  cancelServer(serverName: string): void {
    this.removeServer(serverName)
  }

  /** Sanitized view of every active task, oldest first. */
  list(): ActiveTaskSnapshot[] {
    return [...this.tasks.values()]
      .sort((a, b) => a.createdAt - b.createdAt || a.taskId.localeCompare(b.taskId))
      .map(({ cancel: _cancel, cancelPending: _pending, ...snapshot }) => snapshot)
  }

  /**
   * Asks the server to cancel one task.
   *
   * The row stops offering Cancel immediately so a second click cannot fire a
   * duplicate `tasks/cancel`, but its status is only flipped to `cancelled`
   * once the server accepted the cancellation — if the request throws (server
   * gone, task already terminal remotely) and the task is still tracked,
   * `cancellable` is recomputed from its current status (never overwriting a
   * terminal transition) and the error is rethrown for the caller to surface.
   */
  async cancel(serverName: string, taskId: string): Promise<void> {
    const task = this.tasks.get(taskKey(serverName, taskId))
    if (!task) {
      throw new Error('Unknown or already-finished task')
    }
    if (!task.cancellable || task.cancelPending) {
      throw new Error(`Task "${taskId}" is already being cancelled or has finished (${task.status})`)
    }

    const previousStatus = task.status
    task.cancellable = false
    task.cancelPending = true
    this.emitChanged()

    try {
      await task.cancel()
    } catch (err) {
      task.cancelPending = false
      const current = this.tasks.get(taskKey(serverName, taskId))
      if (current === task) {
        task.cancellable = !isTerminalTaskStatus(task.status)
        this.emitChanged()
      }
      throw err
    }

    task.cancelPending = false
    if (this.tasks.has(taskKey(serverName, taskId)) && task.status === previousStatus) {
      task.status = 'cancelled'
      task.updatedAt = this.now()
    }
    this.emitChanged()
  }

  /** Removes every tracked task (plugin unload). Remote tasks are left alone; the connection is closing anyway. */
  dispose(): void {
    if (this.tasks.size === 0) return
    this.tasks.clear()
    this.emitChanged()
  }

  private emitChanged(): void {
    try {
      this.onChanged?.()
    } catch {
      // Ignored: a listener must not be able to wedge the store.
    }
  }
}
