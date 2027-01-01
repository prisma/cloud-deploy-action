import assert from "node:assert/strict";
import { test } from "node:test";
import {
  composerArguments,
  deploySection,
  findDeployConfig,
  findLocalPrismaCli,
  hasDeployCommand,
  isSupportedBunVersion,
  selectPrismaCliCommand,
  deploysWithoutComposerModule,
  nearestDirectoryWith,
  singleAppCliCommand,
  takesEntryFlag,
  takesEnvironmentFlag,
} from "../cli.mjs";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

test("runs the local prisma CLI with bun run --bun when the bin exists", () => {
  const [cmd, args, label] = selectPrismaCliCommand("8.0.0-rc.7", true, ["deploy", "module.ts"]);
  assert.equal(cmd, "bun");
  assert.deepEqual(args, ["run", "--bun", "prisma", "deploy", "module.ts"]);
  assert.equal(label, "composer=local prisma CLI (bun run --bun)");
});

test("falls back to bunx with the input version when the bin is absent", () => {
  const [cmd, args, label] = selectPrismaCliCommand("8.0.0-rc.7", false, ["deploy", "module.ts"]);
  assert.equal(cmd, "bunx");
  assert.deepEqual(args, [
    "--bun",
    "-p",
    "prisma@8.0.0-rc.7",
    "prisma",

    "deploy",
    "module.ts",
  ]);
  assert.equal(label, "composer=prisma@8.0.0-rc.7 (bunx fallback)");
});

test("deploy args pass through verbatim on the local CLI, environment included", () => {
  const [, args] = selectPrismaCliCommand("8.1.0", true, [
    "deploy",
    "app/module.ts",
    "--environment",
    "feat/x",
  ]);
  assert.deepEqual(args, [
    "run",
    "--bun",
    "prisma",

    "deploy",
    "app/module.ts",
    "--environment",
    "feat/x",
  ]);
});

test("destroy args pass through verbatim on the bunx fallback", () => {
  const [, args] = selectPrismaCliCommand("8.1.0", false, [
    "destroy",
    "module.ts",
    "--environment",
    "feat/x",
  ]);
  assert.deepEqual(args, [
    "--bun",
    "-p",
    "prisma@8.1.0",
    "prisma",

    "destroy",
    "module.ts",
    "--environment",
    "feat/x",
  ]);
});

test("bunx fallback log label includes the exact version", () => {
  const [, , label] = selectPrismaCliCommand("8.2.0", false, ["deploy", "module.ts"]);
  assert.equal(label, "composer=prisma@8.2.0 (bunx fallback)");
});

test("local CLI label is always the same string regardless of version", () => {
  const [, , label] = selectPrismaCliCommand("8.2.0", true, ["deploy", "module.ts"]);
  assert.equal(label, "composer=local prisma CLI (bun run --bun)");
});

test("accepts bun 1.3.10 and every later version", () => {
  assert.equal(isSupportedBunVersion("1.3.10"), true);
  assert.equal(isSupportedBunVersion("1.3.11"), true);
  assert.equal(isSupportedBunVersion("1.4.0"), true);
  assert.equal(isSupportedBunVersion("2.0.0"), true);
});

test("rejects bun 1.3.9 and older, which omit Content-Length on uploads", () => {
  assert.equal(isSupportedBunVersion("1.3.9"), false);
  assert.equal(isSupportedBunVersion("1.3.0"), false);
  assert.equal(isSupportedBunVersion("1.2.20"), false);
  assert.equal(isSupportedBunVersion("0.8.1"), false);
});

test("rejects output that carries no version", () => {
  assert.equal(isSupportedBunVersion("command not found"), false);
});

test("names the module with --entry for a prisma CLI from 8.0.0-rc.28", () => {
  assert.deepEqual(composerArguments("deploy", "module.ts", "", "8.0.0-rc.28"), [
    "deploy",
    "--entry",
    "module.ts",
  ]);
  assert.deepEqual(composerArguments("deploy", "app/module.ts", "pr-7", "8.0.0-rc.29"), [
    "deploy",
    "--entry",
    "app/module.ts",
    "--stage",
    "pr-7",
  ]);
});

test("names the target with --environment for a prisma CLI from 8.0.0-rc.30", () => {
  assert.deepEqual(composerArguments("deploy", "module.ts", "pr-7", "8.0.0-rc.33"), [
    "deploy",
    "--entry",
    "module.ts",
    "--environment",
    "pr-7",
  ]);
  assert.deepEqual(composerArguments("destroy", "module.ts", "pr-7", "8.1.0"), [
    "destroy",
    "--entry",
    "module.ts",
    "--environment",
    "pr-7",
  ]);
});

