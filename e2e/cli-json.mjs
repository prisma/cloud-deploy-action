// Reads what `prisma <command> --json` prints. The e2e cleanup runs both the
// app's pinned CLI and prisma@latest, so it reads the form before 8.0.0-rc.45
// as well as the one from rc.45 on.

/**
 * The command's envelope (`{ ok, commandId, result | error, … }`), or
 * undefined when no line of the output holds one. Up to rc.43 it is wrapped in
 * a `{"kind":"result","envelope":…}` line; from rc.45 the line is the envelope.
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
 * The entries a successful list command returned. Before rc.45 some lists
 * named their array after the resource (`branches`); from rc.45 every list
 * calls it `items`.
 *
 * @param {{ result: Record<string, unknown> }} envelope
 * @returns {any[]}
 */
export function listedItems({ result }) {
  return result.items ?? Object.values(result).find(Array.isArray);
}
