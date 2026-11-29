import type { DatabaseSync } from 'node:sqlite';
import type { QueueStoreManager, StoredQueue } from 'lavalink-client';

const DEFAULT_FLUSH_DELAY_MS = 50;

interface QueueRow {
  queue_json: string;
}

export interface SqliteQueueStoreOptions {
  flushDelayMs?: number;
}

function emptyStoredQueue(): Partial<StoredQueue> {
  return { tracks: [], previous: [] };
}

/**
 * SQLite-backed `QueueStoreManager` implementation storing serialized guild queues in `lavalink_queues`
 * with an in-memory write-behind cache so hot playback/queue operations never block on synchronous disk I/O.
 */
export class SqliteQueueStore implements QueueStoreManager {
  private readonly db: DatabaseSync;
  private readonly flushDelayMs: number;
  private readonly selectStmt: ReturnType<DatabaseSync['prepare']>;
  private readonly upsertStmt: ReturnType<DatabaseSync['prepare']>;
  private readonly deleteStmt: ReturnType<DatabaseSync['prepare']>;
  private readonly clearStmt: ReturnType<DatabaseSync['prepare']>;

  private readonly cache = new Map<string, string | null>();
  private readonly dirtyUpserts = new Map<string, string>();
  private readonly dirtyDeletes = new Set<string>();
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(db: DatabaseSync, options: SqliteQueueStoreOptions = {}) {
    this.db = db;
    this.flushDelayMs = Math.max(0, options.flushDelayMs ?? DEFAULT_FLUSH_DELAY_MS);
    this.selectStmt = this.db.prepare('SELECT queue_json FROM lavalink_queues WHERE guild_id = ?');
    this.upsertStmt = this.db.prepare(
      `INSERT INTO lavalink_queues (guild_id, queue_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(guild_id) DO UPDATE SET
         queue_json = excluded.queue_json,
         updated_at = excluded.updated_at`,
    );
    this.deleteStmt = this.db.prepare('DELETE FROM lavalink_queues WHERE guild_id = ?');
    this.clearStmt = this.db.prepare('DELETE FROM lavalink_queues');
  }

  /**
   * Fetches the unparsed queue JSON string for `guildId`, or `undefined` when absent.
   */
  async get(guildId: string): Promise<string | undefined> {
    if (this.cache.has(guildId)) {
      const cached = this.cache.get(guildId);
      return cached === null ? undefined : cached;
    }

    const row = this.selectStmt.get(guildId) as QueueRow | undefined;
    const value = row ? row.queue_json : null;
    this.cache.set(guildId, value);
    return value === null ? undefined : value;
  }

  /**
   * Persists a serialized queue value for `guildId` in memory immediately and schedules a batched SQLite flush.
   */
  async set(guildId: string, value: StoredQueue | string): Promise<boolean> {
    const serialized = typeof value === 'string' ? value : JSON.stringify(value);
    this.cache.set(guildId, serialized);
    this.dirtyDeletes.delete(guildId);
    this.dirtyUpserts.set(guildId, serialized);
    this.scheduleFlush();
    return true;
  }

  /**
   * Deletes the stored queue for `guildId`, returning whether a row was removed.
   */
  async delete(guildId: string): Promise<boolean> {
    let existed: boolean;
    if (this.cache.has(guildId)) {
      existed = this.cache.get(guildId) !== null;
    } else {
      existed = Boolean(this.selectStmt.get(guildId));
    }

    this.cache.set(guildId, null);
    this.dirtyUpserts.delete(guildId);
    this.dirtyDeletes.add(guildId);
    this.scheduleFlush();
    return existed;
  }

  /**
   * Flushes any pending queue writes and deletions to SQLite in a single transaction.
   */
  flush(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    if (this.dirtyUpserts.size === 0 && this.dirtyDeletes.size === 0) {
      return;
    }

    const upserts = Array.from(this.dirtyUpserts.entries());
    const deletes = Array.from(this.dirtyDeletes.values());
    this.dirtyUpserts.clear();
    this.dirtyDeletes.clear();

    const nowIso = new Date().toISOString();
    let inTx = false;
    try {
      this.db.exec('BEGIN');
      inTx = true;
      for (const [guildId, serialized] of upserts) {
        this.upsertStmt.run(guildId, serialized, nowIso);
      }
      for (const guildId of deletes) {
        this.deleteStmt.run(guildId);
      }
      this.db.exec('COMMIT');
      inTx = false;
    } catch (error) {
      if (inTx) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failure if database was already closed.
        }
      }
      throw error;
    }
  }

  /**
   * Serializes a `StoredQueue` object to JSON, or passes through an existing JSON string.
   */
  async stringify(value: StoredQueue | string): Promise<string> {
    return typeof value === 'string' ? value : JSON.stringify(value);
  }

  /**
   * Parses a stored queue string back into a `Partial<StoredQueue>`, degrading safely on missing or corrupt JSON.
   */
  async parse(value: StoredQueue | string | undefined): Promise<Partial<StoredQueue>> {
    if (value === undefined || value === null) {
      return emptyStoredQueue();
    }

    if (typeof value === 'string') {
      try {
        const parsed: unknown = JSON.parse(value);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return emptyStoredQueue();
        }
        return parsed as Partial<StoredQueue>;
      } catch {
        return emptyStoredQueue();
      }
    }

    if (typeof value === 'object' && !Array.isArray(value)) {
      return value;
    }

    return emptyStoredQueue();
  }

  /**
   * Removes all persisted guild queues and clears any pending buffered writes.
   */
  clearAll(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.cache.clear();
    this.dirtyUpserts.clear();
    this.dirtyDeletes.clear();
    this.clearStmt.run();
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) {
      return;
    }

    const timer = setTimeout(() => {
      this.flushTimer = null;
      try {
        this.flush();
      } catch {
        // Ignore if database was already closed during shutdown or test teardown.
      }
    }, this.flushDelayMs);
    timer.unref?.();
    this.flushTimer = timer;
  }
}
