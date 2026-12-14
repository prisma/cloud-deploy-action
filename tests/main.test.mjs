import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

// Runs main.mjs with a stub `bun` that reports a supported version, in a
// workspace that holds only a Composer module, so a run ends at the first
// check it fails. `files` replaces the workspace's files; `bins` adds stub
// commands to the PATH.
function runMain(inputs, env = {}, { files = { "module.ts": "" }, bins = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "main-"));
  const bin = join(dir, "bin");
  const workspace = join(dir, "workspace");
  mkdirSync(bin);
  mkdirSync(workspace);
  for (const [name, script] of Object.entries({ bun: "#!/bin/sh\necho 1.3.13\n", ...bins })) {
    writeFileSync(join(bin, name), script);
    chmodSync(join(bin, name), 0o755);
  }
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(workspace, name)), { recursive: true });
    writeFileSync(join(workspace, name), content);
  }
  const output = join(dir, "output");
  const result = spawnSync(process.execPath, [new URL("../main.mjs", import.meta.url).pathname], {
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      GITHUB_REF_NAME: "feat-x",
      GITHUB_SHA: "095b237a1c0ffee",
      GITHUB_WORKSPACE: workspace,
      GITHUB_OUTPUT: output,
      GITHUB_STATE: join(dir, "state"),
      RUNNER_TEMP: dir,
      ...Object.fromEntries(Object.entries(inputs).map(([name, value]) => [`INPUT_${name.toUpperCase()}`, value])),
      ...env,
    },
    encoding: "utf8",
  });
  return { result, outputs: readFileSync(output, "utf8"), dir };
}

// What a deploy through Composer leaves behind: the result line on stdout and
// the run report file. Single-app mode reads both the way module mode does.
const RESULT_LINE = JSON.stringify({
  kind: "result",
  envelope: {
    ok: true,
    commandId: "deploy",
    result: {
      summary: {
        nodes: [
          { address: "web", entities: [{ kind: "compute-service", id: "cps_1", url: "https://web1.fra.prisma.build" }] },
        ],
      },
    },
  },
});

// A stub `npx` that records its arguments and prints the result line.
const NPX_DEPLOYS = `#!/bin/sh
printf '%s\\n' "$@" > "$RUNNER_TEMP/npx-args"
cat <<'RESULT'
${RESULT_LINE}
RESULT
`;
const SINGLE_APP = { files: { "package.json": "{}" }, bins: { npx: NPX_DEPLOYS } };
const OFFLINE = { PRISMA_SERVICE_TOKEN: "token" };
const OFFLINE_INPUTS = { "api-url": "http://127.0.0.1:9" };

function defaultBranchEvent() {
  const path = join(mkdtempSync(join(tmpdir(), "main-event-")), "event.json");
  writeFileSync(path, JSON.stringify({ repository: { default_branch: "main" } }));
  return { GITHUB_REF_NAME: "main", GITHUB_EVENT_PATH: path };
}

test("the default branch deploys to production", () => {
  const { result } = runMain({}, defaultBranchEvent());
  assert.match(result.stdout, /^deploy target: production \(default branch\)$/m);
});

test("destroy on the default branch refuses to run without an explicit environment", () => {
  const { result, outputs } = runMain({ mode: "destroy" }, defaultBranchEvent());
  assert.equal(result.status, 1);
  assert.match(outputs, /^outcome=failed$/m);
  assert.match(result.stdout, /::error::config failed: destroy refuses to run without a resolved environment/);
});

test("a non-default branch targets the environment named after it", () => {
  const { result } = runMain({});
  assert.match(result.stdout, /^deploy target: environment feat-x$/m);
});

test("the stage input still names the environment", () => {
  const { result } = runMain({ mode: "destroy", stage: "pr-7" });
  assert.match(result.stdout, /^destroy target: environment pr-7$/m);
});

test("the environment input names the environment", () => {
  const { result } = runMain({ environment: "pr-7" });
  assert.match(result.stdout, /^deploy target: environment pr-7$/m);
});

