// Offline verifier for a ClusterStore Observe evidence bundle.
//   npm run verify:observe -- bundle.json [--public-key device.pub.pem] [--anchor anchor.json] [--json]
// Exit code: 0 verified, 1 verification failed, 2 usage error.
import { readFile } from "node:fs/promises";
import { verifyEvidenceBundle } from "../services/observe/src/proof/bundle.ts";

const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const bundlePath = args.find((arg, index) => !arg.startsWith("--") && !["--public-key", "--anchor"].includes(args[index - 1]));
if (!bundlePath) {
  console.error("usage: observe-verify <bundle.json> [--public-key device.pub.pem] [--anchor anchor.json] [--json]");
  process.exit(2);
}

const bundle = JSON.parse(await readFile(bundlePath, "utf8"));
const publicKeyPem = flag("--public-key") ? await readFile(flag("--public-key"), "utf8") : undefined;
const anchor = flag("--anchor") ? JSON.parse(await readFile(flag("--anchor"), "utf8")) : undefined;
const result = verifyEvidenceBundle(bundle, { publicKeyPem, anchor });

if (args.includes("--json")) {
  console.log(JSON.stringify(result, null, 2));
} else {
  if (bundle.simulated) console.log("NOTE: this bundle contains SIMULATED data.");
  console.log(`${result.ok ? "VERIFIED" : "FAILED"}: ${result.chain.records} records #${result.chain.firstSeq}-#${result.chain.lastSeq}, device ${bundle.deviceId}`);
  console.log(`  chain ${result.chain.ok ? "intact" : "BROKEN"}; anchor ${result.chain.anchorChecked ? "matched" : "not checked"}; report ${result.reportMatches ? "matches records" : "DOES NOT MATCH"}; analysis reproduced ${result.analysis.reproduced}, mismatched ${result.analysis.mismatched}, missing ${result.analysis.notReproduced}`);
  for (const finding of result.findings) {
    console.log(`  [${finding.severity}] ${finding.code}: ${finding.message}${finding.seqs ? ` seq ${finding.seqs.join(",")}` : ""}`);
  }
  console.log("  A valid result shows the records were not altered after recording. It does not prove sensor accuracy or future battery life.");
}
process.exit(result.ok ? 0 : 1);
