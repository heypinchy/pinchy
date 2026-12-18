import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { installFindShim } from "./find-execdir";

// watch_config_permissions (config/fix-config-permissions.sh) replaced
// start-openclaw.sh's 50 ms permission tick. That tick forked seven `find`s
// twenty times a second in every OpenClaw container whether anything had
// changed or not. At the TEDAI workshop (29 Oct 2026) ~130 awake instances on
// one CCX63 held the host at a load of 60–88 with light user traffic — the
// load was this loop.
//
// The watcher repairs on inotify events instead, with a slow safety pass. Its
// guarantees are the tick's: a root-only openclaw.json is repaired within
// milliseconds of OpenClaw writing it (Pinchy's readExistingConfig gives up
// after 5 × 100 ms and would write a stripped config), a new agent's
// directories are handed to Pinchy, and secrets.json is taken back by root —
// and it must not turn back into a loop when nothing happens.
//
// `inotifywait` is faked on PATH so this runs on any host (macOS has no
// inotify). The fake records its arguments, prints what the real one prints
// once its watches are up, and then replays lines the test appends to an
// events file — in the real tool's `--format` — so what is under test is the
// real function's decisions, not inotify itself. CI's docker-smoke job runs
// the real thing against a live gateway.

const REPO_ROOT = resolve(__dirname, "../../../../..");
const SCRIPT = resolve(REPO_ROOT, "config/fix-config-permissions.sh");

let root: string;
let stateDir: string;
let secretsDir: string;
let secretsFile: string;
let binDir: string;
let eventsFile: string;
let invocationsFile: string;
let passesFile: string;
let hookFile: string;
let logFile: string;
let chownLogFile: string;
let tmpDir: string;
let watcher: ChildProcess | undefined;

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

function installFakeInotifywait(): void {
  // Start replaying from the end of the events file as it is NOW, so a
  // respawned watcher does not see the previous one's events again. The
  // offset is taken before the invocation is recorded, and the test appends
  // only after it sees the invocation, so no event falls between the two.
  writeExecutable(
    join(binDir, "inotifywait"),
    `#!/bin/bash
offset=$(wc -c < "$FAKE_EVENTS_FILE" | tr -d ' ')
printf '%s\\n' "$*" >> "$FAKE_INVOCATIONS_FILE"
echo "Setting up watches." >&2
# Lets a test create a directory while the watches are being set up.
if [ -n "$FAKE_MKDIR_ON_START" ]; then mkdir -p "$FAKE_MKDIR_ON_START"; fi
echo "Watches established." >&2
exec tail -c +$((offset + 1)) -f "$FAKE_EVENTS_FILE"
`
  );
}

/**
 * Replace chown with one that records its arguments. The passes gate every
 * chown on the owner, and under the test's own uid nothing needs one, so a
 * test that wants to see a repair sets PINCHY_UID to a uid nobody here has
 * and reads what the pass would have chowned.
 */
function installFakeChown(): string {
  // Logs `<owner> <absolute path>` per path: chown is called as
  // `-h <owner> <name>` from inside the directory (find -execdir), so the name
  // is expanded against where it ran.
  writeExecutable(
    join(binDir, "chown"),
    `#!/bin/bash
[ "$1" = "-h" ] && shift
owner=$1; shift
for p in "$@"; do
  case "$p" in /*) ;; *) p="$PWD/\${p#./}";; esac
  printf '%s %s\n' "$owner" "$p" >> "$FAKE_CHOWN_LOG"
done
`
  );
  return chownLogFile;
}

