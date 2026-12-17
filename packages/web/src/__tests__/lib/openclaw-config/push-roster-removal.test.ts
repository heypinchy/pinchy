// pushConfigInBackground against an OpenClaw that guards its agent roster the
// way 2026.9.2 does.
//
// config.apply refuses any write that drops an agent from the roster ("Config
// write would drop agent roster entries without an explicit deletion: <ids>")
// and takes no parameter to lift that; only the gateway's own agents.delete
// may remove one. Pinchy replaces the roster wholesale, so two everyday
// changes reach OpenClaw as such a write: deleting an agent, and a fresh
// install's first agent, which drops the implicit "main" OpenClaw assumes for
// a file with no roster. Without handling, the push retries the refused apply
// and then writes the file behind OpenClaw's back — bypassing its guard, and
// leaving the deleted agent's sessions and cron jobs to OpenClaw's file
// watcher, which does not clean them up.
//
// The fake models the parts of OpenClaw that decide the outcome: the roster
// check against the current file (an empty roster counting as "main" unless
// ownership is explicit), and agents.delete's refusals (unknown agent, sole
// agent, the agent others inherit auth from, and the implicit "main", which on
// a Pinchy install owns OpenClaw's legacy shared auth store).
// integration/openclaw-config-roster-removal-against-oc.test.ts runs the same
// changes against the real OpenClaw handlers.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const mockGetClient = vi.fn();
vi.mock("@/server/openclaw-client", () => ({
  getOpenClawClient: () => mockGetClient(),
}));

/** Agents Pinchy's database holds as live (not soft-deleted). */
const liveInDb = new Set<string>();
/** Makes the database lookup fail, as an unreachable database does. */
let liveLookupError: Error | undefined;
vi.mock("@/lib/openclaw-config/live-agents", () => ({
  liveAgentIds: async (ids: string[]) => {
    if (liveLookupError) throw liveLookupError;
    return new Set(ids.filter((id) => liveInDb.has(id)));
  },
}));

const mockWriteFileSync = vi.fn();
// writeConfigAtomic writes openclaw.json.tmp, then renames it into place.
let onConfigFileWrite: ((content: string) => void) | undefined;
/** openclaw.json as Pinchy reads it; missing unless a test exposes the fake's file. */
let readConfigFile: (() => string) | undefined;
vi.mock("fs", () => ({
  existsSync: () => true,
  mkdirSync: vi.fn(),
  renameSync: vi.fn(),
  rmSync: vi.fn(),
  writeFileSync: (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].endsWith("openclaw.json.tmp")) {
      onConfigFileWrite?.(String(args[1]));
    }
    return mockWriteFileSync(...args);
  },
  readFileSync: (path: unknown) => {
    if (readConfigFile && typeof path === "string" && path.endsWith("openclaw.json")) {
      return readConfigFile();
    }
    const err = new Error("ENOENT: no such file or directory") as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  },
}));

import { pushConfigInBackground, _supersedePendingPushes } from "@/lib/openclaw-config/write";
import {
  getPendingConfigPushCount,
  _resetConfigPushState,
  undeliveredConfigChange,
} from "@/lib/openclaw-config/push-state";

type Json = Record<string, unknown>;
const serialize = (c: Json) => JSON.stringify(c, null, 2).trimEnd() + "\n";

const gateway = { mode: "local", bind: "lan", auth: { mode: "token", token: "t".repeat(40) } };

