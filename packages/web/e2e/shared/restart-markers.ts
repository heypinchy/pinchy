/**
 * How many gateway shutdowns in `logs` nothing in Pinchy asked for.
 *
 * OpenClaw words a shutdown in several ways (`; shutting down`, `; restarting`,
 * `during shutdown; finishing shutdown without restart`), so every
 * `received SIGTERM` line counts but one: `received SIGTERM during shutdown;
 * ignoring` is a second signal reaching a gateway that is already stopping, the
 * same shutdown and not another one.
 *
 * The secrets watcher in start-openclaw.sh restarts the gateway once when
 * secrets.json first appears and says so with `[secrets-watcher] first-time
 * secrets.json detected`. Such a line explains the next shutdown only. It also
 * announces when there is no gateway to signal, so the announcement expires
 * when the restart loop reports the gateway stopped or a gateway gets ready,
 * unless that gateway had already logged receiving the signal.
 */
export function unexplainedShutdowns(logs: string): number {
  let announced = false;
  let signalled = false;
  let unexplained = 0;

  for (const line of logs.split("\n")) {
    if (line.includes("[secrets-watcher] first-time secrets.json detected")) {
      announced = true;
      signalled = false;
    } else if (/received SIGTERM(?! during shutdown; ignoring)/.test(line)) {
      if (!announced) unexplained++;
      announced = false;
    } else if (line.includes("[admission] closed: restart-signal fence")) {
      signalled = true;
    } else if (
      line.includes("OpenClaw Gateway stopped (") ||
      (line.includes("[gateway] ready") && !signalled)
    ) {
      announced = false;
    }
  }

  return unexplained;
}

/**
 * The line OpenClaw prints for each restart of its gateway loop. The signal was
 * SIGUSR1 up to 2026.9 and is SIGUSR2 from 2026.12; `restart-signal.test.ts`
 * reads it from the installed OpenClaw, so a later change cannot silently turn
 * the specs' restart checks into ones that never fire.
 */
export const RESTART_LINE = /received SIGUSR2; restarting/;

/**
 * A log line that means a restart is under way or has just finished; the specs'
 * quiet waits start over on any of them. `[gateway] ready` is the trailing edge,
 * so the wait also covers the time after the gateway is back up.
 */
export const RESTART_ACTIVITY = new RegExp(
  [RESTART_LINE.source, "received SIGTERM", "requires gateway restart", "\\[gateway\\] ready"].join(
    "|"
  )
);

export function restartCount(logs: string): number {
  return logs.match(new RegExp(RESTART_LINE, "g"))?.length ?? 0;
}
