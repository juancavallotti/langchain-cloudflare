import {
  BaseCheckpointSaver,
  copyCheckpoint,
  getCheckpointId,
  WRITES_IDX_MAP,
} from "@langchain/langgraph-checkpoint";
import type {
  Checkpoint,
  CheckpointListOptions,
  CheckpointMetadata,
  CheckpointTuple,
  PendingWrite,
  SerializerProtocol,
} from "@langchain/langgraph-checkpoint";
import type { RunnableConfig } from "@langchain/core/runnables";

export const DEFAULT_R2_THRESHOLD_BYTES = 500_000;
export const DEFAULT_R2_KEY_PREFIX = "checkpoints/";
export const DEFAULT_TABLE_NAMES = {
  checkpoints: "langgraph_checkpoints",
  writes: "langgraph_checkpoint_writes",
} as const;

const R2_POINTER_PREFIX = "r2:";

export interface CheckpointTableNames {
  checkpoints?: string;
  writes?: string;
}

export interface CloudflareCheckpointSaverOptions {
  db: D1Database;
  bucket?: R2Bucket;
  r2ThresholdBytes?: number;
  r2KeyPrefix?: string;
  tableNames?: CheckpointTableNames;
  serde?: SerializerProtocol;
}

interface CheckpointRow {
  thread_id: string;
  checkpoint_ns: string;
  checkpoint_id: string;
  parent_checkpoint_id: string | null;
  type: string | null;
  checkpoint: string;
  metadata: string;
}

interface WriteRow {
  task_id: string;
  idx: number;
  channel: string;
  type: string | null;
  blob: string;
}

function isR2Pointer(value: string): boolean {
  return value.startsWith(R2_POINTER_PREFIX);
}

function r2Key(pointer: string): string {
  return pointer.slice(R2_POINTER_PREFIX.length);
}

function toStorable(data: string | Uint8Array): string {
  if (data instanceof Uint8Array) return new TextDecoder().decode(data);
  return data;
}

/**
 * LangGraph checkpoint saver backed by Cloudflare D1.
 *
 * When an `R2Bucket` is provided, any serialized value whose length exceeds
 * `r2ThresholdBytes` is streamed to R2 and the D1 column holds a
 * `r2:<object-key>` pointer instead of the payload. This keeps each D1 cell
 * well under the 1 MB hard limit while still giving atomic, indexed metadata
 * lookups through D1.
 *
 * Without `R2Bucket`, everything is stored inline in D1 — suitable for short
 * conversations, but a large checkpoint will be rejected by D1.
 */
export class CloudflareCheckpointSaver extends BaseCheckpointSaver {
  private readonly db: D1Database;
  private readonly bucket: R2Bucket | undefined;
  private readonly r2ThresholdBytes: number;
  private readonly r2KeyPrefix: string;
  private readonly checkpointsTable: string;
  private readonly writesTable: string;

  constructor(options: CloudflareCheckpointSaverOptions) {
    super(options.serde);
    this.db = options.db;
    this.bucket = options.bucket;
    this.r2ThresholdBytes = options.r2ThresholdBytes ?? DEFAULT_R2_THRESHOLD_BYTES;
    this.r2KeyPrefix = options.r2KeyPrefix ?? DEFAULT_R2_KEY_PREFIX;
    this.checkpointsTable =
      options.tableNames?.checkpoints ?? DEFAULT_TABLE_NAMES.checkpoints;
    this.writesTable = options.tableNames?.writes ?? DEFAULT_TABLE_NAMES.writes;
  }

  private async storeBlob(key: string, data: string): Promise<string> {
    if (!this.bucket || data.length <= this.r2ThresholdBytes) return data;
    const fullKey = `${this.r2KeyPrefix}${key}`;
    await this.bucket.put(fullKey, data, {
      httpMetadata: { contentType: "application/json" },
    });
    return `${R2_POINTER_PREFIX}${fullKey}`;
  }

