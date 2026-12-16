import {
  writeFileSync,
  readFileSync,
  existsSync,
  mkdirSync,
  rmSync,
  renameSync,
  readdirSync,
} from "fs";
import { rm } from "fs/promises";
import { join, dirname, basename } from "path";

// =============================================================================
// Agent on-disk layout — READ THIS before touching any code that resolves an
// agent's filesystem path (watchers, plugins, backup tooling, memory code).
// =============================================================================
//
// A Pinchy agent's files live under `workspaces/<agentId>/`, NOT under the
// OpenClaw-native `agents/<name>/` tree. This is deliberate and has bitten us
// before (see issue #345: the memory-audit watcher hardcoded `agents/<id>/`
// and silently watched the wrong subtree, so it never fired for real agents).
//
// Why `workspaces/<agentId>/`:
//
//   1. Separate Docker volume, separate lifecycle. The `pinchy-workspaces`
//      volume is mounted INTO the OpenClaw config tree at the `workspaces/`
//      subpath. Agent-owned content (SOUL.md, AGENTS.md, uploads/, workbench/,
//      MEMORY.md, memory/) can be backed up, migrated, or sized independently
//      of OpenClaw's core config (openclaw.json, secrets.json, sessions/, the
//      memory SQLite index). You can reset workspaces without touching the
//      OpenClaw trust root.
//
//   2. The SAME volume has two mount points, so paths differ per container:
//        - Pinchy container:   /openclaw-config/workspaces/<agentId>   (WORKSPACE_BASE_PATH)
//        - OpenClaw container:  /root/.openclaw/workspaces/<agentId>   (OPENCLAW_WORKSPACE_PREFIX)
//      `getWorkspacePath()` returns the Pinchy-side path (for code that reads/
//      writes files directly). `getOpenClawWorkspacePath()` returns the path we
//      write into openclaw.json's `agents[].workspace` field (what OpenClaw
//      itself sees). They point at the same bytes via the shared volume.
//
//   3. Namespacing away from OpenClaw-native agents. OpenClaw's own CLI
//      onboarding creates agents under `agents/<name>/`. Pinchy agents are
//      UUID-keyed and live under `workspaces/<uuid>/` so they never collide
//      with or get confused for OpenClaw-native agents.
//
// OpenClaw resolves an agent's MEMORY.md and memory/ files RELATIVE TO the
// `workspace` field — i.e. `workspaces/<agentId>/MEMORY.md`, NOT
// `agents/<agentId>/MEMORY.md`. Any code that needs an agent's on-disk
// location MUST derive it from `getWorkspacePath()` / `getOpenClawWorkspacePath()`.
// Never hardcode `agents/` or `workspaces/` elsewhere — that is exactly the
// drift that produced the dead-code watcher in #345.
// =============================================================================

export const ALLOWED_FILES = ["SOUL.md", "AGENTS.md"] as const;
export type WorkspaceFile = (typeof ALLOWED_FILES)[number];

const DEFAULT_WORKSPACE_BASE_PATH = "/openclaw-config/workspaces";
const DEFAULT_OPENCLAW_WORKSPACE_PREFIX = "/root/.openclaw/workspaces";

// Exported so the memory-audit watcher derives its watch root from the SAME
// source build.ts / ensureWorkspace use for agent file paths — see the layout
// note above and the #345 drift guard in
// __tests__/lib/memory-audit-watcher/watcher-path-drift.test.ts.
export function getWorkspaceBasePath(): string {
  return process.env.WORKSPACE_BASE_PATH || DEFAULT_WORKSPACE_BASE_PATH;
}

function assertAllowedFile(filename: string): asserts filename is WorkspaceFile {
  if (!(ALLOWED_FILES as readonly string[]).includes(filename)) {
    throw new Error(`File not allowed: ${filename}`);
  }
}

function assertValidAgentId(agentId: string): void {
  if (!agentId || agentId.includes("/") || agentId.includes("\\") || agentId.includes("..")) {
    throw new Error(`Invalid agentId: ${agentId}`);
  }
}

