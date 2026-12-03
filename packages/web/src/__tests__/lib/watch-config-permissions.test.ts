import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

// watch_config_permissions (config/fix-config-permissions.sh) replaced
// start-openclaw.sh's 50 ms permission tick. That tick forked eight `find`s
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
echo "Watches established." >&2
exec tail -c +$((offset + 1)) -f "$FAKE_EVENTS_FILE"
`
  );
}

function startWatcher(env: Record<string, string> = {}): void {
  // Count fix passes by wrapping the real function, so every assertion about
  // repairs below goes through the real find/chmod logic.
  // Paths reach bash as environment values, never spliced into the program.
  const program = `
source "$WATCH_TEST_SCRIPT"
eval "$(declare -f fix_config_permissions | sed '1s/fix_config_permissions/real_fix_config_permissions/')"
fix_config_permissions() { echo pass >> "$WATCH_TEST_PASSES_FILE"; real_fix_config_permissions; }
on_secrets_written() { echo "$1" >> "$WATCH_TEST_HOOK_FILE"; }
watch_config_permissions
`;
  watcher = spawn("bash", ["-c", program], {
    env: {
      ...process.env,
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
      FAKE_EVENTS_FILE: eventsFile,
      FAKE_INVOCATIONS_FILE: invocationsFile,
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
  await waitFor(() => lines(invocationsFile).length >= n);
  // The pass that follows "Watches established." covers anything that changed
  // while no watch was up; wait for it so later pass counts are exact.
  await waitFor(() => lines(passesFile).length >= n);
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
  root = mkdtempSync(join(tmpdir(), "watch-config-perms-"));
  stateDir = join(root, "openclaw");
  secretsDir = join(root, "secrets");
  secretsFile = join(secretsDir, "secrets.json");
  binDir = join(root, "bin");
  eventsFile = join(root, "events");
  invocationsFile = join(root, "invocations");
  passesFile = join(root, "passes");
  hookFile = join(root, "hook");
  for (const d of [stateDir, secretsDir, binDir, join(stateDir, "agents")]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(join(stateDir, "openclaw.json"), "{}\n");
  chmodSync(join(stateDir, "openclaw.json"), 0o666);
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
    await sleep(500);

    expect(lines(passesFile)).toHaveLength(1);
  });

  it("still runs a slow safety pass in case an event was lost", async () => {
    startWatcher({ CONFIG_PERMISSIONS_SAFETY_PASS_SECONDS: "1" });
    await waitForWatch(1);

    await waitFor(() => lines(passesFile).length >= 2, 3000);
  });
});

describe("watch_config_permissions — repairs on events", () => {
  it("makes openclaw.json writable again as soon as OpenClaw rewrites it root-only", async () => {
    const config = join(stateDir, "openclaw.json");
    startWatcher();
    await waitForWatch(1);

    chmodSync(config, 0o600);
    emit("MOVED_TO", stateDir, "openclaw.json");

    // Well inside Pinchy's readExistingConfig budget (5 × 100 ms).
    await waitFor(() => mode(config) === 0o666, 400);
  });

  it("repairs an in-place chmod of openclaw.json (attribute event)", async () => {
    const config = join(stateDir, "openclaw.json");
    startWatcher();
    await waitForWatch(1);

    chmodSync(config, 0o600);
    emit("ATTRIB", stateDir, "openclaw.json");

    await waitFor(() => mode(config) === 0o666, 400);
  });

  it("tightens secrets.json and calls the secrets hook on a write", async () => {
    writeFileSync(secretsFile, "{}");
    chmodSync(secretsFile, 0o644);
    startWatcher();
    await waitForWatch(1);
    chmodSync(secretsFile, 0o644);

    emit("MOVED_TO", secretsDir, "secrets.json");

    await waitFor(() => mode(secretsFile) === 0o600, 400);
    await waitFor(() => lines(hookFile).length === 1, 400);
  });

  it("calls the secrets hook only for a finished write, not for its own chmod", async () => {
    writeFileSync(secretsFile, "{}");
    startWatcher();
    await waitForWatch(1);

    emit("ATTRIB", secretsDir, "secrets.json");
    emit("CREATE", secretsDir, "secrets.json");
    emit("CLOSE_WRITE,CLOSE", secretsDir, "secrets.json");
    await waitFor(() => lines(passesFile).length >= 4);
    await sleep(100);

    expect(lines(hookFile)).toHaveLength(1);
  });

  it("repairs a workspace bootstrap file OpenClaw seeded", async () => {
    const workspace = join(stateDir, "workspaces", "agent-a");
    mkdirSync(workspace, { recursive: true });
    startWatcher();
    await waitForWatch(1);

    emit("CLOSE_WRITE,CLOSE", workspace, "IDENTITY.md");

    await waitFor(() => lines(passesFile).length === 2, 400);
  });

  it("repairs the agent/ directory OpenClaw creates for an agent", async () => {
    const agentIdDir = join(stateDir, "agents", "agent-a");
    mkdirSync(agentIdDir, { recursive: true });
    startWatcher();
    await waitForWatch(1);

    emit("CREATE,ISDIR", agentIdDir, "agent");

    await waitFor(() => lines(passesFile).length === 2, 400);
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

    await waitForWatch(2);
    await waitFor(() => lines(hookFile).length === 1);
  });

  it("tells a rewrite of the same size apart by its new inode", async () => {
    // Rotating a key keeps the file's shape and length; only the tmp + rename
    // tells the new version from the old.
    replaceSecrets('{"a":"1"}');
    startWatcher();
    await waitForWatch(1);

    replaceSecrets('{"a":"2"}');
    addAgentDir();

    await waitForWatch(2);
    await waitFor(() => lines(hookFile).length === 1);
  });

  it("does not call the hook on a rewatch when secrets.json did not change", async () => {
    replaceSecrets("{}");
    startWatcher();
    await waitForWatch(1);

    addAgentDir();
    await waitForWatch(2);
    await sleep(200);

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
    await sleep(200);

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
    chmodSync(config, 0o600);
    startWatcher();

    await waitFor(() => mode(config) === 0o666, 2000);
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
    // About one pass per (re)start; a pass per failed read would be hundreds.
    expect(lines(passesFile).length).toBeLessThanOrEqual(lines(invocationsFile).length + 3);
  });
});
