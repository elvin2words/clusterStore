import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";

/** Write-then-rename with fsync, so a crash leaves either the old or the new file. */
export async function writeFileDurably(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${String(process.pid)}.tmp`;
  const handle = await open(temporary, "w");
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  // Windows can refuse a replace-rename for a moment while another handle
  // (an indexer, antivirus, a reader) has the target open. Retry briefly.
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(temporary, path);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 20 || !(code === "EPERM" || code === "EACCES" || code === "EBUSY")) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 5 + attempt * 5));
    }
  }
}

export async function readJsonOrDefault<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return fallback;
    }
    throw error;
  }
}

/**
 * Monotonic "UtilityCore has durably stored every record up to seq N" cursor.
 * It only moves forward, and it is fsync'd before the in-memory value changes.
 */
export class AckCursor {
  private readonly path: string;
  private value = 0;
  private target = 0;
  private writing?: Promise<void>;

  private constructor(path: string) {
    this.path = path;
  }

  public static async open(path: string): Promise<AckCursor> {
    const cursor = new AckCursor(path);
    const stored = await readJsonOrDefault<{ ackedThroughSeq?: number }>(path, {});
    cursor.value = Number.isInteger(stored.ackedThroughSeq) ? stored.ackedThroughSeq! : 0;
    return cursor;
  }

  public get(): number {
    return this.value;
  }

  /**
   * Advances to seq if it is higher; resolves once a value >= seq is durable.
   * Calls that arrive while a write is in flight coalesce into one follow-up
   * write (fewer fsyncs, less flash wear). get() only ever returns a
   * persisted value, so a crash can only make the cursor lag (safe: resend).
   */
  public async advance(seq: number): Promise<void> {
    if (seq > this.target) {
      this.target = seq;
    }
    while (this.value < seq) {
      if (!this.writing) {
        const target = this.target;
        this.writing = writeFileDurably(this.path, `${JSON.stringify({ ackedThroughSeq: target })}\n`)
          .then(() => {
            this.value = Math.max(this.value, target);
          })
          .finally(() => {
            this.writing = undefined;
          });
      }
      await this.writing;
    }
  }
}
