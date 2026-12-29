import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { login } from "../postgres-login/login.mjs";

const githubEnv = {
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.test/get?run=1",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-bearer",
};

// GitHub answers each audience with its own token; Prisma answers from the list, in order.
function fakeFetch(...prismaResponses) {
  return async (url, init) => {
    if (url.startsWith("https://token.actions.test/")) {
      assert.equal(init.headers.authorization, "Bearer runner-bearer");
      return Response.json({ value: `token-for-${new URL(url).searchParams.get("audience")}` });
    }
    assert.equal(url, "https://api.prisma.io/v1/auth/github-actions/postgres");
    assert.deepEqual(JSON.parse(init.body), { token: "token-for-prisma-postgres" });
    const next = prismaResponses.shift();
    if (next instanceof Error) throw next;
    return next;
  };
}

const found = () => Response.json({ data: { username: "user1", audience: "prisma-postgres:user1" } });
const refused = (status, errorDescription, headers) =>
  Response.json({ error: "unauthorized", errorDescription }, { status, headers });

test("logs in with a GitHub token made for the database of the branch", async () => {
  assert.deepEqual(await login(githubEnv, { fetchImpl: fakeFetch(found()) }), {
    password: "token-for-prisma-postgres:user1",
    databaseUrl:
      "postgres://user1:token-for-prisma-postgres:user1@db.prisma.io:5432/postgres?sslmode=verify-full",
  });
});

test("names the missing permission", async () => {
  await assert.rejects(login({}), /id-token: write/);
});

test("reports a refused login without trying again", async () => {
  const waits = [];
  await assert.rejects(
    login(githubEnv, {
      fetchImpl: fakeFetch(refused(401, "Invalid GitHub Actions token")),
      wait: async (ms) => waits.push(ms),
    }),
    /Prisma: Invalid GitHub Actions token/,
  );
  assert.deepEqual(waits, []);
});

test("waits for a database that is not ready, and tries again after a network error or a cut-off response", async () => {
  const waits = [];
  const result = await login(githubEnv, {
    fetchImpl: fakeFetch(
      refused(503, "Token configuration not yet synced", { "retry-after": "30" }),
      new Error("socket hang up"),
      new Response("{", { status: 200 }),
      found(),
    ),
    wait: async (ms) => waits.push(ms),
  });
  assert.equal(result.password, "token-for-prisma-postgres:user1");
  assert.deepEqual(waits, [30_000, 5_000, 5_000]);
});

test("stops when the database never becomes ready", async () => {
  const responses = Array.from({ length: 6 }, () => refused(503, "Token configuration not yet synced"));
  await assert.rejects(
    login(githubEnv, { fetchImpl: fakeFetch(...responses), wait: async () => {} }),
    /not yet synced/,
  );
});

test("the action hides the password and sets the database-url output", () => {
  const main = readFileSync("postgres-login/action.yml", "utf8").match(/^  main: (.+)$/m)[1];
  const outputFile = join(mkdtempSync(join(tmpdir(), "postgres-login-")), "output");
  const stub = `globalThis.fetch = async () => Response.json({ value: "jwt", data: { username: "user1", audience: "a" } });`;
  const { status, stdout } = spawnSync(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(stub)}`, join("postgres-login", main)],
    { env: { ...process.env, ...githubEnv, GITHUB_OUTPUT: outputFile }, encoding: "utf8" },
  );
  assert.equal(status, 0);
  assert.match(stdout, /^::add-mask::jwt$/m);
  assert.equal(
    readFileSync(outputFile, "utf8"),
    "database-url=postgres://user1:jwt@db.prisma.io:5432/postgres?sslmode=verify-full\n",
  );
});