function startWatcher(env: Record<string, string> = {}): void {
  // Count fix passes by wrapping the real function, so every assertion about
  // repairs below goes through the real find/chmod logic. The marker is
  // written once the pass is done, so a test that sees it can assert what
  // the pass repaired, and names the inotifywait it ran under.
  // Paths reach bash as environment values, never spliced into the program.
  // set -e as in start-openclaw.sh, whose subshell runs the watcher.
  const program = `
set -e
source "$WATCH_TEST_SCRIPT"
eval "$(declare -f fix_config_permissions | sed '1s/fix_config_permissions/real_fix_config_permissions/')"
fix_config_permissions() {
  real_fix_config_permissions
  echo "pass $(cat "$FAKE_INVOCATIONS_FILE" 2>/dev/null | wc -l | tr -d ' ')" >> "$WATCH_TEST_PASSES_FILE"
}
on_secrets_written() { echo "$1" >> "$WATCH_TEST_HOOK_FILE"; }
watch_config_permissions >> "$WATCH_TEST_LOG_FILE" 2>&1
`;
  watcher = spawn("bash", ["-c", program], {
    env: {
      ...process.env,
      // The watcher's fifo lands under the test's root, which afterEach removes.
      TMPDIR: tmpDir,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
      OPENCLAW_STATE_DIR: stateDir,
      SECRETS_FILE: secretsFile,
      // Already-correct ownership for everything under the temp root, so the
      // passes only ever chmod (chown to 999 needs root).
      PINCHY_UID: String(process.getuid?.() ?? 0),
      PINCHY_GID: String(process.getgid?.() ?? 0),
      OPENCLAW_UID: String(process.getuid?.() ?? 0),
      CONFIG_PERMISSIONS_SAFETY_PASS_SECONDS: "60",
      CONFIG_PERMISSIONS_RESPAWN_SECONDS: "1",
      WATCH_TEST_SCRIPT: SCRIPT,
      WATCH_TEST_PASSES_FILE: passesFile,
      WATCH_TEST_HOOK_FILE: hookFile,
      WATCH_TEST_LOG_FILE: logFile,
      FAKE_EVENTS_FILE: eventsFile,
      FAKE_INVOCATIONS_FILE: invocationsFile,
      FAKE_CHOWN_LOG: chownLogFile,
      ...env,
    },
    detached: true,
    stdio: "ignore",
  });
}

function lines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until the n-th inotifywait is up and its first fix pass has run. */
async function waitForWatch(n: number): Promise<void> {
  // The pass that follows "Watches established." covers anything that changed
  // while no watch was up; wait for it so later counts are exact. Counting
  // passes would not do: the event that makes the watcher re-watch runs a
  // pass of its own under the old inotifywait.
  await waitFor(() => lines(passesFile).some((l) => Number(l.split(" ")[1]) >= n));
}

/** Append one event line in the format the watcher passes to `--format`. */
function emit(events: string, dir: string, name: string): void {
  appendFileSync(eventsFile, `${events}\t${dir}/\t${name}\n`);
}

/**
 * The arguments of the n-th inotifywait invocation, one per element. Compared
 * whole, never as a substring: " <state>" is a prefix of " <state>/agents/x",
 * so a substring check would pass with the state dir itself left unwatched.
 * The `--format` value holds tabs, not spaces, so splitting on spaces is safe.
 */
function invocationArgs(n: number): string[] {
  return (lines(invocationsFile)[n] ?? "").split(" ");
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "watch-config-perms-"));
  stateDir = join(root, "openclaw");
  secretsDir = join(root, "secrets");
  secretsFile = join(secretsDir, "secrets.json");
  binDir = join(root, "bin");
  eventsFile = join(root, "events");
  invocationsFile = join(root, "invocations");
  passesFile = join(root, "passes");
  hookFile = join(root, "hook");
  logFile = join(root, "log");
  chownLogFile = join(root, "chown");
  tmpDir = join(root, "tmp");
  for (const d of [stateDir, secretsDir, binDir, tmpDir, join(stateDir, "agents")]) {
    mkdirSync(d, { recursive: true });
  }
  installFindShim(binDir);
  writeFileSync(join(stateDir, "openclaw.json"), "{}\n");
  chmodSync(join(stateDir, "openclaw.json"), 0o600);
  writeFileSync(eventsFile, "");
  installFakeInotifywait();
});

