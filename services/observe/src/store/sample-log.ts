import { mkdir, open, readdir, readFile, rm, stat, truncate, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { crc32 } from "node:zlib";
import { GENESIS_HASH, type LogRecord, type LogRecordBody, type RecordSealer } from "../types.ts";

/**
 * Bounded, append-only, crash-safe record log.
 *
 * On-disk format: segment files `seg-<firstSeq>.jsonl`. Each line is
 * `<crc32 hex> <json>\n`, and the CRC covers the JSON bytes.
 *
 * Guarantees:
 * - append() resolves only after the line is written and, with fsync on (the
 *   default), flushed to stable storage. A resolved append is an
 *   "acknowledged local record".
 * - A crash can only leave a torn or partial last line in the newest segment.
 *   open() detects it by CRC or a missing newline, and truncates it. That
 *   record's append never resolved, so nothing acknowledged is lost.
 * - Sequence numbers are strictly increasing and never reused.
 * - Storage is bounded: when the total size exceeds the budget, the oldest
 *   segments are deleted. Eviction is never silent. An `evicted` record states
 *   the sequence range and how many of those records UtilityCore had not yet
 *   acknowledged.
 */
export interface SampleLogOptions {
  directory: string;
  /** Default 4 MiB. */
  maxSegmentBytes?: number;
  /** Default 256 MiB. Must hold at least two segments. */
  maxTotalBytes?: number;
  /** Default true. Turn off only in tests that measure throughput. */
  fsync?: boolean;
  /** Highest seq UtilityCore has durably acknowledged; used to report evictions honestly. */
  ackedThroughSeq?: () => number;
  now?: () => Date;
  /** Seals every record (hash chain + signature) before it is written. */
  sealer?: RecordSealer;
}

interface SegmentInfo {
  file: string;
  firstSeq: number;
  lastSeq: number;
  bytes: number;
}

export interface SampleLogRecovery {
  truncatedBytes: number;
  reason?: string;
}

const SEGMENT_PATTERN = /^seg-(\d{12})\.jsonl$/;

function segmentName(firstSeq: number): string {
  return `seg-${String(firstSeq).padStart(12, "0")}.jsonl`;
}

function encodeLine(record: LogRecord): string {
  const json = JSON.stringify(record);
  const checksum = crc32(Buffer.from(json, "utf8")).toString(16).padStart(8, "0");
  return `${checksum} ${json}\n`;
}

/** Parses one line; returns undefined if the line is corrupt. */
export function decodeLine(line: string): LogRecord | undefined {
  if (line.length < 10 || line[8] !== " ") {
    return undefined;
  }
  const json = line.slice(9);
  const expected = line.slice(0, 8);
  const actual = crc32(Buffer.from(json, "utf8")).toString(16).padStart(8, "0");
  if (expected !== actual) {
    return undefined;
  }
  try {
    return JSON.parse(json) as LogRecord;
  } catch {
    return undefined;
  }
}

export class SampleLog {
  public readonly recovery: SampleLogRecovery;
  private readonly options: Required<Omit<SampleLogOptions, "ackedThroughSeq" | "sealer">> &
    Pick<SampleLogOptions, "ackedThroughSeq" | "sealer">;
  private lastHash = GENESIS_HASH;
  /** Newest records appended by this process, so the uplink need not re-read segment files. */
  private readonly recent: LogRecord[] = [];
  private static readonly RECENT_LIMIT = 4096;
  private readonly segments: SegmentInfo[];
  private handle?: FileHandle;
  private nextSeq: number;
  private chain: Promise<unknown> = Promise.resolve();
  private closed = false;
  private evictedRecordCount = 0;
  private evictedUnacknowledgedCount = 0;

  private constructor(
    options: SampleLogOptions,
    segments: SegmentInfo[],
    nextSeq: number,
    recovery: SampleLogRecovery
  ) {
    this.options = {
      directory: options.directory,
      maxSegmentBytes: options.maxSegmentBytes ?? 4 * 1024 * 1024,
      maxTotalBytes: options.maxTotalBytes ?? 256 * 1024 * 1024,
      fsync: options.fsync ?? true,
      ackedThroughSeq: options.ackedThroughSeq,
      sealer: options.sealer,
      now: options.now ?? (() => new Date())
    };
    if (this.options.maxTotalBytes < 2 * this.options.maxSegmentBytes) {
      throw new Error("maxTotalBytes must be at least twice maxSegmentBytes.");
    }
    this.segments = segments;
    this.nextSeq = nextSeq;
    this.recovery = recovery;
  }

  public static async open(options: SampleLogOptions): Promise<SampleLog> {
    await mkdir(options.directory, { recursive: true });
    const names = (await readdir(options.directory))
      .filter((name) => SEGMENT_PATTERN.test(name))
      .sort();
    const segments: SegmentInfo[] = [];
    let recovery: SampleLogRecovery = { truncatedBytes: 0 };
    let nextSeq = 1;

    for (const [index, name] of names.entries()) {
      const file = join(options.directory, name);
      const firstSeq = Number(SEGMENT_PATTERN.exec(name)![1]);
      const isLast = index === names.length - 1;
      const content = await readFile(file, "utf8");
      let validBytes = 0;
      let lastSeq = firstSeq - 1;
      let offset = 0;
      let corruptReason: string | undefined;
      while (offset < content.length) {
        const newline = content.indexOf("\n", offset);
        if (newline === -1) {
          corruptReason = "partial last line (no newline)";
          break;
        }
        const line = content.slice(offset, newline);
        const record = decodeLine(line);
        if (!record || record.seq <= lastSeq) {
          corruptReason = record ? "non-increasing sequence" : "checksum mismatch";
          break;
        }
        lastSeq = record.seq;
        offset = newline + 1;
        validBytes += Buffer.byteLength(line, "utf8") + 1;
      }
      const totalBytes = Buffer.byteLength(content, "utf8");
      if (corruptReason && isLast) {
        // Only the newest segment can hold a torn write: cut it off.
        await truncate(file, validBytes);
        recovery = { truncatedBytes: totalBytes - validBytes, reason: corruptReason };
      } else if (corruptReason) {
        // Older segments were complete when rotated; corruption there is
        // media damage. Keep the file, readers skip bad lines.
        recovery = { truncatedBytes: 0, reason: `corruption in ${name}: ${corruptReason}` };
      }
      segments.push({ file, firstSeq, lastSeq, bytes: isLast ? validBytes : totalBytes });
      nextSeq = Math.max(nextSeq, lastSeq + 1, firstSeq);
    }

    const log = new SampleLog(options, segments, nextSeq, recovery);
    // Continue the hash chain from the newest surviving record.
    log.lastHash = (await log.readLatest(1)).at(-1)?.seal?.hash ?? GENESIS_HASH;
    const latestEviction = (await log.readLatest(10_000))
      .filter((record) => record.kind === "evicted")
      .at(-1);
    if (latestEviction && latestEviction.kind === "evicted") {
      log.evictedRecordCount = latestEviction.cumulativeEvictedRecords;
      log.evictedUnacknowledgedCount = latestEviction.cumulativeUnacknowledgedEvicted;
    }
    return log;
  }

  /** Last assigned sequence number (0 when empty). */
  public headSeq(): number {
    return this.nextSeq - 1;
  }

  /** Oldest sequence number still stored (headSeq()+1 when empty). */
  public tailSeq(): number {
    const first = this.segments.find((segment) => segment.lastSeq >= segment.firstSeq);
    return first ? first.firstSeq : this.nextSeq;
  }

  public stats(): { segments: number; bytes: number; headSeq: number; tailSeq: number; evictedRecords: number } {
    return {
      segments: this.segments.length,
      bytes: this.segments.reduce((sum, segment) => sum + segment.bytes, 0),
      headSeq: this.headSeq(),
      tailSeq: this.tailSeq(),
      evictedRecords: this.evictedRecordCount
    };
  }

  /** Appends a record; resolves with it once it is durable. Appends are serialized. */
  public append(body: LogRecordBody): Promise<LogRecord> {
    const result = this.chain.then(() => this.appendNow(body, true));
    this.chain = result.catch(() => undefined);
    return result;
  }

  /** Records with seq >= fromSeq, in order, up to limit. Corrupt lines are skipped. */
  public async read(fromSeq: number, limit = 500): Promise<LogRecord[]> {
    if (!Number.isInteger(limit) || limit < 1) {
      throw new RangeError(`SampleLog.read limit must be a positive integer, got ${String(limit)}.`);
    }
    await this.chain;
    const oldestCached = this.recent[0]?.seq;
    if (oldestCached !== undefined && fromSeq >= oldestCached) {
      const start = fromSeq - oldestCached;
      return this.recent.slice(start, start + limit);
    }
    const out: LogRecord[] = [];
    for (const segment of this.segments) {
      if (segment.lastSeq < fromSeq || segment.lastSeq < segment.firstSeq) {
        continue;
      }
      let content: string;
      try {
        content = await readFile(segment.file, "utf8");
      } catch {
        continue; // evicted concurrently
      }
      const lines = content.split("\n");
      // Line i of a segment normally holds seq firstSeq + i, so skip straight
      // there; if that line is not the expected record (media damage), scan.
      let start = Math.max(0, fromSeq - segment.firstSeq);
      if (start > 0) {
        const probe = start < lines.length ? decodeLine(lines[start]!) : undefined;
        if (!probe || probe.seq !== segment.firstSeq + start) {
          start = 0;
        }
      }
      for (let index = start; index < lines.length; index += 1) {
        const line = lines[index]!;
        if (line.length === 0) {
          continue;
        }
        const record = decodeLine(line);
        if (record && record.seq >= fromSeq) {
          out.push(record);
          if (out.length >= limit) {
            return out;
          }
        }
      }
    }
    return out;
  }

  /** Most recent records, newest last (scans backwards over segments). */
  public async readLatest(count: number): Promise<LogRecord[]> {
    await this.chain;
    const collected: LogRecord[] = [];
    for (let index = this.segments.length - 1; index >= 0 && collected.length < count; index -= 1) {
      const segment = this.segments[index]!;
      const content = await readFile(segment.file, "utf8").catch(() => "");
      const records = content
        .split("\n")
        .filter((line) => line.length > 0)
        .map(decodeLine)
        .filter((record): record is LogRecord => record !== undefined);
      collected.unshift(...records.slice(Math.max(0, records.length - (count - collected.length))));
    }
    return collected;
  }

  public async close(): Promise<void> {
    await this.chain;
    this.closed = true;
    if (this.handle) {
      await this.handle.close();
      this.handle = undefined;
    }
  }

  private async appendNow(body: LogRecordBody, allowEviction: boolean): Promise<LogRecord> {
    if (this.closed) {
      throw new Error("SampleLog is closed.");
    }
    const unsealed = {
      ...body,
      seq: this.nextSeq,
      recordedAt: this.options.now().toISOString()
    } as LogRecord;
    // The seal is in the same checksummed, fsync'd line: a record and its
    // signature are durable together or not at all.
    const record: LogRecord = this.options.sealer
      ? { ...unsealed, seal: this.options.sealer.seal(unsealed, this.lastHash) }
      : unsealed;
    const line = encodeLine(record);
    const lineBytes = Buffer.byteLength(line, "utf8");

    let active = this.segments.at(-1);
    if (!active || (active.bytes > 0 && active.bytes + lineBytes > this.options.maxSegmentBytes)) {
      await this.rotate(record.seq);
      active = this.segments.at(-1)!;
    }
    if (!this.handle) {
      this.handle = await open(active.file, "a");
    }
    await this.handle.write(line);
    if (this.options.fsync) {
      await this.handle.datasync();
    }
    active.bytes += lineBytes;
    active.lastSeq = record.seq;
    this.nextSeq = record.seq + 1;
    if (record.seal) {
      this.lastHash = record.seal.hash;
    }
    this.recent.push(record);
    if (this.recent.length > SampleLog.RECENT_LIMIT) {
      this.recent.shift();
    }

    if (allowEviction) {
      await this.enforceBudget();
    }
    return record;
  }

  private async rotate(firstSeq: number): Promise<void> {
    if (this.handle) {
      if (this.options.fsync) {
        await this.handle.sync();
      }
      await this.handle.close();
      this.handle = undefined;
    }
    const file = join(this.options.directory, segmentName(firstSeq));
    this.segments.push({ file, firstSeq, lastSeq: firstSeq - 1, bytes: 0 });
  }

  private async enforceBudget(): Promise<void> {
    const total = (): number => this.segments.reduce((sum, segment) => sum + segment.bytes, 0);
    while (total() > this.options.maxTotalBytes && this.segments.length > 1) {
      const oldest = this.segments.shift()!;
      await rm(oldest.file, { force: true });
      while (this.recent.length > 0 && this.recent[0]!.seq <= oldest.lastSeq) {
        this.recent.shift();
      }
      if (oldest.lastSeq < oldest.firstSeq) {
        continue;
      }
      const acked = this.options.ackedThroughSeq?.() ?? 0;
      const unacknowledged = Math.max(
        0,
        oldest.lastSeq - Math.max(acked, oldest.firstSeq - 1)
      );
      this.evictedRecordCount += oldest.lastSeq - oldest.firstSeq + 1;
      this.evictedUnacknowledgedCount += unacknowledged;
      await this.appendNow(
        {
          kind: "evicted",
          fromSeq: oldest.firstSeq,
          toSeq: oldest.lastSeq,
          unacknowledgedCount: unacknowledged,
          cumulativeEvictedRecords: this.evictedRecordCount,
          cumulativeUnacknowledgedEvicted: this.evictedUnacknowledgedCount
        },
        false
      );
    }
  }
}

/** For diagnostics: total bytes of a log directory. */
export async function logDirectoryBytes(directory: string): Promise<number> {
  const names = (await readdir(directory)).filter((name) => SEGMENT_PATTERN.test(name));
  let sum = 0;
  for (const name of names) {
    sum += (await stat(join(directory, name))).size;
  }
  return sum;
}