  private async loadBlob(value: string): Promise<string> {
    if (!isR2Pointer(value)) return value;
    if (!this.bucket) {
      throw new Error(
        `CloudflareCheckpointSaver: encountered R2 pointer "${value}" but no R2 bucket is configured.`
      );
    }
    const obj = await this.bucket.get(r2Key(value));
    if (!obj) throw new Error(`R2 checkpoint blob not found: ${r2Key(value)}`);
    return obj.text();
  }

  private async deleteBlob(value: string): Promise<void> {
    if (!isR2Pointer(value) || !this.bucket) return;
    await this.bucket.delete(r2Key(value));
  }

  async getTuple(config: RunnableConfig): Promise<CheckpointTuple | undefined> {
    const threadId = config.configurable?.thread_id as string;
    const checkpointNs = (config.configurable?.checkpoint_ns as string) ?? "";
    const checkpointId = getCheckpointId(config);

    let row: CheckpointRow | null;
    if (checkpointId) {
      row = await this.db
        .prepare(
          `SELECT * FROM ${this.checkpointsTable}
             WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?`
        )
        .bind(threadId, checkpointNs, checkpointId)
        .first<CheckpointRow>();
    } else {
      row = await this.db
        .prepare(
          `SELECT * FROM ${this.checkpointsTable}
             WHERE thread_id = ? AND checkpoint_ns = ?
             ORDER BY checkpoint_id DESC LIMIT 1`
        )
        .bind(threadId, checkpointNs)
        .first<CheckpointRow>();
    }

    if (!row) return undefined;

    const [checkpointData, metadataData] = await Promise.all([
      this.loadBlob(row.checkpoint),
      this.loadBlob(row.metadata),
    ]);

    const checkpoint = (await this.serde.loadsTyped(
      row.type ?? "json",
      checkpointData
    )) as Checkpoint;
    const metadata = (await this.serde.loadsTyped(
      "json",
      metadataData
    )) as CheckpointMetadata;

    const { results: writeRows } = await this.db
      .prepare(
        `SELECT task_id, idx, channel, type, blob FROM ${this.writesTable}
           WHERE thread_id = ? AND checkpoint_ns = ? AND checkpoint_id = ?`
      )
      .bind(threadId, checkpointNs, row.checkpoint_id)
      .all<WriteRow>();

    const pendingWrites = await Promise.all(
      writeRows.map(async (w) => {
        const blobData = await this.loadBlob(w.blob);
        const value = await this.serde.loadsTyped(w.type ?? "json", blobData);
        return [w.task_id, w.channel, value] as [string, string, unknown];
      })
    );

    const tuple: CheckpointTuple = {
      config: {
        configurable: {
          thread_id: threadId,
          checkpoint_ns: checkpointNs,
          checkpoint_id: row.checkpoint_id,
        },
      },
      checkpoint,
      metadata,
      pendingWrites,
    };

    if (row.parent_checkpoint_id) {
      tuple.parentConfig = {
        configurable: {
          thread_id: threadId,
          checkpoint_ns: checkpointNs,
          checkpoint_id: row.parent_checkpoint_id,
        },
      };
    }

    return tuple;
  }

  async *list(
    config: RunnableConfig,
    options?: CheckpointListOptions
  ): AsyncGenerator<CheckpointTuple> {
    const threadId = config.configurable?.thread_id as string;
    const checkpointNs = (config.configurable?.checkpoint_ns as string) ?? "";
    const limit = options?.limit ?? 10;

    const { results: rows } = await this.db
      .prepare(
        `SELECT * FROM ${this.checkpointsTable}
           WHERE thread_id = ? AND checkpoint_ns = ?
           ORDER BY checkpoint_id DESC LIMIT ?`
      )
      .bind(threadId, checkpointNs, limit)
      .all<CheckpointRow>();

    for (const row of rows) {
      const [checkpointData, metadataData] = await Promise.all([
        this.loadBlob(row.checkpoint),
        this.loadBlob(row.metadata),
      ]);

      const checkpoint = (await this.serde.loadsTyped(
        row.type ?? "json",
        checkpointData
      )) as Checkpoint;
      const metadata = (await this.serde.loadsTyped(
        "json",
        metadataData
      )) as CheckpointMetadata;

      const tuple: CheckpointTuple = {
        config: {
          configurable: {
            thread_id: row.thread_id,
            checkpoint_ns: row.checkpoint_ns,
            checkpoint_id: row.checkpoint_id,
          },
        },
        checkpoint,
        metadata,
      };

      if (row.parent_checkpoint_id) {
        tuple.parentConfig = {
          configurable: {
            thread_id: row.thread_id,
            checkpoint_ns: row.checkpoint_ns,
            checkpoint_id: row.parent_checkpoint_id,
          },
        };
      }

      yield tuple;
    }
  }

