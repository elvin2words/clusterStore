#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { ObserveRuntime, type ObserveConfig } from "./runtime.ts";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const configPath = argument("--config");
if (!configPath) {
  console.error("Usage: observe --config <observe.json>");
  process.exit(2);
}
const base = dirname(resolve(configPath));
const at = (path: string): string => (isAbsolute(path) ? path : resolve(base, path));
const config = JSON.parse(await readFile(configPath, "utf8")) as ObserveConfig;
config.log.directory = at(config.log.directory);
config.cursorPath = at(config.cursorPath);
for (const source of config.sources) {
  if (source.kind === "replay") {
    source.path = at(source.path);
  }
}

const runtime = new ObserveRuntime({ config });
await runtime.start();
console.log(
  `[observe] ${config.siteId}/${config.deviceId} running (read-only)${runtime.address ? ` at ${runtime.address}` : ""}`
);
const shutdown = async (): Promise<void> => {
  await runtime.stop();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