class FakeOpenClaw {
  file: Json;
  applies: Json[] = [];
  deletes: Json[] = [];
  private writes = 0;
  /** Makes config.get fail a call (1-based) with the returned message. */
  getFailure?: (call: number) => string | undefined;
  private gets = 0;
  /** Makes config.apply fail a call (1-based) with the returned message. */
  applyFailure?: (call: number) => string | undefined;
  /** Makes agents.delete refuse a call (1-based) with the returned message. */
  deleteFailure?: (call: number) => string | undefined;
  /**
   * OpenClaw 2026.9 with a SecretRef configured: config.get redacts the
   * runtime, so it never equals a payload, and an apply that changes nothing
   * never settles — it hangs until the next write and then fails "superseded".
   */
  redactsSecrets = false;
  private hungApplies: ((err: Error) => void)[] = [];
  constructor(initial: Json) {
    this.file = initial;
    // A direct write of openclaw.json, which OpenClaw's reloader hot-applies.
    onConfigFileWrite = (content) => this.commit(JSON.parse(content) as Json);
  }
  roster(config: Json = this.file): string[] {
    const agents = (config.agents ?? {}) as Json;
    const ids = Object.keys((agents.entries ?? {}) as Json);
    if (ids.length > 0 || agents.ownership === "explicit") return ids;
    return ["main"];
  }
  private commit(next: Json) {
    this.writes++;
    this.file = next;
    for (const reject of this.hungApplies.splice(0)) {
      reject(
        new Error(
          "config.apply persisted but was not applied to the active Gateway (superseded); run config.get, then use config.apply to reapply the saved config or restart the Gateway"
        )
      );
    }
  }
  client = {
    config: {
      get: vi.fn(async () => {
        const failure = this.getFailure?.(++this.gets);
        if (failure) throw new Error(failure);
        return {
          hash: `h${this.writes}`,
          config: this.redactsSecrets
            ? { ...structuredClone(this.file), secrets: "__OPENCLAW_REDACTED__" }
            : structuredClone(this.file),
        };
      }),
      apply: vi.fn(async (raw: string) => {
        const next = JSON.parse(raw) as Json;
        this.applies.push(next);
        const failure = this.applyFailure?.(this.applies.length);
        if (failure) throw new Error(failure);
        if (this.redactsSecrets && JSON.stringify(next) === JSON.stringify(this.file)) {
          return new Promise((_, reject) => this.hungApplies.push(reject));
        }
        const kept = new Set(
          Object.keys(((next.agents as Json | undefined)?.entries ?? {}) as Json)
        );
        const dropped = (next.agents as Json | undefined)?.entries
          ? this.roster().filter((id) => !kept.has(id))
          : [];
        if (dropped.length > 0) {
          throw new Error(
            `Config write would drop agent roster entries without an explicit deletion: ${dropped.sort().join(", ")}.`
          );
        }
        const entries = Object.keys(((next.agents as Json | undefined)?.entries ?? {}) as Json);
        if (entries.length > 1 && (next.agents as Json).ownership !== "explicit") {
          throw new Error(
            'invalid config: agents.ownership: multi-agent rosters require agents.ownership="explicit"'
          );
        }
        // A roster growing past one agent: OpenClaw hands the roles the sole
        // agent held to it by name, over whatever the write set itself
        // (materializeLegacyDefaultAgentRoles).
        const before = this.roster();
        if (before.length === 1 && entries.length > 1) {
          const agents = next.agents as Json;
          const defaults = (agents.defaults ?? {}) as Json;
          next.agents = {
            ...agents,
            defaults: { ...defaults, authInheritance: { agentId: before[0] } },
          };
        }
        this.commit(next);
        return { ok: true };
      }),
    },
    request: vi.fn(async (method: string, params: Json) => {
      if (method !== "agents.delete") throw new Error(`unexpected method ${method}`);
      this.deletes.push(params);
      const failure = this.deleteFailure?.(this.deletes.length);
      if (failure) throw new Error(failure);
      const agentId = params.agentId as string;
      if (agentId === "main") {
        // The image's seed never ran OpenClaw's shared-auth migration, so the
        // shared store stays "legacy-main" and main stays undeletable.
        throw new Error(
          'Agent "main" owns the legacy shared auth store and cannot be deleted. Run openclaw doctor --fix to migrate shared auth, then retry.'
        );
      }
      const roster = this.roster();
      if (!roster.includes(agentId)) throw new Error(`agent "${agentId}" not found`);
      if (roster.length === 1) {
        throw new Error(`Agent "${agentId}" is the only configured agent and cannot be deleted.`);
      }
      const defaults = ((this.file.agents as Json | undefined)?.defaults ?? {}) as Json;
      const owner = ((defaults.authInheritance ?? {}) as Json).agentId ?? roster[0];
      if (owner === agentId) {
        throw new Error(
          `Agent "${agentId}" owns inherited credentials through agents.defaults.authInheritance.agentId and cannot be deleted.`
        );
      }
      const agents = { ...((this.file.agents ?? {}) as Json) };
      const entries = { ...((agents.entries ?? {}) as Json) };
      delete entries[agentId];
      this.commit({ ...this.file, agents: { ...agents, entries } });
      return { type: "res", id: "1", ok: true, payload: { ok: true, agentId, removedBindings: 0 } };
    }),
  };
}

