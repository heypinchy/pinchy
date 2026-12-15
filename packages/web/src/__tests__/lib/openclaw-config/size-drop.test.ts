// Pure helpers behind the two size-drop paths: Pinchy's own #311 guard in
// build.ts and the stepwise delivery of a deliberate shrink in write.ts.
// The end-to-end behaviour is covered by openclaw-config.test.ts (guard),
// push-size-drop.test.ts (push against a fake OpenClaw) and
// integration/openclaw-config-size-drop-against-oc.test.ts (real OpenClaw).
import { describe, it, expect } from "vitest";
import {
  sizeGuardBaseline,
  keepsAProvider,
  inferSizeDropRejection,
  buildProviderShrinkStep,
  planShrinkPush,
  utf8Bytes,
  expectsSizeDropRefusal,
  REMOVED_PROVIDER_BASE_URL,
} from "@/lib/openclaw-config/size-drop";

type Json = Record<string, unknown>;

function model(i: number) {
  return {
    id: `acme-model-${i}-with-a-realistically-long-identifier`,
    name: `Acme Model ${i}`,
    contextWindow: 128000,
    maxTokens: 8192,
    input: ["text"],
  };
}

function provider(models: number, extra: Json = {}): Json {
  return {
    baseUrl: "https://acme.example/v1",
    api: "openai-completions",
    apiKey: { source: "file", provider: "pinchy", id: "/providers/acme/apiKey" },
    models: Array.from({ length: models }, (_, i) => model(i)),
    ...extra,
  };
}

const anthropic = { baseUrl: "https://api.anthropic.com", models: [{ id: "claude", name: "C" }] };

function config(providers: Json, extra: Json = {}): Json {
  return {
    gateway: { mode: "local", auth: { mode: "token", token: "t".repeat(40) } },
    agents: { list: [{ id: "smithers", name: "Smithers" }] },
    models: { providers },
    ...extra,
  };
}

const serialize = (c: Json) => JSON.stringify(c, null, 2).trimEnd() + "\n";

describe("sizeGuardBaseline vs deleted agents", () => {
  const pad = "x".repeat(600);
  const agent = (id: string) => ({ id, name: id, workspace: `/ws/${id}`, pad });
  const full = (ids: string[]): Json => ({
    gateway: { mode: "local", auth: { mode: "token", token: "t".repeat(40) } },
    agents: { entries: Object.fromEntries(ids.map((id) => [id, agent(id)])) },
    models: { providers: { anthropic } },
    plugins: {
      entries: {
        "pinchy-files": {
          enabled: true,
          config: {
            gatewayToken: "g",
            agents: Object.fromEntries(ids.map((id) => [id, { allowed_paths: [pad] }])),
          },
        },
      },
    },
    channels: {
      telegram: {
        enabled: true,
        accounts: Object.fromEntries(ids.map((id) => [id, { botToken: `1:${pad}` }])),
      },
    },
    bindings: ids.map((id) => ({ agentId: id, match: { channel: "telegram", accountId: id } })),
  });

  it("discounts every byte a deleted agent held (roster, plugin entries, telegram account, bindings)", () => {
    const existing = serialize(full(["smithers", "a", "b", "c"]));
    const next = full(["smithers"]);
    expect(sizeGuardBaseline(existing, next)).toBe(serialize(full(["smithers"])).length);
    expect(serialize(next).length).toBeGreaterThanOrEqual(sizeGuardBaseline(existing, next) * 0.5);
  });

  it("discounts a deleted agent a pre-2026.9 file still lists in the retired agents.list array", () => {
    const legacy = full(["smithers", "a", "b", "c"]);
    legacy.agents = { list: ["smithers", "a", "b", "c"].map(agent) };
    const existing = serialize(legacy);
    expect(sizeGuardBaseline(existing, full(["smithers"]))).toBe(
      serialize({ ...full(["smithers"]), agents: { list: [agent("smithers")] } }).length
    );
  });

  it("grants no agent discount when a kept provider's catalogue collapsed to [] (failed discovery)", () => {
    const withOllama = (ids: string[], models: number): Json => ({
      ...full(ids),
      models: { providers: { anthropic, ollama: provider(models) } },
    });
    const existing = serialize(withOllama(["smithers", "a", "b", "c"], 20));
    expect(sizeGuardBaseline(existing, withOllama(["smithers"], 0))).toBe(existing.length);
  });

  it("grants no agent discount when the payload has no provider at all (empty read)", () => {
    const existing = serialize(full(["smithers", "a", "b", "c"]));
    const next = full(["smithers"]);
    next.models = { providers: {} };
    expect(sizeGuardBaseline(existing, next)).toBe(existing.length);
  });

  it("does not discount when no agent survives (empty DB read, #311)", () => {
    const existing = serialize(full(["smithers", "a", "b", "c"]));
    expect(sizeGuardBaseline(existing, full([]))).toBe(existing.length);
  });

  it("does not discount a kept agent's lost telegram account and bindings (#311 race)", () => {
    const existing = serialize(full(["smithers", "a"]));
    const next = full(["smithers", "a"]);
    delete (next.channels as Json).telegram;
    delete next.bindings;
    expect(sizeGuardBaseline(existing, next)).toBe(existing.length);
  });
});