afterEach(() => {
  if (watcher?.pid) {
    try {
      process.kill(-watcher.pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  watcher = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe("watch_config_permissions — no hot loop", () => {
  it("runs no fix pass while nothing changes", async () => {
    startWatcher();
    await waitForWatch(1);

    await sleep(1500);

    // The 50 ms tick this replaced would have run ~30 passes here.
    expect(lines(passesFile)).toHaveLength(1);
  });

  it("ignores events on files the passes do not cover", async () => {
    const workspace = join(stateDir, "workspaces", "agent-a");
    mkdirSync(join(workspace, "memory"), { recursive: true });
    startWatcher();
    await waitForWatch(1);

    // An agent writing its own files in its workspace, OpenClaw's lock file,
    // a temp file beside the secrets: none of these is something a pass repairs.
    emit("CLOSE_WRITE,CLOSE", workspace, "notes.md");
    emit("CREATE", stateDir, "gateway.lock");
    emit("CLOSE_WRITE,CLOSE", secretsDir, "secrets.json.tmp");
    // Events are handled in order, so once the pass for this one is done the
    // three above have been decided, without guessing how long that takes.
    emit("ATTRIB", stateDir, "openclaw.json");
    await waitFor(() => lines(passesFile).length >= 2);

    expect(lines(passesFile)).toHaveLength(2);
  });

  it("still runs a slow safety pass in case an event was lost", async () => {
    startWatcher({ CONFIG_PERMISSIONS_SAFETY_PASS_SECONDS: "1" });
    await waitForWatch(1);

    await waitFor(() => lines(passesFile).length >= 2, 3000);
  });

  it("does not turn a safety interval of 0 into a loop", async () => {
    startWatcher({ CONFIG_PERMISSIONS_SAFETY_PASS_SECONDS: "0" });
    await waitForWatch(1);

    await sleep(1500);

    // Taken as one second: two or three passes here, not hundreds.
    expect(lines(passesFile).length).toBeLessThan(5);
  });

  it("watches a directory whose event was lost, at the safety pass", async () => {
    startWatcher({ CONFIG_PERMISSIONS_SAFETY_PASS_SECONDS: "1" });
    await waitForWatch(1);

    // No CREATE event for it: as if inotify dropped it without an overflow line.
    const agentIdDir = join(stateDir, "agents", "agent-b");
    mkdirSync(agentIdDir);

    await waitFor(() => invocationArgs(1).includes(agentIdDir), 4000);
  });

  it("runs the safety pass on time while events that need no pass keep arriving", async () => {
    // An agent writing its notes every few hundred ms raises events the passes
    // ignore. They must not keep pushing the safety pass back.
    const workspace = join(stateDir, "workspaces", "agent-a");
    mkdirSync(workspace, { recursive: true });
    startWatcher({ CONFIG_PERMISSIONS_SAFETY_PASS_SECONDS: "1" });
    await waitForWatch(1);

    const deadline = Date.now() + 3500;
    while (Date.now() < deadline && lines(passesFile).length < 2) {
      emit("CLOSE_WRITE,CLOSE", workspace, "notes.md");
      await sleep(200);
    }

    expect(lines(passesFile).length).toBeGreaterThanOrEqual(2);
  });
});

describe("watch_config_permissions — repairs on events", () => {
  it("hands openclaw.json back to Pinchy as soon as OpenClaw rewrites it root-only", async () => {
    const config = join(stateDir, "openclaw.json");
    const chownLog = installFakeChown();
    startWatcher({ PINCHY_UID: "4242", PINCHY_GID: "4242" });
    await waitForWatch(1);

    // The fake chown changes nothing, so the file still "needs" the repair:
    // clear what the first pass logged and let only the event's pass speak.
    writeFileSync(chownLog, "");
    emit("MOVED_TO", stateDir, "openclaw.json");

    // Pinchy's readExistingConfig budget (5 × 100 ms) is the guarantee here.
    await waitFor(() => lines(chownLog).includes(`4242:4242 ${config}`), 500);
  });

  it("closes openclaw.json again after an in-place chmod opens it (attribute event)", async () => {
    const config = join(stateDir, "openclaw.json");
    startWatcher();
    await waitForWatch(1);

    chmodSync(config, 0o666);
    emit("ATTRIB", stateDir, "openclaw.json");

    await waitFor(() => mode(config) === 0o600, 500);
  });

  it("tightens secrets.json and calls the secrets hook on a write", async () => {
    writeFileSync(secretsFile, "{}");
    chmodSync(secretsFile, 0o644);
    startWatcher();
    await waitForWatch(1);
    chmodSync(secretsFile, 0o644);

    emit("MOVED_TO", secretsDir, "secrets.json");

    await waitFor(() => mode(secretsFile) === 0o600);
    expect(lines(hookFile)).toHaveLength(1);
  });

  it("calls the secrets hook only for a finished write, not for its own chmod", async () => {
    writeFileSync(secretsFile, "{}");
    startWatcher();
    await waitForWatch(1);

    emit("ATTRIB", secretsDir, "secrets.json");
    emit("CREATE", secretsDir, "secrets.json");
    emit("CLOSE_WRITE,CLOSE", secretsDir, "secrets.json");
    // The hook runs before the pass for its event, so once the third event's
    // pass is done there is nothing left that could call it.
    await waitFor(() => lines(passesFile).length >= 4);

    expect(lines(hookFile)).toHaveLength(1);
  });

  it("repairs a workspace bootstrap file OpenClaw seeded", async () => {
    const workspace = join(stateDir, "workspaces", "agent-a");
    mkdirSync(workspace, { recursive: true });
    const chownLog = installFakeChown();
    startWatcher({ PINCHY_UID: "4242", PINCHY_GID: "4242" });
    await waitForWatch(1);

    // Seeded after the first pass, so only the event's pass can reach it.
    const identity = join(workspace, "IDENTITY.md");
    writeFileSync(identity, "");
    emit("CLOSE_WRITE,CLOSE", workspace, "IDENTITY.md");

    await waitFor(() => lines(chownLog).includes(`4242:4242 ${identity}`));
  });

  it("repairs the agent/ directory OpenClaw creates for an agent", async () => {
    const agentIdDir = join(stateDir, "agents", "agent-a");
    mkdirSync(agentIdDir, { recursive: true });
    const chownLog = installFakeChown();
    startWatcher({ PINCHY_UID: "4242", PINCHY_GID: "4242" });
    await waitForWatch(1);

    const agentDir = join(agentIdDir, "agent");
    mkdirSync(agentDir);
    emit("CREATE,ISDIR", agentIdDir, "agent");

    await waitFor(() => lines(chownLog).includes(`4242:4242 ${agentDir}`));
  });
});

describe("watch_config_permissions — secrets hook across a rewatch", () => {
  // A new agent or workspace directory makes the watcher drop its inotifywait
  // and start one that covers it. A secrets.json write in that gap, or queued
  // behind the directory event, has no event of its own — but on a fresh
  // install that write is the one that must restart the gateway (setup writes
  // Smithers' workspace and then secrets.json, a few ms apart).
  function replaceSecrets(content: string): void {
    const tmp = `${secretsFile}.tmp`;
    writeFileSync(tmp, content);
    renameSync(tmp, secretsFile);
  }

  function addAgentDir(): void {
    mkdirSync(join(stateDir, "agents", "agent-new"));
    emit("CREATE,ISDIR", join(stateDir, "agents"), "agent-new");
  }

  it("calls the hook for a secrets write it saw no event for while re-watching", async () => {
    startWatcher();
    await waitForWatch(1);

    replaceSecrets('{"providers":{}}');
    addAgentDir();

    // The check runs before the pass that follows the new watch, so once that
    // pass is done the count is final.
    await waitForWatch(2);
    expect(lines(hookFile)).toHaveLength(1);
  });

  it("tells a rewrite of the same size apart from the old version", async () => {
    // Rotating a key keeps the file's shape and length.
    replaceSecrets('{"a":"1"}');
    startWatcher();
    await waitForWatch(1);

    replaceSecrets('{"a":"2"}');
    addAgentDir();

    await waitForWatch(2);
    expect(lines(hookFile)).toHaveLength(1);
  });

  it("tells a rewrite apart even when the new file gets the old one's inode back", async () => {
    // A filesystem may hand a freed inode to the next file: two same-size
    // writes in one gap can end on the inode the watcher last saw. An
    // in-place rewrite keeps the inode outright, so it stands in for that.
    replaceSecrets('{"a":"1"}');
    startWatcher();
    await waitForWatch(1);

    writeFileSync(secretsFile, '{"a":"2"}');
    addAgentDir();

    await waitForWatch(2);
    expect(lines(hookFile)).toHaveLength(1);
  });

  it("calls the hook for a missed write at the next safety pass", async () => {
    startWatcher({ CONFIG_PERMISSIONS_SAFETY_PASS_SECONDS: "1" });
    await waitForWatch(1);

    // Lost with an overflowing queue, say: no event, no rewatch.
    replaceSecrets('{"providers":{}}');

    await waitFor(() => lines(hookFile).length === 1, 3000);
  });

  it("calls the hook for a missed write when the event queue overflowed", async () => {
    startWatcher();
    await waitForWatch(1);

    replaceSecrets('{"providers":{}}');
    emit("Q_OVERFLOW", "", "");

    await waitFor(() => lines(hookFile).length === 1);
  });

  it("does not call the hook on a rewatch when secrets.json did not change", async () => {
    replaceSecrets("{}");
    startWatcher();
    await waitForWatch(1);

    addAgentDir();
    await waitForWatch(2);

    expect(lines(hookFile)).toHaveLength(0);
  });

  it("does not call the hook twice for a write whose event it already handled", async () => {
    startWatcher();
    await waitForWatch(1);
    replaceSecrets("{}");
    emit("MOVED_TO", secretsDir, "secrets.json");
    await waitFor(() => lines(hookFile).length === 1);

    addAgentDir();
    await waitForWatch(2);

    expect(lines(hookFile)).toHaveLength(1);
  });
});

describe("watch_config_permissions — what it watches", () => {
  it("watches the state dir, agents/, workspaces/, each agent and workspace, and the secrets dir", async () => {
    mkdirSync(join(stateDir, "agents", "agent-a"), { recursive: true });
    mkdirSync(join(stateDir, "workspaces", "agent-a"), { recursive: true });
    startWatcher();
    await waitForWatch(1);

    const args = invocationArgs(0);
    for (const dir of [
      stateDir,
      join(stateDir, "agents"),
      join(stateDir, "agents", "agent-a"),
      join(stateDir, "workspaces"),
      join(stateDir, "workspaces", "agent-a"),
      secretsDir,
    ]) {
      expect(args).toContain(dir);
    }
  });

  it("does not watch recursively — extensions/ and node_modules would exhaust the watch limit", async () => {
    startWatcher();
    await waitForWatch(1);

    expect(lines(invocationsFile)[0]).not.toMatch(/(^| )(-r|--recursive)( |$)/);
  });

  it("watches writes, renames, creations and attribute changes, and nothing that fires on reads", async () => {
    startWatcher();
    await waitForWatch(1);

    const args = lines(invocationsFile)[0];
    expect(args).toMatch(/-e create,moved_to,close_write,attrib /);
  });

  it("starts watching a new agent's directory once it appears", async () => {
    startWatcher();
    await waitForWatch(1);

    const agentIdDir = join(stateDir, "agents", "agent-new");
    mkdirSync(agentIdDir);
    emit("CREATE,ISDIR", join(stateDir, "agents"), "agent-new");

    await waitForWatch(2);
    expect(invocationArgs(1)).toContain(agentIdDir);
  });

  it("starts watching agents/ once it appears on a fresh volume", async () => {
    rmSync(join(stateDir, "agents"), { recursive: true });
    startWatcher();
    await waitForWatch(1);
    expect(invocationArgs(0)).not.toContain(join(stateDir, "agents"));

    mkdirSync(join(stateDir, "agents"));
    emit("CREATE,ISDIR", stateDir, "agents");

    await waitForWatch(2);
    expect(invocationArgs(1)).toContain(join(stateDir, "agents"));
  });

  it("starts watching workspaces/ once it appears on a fresh volume", async () => {
    startWatcher();
    await waitForWatch(1);
    expect(invocationArgs(0)).not.toContain(join(stateDir, "workspaces"));

    mkdirSync(join(stateDir, "workspaces"));
    emit("CREATE,ISDIR", stateDir, "workspaces");

    await waitForWatch(2);
    expect(invocationArgs(1)).toContain(join(stateDir, "workspaces"));
  });

  it("starts watching a directory that was renamed in", async () => {
    startWatcher();
    await waitForWatch(1);

    const agentIdDir = join(stateDir, "agents", "agent-moved");
    mkdirSync(agentIdDir);
    emit("MOVED_TO,ISDIR", join(stateDir, "agents"), "agent-moved");

    await waitForWatch(2);
    expect(invocationArgs(1)).toContain(agentIdDir);
  });

  it("runs a pass and re-reads the directories when the event queue overflowed", async () => {
    // Events lost to an overflow may include a new directory's.
    startWatcher();
    await waitForWatch(1);

    const agentIdDir = join(stateDir, "agents", "agent-unseen");
    mkdirSync(agentIdDir);
    emit("Q_OVERFLOW", "", "");

    await waitForWatch(2);
    expect(invocationArgs(1)).toContain(agentIdDir);
  });

  it("watches a directory created while the watches were being set up", async () => {
    // Created after the watch list was read and before inotify covered its
    // parent: no event will ever name it.
    const agentIdDir = join(stateDir, "agents", "agent-late");
    startWatcher({ FAKE_MKDIR_ON_START: agentIdDir });

    await waitForWatch(2);
    expect(invocationArgs(1)).toContain(agentIdDir);
  });
});

describe("watch_config_permissions — when inotifywait fails", () => {
  it("keeps repairing and retries inotifywait when it dies", async () => {
    // A watcher that dies right after start, as on an exhausted
    // fs.inotify.max_user_instances. Each retry still runs a pass.
    writeExecutable(
      join(binDir, "inotifywait"),
      `#!/bin/bash
printf '%s\\n' "$*" >> "$FAKE_INVOCATIONS_FILE"
echo "Couldn't initialize inotify." >&2
exit 1
`
    );
    const config = join(stateDir, "openclaw.json");
    chmodSync(config, 0o666);
    startWatcher();

    await waitFor(() => mode(config) === 0o600, 2000);
    await waitFor(() => lines(invocationsFile).length >= 2, 3000);
    // Retries are paced, not a tight loop. Checking right after the second
    // invocation proves nothing — an unpaced retry takes ~30 ms, so it too
    // shows two or three — so watch a fixed window: with the 1 s retry delay
    // it holds about two more, an unpaced loop dozens.
    await sleep(2000);
    expect(lines(invocationsFile).length).toBeLessThanOrEqual(5);
    expect(lines(passesFile).length).toBeLessThanOrEqual(6);
  });

  it("restarts inotifywait that dies after its watches are up, without spinning", async () => {
    // A watcher that dies mid-run, e.g. killed by the OOM killer. Its fifo hits
    // end-of-file, where `read` returns at once: the loop must leave and
    // respawn, not run a pass per failed read.
    writeExecutable(
      join(binDir, "inotifywait"),
      `#!/bin/bash
printf '%s\\n' "$*" >> "$FAKE_INVOCATIONS_FILE"
echo "Setting up watches." >&2
echo "Watches established." >&2
sleep 0.3
exit 0
`
    );
    startWatcher();

    await waitFor(() => lines(invocationsFile).length >= 2, 3000);
    await sleep(1500);
    // One pass per (re)start, none for the dead one's end-of-file.
    expect(lines(passesFile).length).toBeLessThanOrEqual(lines(invocationsFile).length);
  });

  it("logs why inotifywait failed, once rather than on every retry", async () => {
    writeExecutable(
      join(binDir, "inotifywait"),
      `#!/bin/bash
printf '%s\\n' "$*" >> "$FAKE_INVOCATIONS_FILE"
echo "Couldn't initialize inotify: Too many open files" >&2
exit 1
`
    );
    startWatcher();

    await waitFor(() => lines(invocationsFile).length >= 3, 5000);
    const reported = lines(logFile).filter((l) => l.includes("Too many open files"));
    expect(reported).toHaveLength(1);
  });

  it("keeps trying when it cannot create its fifo yet", async () => {
    // A full or missing /tmp at boot must not end the watcher for good.
    rmSync(tmpDir, { recursive: true });
    startWatcher();
    await sleep(500);
    expect(lines(invocationsFile)).toHaveLength(0);

    mkdirSync(tmpDir);

    await waitForWatch(1);
  });

  it("removes its fifo when it is told to stop", async () => {
    startWatcher();
    await waitForWatch(1);
    expect(readdirSync(tmpDir)).not.toHaveLength(0);

    const pid = watcher?.pid;
    if (!pid) throw new Error("watcher did not start");
    const exited = new Promise((r) => watcher?.once("exit", r));
    process.kill(pid, "SIGTERM");
    await exited;

    expect(readdirSync(tmpDir)).toHaveLength(0);
  });
});

describe("start-openclaw.sh — how it runs the watcher", () => {
  // The tests above drive the function; these pin that the container runs it.
  // Without the background start nothing repairs a root-only openclaw.json
  // after the first gateway start; without the hook defined first, a fresh
  // install never restarts the gateway onto its secrets.
  const code = readFileSync(resolve(REPO_ROOT, "config/start-openclaw.sh"), "utf8")
    .split("\n")
    .map((l) => l.replace(/^\s*#.*$/, ""))
    .filter((l) => l.trim() !== "");
  const indexOf = (pattern: RegExp) => code.findIndex((l) => pattern.test(l));

  it("starts watch_config_permissions in the background, once", () => {
    expect(code.filter((l) => /\bwatch_config_permissions\b/.test(l))).toEqual([
      "(watch_config_permissions) &",
    ]);
  });

  it("sources the watcher before starting it and defines the secrets hook first", () => {
    const sourced = indexOf(/^source \/fix-config-permissions\.sh$/);
    const hook = indexOf(/^on_secrets_written\(\) \{$/);
    const started = indexOf(/^\(watch_config_permissions\) &$/);
    expect(sourced).toBeGreaterThanOrEqual(0);
    expect(hook).toBeGreaterThan(sourced);
    expect(started).toBeGreaterThan(hook);
  });

  it("runs no inotifywait or permission loop of its own", () => {
    expect(code.filter((l) => /\binotifywait\b/.test(l))).toEqual([]);
    // The tick this replaced was `sleep 0.05`; the script's own loops (the
    // health check, the bootstrap marker) wait whole seconds.
    expect(code.filter((l) => /\bsleep\s+0*\.\d/.test(l))).toEqual([]);
  });
});
