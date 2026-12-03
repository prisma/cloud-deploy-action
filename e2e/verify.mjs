// Checks a deploy made by the action in CI: its outputs, then that the
// deployed service answers with the body this run gave it: EXPECTED_BODY, or
// the environment it was deployed to.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";

const { OUTCOME, URL, URLS, REPORT_PATH, ENVIRONMENT, EXPECTED_BODY } = process.env;
const expectedBody = EXPECTED_BODY ? JSON.parse(EXPECTED_BODY) : { environment: ENVIRONMENT };

assert.equal(OUTCOME, "succeeded", `outcome is "${OUTCOME}"; a missing PRISMA_SERVICE_TOKEN secret gives skipped-no-credential`);
assert.match(URL, /^https:\/\//, `url output is "${URL}"`);
assert.ok(Object.values(JSON.parse(URLS)).includes(URL), `urls output ${URLS} does not include ${URL}`);
assert.ok(REPORT_PATH && existsSync(REPORT_PATH), `report-path output "${REPORT_PATH}" names no file`);

const deadline = Date.now() + 3 * 60_000;
for (;;) {
  try {
    const response = await fetch(URL, { signal: AbortSignal.timeout(15_000) });
    if (response.ok) {
      const body = await response.json();
      assert.deepEqual(body, expectedBody);
      console.log(`${URL} answered ${JSON.stringify(body)}`);
      break;
    }
    console.log(`${URL} answered ${response.status}; retrying`);
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error;
    console.log(`${URL} is not reachable yet (${error.message}); retrying`);
  }
  assert.ok(Date.now() < deadline, `${URL} did not answer within 3 minutes`);
  await new Promise((resolve) => setTimeout(resolve, 10_000));
}
