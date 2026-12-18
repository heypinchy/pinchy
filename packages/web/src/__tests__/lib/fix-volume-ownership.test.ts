import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  existsSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  chmodSync,
  statSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, delimiter } from "node:path";
import { GNU_FIND, installFindShim } from "./find-execdir";

// config/fix-volume-ownership.sh is the pinchy-container entrypoint's ownership
// repair for the shared `openclaw-config` volume, extracted into its own script
// (same pattern as config/sync-plugins.sh) so the one path it must NOT repair is
// unit-testable.
//
// THE INVARIANT THIS FILE EXISTS FOR (#1196):
//
//   /openclaw-config/npm must stay ROOT-owned, even though the rest of the
//   volume is handed to uid 999.
//
// That directory is OpenClaw's plugin store — it holds the bundled llama.cpp
// embedding provider — and OpenClaw's loader refuses a candidate whose files are
// not root-owned ("blocked plugin candidate: suspicious ownership … uid=999,
// expected uid=0 or root"). The entrypoint used to run a blanket
// `chown -R pinchy:pinchy /openclaw-config`, which swept npm/ up with everything
// else, so on production the provider sat blocked and every memory_search
// answered "Unknown memory embedding provider: local."
//
// The OpenClaw-side repair (config/stage-llama-cpp-provider.sh) runs at OpenClaw
// CONTAINER boot, and docker-compose.yml has `openclaw: depends_on: pinchy:
// service_healthy` — so a pinchy-only restart (an OOM under `mem_limit: 1g`, a
// redeploy, `restart: unless-stopped` after a crash) would re-break the tree
// with nothing left to repair it until the openclaw container itself restarts.
// Not chowning it in the first place is the durable half of the fix.
//
// `chown` is stubbed on PATH: a non-root test process cannot chown to uid 999,
// and the syscall itself is the kernel's business. Everything else runs for
// real — the real script, real `find` traversal, real prune, real gate, real
// chmod — so the assertions below are about what the script actually decides to
// do, not about a re-implementation of it.

const REPO_ROOT = resolve(__dirname, "../../../../..");
const SCRIPT = resolve(REPO_ROOT, "config/fix-volume-ownership.sh");
const ENTRYPOINT = readFileSync(resolve(REPO_ROOT, "entrypoint.sh"), "utf8");
// Comments stripped before the negative assertion below. entrypoint.sh QUOTES
// the removed command in the prose that explains why it is gone, and a text
// search that reads its own explanation as the thing it forbids reports on the
// presence of a string rather than on what the script does (same trap the
// image-copy guard hit in 1b5361f2b).
const ENTRYPOINT_CODE = ENTRYPOINT.split("\n")
  .filter((line) => !line.trimStart().startsWith("#"))
  .join("\n");

// A uid the temp fixtures are guaranteed NOT to be owned by, so the "skip what
// is already correct" gate doesn't swallow the assertions.
const FOREIGN_UID = "4242";

let root: string;
let configDir: string;
let binDir: string;
let chownLog: string;

