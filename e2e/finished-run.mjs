// Whether a GitHub Actions run of this repository has finished. The sweeps use
// it to leave what a run that is still going deployed.
const { GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_API_URL = "https://api.github.com" } = process.env;
if (!GITHUB_REPOSITORY || !GITHUB_TOKEN) throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN must be set");

/**
 * When the finished run was created, or null when the run is still going or
 * GitHub could not say. A run GitHub does not know counts as finished long ago.
 *
 * @param {string} runId
 * @returns {Promise<{ createdAt: number } | null>}
 */
export async function finishedRun(runId) {
  const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/runs/${runId}`, {
    headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
  });
  if (response.status === 404) return { createdAt: 0 };
  if (response.status === 403 || response.status === 429 || response.status >= 500) {
    console.log(`GitHub API ${response.status} for run ${runId}; leaving what it deployed for the next sweep`);
    return null;
  }
  if (!response.ok) throw new Error(`GitHub API ${response.status} for run ${runId}`);
  const run = await response.json();
  return run.status === "completed" ? { createdAt: Date.parse(run.created_at) } : null;
}