describe("sizeGuardBaseline", () => {
  it("discounts the bytes a deleted provider took when another provider survives", () => {
    const existing = serialize(config({ anthropic, acme: provider(40) }));
    const next = config({ anthropic });
    const baseline = sizeGuardBaseline(existing, next);
    expect(baseline).toBe(serialize(config({ anthropic })).length);
    expect(baseline).toBeLessThan(existing.length * 0.5);
  });

  it("does NOT discount a kept provider whose model list shrank — live discovery can fail part-way", () => {
    // A provider still in the payload with fewer models is not a deletion: it
    // is what a timed-out `/api/show` or a half-answered discovery produces.
    // That shrink is judged in full, exactly as before the deletion discount.
    const existing = serialize(config({ anthropic, acme: provider(40) }));
    const next = config({ anthropic, acme: provider(2) });
    expect(sizeGuardBaseline(existing, next)).toBe(existing.length);
  });

  it("discounts only the deleted provider when a kept provider also shrank", () => {
    const existing = serialize(config({ anthropic, acme: provider(40), ollama: provider(20) }));
    const next = config({ anthropic, ollama: provider(5) });
    // The baseline loses acme's bytes and nothing else: ollama's shrink from
    // 20 to 5 models still counts against the payload.
    expect(sizeGuardBaseline(existing, next)).toBe(
      serialize(config({ anthropic, ollama: provider(20) })).length
    );
  });

  it("grants no discount at all when a kept provider's catalogue collapsed to [] (failed discovery)", () => {
    // Ollama unreachable at boot: discovery returns [] uncached and `ollama`
    // is emitted with `models: []`. That is an empty read, not a deletion —
    // even when another provider really was deleted in the same regenerate.
    const existing = serialize(config({ anthropic, ollama: provider(40), acme: provider(40) }));
    expect(sizeGuardBaseline(existing, config({ anthropic, ollama: provider(0) }))).toBe(
      existing.length
    );
    const noModelsKey = provider(0);
    delete noModelsKey.models;
    expect(sizeGuardBaseline(existing, config({ anthropic, ollama: noModelsKey }))).toBe(
      existing.length
    );
  });

  it("does not discount anything when the new payload has no provider at all (#311 empty read)", () => {
    const existing = serialize(config({ anthropic, acme: provider(40) }));
    expect(sizeGuardBaseline(existing, config({}))).toBe(existing.length);
    const noModels = config({});
    delete noModels.models;
    expect(sizeGuardBaseline(existing, noModels)).toBe(existing.length);
  });

  it("does not count the embedding server as a surviving provider (#311 empty read)", () => {
    // `llama-cpp` is Pinchy's own, emitted on every regenerate whatever the
    // database says — so an empty read still carries it. It must not turn
    // that read into what looks like a deletion of every chat provider.
    const llamaCpp = { baseUrl: "http://127.0.0.1:19432/v1", models: [] };
    const existing = serialize(config({ anthropic, acme: provider(40), "llama-cpp": llamaCpp }));
    expect(sizeGuardBaseline(existing, config({ "llama-cpp": llamaCpp }))).toBe(existing.length);
    expect(keepsAProvider(config({ "llama-cpp": llamaCpp }))).toBe(false);
    expect(keepsAProvider(config({ anthropic, "llama-cpp": llamaCpp }))).toBe(true);
  });

  it("discounts ONLY the provider catalog — a shrink elsewhere is measured in full", () => {
    const padding = "x".repeat(8000);
    const existing = serialize(config({ anthropic, acme: provider(40) }, { secrets: { padding } }));
    const next = config({ anthropic });
    // The baseline still carries the 8000 bytes of non-provider state the new
    // payload lost, so the guard keeps judging that part.
    expect(sizeGuardBaseline(existing, next)).toBeGreaterThan(8000);
  });

  it("never raises the baseline above the existing file (a provider that grew is no discount)", () => {
    const existing = serialize(config({ anthropic }));
    const next = config({ anthropic, acme: provider(40) });
    expect(sizeGuardBaseline(existing, next)).toBe(existing.length);
  });

  it("falls back to the raw length for an unparseable existing file", () => {
    expect(sizeGuardBaseline("{not json", config({ anthropic }))).toBe("{not json".length);
  });
});