test("passes no target flag for production", () => {
  assert.deepEqual(composerArguments("deploy", "module.ts", "", "8.0.0-rc.33"), ["deploy", "--entry", "module.ts"]);
});

test("takes --environment from rc.30 onward and --stage before it", () => {
  assert.equal(takesEnvironmentFlag("8.0.0-rc.29"), false);
  assert.equal(takesEnvironmentFlag("8.0.0-rc.30"), true);
  assert.equal(takesEnvironmentFlag("8.0.0-rc.33"), true);
  assert.equal(takesEnvironmentFlag("8.0.0"), true);
  assert.equal(takesEnvironmentFlag("8.0.1-dev.3"), true);
  assert.equal(takesEnvironmentFlag(""), true);
});

test("passes the module positionally for a prisma CLI before 8.0.0-rc.28", () => {
  assert.deepEqual(composerArguments("deploy", "module.ts", "pr-7", "8.0.0-rc.27"), [
    "deploy",
    "module.ts",
    "--stage",
    "pr-7",
  ]);
  assert.deepEqual(composerArguments("destroy", "module.ts", "pr-7", "8.0.0-rc.9"), [
    "destroy",
    "module.ts",
    "--stage",
    "pr-7",
  ]);
});

test("takes --entry from rc.28 onward and positional before it", () => {
  assert.equal(takesEntryFlag("8.0.0-rc.27"), false);
  assert.equal(takesEntryFlag("8.0.0-rc.28"), true);
  assert.equal(takesEntryFlag("8.0.0-rc.100"), true);
  assert.equal(takesEntryFlag("8.0.0"), true);
  assert.equal(takesEntryFlag("8.0.1-dev.3"), true);
  assert.equal(takesEntryFlag("7.10.1"), false);
});

function installPrisma(dir, version) {
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  mkdirSync(join(dir, "node_modules", "prisma"), { recursive: true });
  writeFileSync(join(dir, "node_modules", ".bin", "prisma"), "");
  writeFileSync(join(dir, "node_modules", "prisma", "package.json"), JSON.stringify({ name: "prisma", version }));
}

test("finds the prisma CLI installed in the working directory", () => {
  const root = mkdtempSync(join(tmpdir(), "cli-test-"));
  assert.equal(findLocalPrismaCli(root, root), null);
  installPrisma(root, "8.0.0-rc.33");
  assert.deepEqual(findLocalPrismaCli(root, root), { version: "8.0.0-rc.33" });
});

test("finds the prisma CLI hoisted to the repository root of a monorepo", () => {
  const root = mkdtempSync(join(tmpdir(), "cli-test-"));
  const workdir = join(root, "apps", "web");
  mkdirSync(workdir, { recursive: true });
  installPrisma(root, "8.0.0-rc.33");
  assert.deepEqual(findLocalPrismaCli(workdir, root), { version: "8.0.0-rc.33" });
});

test("prefers the prisma CLI nearest the working directory", () => {
  const root = mkdtempSync(join(tmpdir(), "cli-test-"));
  const workdir = join(root, "apps", "web");
  installPrisma(root, "8.0.0-rc.29");
  installPrisma(workdir, "8.0.0-rc.33");
  assert.deepEqual(findLocalPrismaCli(workdir, root), { version: "8.0.0-rc.33" });
});

test("does not look above the repository root for the prisma CLI", () => {
  const outside = mkdtempSync(join(tmpdir(), "cli-test-"));
  const root = join(outside, "repo");
  mkdirSync(root);
  installPrisma(outside, "8.0.0-rc.33");
  assert.equal(findLocalPrismaCli(root, root), null);
});