test("accepts environment and stage inputs that agree", () => {
  const { result } = runMain({ environment: "pr-7", stage: "pr-7" });
  assert.match(result.stdout, /^deploy target: environment pr-7$/m);
});

test("refuses environment and stage inputs that disagree", () => {
  const summary = join(mkdtempSync(join(tmpdir(), "main-summary-")), "summary.md");
  const { result, outputs } = runMain({ environment: "pr-7", stage: "pr-8" }, { GITHUB_STEP_SUMMARY: summary });
  assert.doesNotMatch(result.stdout, /could not write the job summary/);
  assert.match(readFileSync(summary, "utf8"), /disagree; set only environment/);
  assert.equal(result.status, 1);
  assert.match(outputs, /^outcome=failed$/m);
  assert.match(result.stdout, /::error::config failed: the environment input \("pr-7"\) and its older name, the stage input \("pr-8"\), disagree/);
});

test("refuses to deploy a repository without a prisma CLI when no prisma-version is set", () => {
  const { result, outputs } = runMain(
    { "install-command": "true", "build-command": "none", "api-url": "http://127.0.0.1:9" },
    { PRISMA_SERVICE_TOKEN: "token" },
  );
  assert.equal(result.status, 1);
  assert.match(outputs, /^outcome=failed$/m);
  assert.match(result.stdout, /::error::config failed: no prisma CLI in node_modules from .* up to the repository root: add prisma as a devDependency/);
});

test("a repository with no module file deploys in single-app mode, with no install or build phase of its own", () => {
  const { result, outputs, dir } = runMain(OFFLINE_INPUTS, OFFLINE, SINGLE_APP);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^prisma-deploy: mode=deploy single-app mode \(no Composer module, and no deploy section in a prisma\.config\.ts\)/m);
  assert.doesNotMatch(result.stdout, /::group::install|::group::build/);
  assert.deepEqual(readFileSync(join(dir, "npx-args"), "utf8").trim().split("\n"), [
    "--yes",
    "prisma@latest",
    "deploy",
    "--environment",
    "feat-x",
  ]);
  assert.match(outputs, /^outcome=succeeded$/m);
  assert.match(outputs, /^url=https:\/\/web1\.fra\.prisma\.build$/m);
  assert.match(outputs, /^urls=\{"web":"https:\/\/web1\.fra\.prisma\.build"\}$/m);
});