// Skills live under <workspace>/skills/<skillId>/SKILL.md. OpenClaw 2026.6.x
// auto-discovers them with workspace-precedence highest in the six-tier
// loading order. Validated in the smoke-test against OC 2026.6.5 — see
// master issue #543 for the full architecture rationale.
function assertValidSkillId(skillId: string): void {
  // Path-safety (no slashes, dots, traversal sequences) AND the
  // AgentSkills.io convention (lowercase kebab-case starting with a letter).
  // Starting-with-digit ids ("99-bottles") match the regex but break the
  // convention and create unfriendly directory names — reject them.
  if (!skillId || !/^[a-z][a-z0-9-]*$/.test(skillId)) {
    throw new Error(`Invalid skillId: ${skillId}`);
  }
}

export function getWorkspacePath(agentId: string): string {
  assertValidAgentId(agentId);
  return join(getWorkspaceBasePath(), agentId);
}

/**
 * Writes a workspace file, reclaiming it when Pinchy no longer owns it.
 *
 * The workspace volume is shared with the OpenClaw container, which runs as
 * root and creates any missing bootstrap file from its own template. Pinchy
 * runs as uid 999, so a file OpenClaw created is 0644 root-owned: readable,
 * and permanently un-overwritable. That is #1095 — it denied every agent save
 * on production for two days, because the EACCES aborts
 * regenerateOpenClawConfig() before it pushes openclaw.json.
 *
 * Replacing the DIRECTORY ENTRY, though, is authorized by write permission on
 * the DIRECTORY rather than on the file — and the workspace directory is
 * Pinchy's. Measured in the production container, and locally against the
 * mode-based equivalent:
 *
 *   file owner: 0, dir owner: 999
 *     overwrite: DENIED (EACCES)   unlink: OK   rename over it: OK (owner 999)
 *
 * So Pinchy repairs this itself, at the moment of the write — no root, and no
 * dependency on the OpenClaw-side permission repair, which only reaches an instance
 * when its OpenClaw image is upgraded. The replacement is created by Pinchy, so
 * the reclaim happens once rather than on every save.
 *
 * It goes through a temp file and `rename(2)` rather than unlink-then-write,
 * and that choice is load-bearing rather than stylistic. AGENTS.md and SOUL.md
 * have NO copy in the database — `GET /api/agents/:id/files/:filename` serves
 * the file itself, so the file is the user's instructions. Unlinking first
 * means that between the two calls the only copy does not exist, and a failed
 * second write (a full disk; the OpenClaw container recreating the bootstrap
 * file root-owned in exactly that gap) destroys it. `rename` is atomic: the
 * target is never absent, and when it cannot proceed the original is untouched.
 *
 * The temp file is a sibling, because rename cannot cross filesystems.
 *
 * When the DIRECTORY is what Pinchy cannot write, the temp write is denied too
 * and the error propagates — nothing here may turn a failed write into a silent
 * no-op. That case needs root, and belongs to config/fix-config-permissions.sh.
 */
let reclaimCounter = 0;

function writeFileReclaiming(filePath: string, content: string): void {
  try {
    writeFileSync(filePath, content, "utf-8");
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EACCES") throw err;
  }

  const tmpPath = join(
    dirname(filePath),
    `.${basename(filePath)}.${process.pid}.${++reclaimCounter}.tmp`
  );
  try {
    writeFileSync(tmpPath, content, "utf-8");
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort: the write's own error is the one worth reporting, and a
      // cleanup failure masking it would be #1095's core problem again.
    }
    throw err;
  }
}

// Canonical OpenClaw-side path resolver — the path OpenClaw itself sees and
// the value written into openclaw.json's `agents[].workspace`. OpenClaw
// resolves MEMORY.md / memory/ relative to this. See the top-of-file layout
// note: anything that watches or derives agent memory paths MUST use this,
// never a hardcoded `agents/` prefix.
export function getOpenClawWorkspacePath(agentId: string): string {
  assertValidAgentId(agentId);
  const prefix = process.env.OPENCLAW_WORKSPACE_PREFIX || DEFAULT_OPENCLAW_WORKSPACE_PREFIX;
  return `${prefix}/${agentId}`;
}

