/**
 * Starts the background workers (see workers.ts) for one server process.
 *
 *   pump      event inbox -> engine          kicked on webhook/inbound, sweep every 10 min
 *   dispatch  outbox -> channel provider     kicked after approvals and pump runs, plus a timer for the next
 *                                            quiet-hours release, sweep every 10 min
 *   evaluate  owners due for a check -> queue every 10 min (only owners whose next_check_at has passed)
 *   embed     stories + KB passages -> vectors  kicked after pump runs and KB edits, sweep every 10 min
 *   writeback dms_outbox -> dealer DMS      kicked after bookings, sweep every 10 min (retries with backoff)
 *   recalls   NHTSA check per make/model/year  daily (new findings re-evaluate the affected owners)
 *   retention expired media purge            daily
 */
import { all, get } from './db.ts';
import { audit } from './audit.ts';
import { change } from './bus.ts';
import { clock } from './clock.ts';
import { dispatchQueued } from './channel.ts';
import { evaluateAll, evaluateOwnership } from './engine.ts';
import { embedPendingStories } from './feedback.ts';
import { runPump, type Runtime } from './runtime.ts';
import { deliverWritebacks } from './dms.ts';
import { embedPendingChunks } from './kb.ts';
import { kick, registerWorker, unregisterWorkers, type WorkerName } from './workers.ts';

const SWEEP_MS = 10 * 60_000;
const DAY = 24 * 3600_000;

export function startScheduler(rt: Runtime): () => void {
  let releaseTimer: NodeJS.Timeout | undefined;

  /** Wakes dispatch exactly when the earliest held (quiet-hours) message becomes sendable. */
  const scheduleNextRelease = async () => {
    const next = await get<{ at: string | null }>(rt.db, `SELECT MIN(send_after) AS at FROM messages WHERE status = 'queued' AND send_after > ?`, clock.iso());
    clearTimeout(releaseTimer);
    if (!next?.at) return;
    const ms = Math.min(Math.max(new Date(next.at).getTime() - clock.now().getTime(), 1000), SWEEP_MS);
    releaseTimer = setTimeout(() => kick('dispatch'), ms);
    releaseTimer.unref();
  };

  registerWorker('pump', async () => {
    const out = await runPump(rt);
    for (const t of out.tenants) change(t, 'events');
    if (out.processed > 0) {
      kick('dispatch');
      kick('embed');
    }
  });
  registerWorker('dispatch', async () => {
    const out = await dispatchQueued(rt.db, rt.channel);
    await scheduleNextRelease();
    if (out.sent + out.failed > 0) for (const t of await all<{ id: string }>(rt.db, 'SELECT id FROM tenants')) change(t.id, 'messages');
  });
  registerWorker('evaluate', async () => {
    for (const t of await all<{ id: string }>(rt.db, 'SELECT id FROM tenants')) {
      if (await evaluateAll(rt.ctx, t.id, { dueOnly: true })) change(t.id, 'queue');
    }
    kick('dispatch');
  });
  registerWorker('embed', async () => {
    await embedPendingStories(rt.db, rt.ai);
    await embedPendingChunks(rt.db, rt.ai);
  });
  registerWorker('writeback', () => deliverWritebacks(rt.db, rt.cfg.dms));
  registerWorker('recalls', async () => {
    for (const t of await all<{ id: string }>(rt.db, 'SELECT id FROM tenants')) {
      const touched = await rt.recall.refreshTenant(t.id);
      for (const id of touched) await evaluateOwnership(rt.ctx, id);
      if (touched.length) change(t.id, 'queue');
    }
  });
  registerWorker('retention', async () => {
    const n = await rt.media.purgeExpired(clock.now());
    if (n) await audit(rt.db, 'system', 'system:retention', 'media.purged', 'media', { count: n });
  });

  const every = (name: WorkerName, ms: number) => {
    const t = setInterval(() => kick(name), ms);
    t.unref();
    return t;
  };
  const timers = [every('pump', SWEEP_MS), every('dispatch', SWEEP_MS), every('evaluate', SWEEP_MS), every('embed', SWEEP_MS), every('writeback', SWEEP_MS), every('recalls', DAY), every('retention', DAY)];
  // Catch up on anything left from before this process started.
  for (const name of ['pump', 'dispatch', 'evaluate', 'embed', 'writeback'] as const) kick(name);

  return () => {
    for (const t of timers) clearInterval(t);
    clearTimeout(releaseTimer);
    unregisterWorkers();
  };
}
