import type { UplinkTransport } from "./uplink.ts";

/**
 * In-process message bus for the demo and tests: connects an ObserveUplink
 * to a ReferenceIngestReceiver without a broker. Delivery is asynchronous and
 * in order. It is not a substitute for broker testing (see observe.test.mjs).
 */
export class LoopbackBus {
  private readonly handlers = new Map<string, Array<(payload: string) => Promise<void>>>();
  private queue: Promise<void> = Promise.resolve();

  public endpoint(): UplinkTransport {
    return {
      publish: async (topic, payload) => {
        const targets = [...(this.handlers.get(topic) ?? [])];
        this.queue = this.queue.then(async () => {
          for (const handler of targets) {
            await handler(payload);
          }
        });
      },
      subscribe: async (topic, handler) => {
        const list = this.handlers.get(topic) ?? [];
        list.push(handler);
        this.handlers.set(topic, list);
      },
      isConnected: () => true,
      onConnect: () => undefined,
      close: async () => undefined
    };
  }

  /** Resolves when every message published so far has been handled. */
  public async drain(): Promise<void> {
    let last: Promise<void>;
    do {
      last = this.queue;
      await last;
    } while (last !== this.queue);
  }
}
