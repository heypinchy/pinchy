import { mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { CONFIG_PATH } from "./paths";

/**
 * How often OpenClaw repeats a model call that failed with a rate limit or
 * another transient error. Since 2026.12 it retries a rate limit up to 15
 * times with up to 60 s between attempts, and the user waited about 9 minutes
 * for the error. Three retries are over within seconds.
 */
export const MODEL_CALL_MAX_RETRIES = 3;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

/**
 * Set the retry limit in an agent's `settings.json`, keeping whatever else the
 * file holds. openclaw.json has no key for it: OpenClaw reads it only from the
 * agent directory, `agents/<id>/agent/` in the shared state volume.
 */
export function writeAgentSettings(agentId: string, stateDir = dirname(CONFIG_PATH)): void {
  const path = join(stateDir, "agents", agentId, "agent", "settings.json");

  let current = "";
  try {
    current = readFileSync(path, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  let settings: Record<string, unknown> = {};
  try {
    settings = asRecord(JSON.parse(current));
  } catch {
    // OpenClaw reads a broken file as empty settings, so nothing is lost.
  }

  const retry = asRecord(settings.retry);
  const provider = asRecord(retry.provider);
  if (provider.maxRetries === MODEL_CALL_MAX_RETRIES) return;

  const next = {
    ...settings,
    retry: { ...retry, provider: { ...provider, maxRetries: MODEL_CALL_MAX_RETRIES } },
  };
  mkdirSync(dirname(path), { recursive: true });
  // Rename into place: OpenClaw may read the file at any time.
  const tmp = `${path}.pinchy-tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
  renameSync(tmp, path);
}
