import { MetricType, WasmResult } from "./constants.js";
import type { MetricSnapshot, SharedDataStore } from "./options.js";
import { utf8Encode } from "./codec.js";

interface SharedEntry {
  value: Uint8Array;
  cas: number;
}

/** proxy_{get,set}_shared_data: isolate-local key/value store with compare-and-swap. */
export class SharedData {
  private readonly entries = new Map<string, SharedEntry>();
  private nextCas = 1;
  private dirty = false;

  get(key: string): SharedEntry | undefined {
    return this.entries.get(key);
  }

  set(key: string, value: Uint8Array, cas: number): WasmResult {
    const existing = this.entries.get(key);
    if (cas !== 0 && existing?.cas !== cas) {
      return WasmResult.CasMismatch;
    }
    this.entries.set(key, { value, cas: this.nextCas++ });
    this.dirty = true;
    return WasmResult.Ok;
  }

  async load(store: SharedDataStore): Promise<void> {
    const loaded = await store.load();
    for (const [key, value] of Object.entries(loaded)) {
      const bytes = typeof value === "string" ? utf8Encode(value) : value;
      this.entries.set(key, { value: bytes, cas: this.nextCas++ });
    }
  }

  async flush(store: SharedDataStore): Promise<void> {
    if (!this.dirty) {
      return;
    }
    this.dirty = false;
    const snapshot: Record<string, Uint8Array> = {};
    for (const [key, entry] of this.entries) {
      snapshot[key] = entry.value;
    }
    await store.save(snapshot);
  }
}

/** proxy_*_shared_queue: isolate-local named FIFO queues. */
export class SharedQueues {
  private readonly ids = new Map<string, number>();
  private readonly queues = new Map<number, Uint8Array[]>();
  private nextId = 1;

  register(name: string): number {
    const existing = this.ids.get(name);
    if (existing !== undefined) {
      return existing;
    }
    const id = this.nextId++;
    this.ids.set(name, id);
    this.queues.set(id, []);
    return id;
  }

  resolve(name: string): number | undefined {
    return this.ids.get(name);
  }

  enqueue(id: number, value: Uint8Array): boolean {
    const queue = this.queues.get(id);
    if (!queue) {
      return false;
    }
    queue.push(value);
    return true;
  }

  dequeue(id: number): { status: WasmResult; value?: Uint8Array } {
    const queue = this.queues.get(id);
    if (!queue) {
      return { status: WasmResult.NotFound };
    }
    const value = queue.shift();
    return value === undefined ? { status: WasmResult.Empty } : { status: WasmResult.Ok, value };
  }
}

interface Metric {
  id: number;
  type: MetricType;
  name: string;
  value: bigint;
}

/** proxy_*_metric: isolate-local counters, gauges and last-value histograms. */
export class Metrics {
  private readonly byId = new Map<number, Metric>();
  private readonly byKey = new Map<string, number>();
  private nextId = 1;

  define(type: MetricType, name: string): number {
    const key = `${type}:${name}`;
    const existing = this.byKey.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const id = this.nextId++;
    this.byId.set(id, { id, type, name, value: 0n });
    this.byKey.set(key, id);
    return id;
  }

  increment(id: number, offset: bigint): WasmResult {
    const metric = this.byId.get(id);
    if (!metric) {
      return WasmResult.NotFound;
    }
    if (metric.type === MetricType.Histogram) {
      return WasmResult.BadArgument;
    }
    const next = metric.value + offset;
    metric.value = metric.type === MetricType.Counter && next < 0n ? 0n : next;
    return WasmResult.Ok;
  }

  record(id: number, value: bigint): WasmResult {
    const metric = this.byId.get(id);
    if (!metric) {
      return WasmResult.NotFound;
    }
    metric.value = value;
    return WasmResult.Ok;
  }

  get(id: number): bigint | undefined {
    return this.byId.get(id)?.value;
  }

  snapshot(): MetricSnapshot[] {
    return [...this.byId.values()].map((metric) => ({ ...metric }));
  }
}
