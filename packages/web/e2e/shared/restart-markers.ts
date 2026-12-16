/**
 * How many gateway shutdowns in `logs` nothing in Pinchy asked for.
 *
 * A shutdown is a `received SIGTERM; shutting down` line. OpenClaw 2026.12 also
 * prints `received SIGTERM during shutdown; ignoring` when a second signal
 * reaches a gateway that is already stopping; that is the same shutdown, not
 * another one, so it is not counted. The secrets watcher in start-openclaw.sh
 * restarts the gateway once when secrets.json first appears and says so with
 * `[secrets-watcher] first-time secrets.json detected`; each such line explains
 * one shutdown.
 */
export function unexplainedShutdowns(logs: string): number {
  const shutdowns = (logs.match(/received SIGTERM; shutting down/g) ?? []).length;
  const asked = (logs.match(/\[secrets-watcher\] first-time secrets\.json detected/g) ?? []).length;
  return Math.max(0, shutdowns - asked);
}
