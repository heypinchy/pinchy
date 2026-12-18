import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  existsSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  chmodSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, delimiter } from "node:path";
import { GNU_FIND, installFindShim } from "./find-execdir";

// config/fix-config-permissions.sh is start-openclaw.sh's permission repair (run
// on every watched change — see watch-config-permissions.test.ts),
// extracted into a sourceable helper (same pattern as install-plugin-deps.sh and
// stage-llama-cpp-provider.sh) so its invariants are unit-testable. It is
// the only place in the stack that can repair cross-uid state on the shared
// `openclaw-config` volume: OpenClaw runs as root, Pinchy as uid 999, and only
// root can chown.
//
// THE INVARIANT THIS FILE EXISTS FOR (#934):
//
//   /openclaw-config/agents/<id>/agent must be OWNED by the pinchy uid.
//
// Not "must have mode X" — ownership, specifically. OpenClaw's per-agent
// models.json writer creates that directory with `mkdir(…, { mode: 0o700 })` and
// then re-asserts 0700 on EVERY write (`enforcePrivatePathMode` chmods and
// verifies). Root is exempt from mode bits, so a mode-only repair is both
// pointless (OpenClaw immediately undoes it) and insufficient (0755 root-owned
// still denies uid 999 the write). Ownership is the only durable lever: once the
// directory is pinchy-owned, OpenClaw's 0700 reads as "pinchy rwx" and root
// keeps writing regardless.
//
// When OpenClaw wins the race to create that directory, Pinchy's
// writeAgentAuthProfiles() gets EACCES forever — which aborts
// regenerateOpenClawConfig() before it pushes openclaw.json, so OpenClaw never
// learns the provider and every dispatch fails `Unknown model: openai/…`. The
// user-visible symptom is "Smithers doesn't answer" (setup-wizard E2E, CI run
// 30554860337).
//
// `chown` is stubbed on PATH: a non-root test process cannot chown to uid 999,
// and the syscall itself is the kernel's business. Everything else runs for
// real — the real bash function, real `find` traversal, real gates, real chmod —
// so the assertions below are about what the script actually decides to do, not
// about a re-implementation of it.

const REPO_ROOT = resolve(__dirname, "../../../../..");
const SCRIPT = resolve(REPO_ROOT, "config/fix-config-permissions.sh");

// A uid the temp fixtures are guaranteed NOT to be owned by, so the "skip what
// is already correct" gate doesn't swallow the assertions.
const PINCHY_UID = "999";
const PINCHY_GID = "999";

let root: string;
let stateDir: string;
let secretsFile: string;
let binDir: string;
let chownLog: string;

/**
 * Record every `chown` invocation instead of performing it.
 *
 * Two logs. `chown.log` is what the call acts on, with the name
 * `find -execdir` hands over (`./name` on GNU find, `name` on BSD) expanded against the directory chown ran in, so
 * assertions read the same whichever form the script uses. `chown-raw.log` is
 * the call as made: the directory it ran in, a tab, the arguments verbatim.
 */
function stubChown(): void {
  const bin = join(binDir, "chown");
  writeFileSync(
    bin,
    `#!/bin/bash
out=()
i=0
for a in "$@"; do
  i=$((i+1))
  # With -h, argument 1 is the flag, 2 the owner and the rest are paths: a path
  # that is not absolute is relative to the directory find ran chown in.
  case "$a" in
    /*|-h) out+=("$a");;
    *) if [ "$1" = "-h" ] && [ "$i" -gt 2 ]; then out+=("$PWD/\${a#./}"); else out+=("$a"); fi;;
  esac
done
echo "\${out[*]}" >> '${chownLog}'
printf '%s\t%s\n' "$PWD" "$*" >> '${chownLog}.raw'
exit 0
`
  );
  chmodSync(bin, 0o755);
}

/**
 * Every recorded chown call must be `-h <owner> ./name …`, run from the
 * directory that holds the entries (`find -execdir`).
 *
 * `find ! -type l` is a check, and chown acts later. `-h` makes chown act on a
 * symlink itself should one be swapped in for the checked name; a bare name
 * leaves no parent path to swap for a symlink either. Anything else (an
 * absolute path, a path with a directory in it, no `-h`) re-resolves every
 * component and can be sent through a symlink the other container planted.
 */
function expectNoFollowChowns(): void {
  const rawLog = `${chownLog}.raw`;
  const calls = existsSync(rawLog) ? readFileSync(rawLog, "utf8").split("\n").filter(Boolean) : [];
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) {
    const [cwd, argLine] = call.split("\t");
    const args = argLine.split(" ");
    expect(cwd).toBeTruthy();
    expect(args[0], call).toBe("-h");
    for (const path of args.slice(2)) expect(path, call).toMatch(/^(\.\/)?[^/]+$/);
  }
}

/**
 * Record every `chmod` invocation while still performing it, and return a
 * reader for the recorded argument lines.
 *
 * The gates are asserted on the chmod call, not on ctime: Linux
 * rewrites ctime on a chmod to the mode a file already has (and raises an
 * inotify attribute event), macOS does not, so a ctime assertion would pass on
 * a developer's Mac whatever the script did.
 */
function recordChmod(): () => string {
  const chmodLog = join(root, "chmod.log");
  const realChmod = execFileSync("bash", ["-c", "command -v chmod"], {
    encoding: "utf8",
  }).trim();
  const wrapper = join(binDir, "chmod");
  writeFileSync(wrapper, `#!/bin/bash\necho "$@" >> '${chmodLog}'\nexec '${realChmod}' "$@"\n`);
  chmodSync(wrapper, 0o755);
  return () => (existsSync(chmodLog) ? readFileSync(chmodLog, "utf8") : "");
}