function stubChown(): void {
  // Two logs: `chown.log` with the name `find -execdir` passes (`./name` on GNU
  // find, `name` on BSD) expanded
  // against the directory chown ran in, and `chown.log.raw` with the call as
  // made, preceded by that directory and a tab.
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

function chownedPaths(): string {
  if (!existsSync(chownLog)) return "";
  return readFileSync(chownLog, "utf8");
}

function run(pinchyUid: string = FOREIGN_UID): string {
  return execFileSync("sh", [SCRIPT], {
    env: {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
      OPENCLAW_CONFIG_DIR: configDir,
      PINCHY_UID: pinchyUid,
      PINCHY_GID: pinchyUid,
    },
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });
}

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "pinchy-fix-volume-ownership-"));
  configDir = join(root, "openclaw-config");
  binDir = join(root, "bin");
  chownLog = join(root, "chown.log");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(configDir, "agents", "a1", "agent"), { recursive: true });
  mkdirSync(join(configDir, "npm", "projects", "openclaw-llama-cpp-provider-abc123"), {
    recursive: true,
  });
  writeFileSync(join(configDir, "openclaw.json"), "{}\n");
  writeFileSync(
    join(configDir, "npm", "projects", "openclaw-llama-cpp-provider-abc123", "package.json"),
    "{}\n"
  );
  stubChown();
  installFindShim(binDir);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("fix-volume-ownership.sh", () => {
  it("hands the config volume to the pinchy uid", () => {
    run();

    const chowned = chownedPaths();
    expect(chowned).toContain(join(configDir, "openclaw.json"));
    expect(chowned).toContain(join(configDir, "agents", "a1", "agent"));
    expect(chowned).toContain(`${FOREIGN_UID}:${FOREIGN_UID}`);
  });

  // The whole reason this script exists. OpenClaw blocks a plugin candidate it
  // does not see as root-owned, and npm/ is where the bundled embedding provider
  // lives — so handing it to uid 999 with the rest of the volume is what took
  // memory_search down on production (#1196).
  it("never chowns OpenClaw's plugin store", () => {
    run();

    expect(chownedPaths()).not.toContain(join(configDir, "npm"));
  });

  // OpenClaw 2026.9 keeps its gateway lock directory in the state dir
  // (`tmp/openclaw-<uid>`, mode 0700) and refuses to start when that directory
  // is not owned by its own uid: "device identity coordinator directory belongs
  // to another user". Handing it to uid 999 with the rest of the volume took the
  // gateway down on every restart after the first boot. Pinchy never reads or
  // writes anything under tmp/.
  it("never chowns OpenClaw's gateway lock directory", () => {
    const lockDir = join(configDir, "tmp", "openclaw-0");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, "device-identity.0123abcd.lock.sqlite"), "");

    run();

    expect(chownedPaths()).not.toContain(join(configDir, "tmp"));
  });

  // credentials/ is OpenClaw's: since 2026.9 Pinchy reads nothing there (pairing
  // and allow lists moved into OpenClaw's state database), and OpenClaw's
  // browser relay ignores its secret there unless the file belongs to its own
  // uid. Handing the tree to uid 999 would cost a relay pairing on every pinchy
  // restart.
  it("never chowns OpenClaw's credentials directory", () => {
    mkdirSync(join(configDir, "credentials"), { recursive: true });
    writeFileSync(join(configDir, "credentials", "browser-extension-relay.secret"), "secret\n");

    run();

    expect(chownedPaths()).not.toContain(join(configDir, "credentials"));
  });

  // OpenClaw 2026.12 keeps its client credential store in client/ and refuses to
  // use it unless the directory belongs to its own uid and is private: "Client
  // credential directory is unsafe." That failed the state migration, and with
  // it the gateway, on the first restart after the store was created.
  it("never chowns OpenClaw's client credential store", () => {
    mkdirSync(join(configDir, "client"), { recursive: true });
    writeFileSync(join(configDir, "client", "credentials.sqlite"), "");

    run();

    expect(chownedPaths()).not.toContain(join(configDir, "client"));
  });

  // Listing what to leave alone lost every time OpenClaw added a private
  // directory (npm, tmp, credentials, then 2026.12's client store and runtime
  // pin store, each refusing a foreign owner and failing the gateway start). So
  // the script names what Pinchy needs and leaves everything else to OpenClaw.
  it("leaves every directory Pinchy does not use to OpenClaw, including new ones", () => {
    const theirs = ["state", "client", "identity", "a-directory-openclaw-adds-next"];
    for (const name of theirs) {
      mkdirSync(join(configDir, name), { recursive: true });
      writeFileSync(join(configDir, name, "file"), "");
    }
    writeFileSync(join(configDir, "config-journal-fingerprint.key"), "");

    run();

    for (const name of theirs) expect(chownedPaths()).not.toContain(join(configDir, name));
    expect(chownedPaths()).not.toContain("config-journal-fingerprint.key");
  });

  it("hands over the files Pinchy writes beside openclaw.json", () => {
    const own = ["openclaw.json.bak", "pinchy-last-good-bound.json", ".secret-ref-migrated-v1"];
    for (const name of own) writeFileSync(join(configDir, name), "");

    run();

    for (const name of own) expect(chownedPaths()).toContain(join(configDir, name));
    // The volume root too: Pinchy writes openclaw.json atomically into it.
    expect(chownedPaths().split(/\s+/)).toContain(configDir);
  });

  // The prune must not swallow the traversal: everything BESIDE npm/ still has
  // to be repaired, or the entrypoint stops doing the job it was written for.
  it("prunes only OpenClaw's own directories, not their siblings", () => {
    mkdirSync(join(configDir, "workspaces", "a1"), { recursive: true });
    writeFileSync(join(configDir, "workspaces", "a1", "AGENTS.md"), "# a1\n");

    run();

    expect(chownedPaths()).toContain(join(configDir, "workspaces", "a1", "AGENTS.md"));
  });

  // `! -uid` gate: this volume carries agents/<id>/sessions and workspaces with
  // unbounded file counts, and chown rewrites ctime — which OpenClaw's
  // session-takeover detector reads as external modification. Same reasoning as
  // config/fix-config-permissions.sh, which gates every one of its chowns.
  it("leaves an already-correct tree alone", () => {
    const ownUid = String(process.getuid?.() ?? 0);

    run(ownUid);

    expect(chownedPaths()).toBe("");
  });

  // Before 0.12, openclaw.json was world-writable and OpenClaw's backups beside
  // it (`.bak*`, `.last-good`, `.clobbered.*`) and a `.tmp` a crash left behind
  // kept the mode they were created with. Each holds the gateway token.
  it("closes openclaw.json and its siblings to other users", () => {
    const files = [
      "openclaw.json",
      "openclaw.json.bak",
      "openclaw.json.bak.1",
      "openclaw.json.last-good",
      "openclaw.json.clobbered.1700000000",
      "openclaw.json.tmp",
    ];
    for (const name of files) {
      writeFileSync(join(configDir, name), "{}\n");
      chmodSync(join(configDir, name), 0o666);
    }

    run();

    for (const name of files) {
      expect({ name, mode: statSync(join(configDir, name)).mode & 0o777 }).toEqual({
        name,
        mode: 0o600,
      });
    }
  });

  it("leaves the mode of files outside openclaw.json* alone", () => {
    writeFileSync(join(configDir, "pinchy-last-good-bound.json"), "{}\n");
    chmodSync(join(configDir, "pinchy-last-good-bound.json"), 0o644);

    run();

    expect(statSync(join(configDir, "pinchy-last-good-bound.json")).mode & 0o777).toBe(0o644);
  });

  // The volume is writable by root in the OpenClaw container, so a symlink in
  // it is attacker-chosen. chown follows a symlink to its target, which here is
  // a path in the PINCHY container (e.g. /entrypoint.sh): root would hand it to
  // uid 999, and 999 could then rewrite what root runs on the next start.
  it("never chowns through a symlink planted in the volume", () => {
    const outside = join(root, "outside-target");
    writeFileSync(outside, "x\n");
    const links = [
      join(configDir, "openclaw.json.bak"),
      join(configDir, "pinchy-link"),
      join(configDir, "agents", "a1", "planted"),
    ];
    mkdirSync(join(configDir, "workspaces", "a1"), { recursive: true });
    links.push(join(configDir, "workspaces", "a1", "x"));
    for (const l of links) symlinkSync(outside, l);

    run();

    const chowned = chownedPaths();
    for (const l of links) expect(chowned).not.toContain(l);
    expect(chowned).not.toContain(outside);
    // Real entries are still handed over.
    expect(chowned).toContain(join(configDir, "openclaw.json"));
  });

  // `find ! -type l` only checks; chown acts afterwards and re-resolves its
  // argument. This volume is writable by uid 0 in the OpenClaw container, which
  // can retrigger this pass at will, so a name that was a real file when find
  // looked can be a symlink by the time chown runs — or a parent directory can.
  // `-h` makes chown act on the link itself; `-execdir` runs it from inside the
  // directory on a bare name, so there is no parent path left to swap.
  it.skipIf(!GNU_FIND)(
    "chowns with -h, from inside the containing directory, on a bare name",
    () => {
      mkdirSync(join(configDir, "workspaces", "a1"), { recursive: true });
      writeFileSync(join(configDir, "workspaces", "a1", "AGENTS.md"), "# a1\n");

      run();

      const calls = readFileSync(`${chownLog}.raw`, "utf8").split("\n").filter(Boolean);
      expect(calls.length).toBeGreaterThan(0);
      for (const call of calls) {
        const [, argLine] = call.split("\t");
        const args = argLine.split(" ");
        expect(args[0], call).toBe("-h");
        for (const path of args.slice(2)) expect(path, call).toMatch(/^(\.\/)?[^/]+$/);
      }
      // And that is not an accident of one directory: a file two levels down is
      // chowned from the directory it lives in.
      const agentDir = join(configDir, "workspaces", "a1");
      expect(calls.some((call) => call.startsWith(`${agentDir}\t`))).toBe(true);
    }
  );

  // The Dockerfile's `mkdir -p` creates /openclaw-config as root:0755, but the
  // directory mode is not always 0755 in fresh CI volumes and uid 999 has to be
  // able to stat and enter it.
  it("makes the volume root itself traversable", () => {
    chmodSync(configDir, 0o700);

    run();

    expect(statSync(configDir).mode & 0o777).toBe(0o755);
  });
});

