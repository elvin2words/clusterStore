// Creates a per-device Ed25519 evidence key OUTSIDE any git work tree.
//   npm run keygen:observe -- --out <directory> [--name observe-device]
import { generateDeviceKey } from "../services/observe/src/proof/evidence.ts";

const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const out = flag("--out");
if (!out) {
  console.error("usage: observe-keygen --out <directory outside the repository> [--name observe-device]");
  process.exit(2);
}
try {
  const files = await generateDeviceKey(out, flag("--name"));
  console.log(`private key: ${files.privateKeyPath} (keep on the device; never commit)`);
  console.log(`public key:  ${files.publicKeyPath} (register with UtilityCore / give to verifiers)`);
  console.log(`key id:      ${files.keyId}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
