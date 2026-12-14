import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Returns [cmd, args, logLabel] for running the Composer command family of
 * the unified `prisma` CLI under Bun. The bunx fallback covers repositories
 * without a `prisma` devDependency.
 *
 * The local bin runs as `bun run --bun prisma`, not `bun <path>`: `--bun`
 * puts a `node` → bun shim first on PATH, so the CLI and the converge child
 * it spawns (a `#!/usr/bin/env node` launcher) both run under Bun. `bun
 * <absolute path>` runs only the CLI under Bun and leaves the child to Node,
 * which cannot resolve the `./service.js` import to `service.ts`.
 *
 * Since 8.0.0-rc.8 the Composer commands are top-level (`prisma deploy`);
 * the former `prisma composer` prefix was removed. This requires a CLI at
 * rc.8 or later, both for the local bin and the bunx fallback.
 *
 * @param {string} prismaVersion - `prisma` package version to fetch via bunx when the local bin is absent.
 * @param {boolean} binExists - Whether node_modules/.bin/prisma exists in the working directory.
 * @param {string[]} composerArgs - Arguments after `prisma`, e.g. ["deploy", "--entry", "module.ts", "--environment", "x"].
 * @returns {[string, string[], string]}
 */
// The oldest Bun the deploy runs on: Bun <= 1.3.9 omitted Content-Length on
// the CLI's presigned-URL artifact upload, failing every deploy with
// "Prisma artifact upload failed (HTTP 411)". Fixed in Bun 1.3.10.
export const MINIMUM_BUN_VERSION = "1.3.10";

/**
 * Whether the given Bun version can run the deploy — that is, whether it
 * carries the Content-Length fix (MINIMUM_BUN_VERSION or newer).
 *
 * @param {string} version - e.g. "1.3.11" from `bun --version`.
 * @returns {boolean}
 */
export function isSupportedBunVersion(version) {
  const match = version.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  const [minMajor, minMinor, minPatch] = MINIMUM_BUN_VERSION.split(".").map(Number);
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

/**
 * Whether `version` is 8.0.0-rc.`rc` or later. Unparseable versions count as
 * current, so a new CLI never gets an old flag.
 *
 * @param {string} version - e.g. "8.0.0-rc.28".
 * @param {number} rc
 * @returns {boolean}
 */
function isAtLeastRc(version, rc) {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)(?:-rc\.(\d+))?/);
  if (!match) return true;
  const [major, minor, patch] = match.slice(1, 4).map(Number);
  if (major !== 8 || minor !== 0 || patch !== 0) return major >= 8;
  return match[4] === undefined || Number(match[4]) >= rc;
}

/**
 * Whether this `prisma` CLI takes the module as `--entry <path>`. From
 * 8.0.0-rc.28 (Composer 0.35.0) `deploy` rejects a positional module.
 *
 * @param {string} version - e.g. "8.0.0-rc.28".
 * @returns {boolean}
 */
export function takesEntryFlag(version) {
  return isAtLeastRc(version, 28);
}

/**
 * Whether this `prisma` CLI names the target as `--environment <name>`. From
 * 8.0.0-rc.30 (Composer 0.36.0) `deploy` rejects `--stage`.
 *
 * @param {string} version - e.g. "8.0.0-rc.30".
 * @returns {boolean}
 */
export function takesEnvironmentFlag(version) {
  return isAtLeastRc(version, 30);
}

/**
 * Whether this `prisma` CLI has the `deploy` and `destroy` commands. They
 * arrived with prisma 8; the CLI of Prisma ORM 6 and 7 has neither, so a
 * repository that still uses one of those for its ORM cannot deploy with its
 * own CLI. Unparseable versions count as current, so an unreadable manifest
 * never turns a working deploy away from the repository's own CLI.
 *
 * @param {string} version - e.g. "6.19.1" or "8.0.0-rc.33".
 * @returns {boolean}
 */
export function hasDeployCommand(version) {
  const match = version.match(/^(\d+)\./);
  return !match || Number(match[1]) >= 8;
}

/**
 * Whether this `prisma` CLI deploys a repository with no Composer module.
 * 8.0.0-rc.37 is the first that does.
 *
 * @param {string} version - e.g. "8.0.0-rc.37".
 * @returns {boolean}
 */
export function deploysWithoutComposerModule(version) {
  return isAtLeastRc(version, 37);
}

/**
 * The nearest directory, from `workdir` up to `root`, that holds a file with
 * one of `names`. Null when none does.
 *
 * @param {string[]} names
 * @param {string} workdir
 * @param {string} root - The repository root; the search does not go above it.
 * @returns {string | null}
 */
export function nearestDirectoryWith(names, workdir, root) {
  for (let dir = workdir; ; dir = dirname(dir)) {
    if (names.some((name) => existsSync(join(dir, name)))) return dir;
    if (dirname(dir) === dir || relative(root, dir) === "") return null;
  }
}

