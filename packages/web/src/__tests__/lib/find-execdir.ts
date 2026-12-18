import { spawnSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// The shell scripts under config/ run in node:24-slim, whose find is GNU find.
// There `-execdir cmd {}` runs cmd inside the directory holding the entry and
// passes `./name`. macOS ships BSD find, which does not do that for a starting
// point: it runs cmd in the caller's directory with the bare name, so a chown
// of `agents/` would name a path that does not exist. A test that drives these
// scripts on a developer's Mac therefore puts a `find` on PATH that turns
// `-execdir` into `-exec`: the same entries are chowned, with absolute paths.
//
// What that cannot show is the `-execdir` form itself, so the assertions about
// it are gated on GNU_FIND and run wherever the image's find does (CI, Linux).

const probe = spawnSync("find", ["--version"], { encoding: "utf8" });
export const GNU_FIND = probe.status === 0 && /GNU findutils/.test(probe.stdout);

export function installFindShim(binDir: string): void {
  if (GNU_FIND) return;
  const realFind = spawnSync("bash", ["-c", "command -v find"], { encoding: "utf8" }).stdout.trim();
  const shim = join(binDir, "find");
  writeFileSync(
    shim,
    `#!/bin/bash
args=()
for a in "$@"; do
  [ "$a" = "-execdir" ] && a="-exec"
  args+=("$a")
done
exec '${realFind}' "\${args[@]}"
`
  );
  chmodSync(shim, 0o755);
}