export function ensureWorkspace(agentId: string): void {
  assertValidAgentId(agentId);
  const workspacePath = getWorkspacePath(agentId);

  mkdirSync(workspacePath, { recursive: true });
  // uploads/ is the user's zone (chat attachments); workbench/ is the
  // agent's writable zone (pinchy_write target). Both must exist on
  // workspace spawn — see #418: lazy creation by the upload endpoint
  // left pinchy_write ENOENT'ing on fresh workspaces.
  mkdirSync(join(workspacePath, "uploads"), { recursive: true });
  mkdirSync(join(workspacePath, "workbench"), { recursive: true });
  // memory/ holds OpenClaw's daily memory logs. build.ts grants it to every
  // write-capable agent and pinchy-files/memory-prompt.ts promises it by name, so it exists
  // on spawn for the same reason workbench/ does (#418), and so the
  // memory-audit watcher has it in its tree from the start rather than having
  // to discover it later.
  //
  // MEMORY.md is deliberately NOT created here. It is the agent's own file, and
  // an empty one we create still trips the watcher into an `agent.memory_changed`
  // audit entry attributed to the agent — a claim that it changed its memory,
  // for a file Pinchy wrote and with a zero-line diff. The agent creates it on
  // first write instead; pinchy-files allows that even though the file does not
  // exist yet, because a missing write root resolves rather than reading as a
  // sandbox escape (#761).
  mkdirSync(join(workspacePath, "memory"), { recursive: true });

  for (const file of ALLOWED_FILES) {
    // Empty on purpose: anything written here is part of the agent's prompt.
    // The example lives in the editor (workspace-file-guidance.ts).
    // "wx" creates only if missing, in one step: no check-then-write race.
    try {
      writeFileSync(join(workspacePath, file), "", { encoding: "utf-8", flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
}

/**
 * Recursively removes an agent's workspace. Uses `fs.promises.rm` rather than
 * `rmSync` — a knowledge-base agent's workspace can be GB-sized, and the sync
 * form blocks the whole Node event loop (every other request, every WS
 * heartbeat) for as long as the recursive delete takes. The promise form
 * still runs the actual directory walk off the JS thread via libuv's thread
 * pool, but callers that need the response to go out before cleanup finishes
 * should schedule this rather than await it (see the `after()` use in
 * DELETE /api/users/[userId]).
 */
export async function deleteWorkspace(agentId: string): Promise<void> {
  assertValidAgentId(agentId);
  const workspacePath = getWorkspacePath(agentId);
  try {
    await rm(workspacePath, { recursive: true, force: true });
  } catch (err) {
    // `force: true` already no-ops a missing workspace, so reaching this
    // catch means something else went wrong (permissions, disk error) —
    // worth a structured log rather than a silent swallow.
    console.error(
      JSON.stringify({
        level: "error",
        event: "workspace_delete_failed",
        agentId,
        error: { message: err instanceof Error ? err.message : String(err) },
      })
    );
  }
}

export function readWorkspaceFile(agentId: string, filename: string): string {
  assertValidAgentId(agentId);
  assertAllowedFile(filename);

  const filePath = join(getWorkspacePath(agentId), filename);

  try {
    return readFileSync(filePath, "utf-8");
  } catch {
    return "";
  }
}

export function writeWorkspaceFile(agentId: string, filename: string, content: string): void {
  assertValidAgentId(agentId);
  assertAllowedFile(filename);

  const workspacePath = getWorkspacePath(agentId);

  if (!existsSync(workspacePath)) {
    mkdirSync(workspacePath, { recursive: true });
  }

  writeFileReclaiming(join(workspacePath, filename), content);
}

export function writeWorkspaceFileInternal(
  agentId: string,
  filename: string,
  content: string
): void {
  assertValidAgentId(agentId);

  const workspacePath = getWorkspacePath(agentId);

  if (!existsSync(workspacePath)) {
    mkdirSync(workspacePath, { recursive: true });
  }

  writeFileReclaiming(join(workspacePath, filename), content);
}

// =============================================================================
// Skills — see master issue #543 (Pinchy Skill Layer).
//
// OpenClaw 2026.6.x loads `<workspace>/skills/<id>/SKILL.md` automatically
// (workspace tier is highest in OC's six-tier precedence). Pinchy writes
// the SKILL.md files at config-regenerate time alongside the AGENTS.md /
// SOUL.md bootstrap files, and emits `agents.list[].skills: [...]` in
// openclaw.json to allowlist exactly the Pinchy-authored skills — never
// the 58 bundled OC desktop skills (1password, apple-notes, ...) that are
// irrelevant for enterprise agents.
// =============================================================================

export function getWorkspaceSkillPath(agentId: string, skillId: string): string {
  assertValidAgentId(agentId);
  assertValidSkillId(skillId);
  return join(getWorkspacePath(agentId), "skills", skillId, "SKILL.md");
}

export function writeWorkspaceSkill(agentId: string, skillId: string, content: string): void {
  assertValidAgentId(agentId);
  assertValidSkillId(skillId);

  const dir = join(getWorkspacePath(agentId), "skills", skillId);
  mkdirSync(dir, { recursive: true });
  writeFileReclaiming(join(dir, "SKILL.md"), content);
}

export function removeWorkspaceSkill(agentId: string, skillId: string): void {
  assertValidAgentId(agentId);
  assertValidSkillId(skillId);

  const dir = join(getWorkspacePath(agentId), "skills", skillId);
  rmSync(dir, { recursive: true, force: true });
}

// Lists the skill ids currently materialized on disk for an agent — the
// directory names under <workspace>/skills/, NOT the config-side allowlist.
// build.ts's skill cleanup uses this to find directories the agent no longer
// holds — a dropped static skill, or an `mcp-*` skill (T7, see mcp-skill.ts)
// whose connection or grant is gone — so a regenerate can removeWorkspaceSkill()
// them instead of leaving them readable under the granted skills/ path. No existsSync pre-check (same
// check-then-use race avoidance as getAgentBootstrapSizes above): a missing
// skills/ directory just throws ENOENT, which we catch and treat as "no
// skills materialized yet". Any other error also yields [] so the regenerate
// carries on, but it is logged: the cleanup is skipped then, and a dropped
// skill stays readable.
export function listWorkspaceSkillIds(agentId: string): string[] {
  assertValidAgentId(agentId);
  const skillsDir = join(getWorkspacePath(agentId), "skills");

  try {
    return readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(
        `[workspace] Failed to list skill directories for agent ${agentId}; stale skills were not removed:`,
        err
      );
    }
    return [];
  }
}

// The files OpenClaw loads as prompt-bootstrap context for an agent
// (loadWorkspaceBootstrapFiles). Each is subject to the per-file
// `bootstrapMaxChars` cap and the shared `bootstrapTotalMaxChars` budget.
// Pinchy writes AGENTS.md/SOUL.md/IDENTITY.md/USER.md; BOOTSTRAP.md is
// OpenClaw's first-run file and is measured so the sizing stays correct when
// it is present. OpenClaw 2026.9 dropped TOOLS.md and HEARTBEAT.md from this
// set — which is why the mailbox context moved into IDENTITY.md (see
// writeMailboxContext).
//
// MEMORY.md is here even though the AGENT writes it, not Pinchy — omitting it
// was a real bug. OpenClaw loads it LAST, so it is the first file the total
// budget squeezes out, and it is also the one file that grows on its own after
// the caps were computed. Two silent failures came out of that: a MEMORY.md
// past OpenClaw's 12k per-file default was truncated because nothing here ever
// reported a file that large, and once Pinchy emits a `bootstrapTotalMaxChars`
// of `sum + headroom` there is no room left for it at all. Measuring it is what
// keeps the agent's memory in the session it is supposed to open with.
//
// Kept honest by `__tests__/lib/bootstrap-filenames-drift.test.ts`, which reads
// the pinned OpenClaw bundle instead of a second hand-written copy.
export const BOOTSTRAP_FILENAMES = [
  "AGENTS.md",
  "SOUL.md",
  "IDENTITY.md",
  "USER.md",
  "BOOTSTRAP.md",
  "MEMORY.md",
] as const;

/**
 * Character sizes of the agent's on-disk bootstrap files (Issue #373). Used by
 * build.ts to emit a per-agent `bootstrapMaxChars` large enough that OpenClaw
 * injects the agent's instructions in full instead of truncating them. Sizes are
 * trimmed char lengths to match OpenClaw's own `content.trimEnd().length`
 * measurement. Missing or empty files are skipped.
 */
export function getAgentBootstrapSizes(agentId: string): number[] {
  assertValidAgentId(agentId);
  const workspacePath = getWorkspacePath(agentId);
  const sizes: number[] = [];

  // One read per file, with no existsSync/statSync pre-check, so there is no
  // check-then-use file-system race (CodeQL js/file-system-race): a missing or
  // unreadable bootstrap file simply throws and is skipped. The trimmed char
  // length matches OpenClaw's own `content.trimEnd().length` measurement, which
  // stays accurate for multibyte instructions where a byte size would over-count.
  for (const name of BOOTSTRAP_FILENAMES) {
    let content: string;
    try {
      content = readFileSync(join(workspacePath, name), "utf-8");
    } catch {
      continue;
    }
    const length = content.trimEnd().length;
    if (length > 0) sizes.push(length);
  }

  return sizes;
}

/**
 * A mailbox connected to an agent, rendered into the agent's IDENTITY.md
 * bootstrap file so the agent knows the identity of the account it operates
 * on. `operations` are the granted email operations (subset of
 * read/search/list/draft/send).
 */
export interface MailboxContext {
  address: string;
  /** The connection's name in Pinchy. Defaults to the address on connect. */
  label: string;
  operations: string[];
}

/**
 * Human-readable rendering of the granted email operations. A Map (not a
 * Record indexed with a dynamic key) so an unknown operation can never hit a
 * prototype property — it falls back to the raw operation string instead.
 * "read" includes search (see EMAIL_OPERATIONS in tool-registry.ts); the
 * standalone "search" and "list" labels only render for legacy permission
 * rows (see EMAIL_OPERATION_DISPLAY_ORDER in tool-registry.ts).
 */
const EMAIL_OPERATION_LABELS = new Map<string, string>([
  ["read", "read and search messages"],
  ["search", "search the mailbox"],
  ["list", "list messages"],
  ["draft", "create drafts"],
  ["send", "send email"],
]);

const MAILBOX_SECTION_HEADING = "## Connected Email";

/**
 * Renders the agent's mailbox section from its connected mailboxes. Returns ""
 * for an empty list so writeMailboxContext drops the section instead of
 * leaving stale mailbox context behind. Loops over ALL entries — correct for
 * one and for N mailboxes, no single-entry assumption.
 */
export function generateMailboxContent(mailboxes: MailboxContext[]): string {
  if (mailboxes.length === 0) return "";

  const lines = [
    MAILBOX_SECTION_HEADING,
    "",
    "Each mailbox below is the identity of an email account this agent " +
      "operates on. It is not necessarily the personal address of the user " +
      "you are currently talking to — shared agents serve multiple users.",
  ];

  for (const mailbox of mailboxes) {
    lines.push("", `### ${mailbox.address}`, "");
    // The connection name defaults to the address; only show it when a user
    // renamed the connection, so the block never repeats the address.
    if (mailbox.label && mailbox.label !== mailbox.address) {
      lines.push(`- Pinchy connection label: ${mailbox.label}`);
    }
    const operations = mailbox.operations.map((op) => EMAIL_OPERATION_LABELS.get(op) ?? op);
    lines.push(`- Granted operations: ${operations.length > 0 ? operations.join(", ") : "none"}`);
  }

  return lines.join("\n") + "\n";
}

/**
 * IDENTITY.md has two writers, each owning one half: writeIdentityFile the
 * name/tagline header, writeMailboxContext the mailbox section below it. Each
 * rewrites its own half and carries the other one over, so neither order of
 * writes can lose the other's content. Pinchy owns the whole file — the agent
 * cannot write it (build.ts keeps it out of the agent's paths) — and the
 * header can never contain the section heading on a line of its own (it is
 * `# name` and `> tagline`), so the split is unambiguous.
 */
function splitIdentityFile(content: string): { header: string; mailboxSection: string } {
  const match = new RegExp(`^${MAILBOX_SECTION_HEADING}$`, "m").exec(content);
  if (!match) return { header: content, mailboxSection: "" };
  return {
    header: content.slice(0, match.index).trimEnd(),
    mailboxSection: content.slice(match.index),
  };
}

/**
 * Any read failure counts as "no file", like getAgentBootstrapSizes: a write
 * must still go through on an IDENTITY.md Pinchy can no longer read, because
 * writeFileReclaiming is what repairs it. The half that could not be carried
 * over comes back with the next write of that half — every config
 * regeneration rewrites the mailbox section.
 */
function readIdentityFile(workspacePath: string): string | null {
  try {
    return readFileSync(join(workspacePath, "IDENTITY.md"), "utf-8");
  } catch {
    return null;
  }
}

function joinIdentityFile(header: string, mailboxSection: string): string {
  if (!mailboxSection) return header;
  return header ? `${header}\n\n${mailboxSection}` : mailboxSection;
}

/**
 * Materializes the agent's mailbox context into its IDENTITY.md, or drops the
 * section when there is nothing to say, so no stale mailbox identity survives
 * a permission revocation.
 *
 * Why IDENTITY.md: OpenClaw 2026.9 no longer loads TOOLS.md, where this used
 * to live (#1095); the files it does load are AGENTS.md and SOUL.md (the
 * user's), USER.md (user context), MEMORY.md (the agent's), BOOTSTRAP.md
 * (OpenClaw's first-run ritual) and IDENTITY.md — the one Pinchy generates and
 * the agent cannot touch. It also reaches cron sessions, which TOOLS.md never
 * did.
 *
 * The TOOLS.md an earlier Pinchy wrote is removed here: nothing loads it any
 * more, and `openclaw doctor --fix` would merge its stale mailbox identity into
 * the user's AGENTS.md, from where nothing ever removes it.
 */
export function writeMailboxContext(agentId: string, mailboxes: MailboxContext[]): void {
  assertValidAgentId(agentId);
  const workspacePath = getWorkspacePath(agentId);

  const mailboxSection = generateMailboxContent(mailboxes);
  const { header, mailboxSection: previous } = splitIdentityFile(
    readIdentityFile(workspacePath) ?? ""
  );
  if (previous !== mailboxSection) {
    if (!existsSync(workspacePath)) {
      mkdirSync(workspacePath, { recursive: true });
    }
    writeFileReclaiming(
      join(workspacePath, "IDENTITY.md"),
      joinIdentityFile(header, mailboxSection)
    );
  }

  // After the write, so a TOOLS.md Pinchy cannot remove never costs the agent
  // its current mailbox context.
  rmSync(join(workspacePath, "TOOLS.md"), { force: true });
}

export function generateIdentityContent(agent: { name: string; tagline: string | null }): string {
  const lines = [`# ${agent.name}`];
  if (agent.tagline) lines.push(`> ${agent.tagline}`);
  return lines.join("\n");
}

export function writeIdentityFile(
  agentId: string,
  agent: { name: string; tagline: string | null }
): void {
  assertValidAgentId(agentId);
  const workspacePath = getWorkspacePath(agentId);
  if (!existsSync(workspacePath)) {
    mkdirSync(workspacePath, { recursive: true });
  }
  // Carry the mailbox section over — see splitIdentityFile.
  const { mailboxSection } = splitIdentityFile(readIdentityFile(workspacePath) ?? "");
  writeFileReclaiming(
    join(workspacePath, "IDENTITY.md"),
    joinIdentityFile(generateIdentityContent(agent), mailboxSection)
  );
}
