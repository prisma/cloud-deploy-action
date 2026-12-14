// Deletes the Project this run deployed e2e/single-app into, then the Projects
// of finished runs that could not delete their own. The action cannot destroy
// a deploy with no Composer module, so each job gets a Project of its own,
// named cloud-deploy-action-e2e-single-<run id>-<attempt>-<matrix entry>. A
// leftover that will not go away fails the job only once it is a day old.
import { spawnSync } from "node:child_process";
import { finishedRun } from "./finished-run.mjs";

const RUN_PROJECT_RE = /^cloud-deploy-action-e2e-single-(\d+)-\d+(?:-[a-z]+)?$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const { PROJECT = "" } = process.env;
if (!RUN_PROJECT_RE.test(PROJECT)) throw new Error(`refusing to delete "${PROJECT}": not a Project of this job`);

function prisma(...args) {
  const run = spawnSync("npx", ["--yes", "prisma@latest", ...args, "--json"], { encoding: "utf8" });
  for (const line of run.stdout.split("\n")) {
    try {
      const { kind, envelope } = JSON.parse(line);
      if (kind === "result") return envelope;
    } catch {}
  }
  throw new Error(`prisma ${args.join(" ")} printed no result:\n${run.stdout}${run.stderr}`);
}

function projects() {
  const listed = prisma("project", "list");
  if (!listed.ok) throw new Error(`prisma project list failed: ${JSON.stringify(listed.diagnostics)}`);
  return listed.result.items.filter((project) => RUN_PROJECT_RE.test(project.name));
}

function deleteProject({ id, name }) {
  const deleted = prisma("project", "delete", id, "--confirm", id);
  console.log(deleted.ok ? `deleted Project ${name}` : `could not delete Project ${name}: ${JSON.stringify(deleted.diagnostics)}`);
  return deleted.ok;
}

const failed = [];
let swept = 0;
const listed = projects();
// This run's own Project goes first, so an error in the sweep cannot leave it deployed.
const own = listed.find((project) => project.name === PROJECT);
if (own && !deleteProject(own)) failed.push(own.name);
for (const project of listed) {
  if (project === own) continue;
  const run = await finishedRun(project.name.match(RUN_PROJECT_RE)[1]);
  if (!run) continue;
  if (deleteProject(project)) {
    swept++;
  } else if (Date.now() - run.createdAt > DAY_MS) {
    failed.push(project.name);
  }
}
// Another run's sweep may have deleted a Project this one could not.
const remaining = failed.length > 0 ? projects().map((project) => project.name) : [];
const stuck = failed.filter((name) => remaining.includes(name));
console.log(`swept ${swept} leftover Project(s)`);
if (stuck.length > 0) {
  console.error(`::error::could not delete: ${stuck.join(", ")}; see the README for removing one by hand`);
  process.exit(1);
}