function configFileWrites() {
  return mockWriteFileSync.mock.calls.filter(
    (c) => typeof c[0] === "string" && (c[0] as string).endsWith("openclaw.json.tmp")
  );
}

async function settle() {
  for (let i = 0; i < 500 && getPendingConfigPushCount() > 0; i++) {
    await new Promise((r) => setImmediate(r));
  }
  expect(getPendingConfigPushCount(), "push coroutine never settled").toBe(0);
}

describe("pushConfigInBackground: a roster change OpenClaw refuses as dropping agents", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    _supersedePendingPushes();
    _resetConfigPushState();
    liveInDb.clear();
    liveLookupError = undefined;
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    onConfigFileWrite = undefined;
    readConfigFile = undefined;
    vi.restoreAllMocks();
  });

  it("removes a deleted agent through OpenClaw's agents.delete, files included", async () => {
    const oc = new FakeOpenClaw({
      gateway,
      agents: {
        ownership: "explicit",
        entries: { a: { name: "A" }, b: { name: "B" }, c: { name: "C" } },
      },
    });
    mockGetClient.mockReturnValue(oc.client);
    const onChangeApplied = vi.fn();
    const target = {
      gateway,
      agents: { ownership: "explicit", entries: { a: { name: "A" }, b: { name: "B" } } },
    };

    pushConfigInBackground(serialize(target), { onChangeApplied });
    await settle();

    expect(oc.file).toEqual(target);
    // deleteFiles: true — without it OpenClaw 2026.9 leaves the agent's
    // database registered while its deletion journal marks the agent deleted,
    // and the next gateway start refuses to come up.
    expect(oc.deletes).toEqual([{ agentId: "c", deleteFiles: true }]);
    expect(configFileWrites()).toHaveLength(0);
    expect(onChangeApplied).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("keeps an agent Pinchy's database still holds, when a stale copy of openclaw.json drops it", async () => {
    // A partial writer's copy of openclaw.json from before agent "c" was
    // created. agents.delete with deleteFiles would remove a live agent's
    // workspace; the database, not the payload, says whether "c" is gone.
    const oc = new FakeOpenClaw({
      gateway,
      agents: {
        ownership: "explicit",
        entries: { a: { name: "A" }, b: { name: "B" }, c: { name: "C" } },
      },
    });
    mockGetClient.mockReturnValue(oc.client);
    liveInDb.add("a").add("b").add("c");
    const stale = {
      gateway,
      channels: { telegram: { enabled: true } },
      agents: { ownership: "explicit", entries: { a: { name: "A" }, b: { name: "B" } } },
    };

    pushConfigInBackground(serialize(stale));
    await settle();

    expect(oc.deletes).toEqual([]);
    expect(oc.file).toEqual({
      ...stale,
      agents: {
        ownership: "explicit",
        entries: { a: { name: "A" }, b: { name: "B" }, c: { name: "C" } },
      },
    });
    expect(configFileWrites()).toHaveLength(0);
  });

  it("keeps the live agent in the file it falls back to when every later apply fails", async () => {
    // A stale copy of openclaw.json drops live agent "c"; the push keeps "c",
    // then its applies fail until the retries run out and it writes the file.
    const oc = new FakeOpenClaw({
      gateway,
      agents: {
        ownership: "explicit",
        entries: { a: { name: "A" }, b: { name: "B" }, c: { name: "C" } },
      },
    });
    mockGetClient.mockReturnValue(oc.client);
    oc.applyFailure = (call) => (call >= 2 ? "gateway internal error" : undefined);
    liveInDb.add("a").add("b").add("c");
    const stale = {
      gateway,
      channels: { telegram: { enabled: true } },
      agents: { ownership: "explicit", entries: { a: { name: "A" }, b: { name: "B" } } },
    };

    vi.useFakeTimers();
    try {
      pushConfigInBackground(serialize(stale));
      for (let t = 0; t < 600 && getPendingConfigPushCount() > 0; t++) {
        await vi.advanceTimersByTimeAsync(100);
      }
    } finally {
      vi.useRealTimers();
    }
    await settle();

    expect(configFileWrites()).toHaveLength(1);
    expect(oc.deletes).toEqual([]);
    expect(Object.keys((oc.file.agents as Json).entries as Json).sort()).toEqual(["a", "b", "c"]);
    expect(oc.file.channels).toEqual(stale.channels);
  });

  it("keeps the live agent in the file it falls back to when OpenClaw stops answering config.get", async () => {
    // The keep is decided in the refusal's catch; the next attempts never get
    // past config.get, so the file the push falls back to must already carry
    // the kept agent.
    const oc = new FakeOpenClaw({
      gateway,
      agents: {
        ownership: "explicit",
        entries: { a: { name: "A" }, b: { name: "B" }, c: { name: "C" } },
      },
    });
    mockGetClient.mockReturnValue(oc.client);
    oc.getFailure = (call) => (call >= 2 ? "gateway internal error" : undefined);
    liveInDb.add("a").add("b").add("c");
    const stale = {
      gateway,
      channels: { telegram: { enabled: true } },
      agents: { ownership: "explicit", entries: { a: { name: "A" }, b: { name: "B" } } },
    };

    vi.useFakeTimers();
    try {
      pushConfigInBackground(serialize(stale));
      for (let t = 0; t < 1200 && getPendingConfigPushCount() > 0; t++) {
        await vi.advanceTimersByTimeAsync(100);
      }
    } finally {
      vi.useRealTimers();
    }
    await settle();

    expect(configFileWrites()).toHaveLength(1);
    expect(oc.deletes).toEqual([]);
    expect(Object.keys((oc.file.agents as Json).entries as Json).sort()).toEqual(["a", "b", "c"]);
  });

  it("deletes no agent while the database cannot say which are live", async () => {
    // agents.delete removes an agent's workspace: on a lookup failure every
    // dropped agent counts as live, and OpenClaw's next connect regenerates.
    const oc = new FakeOpenClaw({
      gateway,
      agents: {
        ownership: "explicit",
        entries: { a: { name: "A" }, b: { name: "B" }, c: { name: "C" } },
      },
    });
    mockGetClient.mockReturnValue(oc.client);
    liveLookupError = new Error("connect ECONNREFUSED 127.0.0.1:5432");
    const target = {
      gateway,
      agents: { ownership: "explicit", entries: { a: { name: "A" }, b: { name: "B" } } },
    };

    pushConfigInBackground(serialize(target));
    await settle();

    expect(oc.deletes).toEqual([]);
    expect(Object.keys((oc.file.agents as Json).entries as Json)).toEqual(["a", "b", "c"]);
    expect(undeliveredConfigChange()).toBe(true);
  });

  it("queues a regenerate's follow-up when the database could not say which agents are live", async () => {
    // OpenClaw's next connect would regenerate too, but a gateway that stays
    // connected has no reconnect coming, and the deleted agent stays in its
    // runtime until then.
    const oc = new FakeOpenClaw({
      gateway,
      agents: {
        ownership: "explicit",
        entries: { a: { name: "A" }, b: { name: "B" }, c: { name: "C" } },
      },
    });
    mockGetClient.mockReturnValue(oc.client);
    liveLookupError = new Error("connect ECONNREFUSED 127.0.0.1:5432");
    const resumeStrandedShrink = vi.fn();
    const target = {
      gateway,
      agents: { ownership: "explicit", entries: { a: { name: "A" }, b: { name: "B" } } },
    };

    vi.useFakeTimers();
    try {
      pushConfigInBackground(serialize(target), { fullRegenerate: true, resumeStrandedShrink });
      for (let t = 0; t < 600 && resumeStrandedShrink.mock.calls.length === 0; t++) {
        await vi.advanceTimersByTimeAsync(100);
      }
    } finally {
      vi.useRealTimers();
    }
    await settle();

    expect(resumeStrandedShrink).toHaveBeenCalledTimes(1);
    expect(oc.deletes).toEqual([]);
  });

  it("keeps the live agent and deletes the deleted one when OpenClaw refuses to drop both", async () => {
    const oc = new FakeOpenClaw({
      gateway,
      agents: {
        ownership: "explicit",
        entries: { a: { name: "A" }, b: { name: "B" }, c: { name: "C" }, d: { name: "D" } },
      },
    });
    mockGetClient.mockReturnValue(oc.client);
    liveInDb.add("a").add("b").add("c");
    const stale = {
      gateway,
      agents: { ownership: "explicit", entries: { a: { name: "A" }, b: { name: "B" } } },
    };

    pushConfigInBackground(serialize(stale));
    await settle();

    expect(oc.deletes).toEqual([{ agentId: "d", deleteFiles: true }]);
    expect(Object.keys((oc.file.agents as Json).entries as Json).sort()).toEqual(["a", "b", "c"]);
    expect(configFileWrites()).toHaveLength(0);
  });

  it("deletes the agent without re-sending a bridge openclaw.json already holds", async () => {
    // An earlier push's bridge landed in the file but was answered
    // "superseded" before its agents.delete ran. The bridge this push builds
    // is that file again: on OpenClaw 2026.9 with a provider key, an apply
    // that changes nothing never settles, so sending it again stalls the push
    // until the 60s request timeout — and every newer push takes the same
    // path, so the agent is never deleted (Odoo E2E, CI run 43221406793).
    const bridge = {
      gateway,
      agents: {
        ownership: "explicit",
        defaults: { authInheritance: { agentId: "a" } },
        entries: { a: { name: "A" }, b: { name: "B" } },
      },
    };
    const oc = new FakeOpenClaw(bridge);
    oc.redactsSecrets = true;
    readConfigFile = () => serialize(oc.file);
    mockGetClient.mockReturnValue(oc.client);
    const onChangeApplied = vi.fn();
    const target = {
      gateway,
      agents: {
        ownership: "explicit",
        defaults: { authInheritance: { agentId: "a" } },
        entries: { a: { name: "A" } },
      },
    };

    pushConfigInBackground(serialize(target), { onChangeApplied });
    await settle();

    expect(oc.deletes).toEqual([{ agentId: "b", deleteFiles: true }]);
    expect(oc.file).toEqual(target);
    expect(oc.applies).not.toContainEqual(bridge);
    expect(onChangeApplied).toHaveBeenCalledTimes(1);
    expect(configFileWrites()).toHaveLength(0);
  });

  it("delivers a fresh install's first agent, retiring OpenClaw's implicit main by a file write", async () => {
    // The start script's seed: no roster, so OpenClaw holds "main" — which
    // agents.delete refuses on every Pinchy install. Pinchy's agent ids are
    // UUIDs, so "main" is only ever OpenClaw's placeholder: the file write
    // drops it the way OpenClaw's own onboarding does, and config.apply then
    // confirms the target reached the runtime.
    const oc = new FakeOpenClaw({ gateway });
    mockGetClient.mockReturnValue(oc.client);
    const onChangeApplied = vi.fn();
    const target = { gateway, agents: { entries: { smithers: { name: "Smithers" } } } };

    pushConfigInBackground(serialize(target), { onChangeApplied });
    await settle();

    expect(oc.file).toEqual(target);
    expect(oc.deletes).toEqual([]);
    expect(configFileWrites()).toHaveLength(1);
    expect(oc.applies.at(-1)).toEqual(target);
    expect(onChangeApplied).toHaveBeenCalledTimes(1);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("deletes other dropped agents through agents.delete before retiring main", async () => {
    const oc = new FakeOpenClaw({
      gateway,
      agents: { ownership: "explicit", entries: { main: {}, a: {}, b: {} } },
    });
    mockGetClient.mockReturnValue(oc.client);
    const target = { gateway, agents: { ownership: "explicit", entries: { a: {} } } };

    pushConfigInBackground(serialize(target));
    await settle();

    expect(oc.file).toEqual(target);
    expect(oc.deletes).toEqual([{ agentId: "b", deleteFiles: true }]);
    expect(configFileWrites()).toHaveLength(1);
  });

  it("replaces a sole agent, which agents.delete alone would refuse", async () => {
    // The bridge grows the roster past one agent, so OpenClaw pins the
    // inherited-auth role to "a" over the bridge's choice and refuses the first
    // delete. The next round's bridge changes no roster: OpenClaw takes its
    // authInheritance, and the delete goes through — without a retry backoff.
    const oc = new FakeOpenClaw({ gateway, agents: { entries: { a: { name: "A" } } } });
    mockGetClient.mockReturnValue(oc.client);
    const target = { gateway, agents: { entries: { b: { name: "B" } } } };

    pushConfigInBackground(serialize(target));
    await settle();

    expect(oc.file).toEqual(target);
    expect(oc.deletes).toEqual([
      { agentId: "a", deleteFiles: true },
      { agentId: "a", deleteFiles: true },
    ]);
    expect(configFileWrites()).toHaveLength(0);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("retrying"),
      expect.anything()
    );
  });

  it("re-checks with OpenClaw when agents.delete finds the agent already gone", async () => {
    // Another writer removed it between the refusal and the delete — or, as
    // here, OpenClaw still lists it, and the next round's refusal says so.
    const oc = new FakeOpenClaw({
      gateway,
      agents: { ownership: "explicit", entries: { a: {}, b: {} } },
    });
    mockGetClient.mockReturnValue(oc.client);
    oc.deleteFailure = (call) => (call === 1 ? 'agent "b" not found' : undefined);
    const target = { gateway, agents: { ownership: "explicit", entries: { a: {} } } };

    pushConfigInBackground(serialize(target));
    await settle();

    expect(oc.file).toEqual(target);
    expect(oc.deletes).toHaveLength(2);
    expect(configFileWrites()).toHaveLength(0);
  });

  it("gives up after bounded rounds when agents.delete keeps refusing", async () => {
    // e.g. a refusal OpenClaw adds in a later version. No endless loop of
    // control-plane writes: the push ends in the existing fallback.
    const oc = new FakeOpenClaw({
      gateway,
      agents: { ownership: "explicit", entries: { a: {}, b: {} } },
    });
    mockGetClient.mockReturnValue(oc.client);
    oc.deleteFailure = () =>
      'Agent "b" owns inherited credentials through agents.defaults.authInheritance.agentId and cannot be deleted.';
    // What OpenClaw holds is read below; the fallback's file write is counted instead.
    onConfigFileWrite = undefined;
    const target = { gateway, agents: { ownership: "explicit", entries: { a: {} } } };

    vi.useFakeTimers();
    try {
      pushConfigInBackground(serialize(target));
      for (let i = 0; i < 100 && getPendingConfigPushCount() > 0; i++) {
        await vi.advanceTimersByTimeAsync(5_000);
      }
      expect(getPendingConfigPushCount(), "push coroutine never settled").toBe(0);
    } finally {
      vi.useRealTimers();
    }

    expect(oc.deletes.length).toBeGreaterThan(0);
    expect(oc.deletes.length).toBeLessThanOrEqual(3);
    // OpenClaw kept the agent; the push ended in the file fallback a refusal
    // of the config itself takes (CONFIG_REFUSED_ERROR_FRAGMENTS), as before.
    expect((oc.file.agents as Json).entries).toEqual({ a: {}, b: {} });
    expect(configFileWrites()).toHaveLength(1);
  });

  it("makes no agents.delete call for a push that drops no agent", async () => {
    const oc = new FakeOpenClaw({ gateway, agents: { entries: { a: { name: "A" } } } });
    mockGetClient.mockReturnValue(oc.client);
    const target = {
      gateway,
      agents: { ownership: "explicit", entries: { a: { name: "A" }, b: {} } },
    };

    pushConfigInBackground(serialize(target));
    await settle();

    // Plus the roles OpenClaw hands to "a" as the roster grows past one agent.
    expect((oc.file.agents as Json).entries).toEqual(target.agents.entries);
    expect(oc.applies).toHaveLength(1);
    expect(oc.client.request).not.toHaveBeenCalled();
  });
});