describe("inferSizeDropRejection", () => {
  // OpenClaw 2026.12.1 words every write-safety refusal the same way: no
  // `size-drop:OLD->NEW` reaches the client, so both sizes are Pinchy's own.
  const REFUSAL =
    "Error: OpenClaw blocked this config update because it looked like it could overwrite or remove existing settings. Your current config was left unchanged. Correct the proposed update so it preserves existing settings, then retry. If the saved config is already invalid, run openclaw doctor --fix first.: code=CONFIG_WRITE_REJECTED";
  const current = "x".repeat(20_000);

  it("reads a refusal of a payload under half the current file as a size drop", () => {
    expect(inferSizeDropRejection(REFUSAL, current, "y".repeat(2_000))).toEqual({
      fromBytes: 20_000,
      toBytes: 2_000,
    });
  });

  it("measures both sides in UTF-8 bytes", () => {
    expect(inferSizeDropRejection(REFUSAL, "モ".repeat(4_000), "モ".repeat(100))).toEqual({
      fromBytes: 12_000,
      toBytes: 300,
    });
  });

  it("leaves out the empty plugin entries OpenClaw does not write", () => {
    // config.get materializes `{ config: {} }` for every bundled plugin, Pinchy
    // carries them into its payload, and OpenClaw drops them again on write —
    // a few KB that would otherwise hide the shrink and skew every step.
    const entries = Object.fromEntries(
      Array.from({ length: 200 }, (_, i) => [`bundled-${i}`, { config: {} }])
    );
    const written = { plugins: { entries: { odoo: { enabled: true, config: {} } } } };
    const sent = JSON.stringify(
      { plugins: { entries: { ...entries, odoo: { enabled: true, config: {} } } } },
      null,
      2
    );
    expect(utf8Bytes(sent)).toBeGreaterThan(5_000);

    expect(inferSizeDropRejection(REFUSAL, "x".repeat(10_000), sent)).toEqual({
      fromBytes: 10_000,
      toBytes: utf8Bytes(JSON.stringify(written, null, 2)),
    });
  });

  it("does not call a refusal a size drop when the payload did not shrink that far", () => {
    expect(inferSizeDropRejection(REFUSAL, current, "y".repeat(18_000))).toBe(null);
  });

  it("does not guess without the current file or a sent payload", () => {
    expect(inferSizeDropRejection(REFUSAL, undefined, "y")).toBe(null);
    expect(inferSizeDropRejection(REFUSAL, current, undefined)).toBe(null);
  });

  it("ignores unrelated errors", () => {
    expect(inferSizeDropRejection("rate limit exceeded; retry after 30s", current, "y")).toBe(null);
  });
});

