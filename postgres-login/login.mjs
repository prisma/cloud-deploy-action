import { setTimeout as sleep } from "node:timers/promises";

const LOGIN_URL = "https://api.prisma.io/v1/auth/github-actions/postgres";
const ATTEMPTS = 6;
const TIMEOUT_MS = 15_000;

async function requestJson(name, url, init, { fetchImpl, wait }) {
  for (let attempt = 1; ; attempt++) {
    let response;
    let body = null;
    let reason;
    try {
      response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
      body = await response.json();
      if (response.ok) return body;
    } catch (error) {
      reason = error.message;
    }

    const refused = response && response.status >= 400 && response.status < 500;
    if (response && !response.ok) {
      reason = body?.errorDescription ?? body?.error?.message ?? `status ${response.status}`;
    }
    const message = `${name}: ${reason}`;
    if (refused || attempt === ATTEMPTS) throw new Error(message);

    const seconds = Number(response?.headers.get("retry-after")) || 5;
    console.log(`${message}. Trying again in ${seconds} seconds.`);
    await wait(seconds * 1000);
  }
}

/** Finds the database of this job's branch and returns a connection string for it. */
export async function login(env, { fetchImpl = fetch, wait = sleep } = {}) {
  const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: bearer } = env;
  if (!url || !bearer) {
    throw new Error("Add `id-token: write` to the permissions of this job.");
  }

  const githubToken = async (audience) => {
    const { value } = await requestJson(
      "GitHub",
      `${url}&audience=${encodeURIComponent(audience)}`,
      { headers: { authorization: `Bearer ${bearer}` } },
      { fetchImpl, wait },
    );
    return value;
  };

  const { data } = await requestJson(
    "Prisma",
    LOGIN_URL,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: await githubToken("prisma-postgres") }),
    },
    { fetchImpl, wait },
  );
  const password = await githubToken(data.audience);
  return {
    password,
    databaseUrl: `postgres://${encodeURIComponent(data.username)}:${password}@db.prisma.io:5432/postgres?sslmode=verify-full`,
  };
}
