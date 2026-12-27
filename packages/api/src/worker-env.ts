import { AsyncLocalStorage } from "node:async_hooks";
import type { AiBinding } from "@avhomes/core";

/** Bindings published by the Cloudflare Worker entry for the current request. */
export interface WorkerBindings {
  AI?: AiBinding;
  waitUntil?: (work: Promise<unknown>) => void;
}

const STORAGE_KEY = Symbol.for("avhomes.api.worker-bindings");

type GlobalWithBindings = typeof globalThis & {
  [STORAGE_KEY]?: AsyncLocalStorage<WorkerBindings>;
};

const globalWithBindings = globalThis as GlobalWithBindings;
const storage =
  globalWithBindings[STORAGE_KEY] ?? new AsyncLocalStorage<WorkerBindings>();

if (!globalWithBindings[STORAGE_KEY]) {
  globalWithBindings[STORAGE_KEY] = storage;
}

/** Run a function with the Worker bindings in scope. */
export function withWorkerBindings<T>(bindings: WorkerBindings, fn: () => T): T {
  return storage.run(bindings, fn);
}

/** Read bindings lazily; route modules are imported outside request scope. */
export function getWorkerBindings(): WorkerBindings | undefined {
  return storage.getStore();
}