describe("buildProviderShrinkStep", () => {
  const ocConfig = config({ anthropic, acme: provider(40) });
  const target = config({ anthropic });

  it("re-adds just enough of the deleted provider's models to reach the minimum", () => {
    const minBytes = Math.ceil(utf8Bytes(serialize(ocConfig)) / 2);
    const step = buildProviderShrinkStep(target, ocConfig, minBytes)!;
    expect(step).not.toBeNull();
    const bytes = utf8Bytes(serialize(step));
    expect(bytes).toBeGreaterThanOrEqual(minBytes);
    const stepModels = (step.models as { providers: { acme: { models: unknown[] } } }).providers
      .acme.models;
    expect(stepModels.length).toBeGreaterThan(0);
    expect(stepModels.length).toBeLessThan(40);
    // Minimal: one model fewer would miss the minimum.
    const oneFewer = structuredClone(step);
    (oneFewer.models as { providers: { acme: { models: unknown[] } } }).providers.acme.models.pop();
    expect(utf8Bytes(serialize(oneFewer))).toBeLessThan(minBytes);
  });

  it("never carries the deleted provider's SecretRef — secrets.json no longer resolves it", () => {
    const step = buildProviderShrinkStep(target, ocConfig, utf8Bytes(serialize(ocConfig)) / 2)!;
    expect((step.models as { providers: { acme: Json } }).providers.acme).not.toHaveProperty(
      "apiKey"
    );
    expect((step.models as { providers: { acme: Json } }).providers.acme.baseUrl).toBe(
      REMOVED_PROVIDER_BASE_URL
    );
  });

  it("never carries the deleted provider's address — a stub reaches no endpoint", () => {
    // The address was saved under whatever rules held then; a metadata address
    // a later SSRF rule refuses must not reach OpenClaw again through a step.
    const atMetadata = config({
      anthropic,
      acme: provider(40, { baseUrl: "http://100.100.100.200/v1" }),
    });
    const step = buildProviderShrinkStep(target, atMetadata, utf8Bytes(serialize(atMetadata)) / 2)!;
    expect((step.models as { providers: { acme: Json } }).providers.acme.baseUrl).toBe(
      REMOVED_PROVIDER_BASE_URL
    );
    expect(serialize(step)).not.toContain("100.100.100.200");
    expect(new URL(REMOVED_PROVIDER_BASE_URL).hostname).toMatch(/\.invalid$/);
  });

  it("leaves everything outside models.providers exactly as the target has it", () => {
    const step = buildProviderShrinkStep(target, ocConfig, utf8Bytes(serialize(ocConfig)) / 2)!;
    const withoutModels = (c: Json) =>
      Object.fromEntries(Object.entries(c).filter(([k]) => k !== "models"));
    expect(withoutModels(step)).toEqual(withoutModels(target));
    expect((step.models as { providers: Json }).providers.anthropic).toEqual(anthropic);
  });

  it("does not mutate its inputs", () => {
    const before = [structuredClone(target), structuredClone(ocConfig)];
    buildProviderShrinkStep(target, ocConfig, utf8Bytes(serialize(ocConfig)) / 2);
    expect([target, ocConfig]).toEqual(before);
  });

  it("never re-adds a kept provider's models — only a deleted provider is stepped", () => {
    // acme stays in the target with 2 of its 40 models. Re-adding the other 38
    // would deliver a partial discovery read past OpenClaw's guard; a kept
    // provider's shrink is judged in full, so nothing here can be stepped.
    const keptShrink = config({ anthropic, acme: provider(2) });
    expect(
      buildProviderShrinkStep(keptShrink, ocConfig, Math.ceil(utf8Bytes(serialize(ocConfig)) / 2))
    ).toBeNull();
  });

  it("refuses to step a kept provider's catalogue collapse, even beside a real deletion", () => {
    // Ollama unreachable (models: []) while acme is genuinely deleted. Stepping
    // acme out would still end on a config whose Ollama catalogue is empty —
    // promoted to last-known-good on an offline install.
    const oc = config({ anthropic, ollama: provider(40), acme: provider(40) });
    const collapsed = config({ anthropic, ollama: provider(0) });
    expect(buildProviderShrinkStep(collapsed, oc, utf8Bytes(serialize(oc)) / 2)).toBeNull();
  });

  it("strips credentials a deleted provider's baseUrl, headers or auth carried from its stub", () => {
    // OpenClaw restores whatever `config.get` redacted at the same path
    // (`restoreRedactedValues`), so a stub that echoes the redacted value back
    // gets the credential re-written into openclaw.json. The stub keeps only
    // what a custom provider needs: an inert baseUrl, its api, and models.
    const withCreds = config({
      anthropic,
      acme: provider(40, {
        baseUrl: "https://user:s3cret@acme.example/v1?api-key=QQQ#frag",
        headers: { Authorization: "Bearer hdr-secret" },
        auth: "api-key",
      }),
    });
    const step = buildProviderShrinkStep(target, withCreds, utf8Bytes(serialize(withCreds)) / 2)!;
    const stub = (step.models as { providers: { acme: Json } }).providers.acme;
    expect(stub.baseUrl).toBe(REMOVED_PROVIDER_BASE_URL);
    expect(Object.keys(stub).sort()).toEqual(["api", "baseUrl", "models"]);
    expect(JSON.stringify(step)).not.toMatch(/s3cret|QQQ|hdr-secret/);

    // What OpenClaw's config.get actually hands back for such a URL.
    const redacted = config({
      anthropic,
      acme: provider(40, { baseUrl: "__OPENCLAW_REDACTED__" }),
    });
    const redactedStep = buildProviderShrinkStep(
      target,
      redacted,
      utf8Bytes(serialize(redacted)) / 2
    )!;
    const redactedStub = (redactedStep.models as { providers: { acme: Json } }).providers.acme;
    expect(redactedStub.baseUrl).not.toContain("__OPENCLAW_REDACTED__");
    expect(() => new URL(redactedStub.baseUrl as string)).not.toThrow();
  });

  it("returns null when even all provider content cannot reach the minimum (shrink is elsewhere)", () => {
    const bloatedOc = config(
      { anthropic, acme: provider(2) },
      { secrets: { pad: "x".repeat(9000) } }
    );
    expect(
      buildProviderShrinkStep(config({ anthropic }), bloatedOc, utf8Bytes(serialize(bloatedOc)) / 2)
    ).toBeNull();
  });
});