test("single-app mode reads the deployed URLs from the run report when the deploy writes one", () => {
  const report = JSON.stringify({
    version: 2,
    outcome: "succeeded",
    app: null,
    failure: null,
    nodes: [
      { address: "api", entities: [{ kind: "compute-service", id: "cps_2", url: "https://api2.fra.prisma.build" }] },
    ],
  });
  const { result, outputs } = runMain(OFFLINE_INPUTS, OFFLINE, {
    ...SINGLE_APP,
    bins: { npx: `${NPX_DEPLOYS}cat > "$PRISMA_COMPOSER_REPORT_FILE" <<'REPORT'\n${report}\nREPORT\n` },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(outputs, /^url=https:\/\/api2\.fra\.prisma\.build$/m);
  assert.match(outputs, /^urls=\{"api":"https:\/\/api2\.fra\.prisma\.build"\}$/m);
});

test("single-app mode on the default branch deploys to production, with no environment argument", () => {
  const { result, dir } = runMain(OFFLINE_INPUTS, { ...OFFLINE, ...defaultBranchEvent() }, SINGLE_APP);
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(readFileSync(join(dir, "npx-args"), "utf8").trim().split("\n"), [
    "--yes",
    "prisma@latest",
    "deploy",
  ]);
});

test("single-app mode uses the prisma-version input when it is set", () => {
  const { dir } = runMain({ ...OFFLINE_INPUTS, "prisma-version": "8.1.0" }, OFFLINE, SINGLE_APP);
  assert.match(readFileSync(join(dir, "npx-args"), "utf8"), /^prisma@8\.1\.0$/m);
});

test("single-app mode does not need bun on the runner", () => {
  const { result } = runMain(OFFLINE_INPUTS, OFFLINE, {
    ...SINGLE_APP,
    bins: { ...SINGLE_APP.bins, bun: "#!/bin/sh\nexit 127\n" },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /bun/);
});

test("a failed deploy in single-app mode fails the run and sets no url", () => {
  const { result, outputs } = runMain(OFFLINE_INPUTS, OFFLINE, {
    ...SINGLE_APP,
    bins: { npx: "#!/bin/sh\necho 'No start command.' >&2\nexit 1\n" },
  });
  assert.equal(result.status, 1);
  assert.match(outputs, /^outcome=failed$/m);
  assert.doesNotMatch(outputs, /^url=/m);
  assert.match(result.stdout, /::error::deploy failed: npx --yes prisma@latest deploy --environment feat-x exited with status 1/);
});

test("destroy refuses a repository without a Composer module", () => {
  const { result, outputs } = runMain({ mode: "destroy", environment: "pr-7" }, {}, SINGLE_APP);
  assert.equal(result.status, 1);
  assert.match(outputs, /^outcome=failed$/m);
  assert.match(result.stdout, /::error::config failed: destroy is not supported for a repository without a Composer module/);
});

test("a named module that does not exist stays a Composer deploy", () => {
  const { result } = runMain({ module: "app/module.ts" }, {}, SINGLE_APP);
  assert.match(result.stdout, /^prisma-deploy: mode=deploy module=app\/module\.ts /m);
});

test("the name input reaches the CLI in single-app mode, and is reported as unused with a Composer module", () => {
  const singleApp = runMain({ ...OFFLINE_INPUTS, name: "my-shop" }, OFFLINE, {
    ...SINGLE_APP,
    bins: { npx: "#!/bin/sh\nexit 1\n" },
  });
  assert.match(singleApp.result.stdout, /deploy --name my-shop/);

  const withModule = runMain({ ...OFFLINE_INPUTS, name: "my-shop" }, OFFLINE);
  assert.match(withModule.result.stdout, /::warning::the name input is only used in single-app mode/);
});

// A stub install command that records its arguments and leaves the repository its own prisma CLI.
const installsPrisma = (version) => `#!/bin/sh
printf '%s\\n' "$0 $*" "$PWD" > "$RUNNER_TEMP/install-args"
mkdir -p node_modules/.bin node_modules/prisma
printf '{"version":"${version}"}' > node_modules/prisma/package.json
touch node_modules/.bin/prisma
`;
const withConfig = (lockfile, bins) => ({
  files: { "package.json": "{}", "prisma.config.ts": "", [lockfile]: "" },
  bins: { npx: NPX_DEPLOYS, ...bins },
});
const npxArgs = (dir) => readFileSync(join(dir, "npx-args"), "utf8").trim().split("\n");

test("single-app mode with a prisma.config.ts installs first and runs the repository's own CLI", () => {
  const { result, dir } = runMain(
    OFFLINE_INPUTS,
    OFFLINE,
    withConfig("package-lock.json", { npm: installsPrisma("8.0.0-rc.39") }),
  );
  assert.equal(result.status, 0, result.stdout);
  assert.match(readFileSync(join(dir, "install-args"), "utf8"), /npm ci$/m);
  assert.ok(result.stdout.indexOf("::group::install") < result.stdout.indexOf("::group::deploy"));
  assert.deepEqual(npxArgs(dir), ["--no-install", "prisma", "deploy", "--environment", "feat-x"]);
  assert.doesNotMatch(result.stdout, /::warning::running prisma@latest/);
});

test("single-app mode with a prisma.config.ts fetches the CLI when the repository's own cannot deploy without a Composer module", () => {
  for (const version of ["8.0.0-rc.36", "7.10.1"]) {
    const { result, dir } = runMain(OFFLINE_INPUTS, OFFLINE, withConfig("package-lock.json", { npm: installsPrisma(version) }));
    assert.equal(result.status, 0, result.stdout);
    assert.deepEqual(npxArgs(dir), ["--yes", "prisma@latest", "deploy", "--environment", "feat-x"]);
    assert.match(result.stdout, /::warning::running prisma@latest/);
  }
});

test("single-app mode with a prisma.config.ts runs the prisma-version input, not the repository's own CLI", () => {
  const { dir } = runMain(
    { ...OFFLINE_INPUTS, "prisma-version": "8.1.0" },
    OFFLINE,
    withConfig("package-lock.json", { npm: installsPrisma("8.0.0-rc.39") }),
  );
  assert.deepEqual(npxArgs(dir).slice(0, 2), ["--yes", "prisma@8.1.0"]);
});

test("single-app mode with a prisma.config.ts installs with pnpm, yarn or the install-command input", () => {
  const pnpm = runMain(OFFLINE_INPUTS, OFFLINE, withConfig("pnpm-lock.yaml", { pnpm: installsPrisma("8.0.0-rc.39") }));
  assert.match(readFileSync(join(pnpm.dir, "install-args"), "utf8"), /pnpm install --frozen-lockfile$/m);

  const yarn = runMain(OFFLINE_INPUTS, OFFLINE, withConfig("yarn.lock", { yarn: installsPrisma("8.0.0-rc.39") }));
  assert.match(readFileSync(join(yarn.dir, "install-args"), "utf8"), /yarn install --frozen-lockfile$/m);

  const explicit = runMain(
    { ...OFFLINE_INPUTS, "install-command": "pnpm install --prod=false" },
    OFFLINE,
    withConfig("pnpm-lock.yaml", { pnpm: installsPrisma("8.0.0-rc.39") }),
  );
  assert.match(readFileSync(join(explicit.dir, "install-args"), "utf8"), /pnpm install --prod=false$/m);
  assert.doesNotMatch(explicit.result.stdout, /::warning::the install-command input is not used/);
});

test("single-app mode installs where the lockfile is when the config file is above the working directory", () => {
  const { result, dir } = runMain({ ...OFFLINE_INPUTS, "working-directory": "apps/web" }, OFFLINE, {
    files: { "prisma.config.ts": "", "package-lock.json": "", "apps/web/package.json": "{}" },
    bins: { npx: NPX_DEPLOYS, npm: installsPrisma("8.0.0-rc.39") },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(readFileSync(join(dir, "install-args"), "utf8"), /npm ci\n.*\/workspace\n$/);
  assert.deepEqual(npxArgs(dir).slice(0, 2), ["--no-install", "prisma"]);
});

test("the install-command input runs in the working directory in single-app mode", () => {
  const { dir } = runMain(
    { ...OFFLINE_INPUTS, "working-directory": "apps/web", "install-command": "npm ci --prefix ../.." },
    OFFLINE,
    {
      files: { "prisma.config.ts": "", "package-lock.json": "", "apps/web/package.json": "{}" },
      bins: { npx: NPX_DEPLOYS, npm: installsPrisma("8.0.0-rc.39") },
    },
  );
  assert.match(readFileSync(join(dir, "install-args"), "utf8"), /npm ci --prefix \.\.\/\.\.\n.*\/workspace\/apps\/web\n$/);
});

test("single-app mode with a prisma.config.ts and no lockfile warns and still runs the CLI", () => {
  const { result, dir } = runMain(OFFLINE_INPUTS, OFFLINE, {
    files: { "package.json": "{}", "prisma.config.ts": "" },
    bins: { npx: NPX_DEPLOYS },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /::warning::found a prisma\.config\.ts but no lockfile/);
  assert.doesNotMatch(result.stdout, /::group::install/);
  assert.deepEqual(npxArgs(dir).slice(0, 2), ["--yes", "prisma@latest"]);
});

test("a pnpm or yarn lockfile gives a Composer module no install command", () => {
  const { result } = runMain({}, {}, { files: { "module.ts": "", "prisma.config.ts": "", "pnpm-lock.yaml": "" } });
  assert.match(result.stdout, /install-auto-detect-failed/);
});

test("the install-command input is reported as unused in single-app mode", () => {
  const { result } = runMain({ ...OFFLINE_INPUTS, "install-command": "pnpm install" }, OFFLINE, SINGLE_APP);
  assert.match(result.stdout, /::warning::the install-command input is not used in single-app mode/);
});

test("a build-command the user set is reported as unused in single-app mode, and the default is not", () => {
  const set = runMain({ ...OFFLINE_INPUTS, "build-command": "none" }, OFFLINE, SINGLE_APP);
  assert.match(set.result.stdout, /::warning::the build-command input is not used in single-app mode/);

  const byDefault = runMain({ ...OFFLINE_INPUTS, "build-command": "npm run build" }, OFFLINE, SINGLE_APP);
  assert.doesNotMatch(byDefault.result.stdout, /::warning::the build-command input is not used/);
});

test("single-app mode warns when the prisma version is not pinned, and not when it is", () => {
  const unpinned = runMain(OFFLINE_INPUTS, OFFLINE, SINGLE_APP);
  assert.match(unpinned.result.stdout, /::warning::running prisma@latest/);

  const pinned = runMain({ ...OFFLINE_INPUTS, "prisma-version": "8.0.0" }, OFFLINE, SINGLE_APP);
  assert.doesNotMatch(pinned.result.stdout, /::warning::running prisma@latest/);
});

// A stub `bun` that reports a supported version, and otherwise records its
// arguments and prints the result line, as `bun run --bun prisma deploy` does.
const BUN_DEPLOYS = `#!/bin/sh
if [ "$1" = "--version" ]; then echo 1.3.13; exit 0; fi
printf '%s\\n' "$@" > "$RUNNER_TEMP/bun-args"
cat <<'RESULT'
${RESULT_LINE}
RESULT
`;
const composerApp = (files) => ({
  files: {
    "package.json": "{}",
    "node_modules/.bin/prisma": "",
    "node_modules/prisma/package.json": '{"version":"8.0.0-rc.42"}',
    ...files,
  },
  bins: { bun: BUN_DEPLOYS, npx: NPX_DEPLOYS },
});
const COMPOSER_INPUTS = { ...OFFLINE_INPUTS, "install-command": "true", "build-command": "echo built" };
const APP_IN_CONFIG = (section) => `import { appRoot } from "@prisma/composer";
import { defineConfig } from "@prisma/composer/config";
import { definePrismaConfig } from "prisma/config";

export default definePrismaConfig({
  ${section}: defineConfig({
    app: appRoot("shop", ({ provision }) => {}),
  }),
});
`;
const bunArgs = (dir) => readFileSync(join(dir, "bun-args"), "utf8").trim().split("\n");

test("a module file deploys in Composer mode with --entry, even when prisma.config.ts has a deploy section", () => {
  const { result, dir } = runMain(
    COMPOSER_INPUTS,
    OFFLINE,
    composerApp({ "module.ts": "", "prisma.config.ts": APP_IN_CONFIG("deploy") }),
  );
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^prisma-deploy: mode=deploy module=module\.ts /m);
  assert.deepEqual(bunArgs(dir), ["run", "--bun", "prisma", "deploy", "--entry", "module.ts", "--environment", "feat-x"]);
});

for (const section of ["deploy", "composer"]) {
  test(`an app in the ${section} section of prisma.config.ts deploys in Composer mode, with a build and no --entry`, () => {
    const { result, outputs, dir } = runMain(
      COMPOSER_INPUTS,
      OFFLINE,
      composerApp({ "prisma.config.ts": APP_IN_CONFIG(section) }),
    );
    assert.equal(result.status, 0, result.stdout);
    assert.match(
      result.stdout,
      new RegExp(`^prisma-deploy: mode=deploy Composer app in the ${section} section of prisma\\.config\\.ts \\(no module\\.ts\\) `, "m"),
    );
    assert.match(result.stdout, /::group::build\n\$ echo built\nbuilt\n/);
    assert.deepEqual(bunArgs(dir), ["run", "--bun", "prisma", "deploy", "--environment", "feat-x"]);
    assert.match(outputs, /^url=https:\/\/web1\.fra\.prisma\.build$/m);
  });
}

test("an app in the deploy section of a prisma.config.ts above the working directory deploys in Composer mode", () => {
  const { result, dir } = runMain(
    { ...COMPOSER_INPUTS, "working-directory": "apps/web" },
    OFFLINE,
    composerApp({ "prisma.config.ts": APP_IN_CONFIG("deploy"), "apps/web/package.json": "{}" }),
  );
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^prisma-deploy: mode=deploy Composer app in the deploy section of prisma\.config\.ts /m);
  assert.deepEqual(bunArgs(dir), ["run", "--bun", "prisma", "deploy", "--environment", "feat-x"]);
});

test("a prisma.config.ts chain the action cannot follow fails the run before any install", () => {
  const { result, outputs } = runMain(COMPOSER_INPUTS, OFFLINE, {
    files: { "prisma.config.ts": "export default definePrismaConfig({ parent: \"./gone.config.ts\" });" },
  });
  assert.equal(result.status, 1);
  assert.match(outputs, /^outcome=failed$/m);
  assert.match(result.stdout, /::error::config failed: cannot read .*gone\.config\.ts, a file in the prisma\.config\.ts chain/);
  assert.doesNotMatch(result.stdout, /::group::install/);
});

test("a prisma.config.ts with only orm and service sections deploys in single-app mode", () => {
  const config = `import { defineConfig as orm } from "@prisma/orm-postgres/config";
import { definePrismaConfig } from "prisma/config";

export default definePrismaConfig({
  orm: orm({ contract: "./src/prisma/contract.prisma" }),
  service: { start: "node server.js" },
});
`;
  const { result, dir } = runMain(OFFLINE_INPUTS, OFFLINE, {
    files: { "package.json": "{}", "prisma.config.ts": config, "package-lock.json": "" },
    bins: { npx: NPX_DEPLOYS, npm: installsPrisma("8.0.0-rc.42") },
  });
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^prisma-deploy: mode=deploy single-app mode /m);
  assert.deepEqual(npxArgs(dir), ["--no-install", "prisma", "deploy", "--environment", "feat-x"]);
});

test("an app in prisma.config.ts installs where the lockfile is when it is above the working directory", () => {
  const { result, dir } = runMain(
    { ...OFFLINE_INPUTS, "build-command": "echo built", "working-directory": "apps/web" },
    OFFLINE,
    {
      files: { "prisma.config.ts": APP_IN_CONFIG("deploy"), "package-lock.json": "", "apps/web/package.json": "{}" },
      bins: { bun: BUN_DEPLOYS, npm: installsPrisma("8.0.0-rc.42") },
    },
  );
  assert.equal(result.status, 0, result.stdout);
  assert.match(readFileSync(join(dir, "install-args"), "utf8"), /npm ci\n.*\/workspace\n$/);
  assert.deepEqual(bunArgs(dir), ["run", "--bun", "prisma", "deploy", "--environment", "feat-x"]);
});

// A stub `bunx` that records its arguments and prints the result line, as
// `bunx --bun -p prisma@<version> prisma deploy` does.
const BUNX_DEPLOYS = `#!/bin/sh
printf '%s\\n' "$@" > "$RUNNER_TEMP/bunx-args"
cat <<'RESULT'
${RESULT_LINE}
RESULT
`;
// A Composer module in a repository whose own prisma CLI is at `version`.
const moduleWithPrisma = (version) => {
  const app = composerApp({ "module.ts": "", "node_modules/prisma/package.json": JSON.stringify({ version }) });
  return { files: app.files, bins: { ...app.bins, bunx: BUNX_DEPLOYS } };
};
const bunxArgs = (dir) => readFileSync(join(dir, "bunx-args"), "utf8").trim().split("\n");

test("runs the prisma-version CLI when the installed prisma is older than 8", () => {
  const { result, outputs, dir } = runMain(
    { ...COMPOSER_INPUTS, "prisma-version": "8.0.0-rc.35" },
    OFFLINE,
    moduleWithPrisma("6.19.1"),
  );
  assert.equal(result.status, 0, result.stdout);
  assert.match(
    result.stdout,
    /^the prisma CLI in node_modules is 6\.19\.1, which has no deploy command; running prisma@8\.0\.0-rc\.35 from the prisma-version input instead$/m,
  );
  assert.match(result.stdout, /^composer=prisma@8\.0\.0-rc\.35 \(bunx fallback\)$/m);
  // The arguments follow the CLI that runs, not the installed one.
  assert.deepEqual(bunxArgs(dir), ["--bun", "-p", "prisma@8.0.0-rc.35", "prisma", "deploy", "--entry", "module.ts", "--environment", "feat-x"]);
  assert.match(outputs, /^outcome=succeeded$/m);
});

test("refuses an installed prisma older than 8 when no prisma-version is set, and names the version", () => {
  const { result, outputs } = runMain(COMPOSER_INPUTS, OFFLINE, moduleWithPrisma("6.19.1"));
  assert.equal(result.status, 1);
  assert.match(outputs, /^outcome=failed$/m);
  assert.match(
    result.stdout,
    /::error::config failed: the prisma CLI in node_modules is 6\.19\.1, which has no deploy command \(it arrived with prisma 8\): set the prisma-version input/,
  );
  assert.doesNotMatch(result.stdout, /::group::deploy/);
});

test("an installed prisma 8 still deploys with its own CLI, whatever prisma-version says", () => {
  const { result, dir } = runMain(
    { ...COMPOSER_INPUTS, "prisma-version": "8.0.0-rc.35" },
    OFFLINE,
    moduleWithPrisma("8.0.0-rc.33"),
  );
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^composer=local prisma CLI \(bun run --bun\)$/m);
  assert.deepEqual(bunArgs(dir), ["run", "--bun", "prisma", "deploy", "--entry", "module.ts", "--environment", "feat-x"]);
});

test("the config input reaches the CLI as --config", () => {
  const { result, dir } = runMain(
    { ...COMPOSER_INPUTS, config: "prisma.compute.config.ts" },
    OFFLINE,
    moduleWithPrisma("8.0.0-rc.33"),
  );
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(bunArgs(dir), [
    "run", "--bun", "prisma", "deploy", "--entry", "module.ts", "--environment", "feat-x", "--config", "prisma.compute.config.ts",
  ]);
});

test("the config input reaches the CLI as --config in single-app mode too", () => {
  const { result, dir } = runMain(
    { ...OFFLINE_INPUTS, config: "prisma.compute.config.ts", "prisma-version": "8.0.0-rc.43" },
    OFFLINE,
    SINGLE_APP,
  );
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(npxArgs(dir), [
    "--yes", "prisma@8.0.0-rc.43", "deploy", "--environment", "feat-x", "--config", "prisma.compute.config.ts",
  ]);
});

test("single-app mode fetches the prisma-version CLI when the repository's own prisma is Prisma ORM 6", () => {
  const { result, dir } = runMain(
    { ...OFFLINE_INPUTS, config: "prisma.compute.config.ts", "prisma-version": "8.0.0-rc.43" },
    OFFLINE,
    withConfig("package-lock.json", { npm: installsPrisma("6.19.1") }),
  );
  assert.equal(result.status, 0, result.stdout);
  assert.deepEqual(npxArgs(dir), [
    "--yes", "prisma@8.0.0-rc.43", "deploy", "--environment", "feat-x", "--config", "prisma.compute.config.ts",
  ]);
});