function runFix(extraEnv: Record<string, string> = {}): void {
  execFileSync("bash", ["-c", `source '${SCRIPT}'; fix_config_permissions`], {
    env: {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
      OPENCLAW_STATE_DIR: stateDir,
      SECRETS_FILE: secretsFile,
      PINCHY_UID,
      PINCHY_GID,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
}

/** Paths passed to `chown <owner> <path>`, in invocation order. */
function chownedPaths(): string[] {
  if (!existsSync(chownLog)) return [];
  return readFileSync(chownLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) =>
      line
        .split(" ")
        .filter((arg) => arg !== "-h")
        .slice(1)
        .join(" ")
    );
}

/** Create an agent directory tree the way OpenClaw does: mode 0700 throughout. */
function seedAgentDir(agentId: string): { agentIdDir: string; agentDir: string } {
  const agentIdDir = join(stateDir, "agents", agentId);
  const agentDir = join(agentIdDir, "agent");
  mkdirSync(agentDir, { recursive: true });
  chmodSync(agentIdDir, 0o700);
  chmodSync(agentDir, 0o700);
  return { agentIdDir, agentDir };
}

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "fix-config-perms-"));
  stateDir = join(root, "openclaw");
  binDir = join(root, "bin");
  chownLog = join(root, "chown.log");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(stateDir, "agents"), { recursive: true });
  secretsFile = join(root, "secrets", "secrets.json");
  mkdirSync(join(root, "secrets"), { recursive: true });
  writeFileSync(join(stateDir, "openclaw.json"), "{}\n");
  stubChown();
  installFindShim(binDir);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("fix_config_permissions — per-agent directory ownership (#934)", () => {
  it("chowns agents/<id>/agent to the pinchy uid", () => {
    const { agentDir } = seedAgentDir("f18382bd-c4b3-4826-a3da-89046629f310");

    runFix();

    // The regression: repairing only the mode leaves the directory root-owned,
    // and root-owned 0700 (which OpenClaw re-asserts on every models.json write)
    // is exactly what denies uid 999 the write.
    expect(chownedPaths()).toContain(agentDir);
  });

  it("chowns agents/<id> so Pinchy can create the agent/ subdirectory itself", () => {
    const { agentIdDir } = seedAgentDir("agent-a");

    runFix();

    expect(chownedPaths()).toContain(agentIdDir);
  });

  it("covers every agent, not just the first one found", () => {
    const a = seedAgentDir("agent-a");
    const b = seedAgentDir("agent-b");

    runFix();

    const chowned = chownedPaths();
    expect(chowned).toContain(a.agentDir);
    expect(chowned).toContain(b.agentDir);
  });

  it("keeps chowning the agents/ root itself (new agent dirs must be creatable)", () => {
    runFix();

    expect(chownedPaths()).toContain(join(stateDir, "agents"));
  });

  it("skips directories already owned by the pinchy uid", () => {
    // chown rewrites ctime, and start-openclaw.sh's own comments record that
    // OpenClaw's session-takeover detector treats a ctime change as external
    // modification. And the chown's attribute event starts the watcher's next
    // pass: ungated, every pass would set off another, per agent directory,
    // forever (the 50 ms tick this used to run on made it ~20 a second).
    seedAgentDir("agent-a");

    execFileSync("bash", ["-c", `source '${SCRIPT}'; fix_config_permissions`], {
      env: {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        OPENCLAW_STATE_DIR: stateDir,
        SECRETS_FILE: secretsFile,
        // Everything under the temp root is already owned by the test process.
        PINCHY_UID: String(process.getuid?.() ?? 0),
        PINCHY_GID: String(process.getgid?.() ?? 0),
      },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });

    expect(chownedPaths()).toEqual([]);
  });

  it("tolerates a missing agents/ directory (pre-first-agent boot)", () => {
    rmSync(join(stateDir, "agents"), { recursive: true, force: true });

    expect(() => runFix()).not.toThrow();
  });
});

// THE SECOND INVARIANT (#1095):
//
//   workspaces/<id>/<bootstrap file> must be OWNED by the pinchy uid.
//
// Same cross-uid trap as agents/<id>/agent above, one directory over, and it
// reached production: on 2026-08-04 `pinchy.heypinchy.com` had two root-owned
// TOOLS.md files, and every agent save had failed since 2026-08-02 08:25 — the
// last successful `agent.updated` audit row. The user saw "Failed to save some
// settings" and nothing else.
//
// The mechanism was a race that Pinchy itself opened. Up to OpenClaw 2026.7
// Pinchy kept the mailbox context in TOOLS.md and DELETED it when an agent had
// no mailbox (rmSync — "no stale mailbox identity
// survives a permission revocation"). OpenClaw creates the file from its own
// bootstrap template whenever it is missing, as root, mode 0644. Grant the
// agent an email connection afterwards and Pinchy's writeFileSync gets EACCES
// forever — root-owned 0644 denies uid 999 the write, and root ignores mode
// bits, so no chmod can substitute for ownership here either. The context
// lives in IDENTITY.md since OpenClaw 2026.9 (writeMailboxContext), which
// OpenClaw seeds root-owned the same way.
//
// The blast radius is the same as #934's and worth spelling out, because the
// two user-visible symptoms look unrelated: the EACCES aborts
// regenerateOpenClawConfig() BEFORE it pushes openclaw.json, so
//   (a) the model the user just saved never reaches the runtime, and
//   (b) pinchy-email never enters the plugin list, so the agent has no email_*
//       tools at all and correctly answers "I have no access to a mailbox" —
//       while the Permissions tab shows the mailbox connected and saved.
describe("fix_config_permissions — workspace bootstrap file ownership (#1095)", () => {
  /** Create a workspace the way OpenClaw does: root-owned bootstrap files. */
  function seedWorkspaceFile(agentId: string, name: string): string {
    const dir = join(stateDir, "workspaces", agentId);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(file, "# placeholder\n");
    return file;
  }

  it("chowns workspaces/<id>/IDENTITY.md so Pinchy can write the mailbox context", () => {
    const file = seedWorkspaceFile("025449c8-12b8-4919-a427-86a1ee7a4a77", "IDENTITY.md");

    runFix();

    expect(chownedPaths()).toContain(file);
  });

  it.each(["AGENTS.md", "SOUL.md", "TOOLS.md", "USER.md", "HEARTBEAT.md"])(
    "chowns workspaces/<id>/%s — OpenClaw bootstraps all of these, Pinchy writes them too",
    (name) => {
      const file = seedWorkspaceFile("agent-a", name);

      runFix();

      expect(chownedPaths()).toContain(file);
    }
  );

  it("covers every workspace, not just the first one found", () => {
    const a = seedWorkspaceFile("agent-a", "TOOLS.md");
    const b = seedWorkspaceFile("agent-b", "TOOLS.md");

    runFix();

    const chowned = chownedPaths();
    expect(chowned).toContain(a);
    expect(chowned).toContain(b);
  });

  it("chowns the workspace directory itself, so a deleted file can be recreated", () => {
    // Pinchy removes and recreates bootstrap files (the old TOOLS.md, a
    // reclaimed IDENTITY.md). Both need write permission on the DIRECTORY,
    // which a file-only repair would never grant.
    seedWorkspaceFile("agent-a", "TOOLS.md");

    runFix();

    expect(chownedPaths()).toContain(join(stateDir, "workspaces", "agent-a"));
  });

  it("chowns the workspaces/ root itself, so a NEW agent's workspace can be created", () => {
    // `-maxdepth 1 -type d` matches depth 0 as well as depth 1, and that is
    // deliberate rather than incidental. ensureWorkspace() mkdirs
    // workspaces/<id> as uid 999, which needs write permission on the parent —
    // so a root-owned workspaces/ breaks every agent that does not exist yet,
    // a failure the per-agent repair below would never reach.
    seedWorkspaceFile("agent-a", "TOOLS.md");

    runFix();

    expect(chownedPaths()).toContain(join(stateDir, "workspaces"));
  });

  it("skips workspace files already owned by the pinchy uid", () => {
    // Same ctime and attribute-event argument as the agents/ gate above, per
    // file.
    seedWorkspaceFile("agent-a", "TOOLS.md");

    execFileSync("bash", ["-c", `source '${SCRIPT}'; fix_config_permissions`], {
      env: {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        OPENCLAW_STATE_DIR: stateDir,
        SECRETS_FILE: secretsFile,
        PINCHY_UID: String(process.getuid?.() ?? 0),
        PINCHY_GID: String(process.getgid?.() ?? 0),
      },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });

    expect(chownedPaths()).toEqual([]);
  });

  it("leaves agent-created content below the bootstrap level alone", () => {
    // A pass runs on every watched change. Workspaces hold uploads/ and
    // memory/ with unbounded file counts, so the repair is scoped to the
    // bootstrap files Pinchy actually writes — a recursive sweep would re-stat
    // the whole corpus on each pass for no benefit.
    const dir = join(stateDir, "workspaces", "agent-a", "uploads");
    mkdirSync(dir, { recursive: true });
    const upload = join(dir, "invoice.pdf");
    writeFileSync(upload, "%PDF\n");

    runFix();

    expect(chownedPaths()).not.toContain(upload);
  });

  it("tolerates a missing workspaces/ directory (pre-first-agent boot)", () => {
    expect(() => runFix()).not.toThrow();
  });
});

