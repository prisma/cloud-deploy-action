import assert from "node:assert/strict";
import { test } from "node:test";
import { failureErrorCommand, failurePatch, guardReport, makeReporter, mapPhase, reportEarlyFailure } from "../report.mjs";

const API_URL = "https://api.example.test";
const TOKEN = "tok-test";
const BUILD_ID = "bld_test123";

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

// --- mapPhase ---

test("mapPhase: install maps to build", () => {
  assert.equal(mapPhase("install"), "build");
});

test("mapPhase: destroy maps to deploy", () => {
  assert.equal(mapPhase("destroy"), "deploy");
});

test("mapPhase: build passes through", () => {
  assert.equal(mapPhase("build"), "build");
});

test("mapPhase: deploy passes through", () => {
  assert.equal(mapPhase("deploy"), "deploy");
});

// --- reporter.create ---

test("create sends source, commitSha, branchName, runIdentity, and externalLogUrl", async () => {
  let sentBody;
  const fetchImpl = async (url, init) => {
    sentBody = JSON.parse(init.body);
    return jsonResponse(201, { data: { id: BUILD_ID } });
  };
  const reporter = makeReporter({ apiUrl: API_URL, token: TOKEN, fetchImpl });
  await reporter.create({
    source: "ci",
    commitSha: "abc123def456",
    branchName: "feature/my-branch",
    runIdentity: {
      provider: "github",
      repositoryId: "98765",
      runId: "11111",
      runAttempt: 2,
    },
    externalLogUrl: "https://github.com/org/repo/actions/runs/11111",
  });
  assert.equal(sentBody.source, "ci");
  assert.equal(sentBody.commitSha, "abc123def456");
  assert.equal(sentBody.branchName, "feature/my-branch");
  assert.deepEqual(sentBody.runIdentity, {
    provider: "github",
    repositoryId: "98765",
    runId: "11111",
    runAttempt: 2,
  });
  assert.equal(sentBody.externalLogUrl, "https://github.com/org/repo/actions/runs/11111");
});

test("create unwraps data.id from the response envelope", async () => {
  const fetchImpl = async () => jsonResponse(201, { data: { id: BUILD_ID } });
  const reporter = makeReporter({ apiUrl: API_URL, token: TOKEN, fetchImpl });
  const id = await reporter.create({ source: "ci" });
  assert.equal(id, BUILD_ID);
});

test("create throws on non-2xx", async () => {
  const fetchImpl = async () => jsonResponse(400, { error: "bad request" });
  const reporter = makeReporter({ apiUrl: API_URL, token: TOKEN, fetchImpl });
  await assert.rejects(reporter.create({ source: "ci" }), /responded 400/);
});

test("create uses Bearer authorization", async () => {
  let authHeader;
  const fetchImpl = async (url, init) => {
    authHeader = init.headers.authorization;
    return jsonResponse(201, { data: { id: BUILD_ID } });
  };
  const reporter = makeReporter({ apiUrl: API_URL, token: "tok-secret", fetchImpl });
  await reporter.create({ source: "ci" });
  assert.equal(authHeader, "Bearer tok-secret");
});

// --- reporter.update ---

test("update sends the patch body to PATCH /v1/builds/{id}", async () => {
  let sentUrl;
  let sentBody;
  const fetchImpl = async (url, init) => {
    sentUrl = url;
    sentBody = JSON.parse(init.body);
    return jsonResponse(200, {});
  };
  const reporter = makeReporter({ apiUrl: API_URL, token: TOKEN, fetchImpl });
  await reporter.update(BUILD_ID, { phase: "build", state: "running" });
  assert.equal(sentUrl, `${API_URL}/v1/builds/${BUILD_ID}`);
  assert.deepEqual(sentBody, { phase: "build", state: "running" });
});

test("update throws on non-2xx", async () => {
  const fetchImpl = async () => jsonResponse(422, { error: "validation" });
  const reporter = makeReporter({ apiUrl: API_URL, token: TOKEN, fetchImpl });
  await assert.rejects(reporter.update(BUILD_ID, { state: "succeeded" }), /responded 422/);
});

test("update retries once on 5xx then succeeds", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return calls === 1 ? jsonResponse(500, {}) : jsonResponse(200, {});
  };
  const reporter = makeReporter({ apiUrl: API_URL, token: TOKEN, fetchImpl });
  await reporter.update(BUILD_ID, { state: "succeeded" });
  assert.equal(calls, 2);
});

