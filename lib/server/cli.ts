/** Operator CLI: `seed` (drops and recreates all data), `eval` (scenario checks), `audit` (verify hash chain). */
import { join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { loadConfig, loadEnvFile } from './config.ts';
import { openDb, closeDb, resetDb } from './db.ts';
import { RecallService } from './recall.ts';
import { previewChannel } from './channel.ts';
import { seed } from './synth.ts';
import { verifyAuditChain } from './audit.ts';
import { runEval } from '../../eval/run.ts';
import { drainBackground } from './background.ts';

const ROOT = resolve(import.meta.dirname, '../..');
loadEnvFile(join(ROOT, '.env'));
const cmd = process.argv[2];
const cfg = loadConfig({ ...process.env, HOST: process.env.HOST ?? '127.0.0.1' });
const dataDir = resolve(ROOT, cfg.dataDir);
const dbOptions = { url: cfg.databaseUrl || undefined, dataDir: join(dataDir, 'pglite') };

async function main(): Promise<number> {
  if (cmd === 'seed') {
    mkdirSync(dataDir, { recursive: true });
    const db = await openDb(dbOptions);
    await resetDb(db);
    const summary = await seed(db, cfg, new RecallService(db, cfg.recallMode), previewChannel(cfg), 80);
    console.log(JSON.stringify(summary, null, 2));
    await drainBackground();
    await closeDb(db);
    return 0;
  }
  if (cmd === 'eval') {
    const report = await runEval(cfg);
    console.log(report.live ? `Live vendor checks: ${report.live}` : 'Live vendor checks skipped (AI_PROVIDER=off).');
    for (const c of report.checks) console.log(`${c.pass ? 'PASS' : 'FAIL'}  ${c.name}${c.pass ? '' : `  -> ${c.detail}`}`);
    console.log(`\n${report.passed}/${report.checks.length} checks passed`);
    return report.passed === report.checks.length ? 0 : 1;
  }
  if (cmd === 'audit') {
    const db = await openDb(dbOptions);
    const r = await verifyAuditChain(db);
    console.log(JSON.stringify(r));
    await drainBackground();
    await closeDb(db);
    return r.ok ? 0 : 1;
  }
  console.log('usage: cli.ts <seed|eval|audit>');
  return 2;
}

main().then((code) => process.exit(code), (err) => {
  console.error((err as Error).message);
  process.exit(1);
});
