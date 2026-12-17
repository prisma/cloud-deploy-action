/**
 * The envelope (`{ ok, commandId, result | error, … }`) that `prisma <command>
 * --json` printed, or undefined when no line holds one. Up to 8.0.0-rc.43 it
 * is wrapped in a `{"kind":"result","envelope":…}` line; from rc.45 the line
 * is the envelope.
 *
 * @param {string} stdout
 */
export function readEnvelope(stdout) {
  for (const line of stdout.split("\n")) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (parsed?.kind === "result" && parsed.envelope) return parsed.envelope;
    if (parsed?.formatVersion !== undefined && typeof parsed.ok === "boolean") return parsed;
  }
}

/**
 * The entries a successful list command returned: `items` from rc.45, and
 * `branches` from `branch list` before it.
 *
 * @param {{ commandId: string, result?: Record<string, unknown> }} envelope
 * @returns {any[]}
 */
export function listedItems(envelope) {
  const items = envelope.result?.items ?? envelope.result?.branches;
  if (!Array.isArray(items)) throw new Error(`${envelope.commandId} returned no list: ${JSON.stringify(envelope.result)}`);
  return items;
}
