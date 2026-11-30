import Database from 'better-sqlite3'
import { mkdirSync, existsSync } from 'node:fs'
import path from 'node:path'
import { DATA_DIR } from './config.js'

export interface RetryQueueItem {
  id: number
  channelId: string
  messageId: number
  payload: string
  attempts: number
  nextAttemptAt: number
  lastError: string | null
  createdAt: number
}

export interface R2CleanupItem {
  id: number
  r2Key: string
  bufferPostId: string | null
  bufferApiKeyEnv: string | null
  deleteAfter: number
  attempts: number
  lastError: string | null
  createdAt: number
}

export class StateStore {
  private db: Database.Database

  constructor(dbPath = path.join(DATA_DIR, 'state.sqlite')) {
    if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true })
    this.db = new Database(dbPath)
    this.db.pragma('journal_mode = WAL')
    this.init()
  }

  private init() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS last_processed (
        channel_id TEXT PRIMARY KEY,
        message_id INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS monthly_budget (
        period TEXT PRIMARY KEY,
        used INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS retry_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        channel_id TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        payload TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        last_error TEXT,
        created_at INTEGER NOT NULL
      );

      -- One retry entry per (channel, message): a duplicate enqueue must not
      -- be able to post the same Telegram message to X twice. Drop any
      -- pre-existing duplicate rows (keeping the earliest) before adding
      -- the unique index so the migration cannot fail on old data.
      DELETE FROM retry_queue
      WHERE id NOT IN (SELECT MIN(id) FROM retry_queue GROUP BY channel_id, message_id);

      CREATE UNIQUE INDEX IF NOT EXISTS idx_retry_queue_channel_message
        ON retry_queue (channel_id, message_id);

      CREATE TABLE IF NOT EXISTS r2_cleanup_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        r2_key TEXT NOT NULL UNIQUE,
        buffer_post_id TEXT,
        buffer_api_key_env TEXT,
        delete_after INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at INTEGER NOT NULL
      );
    `)
  }

  // --- last processed message id per channel ---

  getLastProcessed(channelId: string): number | undefined {
    const row = this.db
      .prepare('SELECT message_id FROM last_processed WHERE channel_id = ?')
      .get(channelId) as { message_id: number } | undefined
    return row?.message_id
  }

  setLastProcessed(channelId: string, messageId: number): void {
    this.db
      .prepare(
        `INSERT INTO last_processed (channel_id, message_id) VALUES (?, ?)
         ON CONFLICT(channel_id) DO UPDATE SET message_id = excluded.message_id
         WHERE excluded.message_id > last_processed.message_id`,
      )
      .run(channelId, messageId)
  }

  // --- monthly post budget ---

  private currentPeriod(): string {
    const now = new Date()
    return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`
  }

  getMonthlyUsed(): number {
    const period = this.currentPeriod()
    const row = this.db
      .prepare('SELECT used FROM monthly_budget WHERE period = ?')
      .get(period) as { used: number } | undefined
    return row?.used ?? 0
  }

  incrementMonthlyUsed(by = 1): number {
    const period = this.currentPeriod()
    this.db
      .prepare(
        `INSERT INTO monthly_budget (period, used) VALUES (?, ?)
         ON CONFLICT(period) DO UPDATE SET used = used + excluded.used`,
      )
      .run(period, by)
    return this.getMonthlyUsed()
  }

  // --- retry queue ---

  enqueueRetry(channelId: string, messageId: number, payload: unknown, error?: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO retry_queue (channel_id, message_id, payload, attempts, next_attempt_at, last_error, created_at)
         VALUES (?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(channelId, messageId, JSON.stringify(payload), Date.now(), error ?? null, Date.now())
  }

  getDueRetries(now = Date.now()): RetryQueueItem[] {
    const rows = this.db
      .prepare('SELECT * FROM retry_queue WHERE next_attempt_at <= ? ORDER BY id ASC')
      .all(now) as any[]
    return rows.map((r) => ({
      id: r.id,
      channelId: r.channel_id,
      messageId: r.message_id,
      payload: r.payload,
      attempts: r.attempts,
      nextAttemptAt: r.next_attempt_at,
      lastError: r.last_error,
      createdAt: r.created_at,
    }))
  }

  updateRetryPayload(id: number, payload: unknown): void {
    this.db.prepare('UPDATE retry_queue SET payload = ? WHERE id = ?').run(JSON.stringify(payload), id)
  }

  rescheduleRetry(id: number, delayMs: number, error?: string): void {
    this.db
      .prepare(
        `UPDATE retry_queue SET attempts = attempts + 1, next_attempt_at = ?, last_error = ? WHERE id = ?`,
      )
      .run(Date.now() + delayMs, error ?? null, id)
  }

  removeRetry(id: number): void {
    this.db.prepare('DELETE FROM retry_queue WHERE id = ?').run(id)
  }

  // --- R2 cleanup queue ---

  upsertR2Cleanup(
    r2Key: string,
    opts: { bufferPostId?: string; bufferApiKeyEnv?: string; deleteAfter: number },
  ): void {
    const now = Date.now()
    this.db
      .prepare(
        `INSERT INTO r2_cleanup_queue (r2_key, buffer_post_id, buffer_api_key_env, delete_after, attempts, last_error, created_at)
         VALUES (?, ?, ?, ?, 0, NULL, ?)
         ON CONFLICT(r2_key) DO UPDATE SET
           buffer_post_id = COALESCE(excluded.buffer_post_id, r2_cleanup_queue.buffer_post_id),
           buffer_api_key_env = COALESCE(excluded.buffer_api_key_env, r2_cleanup_queue.buffer_api_key_env),
           delete_after = excluded.delete_after`,
      )
      .run(r2Key, opts.bufferPostId ?? null, opts.bufferApiKeyEnv ?? null, opts.deleteAfter, now)
  }

  getDueR2Cleanups(now = Date.now()): R2CleanupItem[] {
    const rows = this.db
      .prepare('SELECT * FROM r2_cleanup_queue WHERE delete_after <= ? ORDER BY id ASC')
      .all(now) as any[]
    return rows.map((r) => ({
      id: r.id,
      r2Key: r.r2_key,
      bufferPostId: r.buffer_post_id,
      bufferApiKeyEnv: r.buffer_api_key_env,
      deleteAfter: r.delete_after,
      attempts: r.attempts,
      lastError: r.last_error,
      createdAt: r.created_at,
    }))
  }

  deferR2Cleanup(id: number, delayMs: number): void {
    this.db.prepare('UPDATE r2_cleanup_queue SET delete_after = ? WHERE id = ?').run(Date.now() + delayMs, id)
  }

  rescheduleR2Cleanup(id: number, delayMs: number, error?: string): void {
    this.db
      .prepare(
        'UPDATE r2_cleanup_queue SET attempts = attempts + 1, delete_after = ?, last_error = ? WHERE id = ?',
      )
      .run(Date.now() + delayMs, error ?? null, id)
  }

  removeR2CleanupById(id: number): void {
    this.db.prepare('DELETE FROM r2_cleanup_queue WHERE id = ?').run(id)
  }

  removeR2CleanupByKey(r2Key: string): void {
    this.db.prepare('DELETE FROM r2_cleanup_queue WHERE r2_key = ?').run(r2Key)
  }

  close(): void {
    this.db.close()
  }
}