  async put(
    config: RunnableConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    _newVersions: Record<string, string | number>
  ): Promise<RunnableConfig> {
    const threadId = config.configurable?.thread_id as string;
    const checkpointNs = (config.configurable?.checkpoint_ns as string) ?? "";
    const parentCheckpointId = getCheckpointId(config) || null;

    const copy = copyCheckpoint(checkpoint);
    const [type, serializedCheckpoint] = await this.serde.dumpsTyped(copy);
    const [, serializedMetadata] = await this.serde.dumpsTyped(metadata);

    const checkpointStr = toStorable(serializedCheckpoint);
    const metadataStr = toStorable(serializedMetadata);

    const [checkpointValue, metadataValue] = await Promise.all([
      this.storeBlob(`${threadId}/${checkpoint.id}/checkpoint`, checkpointStr),
      this.storeBlob(`${threadId}/${checkpoint.id}/metadata`, metadataStr),
    ]);

    await this.db
      .prepare(
        `INSERT OR REPLACE INTO ${this.checkpointsTable}
           (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, type, checkpoint, metadata)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        threadId,
        checkpointNs,
        checkpoint.id,
        parentCheckpointId,
        type,
        checkpointValue,
        metadataValue
      )
      .run();

    return {
      configurable: {
        thread_id: threadId,
        checkpoint_ns: checkpointNs,
        checkpoint_id: checkpoint.id,
      },
    };
  }

  async putWrites(
    config: RunnableConfig,
    writes: PendingWrite[],
    taskId: string
  ): Promise<void> {
    const threadId = config.configurable?.thread_id as string;
    const checkpointNs = (config.configurable?.checkpoint_ns as string) ?? "";
    const checkpointId = getCheckpointId(config);

    await Promise.all(
      writes.map(async ([channel, value], idx) => {
        const [type, blob] = await this.serde.dumpsTyped(value);
        const blobStr = toStorable(blob);
        const mappedIdx =
          channel in WRITES_IDX_MAP
            ? WRITES_IDX_MAP[channel as keyof typeof WRITES_IDX_MAP]
            : idx;

        const blobValue = await this.storeBlob(
          `${threadId}/${checkpointId}/writes/${taskId}/${mappedIdx}`,
          blobStr
        );

        await this.db
          .prepare(
            `INSERT OR REPLACE INTO ${this.writesTable}
               (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, type, blob)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            threadId,
            checkpointNs,
            checkpointId,
            taskId,
            mappedIdx,
            channel,
            type,
            blobValue
          )
          .run();
      })
    );
  }

  async deleteThread(threadId: string): Promise<void> {
    const { results: cpRows } = await this.db
      .prepare(
        `SELECT checkpoint, metadata FROM ${this.checkpointsTable} WHERE thread_id = ?`
      )
      .bind(threadId)
      .all<{ checkpoint: string; metadata: string }>();

    const { results: writeRows } = await this.db
      .prepare(`SELECT blob FROM ${this.writesTable} WHERE thread_id = ?`)
      .bind(threadId)
      .all<{ blob: string }>();

    await Promise.all([
      this.db
        .prepare(`DELETE FROM ${this.checkpointsTable} WHERE thread_id = ?`)
        .bind(threadId)
        .run(),
      this.db
        .prepare(`DELETE FROM ${this.writesTable} WHERE thread_id = ?`)
        .bind(threadId)
        .run(),
    ]);

    await Promise.all([
      ...cpRows.flatMap((r) => [
        this.deleteBlob(r.checkpoint),
        this.deleteBlob(r.metadata),
      ]),
      ...writeRows.map((r) => this.deleteBlob(r.blob)),
    ]);
  }
}