test("reports an empty version when the prisma package cannot be read", () => {
  const root = mkdtempSync(join(tmpdir(), "cli-test-"));
  mkdirSync(join(root, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(root, "node_modules", ".bin", "prisma"), "");
  assert.deepEqual(findLocalPrismaCli(root, root), { version: "" });
});

test("single-app mode runs the newest prisma CLI through npx, with no module and no project", () => {
  assert.deepEqual(singleAppCliCommand("", ""), [
    "npx",
    ["--yes", "prisma@latest", "deploy"],
    "single-app mode: prisma@latest (npx)",
  ]);
});

test("single-app mode runs the repository's own CLI when given its version", () => {
  assert.deepEqual(singleAppCliCommand("", "pr-7", "my-shop", "8.0.0-rc.39"), [
    "npx",
    ["--no-install", "prisma", "deploy", "--name", "my-shop", "--environment", "pr-7"],
    "single-app mode: the repository's own prisma 8.0.0-rc.39 (npx --no-install)",
  ]);
});

test("8.0.0-rc.37 is the first CLI that deploys without a Composer module", () => {
  assert.equal(deploysWithoutComposerModule("8.0.0-rc.36"), false);
  assert.equal(deploysWithoutComposerModule("7.10.1"), false);
  assert.equal(deploysWithoutComposerModule("8.0.0-rc.37"), true);
  assert.equal(deploysWithoutComposerModule("8.0.0"), true);
});

test("the nearest directory with a file is the working directory or one above it, up to the repository root", () => {
  const root = mkdtempSync(join(tmpdir(), "config-"));
  const repo = join(root, "repo");
  const pkg = join(repo, "apps", "web");
  const names = ["prisma.config.ts", "other.ts"];
  mkdirSync(pkg, { recursive: true });
  assert.equal(nearestDirectoryWith(names, pkg, repo), null);

  writeFileSync(join(root, "prisma.config.ts"), "");
  assert.equal(nearestDirectoryWith(names, pkg, repo), null, "a file above the repository root does not count");

  writeFileSync(join(repo, "other.ts"), "");
  assert.equal(nearestDirectoryWith(names, pkg, repo), repo);

  writeFileSync(join(pkg, "prisma.config.ts"), "");
  assert.equal(nearestDirectoryWith(names, pkg, repo), pkg);
});

test("single-app mode passes the name input as --name", () => {
  assert.deepEqual(singleAppCliCommand("8.1.0", "pr-7", "my-shop")[1], [
    "--yes",
    "prisma@8.1.0",
    "deploy",
    "--name",
    "my-shop",
    "--environment",
    "pr-7",
  ]);
});

test("single-app mode passes the environment and the pinned version", () => {
  assert.deepEqual(singleAppCliCommand("8.1.0", "pr-7")[1], [
    "--yes",
    "prisma@8.1.0",
    "deploy",
    "--environment",
    "pr-7",
  ]);
});

test("passes no module when the CLI reads the app from prisma.config.ts", () => {
  assert.deepEqual(composerArguments("deploy", null, "pr-7", "8.0.0-rc.42"), ["deploy", "--environment", "pr-7"]);
  assert.deepEqual(composerArguments("deploy", null, "", "8.0.0-rc.42"), ["deploy"]);
});

const APP_IN_CONFIG = `import { appRoot } from "@prisma/composer";
import { defineConfig } from "@prisma/composer/config";
import { definePrismaConfig } from "prisma/config";

export default definePrismaConfig({
  deploy: defineConfig({
    app: appRoot("shop", ({ provision }) => {}),
  }),
});
`;

test("finds the Composer app's section of a prisma.config.ts by its key", () => {
  assert.equal(deploySection(APP_IN_CONFIG), "deploy");
  assert.equal(deploySection('export default definePrismaConfig({\n  composer: composer({ entry: "./src/app.ts" }),\n});'), "composer");
  assert.equal(deploySection("export default definePrismaConfig({ orm: orm({}), deploy : defineConfig({}) });"), "deploy");
});

test("a prisma.config.ts with only orm and service sections has no Composer app", () => {
  const source = `import { defineConfig as orm } from "@prisma/orm-postgres/config";
import { definePrismaConfig } from "prisma/config";

export default definePrismaConfig({
  orm: orm({ contract: "./src/prisma/contract.prisma" }),
  service: { start: "node server.js", build: "npm run build" },
});
`;
  assert.equal(deploySection(source), null);
  assert.equal(deploySection(""), null);
});

test("a deploy or composer key in a comment or a string does not count", () => {
  const source = `// deploy: defineConfig({ app })
/*
  composer: composer({ entry: "./module.ts" }),
*/
export default definePrismaConfig({
  service: { start: "node deploy.js, deploy: now", build: 'x, composer: y' },
});
`;
  assert.equal(deploySection(source), null);
});

test("the deploy config is the nearest prisma.config.ts with a Composer app, up to the repository root", () => {
  const root = mkdtempSync(join(tmpdir(), "deploy-config-"));
  const repo = join(root, "repo");
  const pkg = join(repo, "apps", "web");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(root, "prisma.config.ts"), APP_IN_CONFIG);
  assert.equal(findDeployConfig(pkg, repo), null, "a file above the repository root does not count");

  writeFileSync(join(repo, "prisma.config.ts"), APP_IN_CONFIG);
  writeFileSync(join(pkg, "prisma.config.ts"), 'export default definePrismaConfig({ service: { start: "node server.js" } });');
  assert.deepEqual(findDeployConfig(pkg, repo), { path: join(repo, "prisma.config.ts"), section: "deploy" });

  writeFileSync(join(pkg, "prisma.config.ts"), "export default definePrismaConfig({ composer: composer({}) });");
  assert.deepEqual(findDeployConfig(pkg, repo), { path: join(pkg, "prisma.config.ts"), section: "composer" });
});