describe("planShrinkPush", () => {
  // A realistically sized remainder (> 1 kB), so "clears the 50% rule" is not
  // swallowed by the safety margin.
  const agents = {
    list: Array.from({ length: 12 }, (_, i) => ({ id: `agent-${i}`, name: `Agent ${i}` })),
  };
  const target = serialize(config({ anthropic }, { agents }));
  const ocConfig = config({ anthropic, acme: provider(40) });
  const ocBaselineBytes = utf8Bytes(serialize(ocConfig));

  it("sends a step while the target would still trip OpenClaw's 50% rule", () => {
    const plan = planShrinkPush({ target, ocConfig, ocBaselineBytes, offset: 0 })!;
    expect(plan.isStep).toBe(true);
    expect(utf8Bytes(plan.payload)).toBeGreaterThanOrEqual(Math.floor(ocBaselineBytes * 0.5));
  });

  it("sends the target once it clears the 50% rule against OpenClaw's baseline", () => {
    expect(utf8Bytes(target)).toBeGreaterThan(1024);
    const plan = planShrinkPush({
      target,
      ocConfig,
      ocBaselineBytes: utf8Bytes(target) + 100,
      offset: 0,
    })!;
    expect(plan).toEqual({ payload: target, isStep: false });
  });

  it("honours the calibration offset between Pinchy's bytes and OpenClaw's", () => {
    // OpenClaw's output for our payload is 400 bytes larger than ours (meta
    // stamps): a target that is just under half in Pinchy's count clears it in
    // OpenClaw's.
    const baseline = 2 * utf8Bytes(target) + 200;
    expect(planShrinkPush({ target, ocConfig, ocBaselineBytes: baseline, offset: 0 })!.isStep).toBe(
      true
    );
    expect(
      planShrinkPush({ target, ocConfig, ocBaselineBytes: baseline, offset: 400 })!.isStep
    ).toBe(false);
  });

  it("returns null when no step can explain the shrink", () => {
    expect(
      planShrinkPush({
        target,
        ocConfig: config({ anthropic }),
        ocBaselineBytes: 50_000,
        offset: 0,
      })
    ).toBeNull();
    expect(
      planShrinkPush({ target, ocConfig: undefined, ocBaselineBytes: 50_000, offset: 0 })
    ).toBe(null);
  });
});

describe("expectsSizeDropRefusal", () => {
  // OpenClaw compares UTF-8 BYTES (floor(OLD * 0.5), OLD = its current file);
  // JavaScript's `length` counts UTF-16 code units. A model name in CJK is one
  // unit and three bytes, so a char-count comparison misses refusals OpenClaw
  // will make — and then the push takes the file fallback for the shrink.
  const pad = (n: number) => JSON.stringify({ models: { providers: { p: "x".repeat(n) } } });

  it("compares UTF-8 bytes, not UTF-16 code units", () => {
    const existing = JSON.stringify({ names: "模型".repeat(1000) }); // ~2k units, ~6k bytes
    const next = pad(1500);
    // Precondition: by `length` the payload is more than half; by bytes, far less.
    expect(next.length).toBeGreaterThan(existing.length * 0.5);
    expect(utf8Bytes(next)).toBeLessThan(Math.floor(utf8Bytes(existing) * 0.5));
    expect(expectsSizeDropRefusal(existing, next)).toBe(true);
  });

  it("errs towards expecting a refusal just above OpenClaw's threshold (meta stamp, re-serialization)", () => {
    const existing = pad(20_000);
    const justAbove = pad(Math.floor(utf8Bytes(existing) * 0.5) + 50 - 40);
    expect(utf8Bytes(justAbove)).toBeGreaterThanOrEqual(Math.floor(utf8Bytes(existing) * 0.5));
    expect(expectsSizeDropRefusal(existing, justAbove)).toBe(true);
  });

  it("does not expect a refusal for a modest shrink", () => {
    const existing = pad(20_000);
    expect(expectsSizeDropRefusal(existing, pad(15_000))).toBe(false);
  });
});
