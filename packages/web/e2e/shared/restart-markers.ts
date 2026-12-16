/**
 * How many gateway shutdowns in `logs` nothing in Pinchy asked for.
 *
 * OpenClaw words a shutdown in several ways (`; shutting down`, `; restarting`,
 * `during shutdown; finishing shutdown without restart`), so every
 * `received SIGTERM` line counts but one: `received SIGTERM during shutdown;
 * ignoring` is a second signal reaching a gateway that is already stopping, the
 * same shutdown and not another one. The secrets watcher in start-openclaw.sh
 * restarts the gateway once when secrets.json first appears and says so with
 * `[secrets-watcher] first-time secrets.json detected`; each such line explains
 * one shutdown.
 */
export function unexplainedShutdowns(logs: string): number {
  const shutdowns = (logs.match(/received SIGTERM(?! during shutdown; ignoring)/g) ?? []).length;
  const asked = (logs.match(/\[secrets-watcher\] first-time secrets\.json detected/g) ?? []).length;
  return Math.max(0, shutdowns - asked);
}

/**
 * The line OpenClaw prints for each restart of its gateway loop. The signal was
 * SIGUSR1 up to 2026.9 and is SIGUSR2 from 2026.12; `restart-signal.test.ts`
 * reads it from the installed OpenClaw, so a later change cannot silently turn
 * the specs' restart checks into ones that never fire.
 */
export const RESTART_LINE = /received SIGUSR2; restarting/;

export function restartCount(logs: string): number {
  return logs.match(new RegExp(RESTART_LINE, "g"))?.length ?? 0;
}