test("a deploy or composer key nested inside another section does not count", () => {
  const source = `export default definePrismaConfig({
  orm: orm({ composer: true }),
  service: { start: "node server.js", deploy: "node scripts/deploy.js" },
  tags: [{ deploy: 1 }],
});
`;
  assert.equal(deploySection(source), null);
});

test("a deploy key outside the exported config does not count", () => {
  const source = `const commands = { deploy: "node server.js" };
export default definePrismaConfig({
  service: { start: commands.deploy },
});
`;
  assert.equal(deploySection(source), null);
  assert.equal(deploySection('const scripts = { deploy: "x" };\nexport default { service: { start: "node server.js" } };'), null);
});

test("finds the deploy section of a config assigned first, or exported as a plain object", () => {
  assert.equal(deploySection("const config = definePrismaConfig({ deploy: defineConfig({}) });\nexport default config;"), "deploy");
  assert.equal(deploySection("export default { orm: orm({}), composer: composer({}) };"), "composer");
  assert.equal(deploySection("export default { orm: orm({}), composer: composer({}) } satisfies PrismaConfig;"), "composer");
});

test("a string continued onto the next line with a backslash is ignored as a whole", () => {
  const source = 'export default definePrismaConfig({\n  service: svc,\n  note: "first line,\\\n  deploy: still the string",\n});\n';
  assert.equal(deploySection(source), null);
  assert.equal(deploySection(`${source.slice(0, -4)}\n  deploy: defineConfig({}),\n});\n`), "deploy");
});

test("a folder named prisma.config.ts is not a config file", () => {
  const repo = mkdtempSync(join(tmpdir(), "deploy-config-"));
  const pkg = join(repo, "apps", "web");
  mkdirSync(join(pkg, "prisma.config.ts"), { recursive: true });
  assert.equal(findDeployConfig(pkg, repo), null);

  writeFileSync(join(repo, "prisma.config.ts"), APP_IN_CONFIG);
  assert.deepEqual(findDeployConfig(pkg, repo), { path: join(repo, "prisma.config.ts"), section: "deploy" });
});

test("a working directory outside the repository root reads no prisma.config.ts", () => {
  const root = mkdtempSync(join(tmpdir(), "deploy-config-"));
  const repo = join(root, "repo");
  const other = join(root, "other");
  mkdirSync(repo);
  mkdirSync(other);
  writeFileSync(join(root, "prisma.config.ts"), APP_IN_CONFIG);
  writeFileSync(join(other, "prisma.config.ts"), APP_IN_CONFIG);
  assert.equal(findDeployConfig(other, repo), null);
  assert.equal(findDeployConfig(root, repo), null);
});

test("the deploy section is read from the default export, not from another definePrismaConfig call", () => {
  assert.equal(
    deploySection("const base = definePrismaConfig({ orm: orm({}) });\nexport default { ...base, deploy: defineConfig({}) };"),
    "deploy",
  );
  assert.equal(
    deploySection("const old = definePrismaConfig({ deploy: defineConfig({}) });\nexport default definePrismaConfig({ orm: orm({}) });"),
    null,
  );
  assert.equal(
    deploySection("const old = definePrismaConfig({ orm: orm({}) });\nconst config = definePrismaConfig({ deploy: defineConfig({}) });\nexport default config;"),
    "deploy",
  );
});

function chainRepo(files) {
  const repo = mkdtempSync(join(tmpdir(), "deploy-chain-"));
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), source);
  }
  return repo;
}

test("a parent: false ends the chain, so a deploy section above it does not count", () => {
  const repo = chainRepo({
    "prisma.config.ts": APP_IN_CONFIG,
    "apps/web/prisma.config.ts": "export default definePrismaConfig({ parent: false, service: {} });",
  });
  assert.equal(findDeployConfig(join(repo, "apps", "web"), repo), null);
});