/**
 * The top-level text of the config object a prisma.config.ts exports, with
 * comments blanked and each string literal replaced by `\0<index>\0`, an
 * index into `strings`. Null when no config object is found.
 *
 * The config object is the one in `export default definePrismaConfig({…})`
 * or `export default {…}`, else the `definePrismaConfig({…})` assigned to
 * the name the default export names, else the first `definePrismaConfig({…})`
 * in the file. A regex literal that holds a brace or a quote can hide a key.
 *
 * @param {string} source
 * @returns {{ keys: string, strings: string[] } | null}
 */
function configObject(source) {
  const strings = [];
  const code = source.replace(
    /\/\*[\s\S]*?\*\/|\/\/.*|'(?:\\[\s\S]|[^'\\\n])*'|"(?:\\[\s\S]|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`/g,
    (match) => (match[0] === "/" ? " " : `\0${strings.push(match) - 1}\0`),
  );
  const exported = code.match(/\bexport\s+default\s+([\w$]+)\b(?!\s*[.(])/)?.[1].replaceAll("$", "\\$");
  const assigned = exported && new RegExp(`(?<![\\w$])${exported}\\s*=\\s*definePrismaConfig\\s*\\(\\s*\\{`);
  const config =
    code.match(/\bexport\s+default\s+(?:[\w$.]+\s*\(\s*)?\{/) ??
    (assigned && code.match(assigned)) ??
    code.match(/\bdefinePrismaConfig\s*\(\s*\{/);
  if (!config) return null;

  let depth = 0;
  let keys = "";
  for (const char of code.slice(config.index + config[0].length - 1)) {
    if ("{[(".includes(char)) {
      depth++;
      if (depth === 1) keys += char;
    } else if ("}])".includes(char)) {
      depth--;
      if (depth === 0) break;
    } else if (depth === 1) {
      keys += char;
    }
  }
  return { keys, strings };
}

const SECTION_KEY = /[{,]\s*(deploy|composer)\s*:/;

/**
 * The section of a prisma.config.ts that holds a Composer app: "deploy", or
 * "composer", its former name. Null when the file has neither.
 *
 * The file is read as text, because it imports packages that are not
 * installed yet. Comments and string literals are ignored; a regex literal
 * that holds a brace or a quote can hide the section. Only a top-level key of
 * the exported config object counts (see `configObject`), in the form
 * `deploy: …` or `composer: …`; a quoted key and the shorthand `{ deploy }`
 * do not.
 *
 * @param {string} source - The text of a prisma.config.ts.
 * @returns {"deploy" | "composer" | null}
 */
export function deploySection(source) {
  return configObject(source)?.keys.match(SECTION_KEY)?.[1] ?? null;
}

/**
 * The prisma.config.ts that gives `prisma deploy` its Composer app when it
 * gets no `--entry`: the nearest file with a `deploy` or `composer` section
 * in the chain the CLI reads. The chain starts at the nearest
 * prisma.config.ts from `workdir` up to `root`. Each file's top-level
 * `parent` picks the next: `false` ends the chain, a string names the next
 * file relative to that file's folder, and no `parent` continues the search
 * in the folders above. The chain never leaves `root`. Null when no file in
 * the chain has a section, and when `workdir` is not inside `root`.
 *
 * @param {string} workdir
 * @param {string} root - The repository root; the search does not go above it.
 * @returns {{ path: string, section: "deploy" | "composer" } | null}
 * @throws {Error} When a file in the chain cannot be read, as the CLI would
 *   fail on it, or its `parent` is neither `false` nor a string literal.
 */
export function findDeployConfig(workdir, root) {
  const outside = (path) => {
    const fromRoot = relative(root, path);
    return fromRoot.split(sep)[0] === ".." || isAbsolute(fromRoot);
  };
  if (outside(workdir)) return null;

  const read = new Set();
  let scanFrom = workdir;
  let path = null;
  while (true) {
    for (let dir = scanFrom; path === null; dir = dirname(dir)) {
      const candidate = join(dir, "prisma.config.ts");
      if (existsSync(candidate) && statSync(candidate).isFile() && !read.has(candidate)) {
        path = candidate;
      } else if (relative(root, dir) === "") {
        return null;
      }
    }

    let source;
    try {
      source = readFileSync(path, "utf8");
    } catch (error) {
      throw new Error(`cannot read ${path}, a file in the prisma.config.ts chain: ${error.message}`);
    }
    read.add(path);

    const config = configObject(source);
    const section = config?.keys.match(SECTION_KEY)?.[1];
    if (section) return { path, section };

    const parent = config?.keys.match(/[{,]\s*parent\s*:\s*(false\b|\0(\d+)\0)?/);
    if (parent && !parent[1]) {
      throw new Error(`cannot read the parent of ${path}: write it as false or a string literal`);
    }
    if (parent?.[1] === "false") return null;

    if (parent) {
      path = resolve(dirname(path), config.strings[Number(parent[2])].slice(1, -1));
      if (outside(path)) return null;
      if (read.has(path)) throw new Error(`the prisma.config.ts chain returns to ${path}`);
    } else {
      if (relative(root, dirname(path)) === "") return null;
      scanFrom = dirname(dirname(path));
      path = null;
    }
  }
}

/**
 * The `prisma` CLI `bun run` finds from `workdir`: the nearest
 * node_modules/.bin/prisma in `workdir` or a parent, up to `root`, so a
 * monorepo package finds the CLI hoisted to the repository root. Null when
 * there is none. `version` is "" when the package version cannot be read.
 *
 * @param {string} workdir
 * @param {string} root - The repository root; the search does not go above it.
 * @returns {{ version: string } | null}
 */
export function findLocalPrismaCli(workdir, root) {
  for (let dir = workdir; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "node_modules", ".bin", "prisma"))) {
      return { version: packageVersion(join(dir, "node_modules", "prisma", "package.json")) };
    }
    if (dirname(dir) === dir || relative(root, dir) === "") return null;
  }
}

function packageVersion(manifestPath) {
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    return typeof manifest.version === "string" ? manifest.version : "";
  } catch {
    return "";
  }
}

/**
 * The arguments after `prisma` for a deploy or destroy of `modulePath`.
 *
 * @param {"deploy" | "destroy"} mode
 * @param {string | null} modulePath - Null lets the CLI read the app from prisma.config.ts.
 * @param {string} environment - Empty for production.
 * @param {string} cliVersion - The version of the `prisma` CLI that will run.
 * @returns {string[]}
 */
export function composerArguments(mode, modulePath, environment, cliVersion, configPath = "") {
  const entry = modulePath === null ? [] : takesEntryFlag(cliVersion) ? ["--entry", modulePath] : [modulePath];
  const target = takesEnvironmentFlag(cliVersion) ? "--environment" : "--stage";
  return [
    mode,
    ...entry,
    ...(environment ? [target, environment] : []),
    ...(configPath ? ["--config", configPath] : []),
  ];
}

export function selectPrismaCliCommand(prismaVersion, binExists, composerArgs) {
  if (binExists) {
    return [
      "bun",
      ["run", "--bun", "prisma", ...composerArgs],
      "composer=local prisma CLI (bun run --bun)",
    ];
  }
  return [
    "bunx",
    ["--bun", "-p", `prisma@${prismaVersion}`, "prisma", ...composerArgs],
    `composer=prisma@${prismaVersion} (bunx fallback)`,
  ];
}

/**
 * The newest `prisma` CLI. A repository with no Composer module has no
 * Composer version the CLI must match, so it gets the current release unless
 * the workflow pins one.
 */
export const SINGLE_APP_PRISMA_VERSION = "latest";

/**
 * Returns [cmd, args, logLabel] for deploying a repository with no Composer
 * module. The CLI runs under Node.js through npx, so the repository's own
 * install and build commands run under the Node.js the workflow set up, not
 * under Bun's `node` shim. The CLI deploys into the Project that has the
 * Service's name. A Composer module states that name itself; here it is the
 * `name` input, else what the CLI reads from package.json.
 *
 * `localVersion` is the version of the repository's own installed CLI, when
 * the action installed the repository and that CLI is to run. A config file is
 * built with the repository's copy of the Prisma packages, so the CLI from the
 * same install must read it.
 *
 * @param {string} prismaVersion - The prisma-version input; empty uses SINGLE_APP_PRISMA_VERSION.
 * @param {string} environment - Empty for production.
 * @param {string} name - The name input; empty lets the CLI choose the name.
 * @param {string | null} [localVersion] - Null runs a CLI fetched by npx.
 * @param {string} [configPath] - A config file for the CLI to read instead of the prisma.config.ts it discovers. Empty leaves discovery to the CLI.
 * @returns {[string, string[], string]}
 */
export function singleAppCliCommand(prismaVersion, environment, name, localVersion = null, configPath = "") {
  const deploy = [
    "deploy",
    ...(name ? ["--name", name] : []),
    ...(environment ? ["--environment", environment] : []),
    ...(configPath ? ["--config", configPath] : []),
  ];
  if (localVersion !== null) {
    return [
      "npx",
      ["--no-install", "prisma", ...deploy],
      `single-app mode: the repository's own prisma ${localVersion} (npx --no-install)`,
    ];
  }
  const version = prismaVersion || SINGLE_APP_PRISMA_VERSION;
  return ["npx", ["--yes", `prisma@${version}`, ...deploy], `single-app mode: prisma@${version} (npx)`];
}