test("update throws after two consecutive 5xx responses", async () => {
  const fetchImpl = async () => jsonResponse(500, {});
  const reporter = makeReporter({ apiUrl: API_URL, token: TOKEN, fetchImpl });
  await assert.rejects(reporter.update(BUILD_ID, { state: "succeeded" }), /responded 500/);
});

// --- Phase sequence produces correct patch shapes ---

test("first phase update carries state running; subsequent ones carry only phase", async () => {
  const patches = [];
  const fetchImpl = async (url, init) => {
    patches.push(JSON.parse(init.body));
    return jsonResponse(200, {});
  };
  const reporter = makeReporter({ apiUrl: API_URL, token: TOKEN, fetchImpl });

  // Mirror the firstPhaseReported logic from main.mjs
  let firstPhase = true;
  function phasePatch(serverPhase) {
    const patch = firstPhase ? { phase: serverPhase, state: "running" } : { phase: serverPhase };
    firstPhase = false;
    return patch;
  }

  await reporter.update(BUILD_ID, phasePatch(mapPhase("install")));
  await reporter.update(BUILD_ID, phasePatch(mapPhase("build")));
  await reporter.update(BUILD_ID, phasePatch(mapPhase("deploy")));

  assert.deepEqual(patches[0], { phase: "build", state: "running" });
  assert.deepEqual(patches[1], { phase: "build" });
  assert.deepEqual(patches[2], { phase: "deploy" });
});

// --- Failure payload ---

test("failure update carries state failed with failingStep and errorMessage", async () => {
  const patches = [];
  const fetchImpl = async (url, init) => {
    patches.push(JSON.parse(init.body));
    return jsonResponse(200, {});
  };
  const reporter = makeReporter({ apiUrl: API_URL, token: TOKEN, fetchImpl });
  await reporter.update(BUILD_ID, {
    state: "failed",
    failingStep: "build",
    errorMessage: "npm run build exited with status 1",
  });
  assert.equal(patches[0].state, "failed");
  assert.equal(patches[0].failingStep, "build");
  assert.ok(patches[0].errorMessage.includes("exited with status 1"));
});

test("failure payload is truncated to API caps before being sent", async () => {
  const patches = [];
  const fetchImpl = async (url, init) => {
    patches.push(JSON.parse(init.body));
    return jsonResponse(200, {});
  };
  const reporter = makeReporter({ apiUrl: API_URL, token: TOKEN, fetchImpl });

  // Simulate what main.mjs's fail() does before calling reporter.update
  const longStep = "s".repeat(600);
  const longMessage = "m".repeat(6000);
  await reporter.update(BUILD_ID, {
    state: "failed",
    failingStep: longStep.slice(0, 500),
    errorMessage: longMessage.slice(0, 5000),
  });

  assert.equal(patches[0].failingStep.length, 500);
  assert.equal(patches[0].errorMessage.length, 5000);
});

// --- Interrupted maps to cancelled ---

test("interrupted run sends state cancelled to the API", async () => {
  const patches = [];
  const fetchImpl = async (url, init) => {
    patches.push(JSON.parse(init.body));
    return jsonResponse(200, {});
  };
  const reporter = makeReporter({ apiUrl: API_URL, token: TOKEN, fetchImpl });

  // This is what post.mjs sends when no terminal outcome was recorded.
  await reporter.update(BUILD_ID, {
    state: "cancelled",
    errorMessage: "The workflow run was interrupted.",
  });

  assert.equal(patches[0].state, "cancelled");
  assert.equal(patches[0].errorMessage, "The workflow run was interrupted.");
});

// --- guardReport ---

test("guardReport returns the function result on success", async () => {
  const warnings = [];
  const mockLog = (line) => warnings.push(line);
  const result = await guardReport(() => Promise.resolve("hello"), "test", mockLog);
  assert.equal(result, "hello");
  assert.equal(warnings.length, 0);
});

test("guardReport returns null and logs a warning on rejection", async () => {
  const warnings = [];
  const mockLog = (line) => warnings.push(line);
  const result = await guardReport(
    () => Promise.reject(new Error("network error")),
    "create",
    mockLog,
  );
  assert.equal(result, null);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes("::warning::"));
  assert.ok(warnings[0].includes("create"));
  assert.ok(warnings[0].includes("network error"));
});

