// Destroys e2e environments whose GitHub Actions run has finished: runs that
// could not destroy their own. CI names each environment
// e2e-<run id>-<attempt>-<matrix entry>, so a run that is still going keeps its
// environment. A leftover that will not go away fails the sweep only once it is
// a day old, so one stuck destroy does not fail every run straight away.
import { listedItems, readEnvelope } from '../../cli-json.mjs';
import { finishedRun } from '../../finished-run.mjs';
import { APP_NAME } from '../app-name.ts';
import { destroyEnvironment } from './environments.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

function environments(): string[] {
  const listed = Bun.spawnSync(['bun', 'run', '--bun', 'prisma', 'branch', 'list', '--project', APP_NAME, '--json']);
  const envelope = readEnvelope(listed.stdout.toString());
  if (!envelope) throw new Error(`prisma branch list printed no result:\n${listed.stdout}${listed.stderr}`);
  if (!envelope.ok) throw new Error(`prisma branch list failed:\n${listed.stdout}${listed.stderr}`);
  return listedItems(envelope).map((branch: { name: string }) => branch.name);
}

const undestroyedOld: string[] = [];
let destroyed = 0;
for (const name of environments()) {
  const runId = name.match(/^e2e-(\d+)-\d+-[a-z]+$/)?.[1];
  if (!runId) continue;
  const run = await finishedRun(runId);
  if (!run) continue;
  if (await destroyEnvironment(name)) {
    destroyed++;
  } else if (Date.now() - run.createdAt > DAY_MS) {
    undestroyedOld.push(name);
  }
}
// Another sweep may have removed an environment this one failed to destroy.
const remaining = undestroyedOld.length > 0 ? environments() : [];
const stuck = undestroyedOld.filter((name) => remaining.includes(name)).length;
console.log(`swept ${destroyed} leftover environment(s)`);
if (stuck > 0) {
  console.error(`::error::${stuck} leftover environment(s) older than a day could not be destroyed; see the README for removing one by hand`);
  process.exit(1);
}
