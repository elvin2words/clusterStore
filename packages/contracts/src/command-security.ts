import type { RemoteCommand } from "./types.ts";

/**
 * Detached signature carried inside a RemoteCommand. UtilityCore signs the
 * canonical JSON of the command (every field except `signature`) with an
 * Ed25519 private key; the bridge verifies it against a pinned public key
 * identified by `keyId`.
 */
export interface CommandSignature {
  alg: "Ed25519";
  keyId: string;
  /** Base64 signature over commandSigningInput(command). */
  value: string;
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => canonicalize(entry));
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort()
        .map((key) => [key, canonicalize(record[key])])
    );
  }
  return value;
}

/** Deterministic JSON: object keys sorted recursively, no whitespace. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

/** The exact UTF-8 string that is signed and verified for a command. */
export function commandSigningInput(command: RemoteCommand): string {
  const { signature: _signature, ...unsigned } = command;
  return canonicalJson(unsigned);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(issues: string[], record: Record<string, unknown>, key: string, label: string): void {
  if (typeof record[key] !== "string" || (record[key] as string).length === 0) {
    issues.push(`${label} must be a non-empty string.`);
  }
}

/**
 * Structural validation of an untrusted command payload (types only).
 * Semantic checks (TTL, target, scopes, limits) are done separately by the
 * bridge router and the EMS.
 */
export function validateRemoteCommandShape(value: unknown): string[] {
  const issues: string[] = [];
  if (!isRecord(value)) {
    return ["Command must be a JSON object."];
  }

  for (const key of ["id", "idempotencyKey", "type", "createdAt", "expiresAt", "requestedBy"]) {
    requireString(issues, value, key, key);
  }

  if (typeof value.sequence !== "number" || !Number.isFinite(value.sequence)) {
    issues.push("sequence must be a number.");
  }

  if (!isRecord(value.target)) {
    issues.push("target must be an object.");
  } else {
    requireString(issues, value.target, "siteId", "target.siteId");
    requireString(issues, value.target, "clusterId", "target.clusterId");
    if (
      value.target.nodeIds !== undefined &&
      (!Array.isArray(value.target.nodeIds) ||
        value.target.nodeIds.some((entry) => typeof entry !== "string"))
    ) {
      issues.push("target.nodeIds must be an array of strings.");
    }
  }

  if (!isRecord(value.authorization)) {
    issues.push("authorization must be an object.");
  } else {
    for (const key of ["tokenId", "role", "issuedAt", "expiresAt"]) {
      requireString(issues, value.authorization, key, `authorization.${key}`);
    }
    if (
      !Array.isArray(value.authorization.scopes) ||
      value.authorization.scopes.some((entry) => typeof entry !== "string")
    ) {
      issues.push("authorization.scopes must be an array of strings.");
    }
  }

  if (!isRecord(value.payload)) {
    issues.push("payload must be an object.");
  }

  if (value.signature !== undefined) {
    if (!isRecord(value.signature)) {
      issues.push("signature must be an object.");
    } else {
      if (value.signature.alg !== "Ed25519") {
        issues.push("signature.alg must be 'Ed25519'.");
      }
      requireString(issues, value.signature, "keyId", "signature.keyId");
      requireString(issues, value.signature, "value", "signature.value");
    }
  }

  return issues;
}
