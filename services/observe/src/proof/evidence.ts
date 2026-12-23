/**
 * Battery Proof (Milestone 4): sealed evidence records.
 *
 * What a valid seal shows: the record is exactly what this device's key
 * signed when it was recorded, in this order, with nothing removed in
 * between. What it does NOT show: that the sensor was accurate, that the
 * device was not compromised before recording, or anything about the
 * battery's future life.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { GENESIS_HASH, type LogRecord, type RecordSeal, type RecordSealer } from "../types.ts";

export const EVIDENCE_SCHEMA = "clusterstore.evidence/1";
export const ANCHOR_SCHEMA = "clusterstore.anchor/1";

/** Deterministic JSON: object keys sorted, undefined dropped (as JSON.stringify does). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const entries = Object.keys(value as Record<string, unknown>)
    .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(",")}}`;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function recordHash(record: LogRecord, deviceId: string, prev: string): string {
  const { seal: _seal, ...body } = record;
  return sha256Hex(canonicalJson({ schema: EVIDENCE_SCHEMA, deviceId, prev, record: body }));
}

const signedMessage = (hash: string): Buffer => Buffer.from(`${EVIDENCE_SCHEMA}\n${hash}`, "utf8");

export function keyFingerprint(publicKey: KeyObject | string): string {
  const key = typeof publicKey === "string" ? createPublicKey(publicKey) : publicKey;
  return sha256Hex(key.export({ type: "spki", format: "der" }).toString("base64")).slice(0, 16);
}

// --------------------------------------------------------------- keys ----

/** Walks up from `path` looking for a git work tree. */
export function insideGitWorkTree(path: string): string | undefined {
  let current = resolve(path);
  for (;;) {
    if (existsSync(join(current, ".git"))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function refuseKeyInRepository(path: string): void {
  const repo = insideGitWorkTree(dirname(resolve(path)));
  if (repo) {
    throw new Error(
      `Refusing to use a device key inside a git work tree (${repo}). Keep device keys outside any repository.`
    );
  }
}

export interface DeviceKeyFiles {
  privateKeyPath: string;
  publicKeyPath: string;
  keyId: string;
}

export async function generateDeviceKey(directory: string, name = "observe-device"): Promise<DeviceKeyFiles> {
  const privateKeyPath = join(resolve(directory), `${name}.key.pem`);
  refuseKeyInRepository(privateKeyPath);
  if (existsSync(privateKeyPath)) {
    throw new Error(`${privateKeyPath} already exists; refusing to overwrite a device key.`);
  }
  await mkdir(dirname(privateKeyPath), { recursive: true });
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const publicKeyPath = join(resolve(directory), `${name}.pub.pem`);
  await writeFile(privateKeyPath, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600, flag: "wx" });
  await chmod(privateKeyPath, 0o600).catch(() => undefined);
  await writeFile(publicKeyPath, publicKey.export({ type: "spki", format: "pem" }), { flag: "wx" });
  return { privateKeyPath, publicKeyPath, keyId: keyFingerprint(publicKey) };
}

export class Ed25519RecordSealer implements RecordSealer {
  public readonly keyId: string;
  public readonly publicKeyPem: string;
  private readonly deviceId: string;
  private readonly privateKey: KeyObject;

  private constructor(deviceId: string, privateKey: KeyObject) {
    this.deviceId = deviceId;
    this.privateKey = privateKey;
    const publicKey = createPublicKey(privateKey);
    this.keyId = keyFingerprint(publicKey);
    this.publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  }

  public static async fromFile(deviceId: string, privateKeyPath: string): Promise<Ed25519RecordSealer> {
    refuseKeyInRepository(privateKeyPath);
    const key = createPrivateKey(await readFile(privateKeyPath, "utf8"));
    if (key.asymmetricKeyType !== "ed25519") {
      throw new Error("Device evidence key must be Ed25519.");
    }
    return new Ed25519RecordSealer(deviceId, key);
  }

  public seal(record: LogRecord, prevHash: string): RecordSeal {
    const hash = recordHash(record, this.deviceId, prevHash);
    return {
      alg: "ed25519-sha256",
      keyId: this.keyId,
      prev: prevHash,
      hash,
      sig: sign(null, signedMessage(hash), this.privateKey).toString("base64")
    };
  }
}

// ------------------------------------------------------------- anchor ----

/**
 * The latest hash held by a party other than the device (UtilityCore, or a
 * copy taken by the owner). A bundle that ends before the anchored sequence
 * number, or disagrees with its hash, has been truncated or rewritten.
 */
export interface EvidenceAnchor {
  schema: typeof ANCHOR_SCHEMA;
  deviceId: string;
  seq: number;
  hash: string;
  anchoredAt: string;
  anchoredBy: string;
}

// -------------------------------------------------------- verification ----

export type ChainFindingCode =
  | "unsealed_record"
  | "unknown_key"
  | "bad_signature"
  | "hash_mismatch"
  | "chain_break"
  | "sequence_not_increasing"
  | "sequence_gap"
  | "anchor_device_mismatch"
  | "truncated_before_anchor"
  | "anchor_hash_mismatch"
  | "anchor_precedes_bundle";

export interface ChainFinding {
  code: ChainFindingCode;
  severity: "fail" | "info";
  seqs: number[];
  count: number;
  message: string;
}

export interface ChainVerification {
  ok: boolean;
  records: number;
  firstSeq?: number;
  lastSeq?: number;
  headHash?: string;
  startsAtGenesis: boolean;
  anchorChecked: boolean;
  findings: ChainFinding[];
}

const MESSAGES: Record<ChainFindingCode, string> = {
  unsealed_record: "Record carries no seal.",
  unknown_key: "Record was sealed by a different key than the one supplied.",
  bad_signature: "Signature does not verify with the supplied public key.",
  hash_mismatch: "Record content differs from what was sealed (edited).",
  chain_break: "Record does not link to the one before it (removed, inserted or reordered).",
  sequence_not_increasing: "Sequence numbers go backwards (reordered).",
  sequence_gap: "Sequence numbers skip (records removed).",
  anchor_device_mismatch: "Anchor belongs to a different device.",
  truncated_before_anchor: "Bundle ends before the off-device anchor: later records were removed.",
  anchor_hash_mismatch: "Record at the anchored sequence differs from the anchored hash (rewritten).",
  anchor_precedes_bundle: "Anchor is older than the first record in the bundle; it cannot be checked here."
};

export function verifyChain(
  records: LogRecord[],
  options: { deviceId: string; publicKeyPem: string; anchor?: EvidenceAnchor }
): ChainVerification {
  const publicKey = createPublicKey(options.publicKeyPem);
  const keyId = keyFingerprint(publicKey);
  const found = new Map<ChainFindingCode, number[]>();
  const add = (code: ChainFindingCode, seq: number): void => {
    const list = found.get(code) ?? [];
    list.push(seq);
    found.set(code, list);
  };
  let previous: LogRecord | undefined;
  for (const record of records) {
    const seal = record.seal;
    if (!seal) {
      add("unsealed_record", record.seq);
      previous = record;
      continue;
    }
    if (seal.keyId !== keyId) add("unknown_key", record.seq);
    if (!verify(null, signedMessage(seal.hash), publicKey, Buffer.from(seal.sig, "base64"))) {
      add("bad_signature", record.seq);
    }
    if (recordHash(record, options.deviceId, seal.prev) !== seal.hash) add("hash_mismatch", record.seq);
    if (previous) {
      if (record.seq <= previous.seq) add("sequence_not_increasing", record.seq);
      else if (record.seq !== previous.seq + 1) add("sequence_gap", record.seq);
      if (seal.prev !== previous.seal?.hash) add("chain_break", record.seq);
    }
    previous = record;
  }

  let anchorChecked = false;
  const anchor = options.anchor;
  const last = records.at(-1);
  if (anchor) {
    if (anchor.deviceId !== options.deviceId) {
      add("anchor_device_mismatch", anchor.seq);
    } else if (!last || anchor.seq > last.seq) {
      add("truncated_before_anchor", anchor.seq);
    } else if (anchor.seq < records[0]!.seq) {
      add("anchor_precedes_bundle", anchor.seq);
    } else {
      const at = records.find((record) => record.seq === anchor.seq);
      anchorChecked = true;
      if (!at || at.seal?.hash !== anchor.hash) add("anchor_hash_mismatch", anchor.seq);
    }
  }

  const findings: ChainFinding[] = [...found].map(([code, seqs]) => ({
    code,
    severity: code === "anchor_precedes_bundle" ? "info" : "fail",
    seqs: seqs.slice(0, 10),
    count: seqs.length,
    message: MESSAGES[code]
  }));
  return {
    ok: records.length > 0 && findings.every((finding) => finding.severity !== "fail"),
    records: records.length,
    firstSeq: records[0]?.seq,
    lastSeq: last?.seq,
    headHash: last?.seal?.hash,
    startsAtGenesis: records[0]?.seal?.prev === GENESIS_HASH,
    anchorChecked,
    findings
  };
}