// chmod has no no-follow form, and find's `-type f` is stale by the time chmod
// runs: root in the OpenClaw container can swap the name for a symlink in
// between. The mode repair opens with O_NOFOLLOW and fchmods the descriptor
// (perl, which node:24-slim has), so it is never the chmod on PATH.
describe("fix-volume-ownership.sh mode repair", () => {
  it("closes openclaw.json without calling the chmod on PATH", () => {
    const realChmod = execFileSync("bash", ["-c", "command -v chmod"], {
      encoding: "utf8",
    }).trim();
    const chmodLog = join(root, "chmod.log");
    writeFileSync(
      join(binDir, "chmod"),
      `#!/bin/bash\necho "$@" >> '${chmodLog}'\nexec '${realChmod}' "$@"\n`
    );
    chmodSync(join(binDir, "chmod"), 0o755);
    for (const name of ["openclaw.json", "openclaw.json.bak"]) {
      writeFileSync(join(configDir, name), "{}\n");
      chmodSync(join(configDir, name), 0o666);
    }

    run();

    expect(statSync(join(configDir, "openclaw.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(configDir, "openclaw.json.bak")).mode & 0o777).toBe(0o600);
    // Only the volume root's `chmod 0755` is the PATH chmod's business.
    const calls = existsSync(chmodLog) ? readFileSync(chmodLog, "utf8") : "";
    expect(calls).not.toContain("openclaw.json");
  });

  // `chmod go-rwx` cleared the group and other bits and kept the owner's.
  it.each([
    ["755", "700"],
    ["644", "600"],
  ])("takes a %s openclaw.json* to %s, keeping the owner's bits", (before, after) => {
    const file = join(configDir, "openclaw.json.bak");
    writeFileSync(file, "{}\n");
    chmodSync(file, parseInt(before, 8));

    run();

    expect(statSync(file).mode & 0o777).toBe(parseInt(after, 8));
  });

  // find's `-type f` is stale by the time perl opens the name: swapped for a FIFO,
  // an O_RDONLY open would block until a writer shows up and hang the entrypoint
  // (and the 50 ms watcher on the other side, which runs the same line).
  it.each(["config/fix-volume-ownership.sh", "config/fix-config-permissions.sh"])(
    "%s: the no-follow chmod does not hang on, or change, a FIFO",
    (file) => {
      const pl = readFileSync(resolve(REPO_ROOT, file), "utf8").match(
        /^CHMOD_NOFOLLOW_PL='(.*)'$/m
      )?.[1] as string;
      const fifo = join(root, "swapped-in");
      execFileSync("mkfifo", [fifo]);
      chmodSync(fifo, 0o644);

      execFileSync("perl", ["-e", pl, "0600", fifo], { timeout: 5000 });
      execFileSync("perl", ["-e", pl, "go-rwx", fifo], { timeout: 5000 });

      expect(statSync(fifo).mode & 0o777).toBe(0o644);
    }
  );

  it("refuses to run without perl rather than leave the modes open", () => {
    expect(() =>
      execFileSync("/bin/sh", [SCRIPT], {
        env: { PATH: binDir, OPENCLAW_CONFIG_DIR: configDir, NODE_ENV: "test" },
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf8",
      })
    ).toThrow(/perl missing/);
  });

  // config/fix-config-permissions.sh is copied into the OpenClaw image and this
  // script into the Pinchy image, so they cannot share a file without a new COPY
  // in each Dockerfile; the one line is kept in step instead.
  it("uses the same no-follow perl as fix-config-permissions.sh", () => {
    const pl = (file: string) =>
      readFileSync(resolve(REPO_ROOT, file), "utf8").match(/^CHMOD_NOFOLLOW_PL='(.*)'$/m)?.[1];
    expect(pl("config/fix-volume-ownership.sh")).toContain("O_NOFOLLOW");
    expect(pl("config/fix-volume-ownership.sh")).toBe(pl("config/fix-config-permissions.sh"));
  });
});

describe("entrypoint.sh volume-ownership wiring", () => {
  it("delegates the ownership repair to fix-volume-ownership.sh", () => {
    expect(ENTRYPOINT).toContain("/fix-volume-ownership.sh");
  });

  // The blanket form is the bug: it sweeps OpenClaw's plugin store up with the
  // rest of the volume on every pinchy boot (#1196).
  it("no longer chowns the whole volume unconditionally", () => {
    expect(ENTRYPOINT_CODE).not.toMatch(/chown\s+-R\s+pinchy:pinchy\s+\/openclaw-config\b/);
    // …and the guard must still see the command when it IS there, or it is
    // asserting nothing: the prose above the call quotes it verbatim.
    expect(ENTRYPOINT).toMatch(/chown\s+-R\s+pinchy:pinchy\s+\/openclaw-config\b/);
  });
});
