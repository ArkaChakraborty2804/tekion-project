/**
 * Background workers, event-driven with a slow safety sweep.
 *
 * Each worker runs when something happens (kick) and on a fixed sweep interval, so work left behind by a restart is
 * still picked up. A worker never runs twice at once in a process: a kick during a run schedules exactly one re-run.
 * Across processes, the jobs themselves claim rows with FOR UPDATE SKIP LOCKED, so N servers never double-process.
 *
 * The registry lives on globalThis (shared.ts) so Next.js route handlers, which load a separate copy of this module,
 * kick the same workers that server.ts started. Kicking an unregistered worker (tests, CLI) is a no-op.
 */
import { shared } from './shared.ts';
import { afterCommit } from './db.ts';

export type WorkerName = 'pump' | 'dispatch' | 'evaluate' | 'embed' | 'recalls' | 'retention' | 'writeback';

interface Worker { run: () => Promise<unknown>; running: boolean; again: boolean }

const registry = shared('workers', () => new Map<WorkerName, Worker>());

export function registerWorker(name: WorkerName, run: () => Promise<unknown>): void {
  registry.set(name, { run, running: false, again: false });
}

export function unregisterWorkers(): void {
  registry.clear();
}

/** True when server.ts has started the workers (false in the CLI, eval and tests). */
export function workersRunning(): boolean {
  return registry.size > 0;
}

const delayed = shared('workers.delayed', () => new Map<WorkerName, NodeJS.Timeout>());

/**
 * Runs the worker once after `ms`, collapsing repeated calls into one run (debounce). Used to let a burst of DMS events
 * about the same car land before planning, so the plan never acts on a half-delivered history.
 */
export function kickSoon(name: WorkerName, ms: number): void {
  afterCommit(() => {
    clearTimeout(delayed.get(name));
    const t = setTimeout(() => { delayed.delete(name); start(name); }, ms);
    t.unref();
    delayed.set(name, t);
  });
}

/**
 * Runs the worker now (or once more right after its current run). Inside a transaction it waits for the commit,
 * so the worker sees the rows that triggered it. Never throws.
 */
export function kick(name: WorkerName): void {
  afterCommit(() => start(name));
}

function start(name: WorkerName): void {
  const w = registry.get(name);
  if (!w) return;
  if (w.running) {
    w.again = true;
    return;
  }
  w.running = true;
  void (async () => {
    try {
      do {
        w.again = false;
        await w.run();
      } while (w.again);
    } catch (err) {
      console.error(`[worker:${name}]`, (err as Error).message);
    } finally {
      w.running = false;
    }
  })();
}

/** Resolves when no registered worker is running (tests, shutdown). */
export async function workersIdle(): Promise<void> {
  while ([...registry.values()].some((w) => w.running)) await new Promise((r) => setTimeout(r, 20));
}
