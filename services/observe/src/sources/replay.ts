import { readFile } from "node:fs/promises";
import type { SourceSnapshot } from "../types.ts";
import type { ObserveSource } from "./source.ts";

export class ReplayExhaustedError extends Error {
  public constructor(sourceId: string) {
    super(`Replay source ${sourceId} has no more recorded samples.`);
    this.name = "ReplayExhaustedError";
  }
}

/**
 * Replays recorded snapshots in order, one per read(). The timestamps are the
 * recorded ones, so a day of data can be replayed in seconds. Recordings are
 * JSON Lines of SourceSnapshot. Their `simulated` flag is kept, and the source
 * reports simulated=true when any line is simulated, so synthetic data can
 * never pass as real.
 */
export class ReplaySource implements ObserveSource {
  public readonly id: string;
  public readonly simulated: boolean;
  private readonly snapshots: SourceSnapshot[];
  private index = 0;

  public constructor(id: string, snapshots: SourceSnapshot[]) {
    this.id = id;
    this.snapshots = snapshots;
    this.simulated = snapshots.some((snapshot) => snapshot.simulated);
  }

  public static async fromJsonLines(id: string, path: string): Promise<ReplaySource> {
    const text = await readFile(path, "utf8");
    const snapshots = text
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as SourceSnapshot);
    return new ReplaySource(id, snapshots);
  }

  public remaining(): number {
    return this.snapshots.length - this.index;
  }

  public async read(): Promise<SourceSnapshot> {
    const snapshot = this.snapshots[this.index];
    if (!snapshot) {
      throw new ReplayExhaustedError(this.id);
    }
    this.index += 1;
    return { ...snapshot, sourceId: this.id };
  }
}
