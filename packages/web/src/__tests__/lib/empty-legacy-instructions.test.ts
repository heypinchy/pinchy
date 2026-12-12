import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fromMock = vi.fn();
vi.mock("@/db", () => ({ db: { select: () => ({ from: fromMock }) } }));
const appendAuditLogMock = vi.fn();
vi.mock("@/lib/audit", () => ({
  appendAuditLog: (...args: unknown[]) => appendAuditLogMock(...args),
}));
const recordAuditFailureMock = vi.fn();
vi.mock("@/lib/audit-deferred", () => ({
  recordAuditFailure: (...args: unknown[]) => recordAuditFailureMock(...args),
}));

import { emptyLegacyInstructions } from "@/lib/empty-legacy-instructions";

// Copied, not imported: this is what existing installs have on disk.
const OLD_SEED = `<!-- Define your agent's instructions here. For example:
You answer questions about our company's HR policies.
Always cite the specific document and section number.
If unsure, say so rather than guessing. -->`;

describe("emptyLegacyInstructions", () => {
  let base: string;

  function seed(agentId: string, content: string) {
    mkdirSync(join(base, agentId), { recursive: true });
    writeFileSync(join(base, agentId, "AGENTS.md"), content);
  }
  const read = (agentId: string) => readFileSync(join(base, agentId, "AGENTS.md"), "utf-8");

  beforeEach(() => {
    vi.clearAllMocks();
    base = mkdtempSync(join(tmpdir(), "legacy-instructions-"));
    vi.stubEnv("WORKSPACE_BASE_PATH", base);
    appendAuditLogMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it("empties an untouched old placeholder and audits it", async () => {
    seed("agent-1", OLD_SEED);
    fromMock.mockResolvedValue([{ id: "agent-1", name: "HR" }]);

    expect(await emptyLegacyInstructions()).toBe(1);

    expect(read("agent-1")).toBe("");
    expect(appendAuditLogMock).toHaveBeenCalledWith({
      actorType: "system",
      actorId: "system",
      eventType: "agent.updated",
      resource: "agent:agent-1",
      detail: {
        agent: { id: "agent-1", name: "HR" },
        changes: {
          "AGENTS.md": {
            from: expect.stringMatching(/^[0-9a-f]{64}$/),
            to: expect.stringMatching(/^[0-9a-f]{64}$/),
          },
        },
        sweepId: expect.any(String),
        reason: "Unused instructions placeholder removed",
      },
      outcome: "success",
    });
  });

  it("leaves a file alone once someone typed into it", async () => {
    const edited = OLD_SEED.replace("HR policies", "travel policies");
    const appended = `${OLD_SEED}\nBe brief.`;
    seed("edited", edited);
    seed("appended", appended);
    fromMock.mockResolvedValue([
      { id: "edited", name: "A" },
      { id: "appended", name: "B" },
    ]);

    expect(await emptyLegacyInstructions()).toBe(0);

    expect(read("edited")).toBe(edited);
    expect(read("appended")).toBe(appended);
    expect(appendAuditLogMock).not.toHaveBeenCalled();
  });

  it("creates nothing for an agent without the file and ignores an empty one", async () => {
    seed("empty", "");
    fromMock.mockResolvedValue([
      { id: "empty", name: "A" },
      { id: "missing", name: "B" },
    ]);

    expect(await emptyLegacyInstructions()).toBe(0);

    expect(existsSync(join(base, "missing"))).toBe(false);
    expect(appendAuditLogMock).not.toHaveBeenCalled();
  });

  it("records a failed audit write and carries on with the next agent", async () => {
    seed("agent-1", OLD_SEED);
    seed("agent-2", `${OLD_SEED}\n`);
    fromMock.mockResolvedValue([
      { id: "agent-1", name: "A" },
      { id: "agent-2", name: "B" },
    ]);
    appendAuditLogMock.mockRejectedValueOnce(new Error("db gone"));

    expect(await emptyLegacyInstructions()).toBe(2);

    expect(read("agent-2")).toBe("");
    expect(recordAuditFailureMock).toHaveBeenCalledOnce();
  });
});
