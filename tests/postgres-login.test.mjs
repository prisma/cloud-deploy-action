import assert from "node:assert/strict";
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

test("waits for a database that is not ready, and tries again after a network error", async () => {
  const waits = [];
  const result = await login(githubEnv, {
    fetchImpl: fakeFetch(
      refused(503, "Token configuration not yet synced", { "retry-after": "30" }),
      new Error("socket hang up"),
      found(),
    ),
    wait: async (ms) => waits.push(ms),
  });
  assert.equal(result.password, "token-for-prisma-postgres:user1");
  assert.deepEqual(waits, [30_000, 5_000]);
});

test("stops when the database never becomes ready", async () => {
  const responses = Array.from({ length: 6 }, () => refused(503, "Token configuration not yet synced"));
  await assert.rejects(
    login(githubEnv, { fetchImpl: fakeFetch(...responses), wait: async () => {} }),
    /not yet synced/,
  );
});