test("a string parent names the next file in the chain, relative to the file's folder", () => {
  const repo = chainRepo({
    "prisma.config.ts": "export default definePrismaConfig({ parent: false });",
    "shared/base.config.ts": APP_IN_CONFIG,
    "apps/web/prisma.config.ts": "export default definePrismaConfig({ parent: '../../shared/base.config.ts', service: {} });",
  });
  assert.deepEqual(findDeployConfig(join(repo, "apps", "web"), repo), {
    path: join(repo, "shared", "base.config.ts"),
    section: "deploy",
  });
});

test("a parent outside the repository ends the chain", () => {
  const repo = chainRepo({
    "apps/web/prisma.config.ts": "export default definePrismaConfig({ parent: '../../../outside.config.ts' });",
  });
  writeFileSync(join(repo, "..", "outside.config.ts"), APP_IN_CONFIG);
  assert.equal(findDeployConfig(join(repo, "apps", "web"), repo), null);
});

test("without a parent, the chain continues in the folders above, up to the repository root", () => {
  const repo = chainRepo({
    "prisma.config.ts": APP_IN_CONFIG,
    "apps/prisma.config.ts": "export default definePrismaConfig({ orm: orm({}) });",
    "apps/web/prisma.config.ts": "export default definePrismaConfig({ service: {} });",
  });
  assert.deepEqual(findDeployConfig(join(repo, "apps", "web"), repo), { path: join(repo, "prisma.config.ts"), section: "deploy" });
});

test("a file in the chain that cannot be read stops the search with an error", { skip: process.getuid?.() === 0 }, () => {
  const repo = chainRepo({ "prisma.config.ts": APP_IN_CONFIG, "apps/web/prisma.config.ts": "" });
  chmodSync(join(repo, "apps", "web", "prisma.config.ts"), 0o000);
  assert.throws(() => findDeployConfig(join(repo, "apps", "web"), repo), /cannot read .*apps\/web\/prisma\.config\.ts, a file in the prisma\.config\.ts chain/);
});

test("a missing parent file, a parent that is not a literal, and a parent cycle stop the search with an error", () => {
  const missing = chainRepo({ "prisma.config.ts": "export default definePrismaConfig({ parent: './gone.ts' });" });
  assert.throws(() => findDeployConfig(missing, missing), /cannot read .*gone\.ts, a file in the prisma\.config\.ts chain/);

  const computed = chainRepo({ "prisma.config.ts": "export default definePrismaConfig({ parent: base, service: {} });" });
  assert.throws(() => findDeployConfig(computed, computed), /cannot read the parent of .*: write it as false or a string literal/);

  const cycle = chainRepo({
    "prisma.config.ts": 'export default definePrismaConfig({ parent: "./b.config.ts" });',
    "b.config.ts": 'export default definePrismaConfig({ parent: "./prisma.config.ts" });',
  });
  assert.throws(() => findDeployConfig(cycle, cycle), /the prisma\.config\.ts chain returns to/);
});

test("a prisma CLI older than 8 has no deploy command", () => {
  assert.equal(hasDeployCommand("6.19.1"), false);
  assert.equal(hasDeployCommand("7.10.1"), false);
  assert.equal(hasDeployCommand("5.22.0"), false);
});

test("prisma 8 and later have the deploy command", () => {
  assert.equal(hasDeployCommand("8.0.0-rc.33"), true);
  assert.equal(hasDeployCommand("8.0.0"), true);
  assert.equal(hasDeployCommand("9.1.0"), true);
  assert.equal(hasDeployCommand("10.0.0"), true);
});

test("an unreadable version keeps the repository's own CLI", () => {
  assert.equal(hasDeployCommand(""), true);
  assert.equal(hasDeployCommand("workspace:*"), true);
});

test("passes the config input as --config after the other arguments", () => {
  assert.deepEqual(composerArguments("deploy", "module.ts", "pr-7", "8.0.0-rc.35", "prisma.compute.config.ts"), [
    "deploy",
    "--entry",
    "module.ts",
    "--environment",
    "pr-7",
    "--config",
    "prisma.compute.config.ts",
  ]);
});

test("passes no --config when the input is empty", () => {
  assert.deepEqual(composerArguments("deploy", "module.ts", "", "8.0.0-rc.35", ""), ["deploy", "--entry", "module.ts"]);
  assert.deepEqual(composerArguments("deploy", "module.ts", "", "8.0.0-rc.35"), ["deploy", "--entry", "module.ts"]);
});

test("single-app mode passes the config input as --config", () => {
  assert.deepEqual(singleAppCliCommand("8.1.0", "pr-7", "", null, "prisma.compute.config.ts")[1], [
    "--yes",
    "prisma@8.1.0",
    "deploy",
    "--environment",
    "pr-7",
    "--config",
    "prisma.compute.config.ts",
  ]);
});
