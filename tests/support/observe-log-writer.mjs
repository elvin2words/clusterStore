// Child process for the crash test: appends records forever and prints
// "ACK <seq>" only after each append has resolved (i.e. is durable).
import { SampleLog } from "../../services/observe/src/store/sample-log.ts";

const directory = process.argv[2];
const log = await SampleLog.open({ directory, maxSegmentBytes: 64 * 1024, maxTotalBytes: 64 * 1024 * 1024 });
process.stdout.write(`READY ${String(log.headSeq())}\n`);
for (;;) {
  const record = await log.append({
    kind: "sample",
    sourceId: "crash-test",
    simulated: true,
    sampledAt: new Date().toISOString(),
    readings: [{ signal: "battery_voltage_v", value: 51.2, unit: "V", source: "measured", quality: "good" }]
  });
  process.stdout.write(`ACK ${String(record.seq)}\n`);
}