describe("fix_config_permissions — behaviour carried over from start-openclaw.sh", () => {
  it("hands openclaw.json to the pinchy uid instead of opening it to everyone", () => {
    // OpenClaw (root) rewrites the file root:0600 on every internal reload, and
    // Pinchy (uid 999) has to read and write it. Up to v0.11 the repair was
    // `chmod 666`, which left the file holding the gateway token writable by
    // every uid on the volume — OpenClaw's own `security audit` reports it as
    // fs.config.perms_writable. Root ignores mode bits, so ownership by the
    // pinchy uid with 0600 serves both sides and nobody else.
    const file = join(stateDir, "openclaw.json");
    chmodSync(file, 0o666);

    runFix();

    expect(readFileSync(chownLog, "utf8").split("\n")).toContain(
      `-h ${PINCHY_UID}:${PINCHY_GID} ${file}`
    );
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("leaves an openclaw.json that is already pinchy-owned and 0600 untouched", () => {
    // OpenClaw 2026.9 watches openclaw.json with a 300 ms debounce that every
    // event restarts — attribute events included. An ungated chown or chmod
    // fires one on every pass, so the debounce never elapses: a config Pinchy
    // writes to the file is never reloaded, and every later config.apply fails
    // "config changed since last load" against the stale snapshot.
    const file = join(stateDir, "openclaw.json");
    chmodSync(file, 0o600);
    const chmodCalls = recordChmod();

    runFix({
      // Everything under the temp root is already owned by the test process.
      PINCHY_UID: String(process.getuid?.() ?? 0),
      PINCHY_GID: String(process.getgid?.() ?? 0),
    });

    expect(chownedPaths()).not.toContain(file);
    expect(chmodCalls()).not.toContain(file);
  });

  it("keeps credentials/ private to OpenClaw", () => {
    // Up to OpenClaw 2026.8 Pinchy read Telegram pairing codes from here, so the
    // tick opened the tree to everyone. 2026.9 keeps pairing in its state
    // database and Pinchy reads nothing here. What is left is OpenClaw's own:
    // legacy OAuth files, and the browser relay secret, which OpenClaw ignores
    // when another uid owns it and chmods back to 0600 when others can read it.
    const credentials = join(stateDir, "credentials");
    mkdirSync(credentials);
    const relaySecret = join(credentials, "browser-extension-relay.secret");
    writeFileSync(relaySecret, "secret\n");
    chmodSync(relaySecret, 0o600);
    chmodSync(credentials, 0o700);
    const chmodCalls = recordChmod();

    runFix();

    expect(statSync(credentials).mode & 0o777).toBe(0o700);
    expect(statSync(relaySecret).mode & 0o777).toBe(0o600);
    expect(chmodCalls()).not.toContain(credentials);
    expect(chownedPaths().some((p) => p.startsWith(credentials))).toBe(false);
  });

  // Up to OpenClaw 2026.8 this tick opened agents/<id> and agents/<id>/sessions
  // to 0755 and sessions.json / *.trajectory.jsonl to 0644 for Pinchy's
  // diagnostics export. OpenClaw 2026.9 keeps sessions and trajectories in a
  // per-agent SQLite database at mode 0600 that the gateway owns,
  // and the pinchy-audit plugin reads it inside the gateway
  // (`pinchy.trajectory.read`). Nothing running as uid 999 opens a path under
  // agents/<id>/ any more, so a widened mode there is exposure with no reader —
  // and a chmod on a tree OpenClaw writes to on every turn.
  it("does not widen anything under agents/<id>, and does not touch the tree with chmod", () => {
    const { agentIdDir, agentDir } = seedAgentDir("agent-a");
    const sessionsDir = join(agentIdDir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    chmodSync(sessionsDir, 0o700);
    const sessions = join(sessionsDir, "sessions.json");
    const trajectory = join(sessionsDir, "run-1.trajectory.jsonl");
    const agentDb = join(agentDir, "openclaw-agent.sqlite");
    for (const file of [sessions, trajectory, agentDb]) {
      writeFileSync(file, "\n");
      chmodSync(file, 0o600);
    }
    const chmodCalls = recordChmod();

    runFix();

    expect(statSync(agentIdDir).mode & 0o777).toBe(0o700);
    expect(statSync(sessionsDir).mode & 0o777).toBe(0o700);
    expect(statSync(sessions).mode & 0o777).toBe(0o600);
    expect(statSync(trajectory).mode & 0o777).toBe(0o600);
    expect(statSync(agentDb).mode & 0o777).toBe(0o600);
    expect(chmodCalls()).not.toContain(join(stateDir, "agents"));
  });

  it("still chowns agents/<id> for a tree that holds sessions/, without changing its mode", () => {
    // The ownership repair (#934) is separate from the mode repair removed
    // above. This is also the liveness guard for the test above: it proves the
    // function ran to the end, so "no chmod" cannot pass by an early abort.
    const { agentIdDir } = seedAgentDir("agent-a");
    mkdirSync(join(agentIdDir, "sessions"), { recursive: true });

    runFix();

    expect(chownedPaths()).toContain(agentIdDir);
    expect(statSync(agentIdDir).mode & 0o777).toBe(0o700);
  });

  it("re-takes ownership of the secrets file when it exists", () => {
    writeFileSync(secretsFile, "{}\n");

    runFix();

    expect(chownedPaths()).toContain(secretsFile);
    expect(statSync(secretsFile).mode & 0o777).toBe(0o600);
  });

  it("tightens a secrets file Pinchy left readable back to 0600", () => {
    writeFileSync(secretsFile, "{}\n");
    chmodSync(secretsFile, 0o644);

    runFix();

    expect(statSync(secretsFile).mode & 0o777).toBe(0o600);
  });

  it("leaves a secrets file that is already OpenClaw's and 0600 untouched", () => {
    // Ungated, every pass raises two attribute events on the file, and each
    // starts the watcher's next pass. OPENCLAW_UID stands in for root here: the test process cannot own
    // a file as root.
    writeFileSync(secretsFile, "{}\n");
    chmodSync(secretsFile, 0o600);
    const chmodCalls = recordChmod();

    runFix({ OPENCLAW_UID: String(process.getuid!()) });

    expect(chownedPaths()).not.toContain(secretsFile);
    expect(chmodCalls()).not.toContain(secretsFile);
  });

  it("skips the secrets file when it does not exist", () => {
    runFix();

    expect(chownedPaths()).not.toContain(secretsFile);
  });
});

// OpenClaw 2026.9 retired the per-agent auth-profiles.json: profiles live in
// its SQLite store now. A file an earlier Pinchy wrote, next to an empty store,
// is read as unmigrated credentials — OpenClaw marks that agent
// AuthProfileMigrationRequiredError ("run openclaw doctor --fix") and refuses
// every dispatch for it. Nothing in a Pinchy deployment runs doctor, and there
// is nothing to migrate: the file only ever held a keyRef to the provider key
// that openclaw.json already hands OpenClaw as a SecretRef.
describe("remove_retired_auth_profiles", () => {
  function runRemove(): void {
    execFileSync("bash", ["-c", `source '${SCRIPT}'; remove_retired_auth_profiles`], {
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
  }

  it("removes every agent's auth-profiles.json and leaves the rest of agent/ alone", () => {
    const a = seedAgentDir("agent-a");
    const b = seedAgentDir("agent-b");
    for (const { agentDir } of [a, b]) {
      writeFileSync(join(agentDir, "auth-profiles.json"), "{}\n");
      writeFileSync(join(agentDir, "models.json"), "{}\n");
    }

    runRemove();

    for (const { agentDir } of [a, b]) {
      expect(existsSync(join(agentDir, "auth-profiles.json"))).toBe(false);
      expect(existsSync(join(agentDir, "models.json"))).toBe(true);
    }
  });

  it("tolerates a missing agents/ directory (pre-first-agent boot)", () => {
    rmSync(join(stateDir, "agents"), { recursive: true, force: true });

    expect(() => runRemove()).not.toThrow();
  });
});

// OpenClaw 2026.9 keeps its gateway lock directory in the state dir
// (`tmp/openclaw-<uid>`, mode 0700) and refuses to start when that directory is
// not owned by its own uid ("device identity coordinator directory belongs to
// another user"). fix-volume-ownership.sh no longer hands tmp/ to the pinchy
// uid; this is the migration half for a volume an earlier Pinchy already did.
describe("restore_gateway_lock_ownership", () => {
  function runRestore(): void {
    execFileSync("bash", ["-c", `source '${SCRIPT}'; restore_gateway_lock_ownership`], {
      env: {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        OPENCLAW_STATE_DIR: stateDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
  }

  it("hands a lock directory owned by another uid back to root", () => {
    const lockDir = join(stateDir, "tmp", "openclaw-0");
    mkdirSync(lockDir, { recursive: true });
    const lockFile = join(lockDir, "device-identity.0123abcd.lock.sqlite");
    writeFileSync(lockFile, "");

    runRestore();

    // The test process is not root, so every fixture counts as foreign-owned.
    expect(chownedPaths()).toEqual(
      expect.arrayContaining([join(stateDir, "tmp"), lockDir, lockFile])
    );
    expect(readFileSync(chownLog, "utf8")).toContain("root:root");
  });

  it("touches nothing outside tmp/", () => {
    seedAgentDir("agent-a");
    mkdirSync(join(stateDir, "tmp", "openclaw-0"), { recursive: true });

    runRestore();

    expect(chownedPaths().every((p) => p.startsWith(join(stateDir, "tmp")))).toBe(true);
  });

  it("tolerates a missing tmp/ (first boot)", () => {
    expect(() => runRestore()).not.toThrow();
    expect(chownedPaths()).toEqual([]);
  });
});

// OpenClaw 2026.12 decides whether the holder of its gateway lock is gone from
// the processNamespace the holder wrote into the lock. OpenClaw 2026.9 (Pinchy
// v0.11) wrote no such field, so 2026.12 can never rule its lock stale: it
// refuses to start ("cannot verify Gateway ownership from this process …
// holder N at unknown host"), however old the lock is, and the container
// crash-loops on the first boot after the upgrade. The old gateway died with
// its container, so its lock is clutter; a lock in the current format is
// OpenClaw's own business and stays.
describe("clear_unverifiable_gateway_lock", () => {
  const LEGACY_LOCK = {
    pid: 1333,
    ownerId: "4f0c2a8e-1d7b-4a55-9a51-1b1f6f0b2c11",
    cronOwnerProjection: "dynamic-default-v1",
    createdAt: "2026-12-15T16:33:56.000Z",
    configPath: "/root/.openclaw/openclaw.json",
    stateDir: "/root/.openclaw",
    port: 18789,
    startTime: 123456,
  };

  function writeLock(payload: unknown, ageSeconds: number, name = "gateway.state.lock"): string {
    const lockDir = join(stateDir, "tmp", "openclaw-0");
    mkdirSync(lockDir, { recursive: true });
    const lock = join(lockDir, name);
    writeFileSync(lock, typeof payload === "string" ? payload : JSON.stringify(payload));
    const at = Date.now() / 1000 - ageSeconds;
    utimesSync(lock, at, at);
    return lock;
  }

  // Under `set -e`, as start-openclaw.sh runs: a failure inside the helper must
  // not abort the entrypoint. The marker proves the caller kept going.
  function runClear(): string {
    const out = execFileSync(
      "bash",
      [
        "-c",
        `set -e; source '${SCRIPT}'; clear_unverifiable_gateway_lock 2>&1; echo CALLER-CONTINUED`,
      ],
      {
        env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      }
    );
    expect(out).toContain("CALLER-CONTINUED");
    return out;
  }

  it("removes a lock left by OpenClaw 2026.9 and says so", () => {
    const lock = writeLock(LEGACY_LOCK, 15 * 3600);

    const out = runClear();

    expect(existsSync(lock)).toBe(false);
    expect(out).toContain(lock);
  });

  it("also removes the config lock 2026.9 wrote beside it", () => {
    // 2026.9 takes gateway.state.lock and gateway.<hash of the config path>.lock;
    // 2026.12 checks both and refuses on either. Their SQLite siblings carry no
    // owner and stay.
    const stateLock = writeLock(LEGACY_LOCK, 15 * 3600);
    const configLock = writeLock(LEGACY_LOCK, 15 * 3600, "gateway.a504a3cd.lock");
    const sqlite = writeLock("", 15 * 3600, "gateway.a504a3cd.lock.sqlite");

    const out = runClear();

    expect(existsSync(stateLock)).toBe(false);
    expect(existsSync(configLock)).toBe(false);
    expect(existsSync(sqlite)).toBe(true);
    expect(out).toContain(configLock);
  });

  it("keeps going, and says so, when the check itself fails", () => {
    // A failing node must not take PID 1 down under set -e.
    writeLock(LEGACY_LOCK, 15 * 3600);
    const fakeBin = join(root, "failing-bin");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, "node"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(fakeBin, "node"), 0o755);

    const out = execFileSync(
      "bash",
      [
        "-c",
        `set -e; source '${SCRIPT}'; clear_unverifiable_gateway_lock 2>&1; echo CALLER-CONTINUED`,
      ],
      {
        env: {
          ...process.env,
          PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ""}`,
          OPENCLAW_STATE_DIR: stateDir,
        },
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      }
    );

    expect(out).toContain("WARNING");
    expect(out).toContain("CALLER-CONTINUED");
  });

  it("keeps a legacy lock written within the last 90 seconds", () => {
    // OpenClaw's own staleness window (GATEWAY_OWNER_HEARTBEAT_STALE_MS). 2026.9
    // never renews its lock, so this is only a lock written that recently; the
    // watchdog loop retries and clears it on a later pass.
    const lock = writeLock(LEGACY_LOCK, 30);

    runClear();

    expect(existsSync(lock)).toBe(true);
  });

  it("keeps a lock that names its holder's process namespace", () => {
    // 2026.12 writes this field and judges such a lock itself.
    const lock = writeLock(
      {
        ...LEGACY_LOCK,
        processNamespace: {
          platform: "linux",
          identity: "2d0f6b1e-3c1a-4c7e-8d6f-0a1b2c3d4e5f",
          host: "78177d64d7df",
          pidNsInode: "4026532451",
        },
      },
      15 * 3600
    );

    runClear();

    expect(existsSync(lock)).toBe(true);
  });

  it("keeps a lock it cannot read as JSON", () => {
    const lock = writeLock("not json", 15 * 3600);

    runClear();

    expect(existsSync(lock)).toBe(true);
  });

  it("tolerates a missing tmp/ (first boot)", () => {
    expect(runClear()).not.toContain("gateway.state.lock");
  });
});

// Up to OpenClaw 2026.8 the tick opened credentials/ to everyone (a+rX), and
// the pinchy entrypoint handed it to uid 999 with the rest of the volume.
// Neither does so any more; this is the migration half for a volume an earlier
// Pinchy already opened. OpenClaw's browser relay reads its secret there only
// when the file belongs to its own uid and no other user can read it.
describe("restore_credentials_privacy", () => {
  let credentials: string;

  function runRestore(extraEnv: Record<string, string> = {}): void {
    execFileSync("bash", ["-c", `source '${SCRIPT}'; restore_credentials_privacy`], {
      env: {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        OPENCLAW_STATE_DIR: stateDir,
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
  }

  beforeEach(() => {
    credentials = join(stateDir, "credentials");
  });

  it("closes a credentials/ an earlier Pinchy opened to owner-only modes", () => {
    const telegram = join(credentials, "telegram");
    mkdirSync(telegram, { recursive: true });
    const allowFrom = join(credentials, "telegram-allowFrom.json");
    const pairing = join(telegram, "pairing.json");
    writeFileSync(allowFrom, "{}\n");
    writeFileSync(pairing, "{}\n");
    chmodSync(allowFrom, 0o644);
    chmodSync(pairing, 0o644);
    chmodSync(telegram, 0o755);
    chmodSync(credentials, 0o755);

    runRestore();

    // The modes OpenClaw's own `security audit --fix` sets.
    expect(statSync(credentials).mode & 0o777).toBe(0o700);
    expect(statSync(telegram).mode & 0o777).toBe(0o700);
    expect(statSync(allowFrom).mode & 0o777).toBe(0o600);
    expect(statSync(pairing).mode & 0o777).toBe(0o600);
  });

  it("hands a credentials/ owned by another uid back to root", () => {
    mkdirSync(credentials);
    const relaySecret = join(credentials, "browser-extension-relay.secret");
    writeFileSync(relaySecret, "secret\n");

    runRestore();

    // The test process is not root, so every fixture counts as foreign-owned.
    expect(chownedPaths()).toEqual(expect.arrayContaining([credentials, relaySecret]));
    expect(readFileSync(chownLog, "utf8")).toContain("root:root");
  });

  it("leaves a credentials/ that is already OpenClaw's and private untouched", () => {
    // chown and chmod rewrite ctime even when nothing changes; gated like every
    // other repair in this file. OPENCLAW_UID stands in for root here.
    mkdirSync(credentials);
    const relaySecret = join(credentials, "browser-extension-relay.secret");
    writeFileSync(relaySecret, "secret\n");
    chmodSync(relaySecret, 0o600);
    chmodSync(credentials, 0o700);
    const chmodCalls = recordChmod();

    runRestore({ OPENCLAW_UID: String(process.getuid!()) });

    expect(chownedPaths()).toEqual([]);
    expect(chmodCalls()).toBe("");
  });

  it("touches nothing outside credentials/", () => {
    // Seeded at modes the credentials passes would change, so a find rooted one
    // level too high shows up here instead of being skipped by its own gate.
    const agentsDir = join(stateDir, "agents");
    const configFile = join(stateDir, "openclaw.json");
    mkdirSync(agentsDir, { recursive: true });
    chmodSync(agentsDir, 0o755);
    chmodSync(configFile, 0o644);
    mkdirSync(credentials);
    const chmodCalls = recordChmod();

    runRestore();

    expect(chownedPaths().every((p) => p.startsWith(credentials))).toBe(true);
    const chmodded = chmodCalls()
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ").slice(1).join(" "));
    expect(chmodded.every((p) => p.startsWith(credentials))).toBe(true);
    expect(statSync(agentsDir).mode & 0o777).toBe(0o755);
    expect(statSync(configFile).mode & 0o777).toBe(0o644);
  });

  it("never chowns through a symlink planted in credentials/", () => {
    // The volume is writable by root in the OpenClaw container, so a symlink
    // here is attacker-chosen. chown follows it to its target in THIS container.
    mkdirSync(credentials);
    const outside = join(root, "outside-target");
    writeFileSync(outside, "x\n");
    const link = join(credentials, "planted");
    symlinkSync(outside, link);

    runRestore();

    expect(chownedPaths()).not.toContain(link);
    expect(chownedPaths()).not.toContain(outside);
  });

  it("tolerates a missing credentials/ (first boot)", () => {
    expect(() => runRestore()).not.toThrow();
    expect(chownedPaths()).toEqual([]);
  });
});

describe("restore_openclaw_ownership", () => {
  function runRestore(extraEnv: Record<string, string> = {}): void {
    execFileSync("bash", ["-c", `source '${SCRIPT}'; restore_openclaw_ownership`], {
      env: {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        OPENCLAW_STATE_DIR: stateDir,
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
  }

  function seed(...parts: string[]): string {
    const path = join(stateDir, ...parts);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "");
    return path;
  }

  it("hands OpenClaw's own state back to root", () => {
    const theirs = [
      seed("client", "credentials.sqlite"),
      seed("state", "openclaw.sqlite"),
      seed("identity", "device.json"),
      seed("config-journal-fingerprint.key"),
    ];

    runRestore();

    // The test process is not root, so every fixture counts as foreign-owned.
    expect(chownedPaths()).toEqual(expect.arrayContaining(theirs));
    expect(readFileSync(chownLog, "utf8")).toContain("root:root");
  });

  it("leaves what Pinchy writes with Pinchy", () => {
    seed("agents", "a1", "agent", "models.json");
    seed("workspaces", "a1", "AGENTS.md");
    seed("extensions", "pinchy-audit", "index.js");
    seed("openclaw.json");
    seed("openclaw.json.bak");
    seed("pinchy-last-good-bound.json");
    seed(".secret-ref-migrated-v1");

    runRestore();

    expect(chownedPaths()).toEqual([]);
  });

  it("leaves a tree that is already OpenClaw's untouched", () => {
    seed("state", "openclaw.sqlite");

    runRestore({ OPENCLAW_UID: String(process.getuid!()) });

    expect(chownedPaths()).toEqual([]);
  });
});

// `find ! -type l` checks and chown acts later, resolving its argument again:
// uid 999 in the Pinchy container can swap a checked name for a symlink (or a
// parent directory for one) in between, and can retrigger this pass at will by
// touching the watched config. `chown -h` closes the final-name swap, and
// `find -execdir` closes the parent swap by running chown inside the directory
// on a bare name. See expectNoFollowChowns.
describe("chowns never follow a symlink (check-to-use window)", () => {
  function runFunction(fn: string, extraEnv: Record<string, string> = {}): void {
    execFileSync("bash", ["-c", `source '${SCRIPT}'; ${fn}`], {
      env: {
        ...process.env,
        PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        OPENCLAW_STATE_DIR: stateDir,
        SECRETS_FILE: secretsFile,
        PINCHY_UID,
        PINCHY_GID,
        ...extraEnv,
      },
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
  }

  it.skipIf(!GNU_FIND)(
    "fix_config_permissions chowns with -h, from the containing directory",
    () => {
      seedAgentDir("agent-a");
      mkdirSync(join(stateDir, "workspaces", "agent-a"), { recursive: true });
      writeFileSync(join(stateDir, "workspaces", "agent-a", "AGENTS.md"), "");
      writeFileSync(secretsFile, "{}\n");

      runFunction("fix_config_permissions");

      expectNoFollowChowns();
      // Every repair in the function ran, so none of them is skipped by the loop.
      const chowned = chownedPaths();
      for (const path of [
        join(stateDir, "openclaw.json"),
        secretsFile,
        join(stateDir, "agents"),
        join(stateDir, "agents", "agent-a", "agent"),
        join(stateDir, "workspaces"),
        join(stateDir, "workspaces", "agent-a", "AGENTS.md"),
      ])
        expect(chowned).toContain(path);
    }
  );

  it.skipIf(!GNU_FIND)(
    "restore_credentials_privacy chowns with -h, from the containing directory",
    () => {
      mkdirSync(join(stateDir, "credentials"));
      writeFileSync(join(stateDir, "credentials", "relay.secret"), "");

      runFunction("restore_credentials_privacy");

      expectNoFollowChowns();
    }
  );

  it.skipIf(!GNU_FIND)(
    "restore_gateway_lock_ownership chowns with -h, from the containing directory",
    () => {
      mkdirSync(join(stateDir, "tmp", "openclaw-0"), { recursive: true });

      runFunction("restore_gateway_lock_ownership");

      expectNoFollowChowns();
    }
  );

  it.skipIf(!GNU_FIND)(
    "restore_openclaw_ownership chowns with -h, from the containing directory",
    () => {
      mkdirSync(join(stateDir, "state"), { recursive: true });
      writeFileSync(join(stateDir, "state", "openclaw.sqlite"), "");

      runFunction("restore_openclaw_ownership");

      expectNoFollowChowns();
    }
  );

  // The gateway lock directory is the one tree uid 999 can plant into with no
  // check at all: a symlink in tmp/ chowned to root would make its TARGET (a
  // file in the OpenClaw container) root-owned, which is a denial of service on
  // whatever it points at.
  it("restore_gateway_lock_ownership never chowns a symlink planted in tmp/", () => {
    mkdirSync(join(stateDir, "tmp", "openclaw-0"), { recursive: true });
    const outside = join(root, "outside-target");
    writeFileSync(outside, "x\n");
    const link = join(stateDir, "tmp", "planted");
    symlinkSync(outside, link);

    runFunction("restore_gateway_lock_ownership");

    expect(chownedPaths()).not.toContain(link);
    expect(chownedPaths()).not.toContain(outside);
    // Real entries are still handed back.
    expect(chownedPaths()).toContain(join(stateDir, "tmp", "openclaw-0"));
  });
});

// start-openclaw.sh runs everything it contains when sourced, so the function is
// cut out of it and run on its own.
// chmod has no no-follow form, and a `find -type f` check is stale by the time it
// runs. The repairs call a helper that opens the file with O_NOFOLLOW and
// fchmods the descriptor, so a name swapped for a symlink is refused.
describe("chmod_nofollow", () => {
  function runChmod(mode: string, path: string): void {
    execFileSync("bash", ["-c", `source '${SCRIPT}'; chmod_nofollow ${mode} '${path}'`], {
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf8",
    });
  }

  it("sets the mode of a regular file and of a directory", () => {
    const file = join(root, "f");
    const dir = join(root, "d");
    writeFileSync(file, "x\n");
    mkdirSync(dir);
    chmodSync(file, 0o644);
    chmodSync(dir, 0o755);

    runChmod("0600", file);
    runChmod("0700", dir);

    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("leaves the target of a symlink alone", () => {
    const outside = join(root, "outside-target");
    writeFileSync(outside, "x\n");
    chmodSync(outside, 0o644);
    const link = join(root, "link");
    symlinkSync(outside, link);

    runChmod("0600", link);

    expect(statSync(outside).mode & 0o777).toBe(0o644);
  });

  it("is what the repairs use, never the chmod on PATH", () => {
    writeFileSync(join(stateDir, "openclaw.json"), "{}\n");
    chmodSync(join(stateDir, "openclaw.json"), 0o666);
    writeFileSync(secretsFile, "{}\n");
    chmodSync(secretsFile, 0o644);
    mkdirSync(join(stateDir, "credentials"));
    writeFileSync(join(stateDir, "credentials", "relay.secret"), "");
    chmodSync(join(stateDir, "credentials", "relay.secret"), 0o644);
    const chmodCalls = recordChmod();
    const env = {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
      OPENCLAW_STATE_DIR: stateDir,
      SECRETS_FILE: secretsFile,
    };

    execFileSync(
      "bash",
      ["-c", `source '${SCRIPT}'; fix_config_permissions; restore_credentials_privacy`],
      { env, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }
    );

    expect(statSync(join(stateDir, "openclaw.json")).mode & 0o777).toBe(0o600);
    expect(statSync(secretsFile).mode & 0o777).toBe(0o600);
    expect(statSync(join(stateDir, "credentials", "relay.secret")).mode & 0o777).toBe(0o600);
    expect(chmodCalls()).toBe("");
  });
});

describe("start-openclaw.sh ensure_secrets_root_owned", () => {
  const START_SCRIPT = resolve(REPO_ROOT, "config/start-openclaw.sh");

  function runEnsure(): string {
    return execFileSync(
      "bash",
      [
        "-c",
        `source '${SCRIPT}'; eval "$(sed -n '/^ensure_secrets_root_owned() {/,/^}/p' '${START_SCRIPT}')"; ensure_secrets_root_owned`,
      ],
      {
        env: {
          ...process.env,
          PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
          SECRETS_FILE: secretsFile,
        },
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      }
    );
  }

  it("chowns a real secrets file to root and closes its mode", () => {
    writeFileSync(secretsFile, "{}\n");
    chmodSync(secretsFile, 0o644);

    runEnsure();

    expect(chownedPaths()).toContain(secretsFile);
    expect(statSync(secretsFile).mode & 0o777).toBe(0o600);
  });

  // /openclaw-secrets is owned by uid 999, so a symlink there is attacker-chosen
  // and `chown`/`chmod` on it would act on its target in the OpenClaw container.
  it("leaves a symlink at the secrets path alone and says so", () => {
    const outside = join(root, "outside-target");
    writeFileSync(outside, "x\n");
    chmodSync(outside, 0o644);
    symlinkSync(outside, secretsFile);

    const out = runEnsure();

    expect(chownedPaths()).toEqual([]);
    expect(statSync(outside).mode & 0o777).toBe(0o644);
    expect(out).toContain("symlink");
  });

  // The check above is stale by the time chown and chmod run: uid 999 owns the
  // directory and can swap the file for a symlink in between. The stub chown
  // does exactly that, mid-call.
  it("does not touch a symlink's target when the file is swapped after the check", () => {
    const outside = join(root, "outside-target");
    writeFileSync(outside, "x\n");
    chmodSync(outside, 0o644);
    writeFileSync(secretsFile, "{}\n");
    chmodSync(secretsFile, 0o644);
    writeFileSync(
      join(binDir, "chown"),
      `#!/bin/bash\nrm -f '${secretsFile}'\nln -s '${outside}' '${secretsFile}'\n`
    );
    chmodSync(join(binDir, "chown"), 0o755);

    runEnsure();

    expect(statSync(outside).mode & 0o777).toBe(0o644);
  });

  // The helper is perl, and every call is `2>/dev/null || true`: without perl
  // the secrets file would keep whatever mode it has, silently.
  it("start-openclaw.sh stops at boot when perl is missing", () => {
    const emptyBin = join(root, "empty-bin");
    mkdirSync(emptyBin);

    let stderr = "";
    try {
      execFileSync("/bin/bash", [START_SCRIPT], {
        env: { PATH: emptyBin, NODE_ENV: "test" },
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      });
    } catch (err) {
      stderr = String((err as { stderr?: string }).stderr);
      expect((err as { status?: number }).status).toBe(1);
    }

    expect(stderr).toContain("perl missing");
  });

  it("chowns without following a symlink", () => {
    writeFileSync(secretsFile, "{}\n");

    runEnsure();

    expect(readFileSync(chownLog, "utf8")).toContain("-h root:root");
  });
});

describe("fix_config_permissions — wiring", () => {
  // An extracted script that never reaches the container repairs nothing, and
  // the tests above would stay green the whole time.
  it("is sourced by start-openclaw.sh", () => {
    const startScript = readFileSync(resolve(REPO_ROOT, "config/start-openclaw.sh"), "utf8");
    expect(startScript).toContain("source /fix-config-permissions.sh");
    expect(startScript).toContain("fix_config_permissions");
  });

  it("removes the retired auth-profiles.json before every gateway start", () => {
    // Before the start, not on every pass: OpenClaw reads the file when the
    // gateway boots, and Pinchy no longer writes one, so once per start covers
    // the upgraded install.
    const startScript = readFileSync(resolve(REPO_ROOT, "config/start-openclaw.sh"), "utf8");
    const lines = startScript.split("\n");
    const starts = lines.flatMap((line, i) => (/^\s*openclaw gateway\b/.test(line) ? [i] : []));
    expect(starts.length).toBeGreaterThan(0);
    for (const start of starts) {
      const before = lines.slice(Math.max(0, start - 15), start).join("\n");
      expect(before).toContain("remove_retired_auth_profiles");
    }
  });

  it("restores the gateway lock directory's ownership before every gateway start", () => {
    // The gateway checks the directory at startup, and the restart branch of
    // the watchdog loop starts a gateway too.
    const startScript = readFileSync(resolve(REPO_ROOT, "config/start-openclaw.sh"), "utf8");
    const lines = startScript.split("\n");
    const starts = lines.flatMap((line, i) => (/^\s*openclaw gateway\b/.test(line) ? [i] : []));
    expect(starts.length).toBeGreaterThan(0);
    for (const start of starts) {
      const before = lines.slice(Math.max(0, start - 15), start).join("\n");
      expect(before).toContain("restore_gateway_lock_ownership");
    }
  });

  it("clears an unverifiable gateway lock before every gateway start and every migration", () => {
    // The state migration's doctor run checks the same lock as the gateway, so
    // the lock has to go before either of them.
    const startScript = readFileSync(resolve(REPO_ROOT, "config/start-openclaw.sh"), "utf8");
    const lines = startScript.split("\n");
    const starts = lines.flatMap((line, i) => (/^\s*openclaw gateway\b/.test(line) ? [i] : []));
    expect(starts.length).toBeGreaterThan(0);
    for (const start of starts) {
      const before = lines.slice(Math.max(0, start - 15), start);
      const clear = before.findIndex((l) => l.trim() === "clear_unverifiable_gateway_lock");
      const migrate = before.findIndex((l) => l.trim() === "migrate_legacy_openclaw_state");
      expect(clear).toBeGreaterThanOrEqual(0);
      expect(migrate).toBeGreaterThan(clear);
    }
  });

  it("restores credentials/ privacy before every gateway start", () => {
    // OpenClaw's browser relay reads its secret when the gateway starts the
    // relay, and the restart branch of the watchdog loop starts a gateway too.
    const startScript = readFileSync(resolve(REPO_ROOT, "config/start-openclaw.sh"), "utf8");
    const lines = startScript.split("\n");
    const starts = lines.flatMap((line, i) => (/^\s*openclaw gateway\b/.test(line) ? [i] : []));
    expect(starts.length).toBeGreaterThan(0);
    for (const start of starts) {
      const before = lines.slice(Math.max(0, start - 15), start).join("\n");
      expect(before).toContain("restore_credentials_privacy");
    }
  });

  it("hands OpenClaw's state back before every gateway start", () => {
    const startScript = readFileSync(resolve(REPO_ROOT, "config/start-openclaw.sh"), "utf8");
    const lines = startScript.split("\n");
    const starts = lines.flatMap((line, i) => (/^\s*openclaw gateway\b/.test(line) ? [i] : []));
    expect(starts.length).toBeGreaterThan(0);
    for (const start of starts) {
      const before = lines.slice(Math.max(0, start - 15), start).join("\n");
      expect(before).toContain("restore_openclaw_ownership");
    }
  });

  it("is copied into the OpenClaw image", () => {
    const dockerfile = readFileSync(resolve(REPO_ROOT, "Dockerfile.openclaw"), "utf8");
    expect(dockerfile).toContain(
      "COPY config/fix-config-permissions.sh /fix-config-permissions.sh"
    );
  });
});