test("non-2xx report responses warn and do not throw when wrapped with guardReport", async () => {
  const warnings = [];
  const mockLog = (line) => warnings.push(line);
  const fetchImpl = async () => jsonResponse(503, {});
  const reporter = makeReporter({ apiUrl: API_URL, token: TOKEN, fetchImpl });

  const result = await guardReport(
    () => reporter.update(BUILD_ID, { state: "succeeded" }),
    "succeeded",
    mockLog,
  );

  assert.equal(result, null);
  assert.ok(warnings.some((w) => w.includes("::warning::")));
});

// --- reporter.get ---

test("get unwraps data from the response envelope", async () => {
  let sentUrl;
  let sentMethod;
  const fetchImpl = async (url, init) => {
    sentUrl = url;
    sentMethod = init.method;
    return jsonResponse(200, {
      data: { id: BUILD_ID, state: "failed", failingStep: "DEPLOY.PREFLIGHT_FAILED" },
    });
  };
  const reporter = makeReporter({ apiUrl: API_URL, token: TOKEN, fetchImpl });
  const build = await reporter.get(BUILD_ID);
  assert.equal(sentUrl, `${API_URL}/v1/builds/${BUILD_ID}`);
  assert.equal(sentMethod, "GET");
  assert.equal(build.failingStep, "DEPLOY.PREFLIGHT_FAILED");
});

test("get throws on non-2xx", async () => {
  const fetchImpl = async () => jsonResponse(404, {});
  const reporter = makeReporter({ apiUrl: API_URL, token: TOKEN, fetchImpl });
  await assert.rejects(reporter.get(BUILD_ID), /responded 404/);
});

// --- failurePatch ---

test("failurePatch keeps an existing failure report and patches only state", () => {
  const existing = { failingStep: "DEPLOY.PREFLIGHT_FAILED", errorMessage: "preflight failed" };
  assert.deepEqual(failurePatch(existing, "deploy", "exited with status 2"), { state: "failed" });
});

test("failurePatch sends the full report when the build has no failure details", () => {
  const patch = failurePatch({ failingStep: null, errorMessage: null }, "deploy", "exited with status 2");
  assert.deepEqual(patch, { state: "failed", failingStep: "deploy", errorMessage: "exited with status 2" });
  assert.deepEqual(failurePatch(null, "deploy", "x"), { state: "failed", failingStep: "deploy", errorMessage: "x" });
});

// --- failureErrorCommand ---

test("failureErrorCommand names the CLI's own failure when the build carries one", () => {
  const existing = {
    failingStep: "DEPLOY.SERVICE_INSTALL_FAILED",
    errorMessage: "Install failed: bun install --frozen-lockfile",
  };
  assert.equal(
    failureErrorCommand(existing, "deploy", "npx --yes prisma@latest deploy exited with status 2"),
    "::error title=DEPLOY.SERVICE_INSTALL_FAILED::Install failed: bun install --frozen-lockfile",
  );
});

test("failureErrorCommand keeps a multi-line message on one line", () => {
  const existing = { failingStep: "deploy", errorMessage: "100% failed\nsee above" };
  assert.equal(failureErrorCommand(existing, "deploy", "x"), "::error title=deploy::100%25 failed%0Asee above");
});

test("failureErrorCommand escapes the delimiters in the title, and leaves it out when the build has none", () => {
  assert.equal(
    failureErrorCommand({ failingStep: "DEPLOY.X, y: z", errorMessage: "m" }, "deploy", "x"),
    "::error title=DEPLOY.X%2C y%3A z::m",
  );
  assert.equal(failureErrorCommand({ failingStep: null, errorMessage: "m" }, "deploy", "x"), "::error::m");
});

test("failureErrorCommand falls back to the step's exit text when the build has no failure", () => {
  assert.equal(
    failureErrorCommand({ failingStep: null, errorMessage: null }, "deploy", "exited with status 2"),
    "::error::deploy failed: exited with status 2",
  );
  assert.equal(failureErrorCommand(null, "build", "exited with status 1"), "::error::build failed: exited with status 1");
});

// --- reportEarlyFailure ---

const RUN_PAYLOAD = {
  source: "ci",
  commitSha: "abc123def456",
  branchName: "main",
  runIdentity: { provider: "github", repositoryId: "98765", runId: "11111", runAttempt: 1 },
  externalLogUrl: "https://github.com/org/repo/actions/runs/11111",
};

function recordingFetch(createStatus = 201, existingBuild = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const method = init.method ?? "GET";
    calls.push({ url, method, body: init.body ? JSON.parse(init.body) : undefined });
    if (method === "POST") return jsonResponse(createStatus, { data: { id: BUILD_ID } });
    if (method === "GET") return jsonResponse(200, { data: existingBuild });
    return jsonResponse(200, { data: {} });
  };
  return { calls, fetchImpl };
}

