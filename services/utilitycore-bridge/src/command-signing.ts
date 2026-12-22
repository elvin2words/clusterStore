import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject
} from "node:crypto";
import { commandSigningInput } from "@clusterstore/contracts";
import type { RemoteCommand } from "@clusterstore/contracts";

export interface CommandSignatureVerification {
  valid: boolean;
  reason?: string;
  keyId?: string;
}

/** Signs a command with an Ed25519 private key (PEM). Used by UtilityCore and tooling. */
export function signRemoteCommand(
  command: RemoteCommand,
  privateKeyPem: string,
  keyId: string
): RemoteCommand {
  const { signature: _previous, ...unsigned } = command;
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("Command signing key must be an Ed25519 private key.");
  }
  const value = sign(null, Buffer.from(commandSigningInput(unsigned), "utf8"), key).toString("base64");
  return { ...unsigned, signature: { alg: "Ed25519", keyId, value } };
}

export function loadEd25519PublicKey(pem: string): KeyObject {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519") {
    throw new Error("Command verification key must be an Ed25519 public key.");
  }
  return key;
}

/** Verifies a command's signature against a set of trusted public keys by keyId. */
export function verifyRemoteCommandSignature(
  command: RemoteCommand,
  trustedKeys: ReadonlyMap<string, KeyObject>
): CommandSignatureVerification {
  const signature = command.signature;
  if (!signature) {
    return { valid: false, reason: "Command is not signed." };
  }
  if (signature.alg !== "Ed25519") {
    return { valid: false, reason: `Unsupported signature algorithm '${String(signature.alg)}'.` };
  }
  const key = trustedKeys.get(signature.keyId);
  if (!key) {
    return { valid: false, reason: `Signing key '${signature.keyId}' is not trusted by this bridge.` };
  }

  let signatureBytes: Buffer;
  try {
    signatureBytes = Buffer.from(signature.value, "base64");
  } catch {
    return { valid: false, reason: "Command signature is not valid base64." };
  }

  const ok = verify(
    null,
    Buffer.from(commandSigningInput(command), "utf8"),
    key,
    signatureBytes
  );
  return ok
    ? { valid: true, keyId: signature.keyId }
    : { valid: false, reason: "Command signature does not match its contents.", keyId: signature.keyId };
}

/** Generates a fresh Ed25519 key pair (PEM) for provisioning and tests. */
export function generateCommandSigningKeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString()
  };
}
