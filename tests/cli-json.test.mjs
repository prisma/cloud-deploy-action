import assert from "node:assert/strict";
import { test } from "node:test";
import { listedItems, readEnvelope } from "../e2e/cli-json.mjs";

// Trimmed from `prisma project list --json` and `prisma branch list --json`.
const RC43_PROJECT_LIST =
  '{"kind":"result","envelope":{"ok":true,"commandId":"project.list","result":{"context":{"workspace":"W"},"items":[{"name":"a","id":"proj_a","status":null}]},"exitCode":0,"diagnostics":[],"nextActions":[]},"commandId":"project.list","timestamp":"2026-12-17T18:17:08.930Z"}';
const RC45_PROJECT_LIST =
  '{"formatVersion":1,"ok":true,"commandId":"project.list","exitCode":0,"result":{"context":{"workspace":{"id":"w","name":"W"}},"items":[{"id":"proj_a","name":"a"}],"count":1},"diagnostics":[],"nextActions":[]}';
const RC43_BRANCH_LIST =
  '{"kind":"result","envelope":{"ok":true,"commandId":"branch.list","result":{"projectId":"proj_a","projectName":"a","branches":[{"id":"br_1","name":"main","role":"production","envMap":"production"}]},"exitCode":0,"diagnostics":[],"nextActions":[]},"commandId":"branch.list","timestamp":"2026-12-17T18:17:08.930Z"}';
const RC45_BRANCH_LIST =
  '{"formatVersion":1,"ok":true,"commandId":"branch.list","exitCode":0,"result":{"context":{"project":{"id":"proj_a","name":"a"}},"items":[{"id":"br_1","name":"main","role":"production","variableGroup":{"id":"production","name":"production"}}],"count":1},"diagnostics":[],"nextActions":[]}';
const RC45_FAILED_DELETE =
  '{"formatVersion":1,"ok":false,"commandId":"project.delete","exitCode":2,"error":{"code":"PROJECT.NOT_FOUND","summary":"Project not found"},"diagnostics":[],"nextActions":[]}';

const RC43_FAILED_DELETE =
  '{"kind":"result","envelope":{"ok":false,"commandId":"project.delete","error":{"code":"PROJECT.NOT_FOUND","summary":"Project not found"},"diagnostics":[],"nextActions":[]},"commandId":"project.delete","timestamp":"2026-12-17T18:17:08.930Z"}';

test("reads the result line up to rc.43, among other output", () => {
  const envelope = readEnvelope(`Fetching projects\n{"progress":1}\n${RC43_PROJECT_LIST}\n`);
  assert.equal(envelope.ok, true);
  assert.deepEqual(listedItems(envelope), [{ name: "a", id: "proj_a", status: null }]);
});

test("reads the bare envelope from rc.45", () => {
  const envelope = readEnvelope(`${RC45_PROJECT_LIST}\n`);
  assert.equal(envelope.ok, true);
  assert.deepEqual(listedItems(envelope), [{ id: "proj_a", name: "a" }]);
});

test("reads a failure in either form", () => {
  for (const output of [RC43_FAILED_DELETE, RC45_FAILED_DELETE]) {
    const envelope = readEnvelope(output);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, "PROJECT.NOT_FOUND");
  }
});

test("names the command when a result holds no list", () => {
  assert.throws(() => listedItems({ ok: true, commandId: "project.list", result: { count: 0 } }), /project\.list returned no list/);
  assert.throws(() => listedItems({ ok: true, commandId: "project.list" }), /project\.list returned no list/);
});

test("lists branches named after the resource up to rc.43, and as items from rc.45", () => {
  assert.deepEqual(listedItems(readEnvelope(RC43_BRANCH_LIST)).map((b) => b.name), ["main"]);
  assert.deepEqual(listedItems(readEnvelope(RC45_BRANCH_LIST)).map((b) => b.name), ["main"]);
});

test("returns undefined when no line is an envelope", () => {
  assert.equal(readEnvelope('Error: not logged in\n{"progress":1}\n'), undefined);
});