test("reportEarlyFailure creates the run's build and records the cause on it", async () => {
  const { calls, fetchImpl } = recordingFetch();
  const buildId = await reportEarlyFailure({
    env: { PRISMA_SERVICE_TOKEN: TOKEN },
    apiUrl: API_URL,
    createPayload: RUN_PAYLOAD,
    failingStep: "config",
    errorText: "bun not found on PATH",
    log: () => {},
    fetchImpl,
  });
  assert.equal(buildId, BUILD_ID);
  assert.deepEqual(
    calls.map(({ url, method }) => `${method} ${url}`),
    [
      `POST ${API_URL}/v1/builds`,
      `GET ${API_URL}/v1/builds/${BUILD_ID}`,
      `PATCH ${API_URL}/v1/builds/${BUILD_ID}`,
    ],
  );
  assert.deepEqual(calls[0].body.runIdentity, RUN_PAYLOAD.runIdentity);
  assert.deepEqual(calls[2].body, {
    state: "failed",
    failingStep: "config",
    errorMessage: "bun not found on PATH",
  });
});

test("reportEarlyFailure keeps a cause another job of the run already recorded", async () => {
  const { calls, fetchImpl } = recordingFetch(201, {
    failingStep: "install",
    errorMessage: "install-auto-detect-failed",
  });
  const buildId = await reportEarlyFailure({
    env: { PRISMA_SERVICE_TOKEN: TOKEN },
    apiUrl: API_URL,
    createPayload: RUN_PAYLOAD,
    failingStep: "config",
    errorText: "bun not found on PATH",
    log: () => {},
    fetchImpl,
  });
  assert.equal(buildId, BUILD_ID);
  assert.deepEqual(calls.at(-1), {
    url: `${API_URL}/v1/builds/${BUILD_ID}`,
    method: "PATCH",
    body: { state: "failed" },
  });
});

test("reportEarlyFailure still records the cause when the read before it fails", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const method = init.method ?? "GET";
    calls.push({ method, body: init.body ? JSON.parse(init.body) : undefined });
    if (method === "POST") return jsonResponse(201, { data: { id: BUILD_ID } });
    if (method === "GET") return jsonResponse(404, {});
    return jsonResponse(200, { data: {} });
  };
  const buildId = await reportEarlyFailure({
    env: { PRISMA_SERVICE_TOKEN: TOKEN },
    apiUrl: API_URL,
    createPayload: RUN_PAYLOAD,
    failingStep: "config",
    errorText: "bun not found on PATH",
    log: () => {},
    fetchImpl,
  });
  assert.equal(buildId, BUILD_ID);
  assert.deepEqual(calls.at(-1), {
    method: "PATCH",
    body: { state: "failed", failingStep: "config", errorMessage: "bun not found on PATH" },
  });
});

test("reportEarlyFailure sends nothing when the run has no credential", async () => {
  const { calls, fetchImpl } = recordingFetch();
  const buildId = await reportEarlyFailure({
    env: {},
    apiUrl: API_URL,
    createPayload: RUN_PAYLOAD,
    failingStep: "config",
    errorText: "x",
    log: () => {},
    fetchImpl,
  });
  assert.equal(buildId, null);
  assert.equal(calls.length, 0);
});

test("reportEarlyFailure warns and returns null when the create is refused", async () => {
  const { calls, fetchImpl } = recordingFetch(403);
  const lines = [];
  const buildId = await reportEarlyFailure({
    env: { PRISMA_SERVICE_TOKEN: TOKEN },
    apiUrl: API_URL,
    createPayload: RUN_PAYLOAD,
    failingStep: "install",
    errorText: "x",
    log: (line) => lines.push(line),
    fetchImpl,
  });
  assert.equal(buildId, null);
  assert.equal(calls.length, 1);
  assert.ok(lines.some((line) => line.startsWith("::warning::build report failed (create)")));
});

test("reportEarlyFailure never throws when the credential exchange fails", async () => {
  const lines = [];
  const buildId = await reportEarlyFailure({
    env: {
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.test/get?run=1",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "runner-bearer",
    },
    apiUrl: API_URL,
    createPayload: RUN_PAYLOAD,
    failingStep: "config",
    errorText: "x",
    log: (line) => lines.push(line),
    fetchImpl: async () => {
      throw new Error("network down");
    },
  });
  assert.equal(buildId, null);
  assert.ok(lines.some((line) => line.startsWith("::warning::")));
});
