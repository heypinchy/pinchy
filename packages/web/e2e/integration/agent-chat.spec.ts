// packages/web/e2e/integration/agent-chat.spec.ts
import { test, expect } from "@playwright/test";
import type { Page } from "@playwright/test";
import {
  FAKE_OLLAMA_CONTEXT_SAVE_USER_TOOL_TRIGGER,
  FAKE_OLLAMA_DOMAIN_LOCK_TOOL_TRIGGER,
  FAKE_OLLAMA_FILES_LS_TOOL_TRIGGER,
  FAKE_OLLAMA_FILES_READ_DOCX_TOOL_TRIGGER,
  FAKE_OLLAMA_GENERATE_FILE_TOOL_TRIGGER,
  FAKE_OLLAMA_KNOWLEDGE_SEARCH_TOOL_TRIGGER,
  FAKE_OLLAMA_RESPONSE,
} from "../shared/fake-ollama/fake-ollama-server";
import {
  pollAuditForEvent,
  pollAuditForTool,
  waitForOpenClawStable,
  waitForAgentDispatchable,
  ensureAgentDispatchable,
} from "../shared/dispatch-probe";
import { login, getSmithersAgentId, waitForOpenClawConnected } from "./helpers";

test.describe("Agent chat — full integration", () => {
  async function login(page: Page) {
    // Run setup wizard (creates admin + Smithers)
    const setup = await page.request.post("/api/setup", {
      data: {
        name: "Integration Admin",
        email: "admin@integration.local",
        password: "integration-password-123",
      },
    });
    expect([201, 403]).toContain(setup.status()); // 403 = already set up

    await page.goto("/login");
    await page.getByLabel(/email/i).fill("admin@integration.local");
    await page.getByLabel("Password", { exact: true }).fill("integration-password-123");
    await page.getByRole("button", { name: /sign in/i }).click();
    await expect(page).toHaveURL(/\/chat\//, { timeout: 15000 });
  }

  async function getSmithersAgentId(page: Page) {
    const agentsRes = await page.request.get("/api/agents");
    expect(agentsRes.status()).toBe(200);
    const agents = await agentsRes.json();
    const smithers = agents.find((a: { name: string }) => a.name === "Smithers");
    expect(smithers).toBeTruthy();
    return smithers.id as string;
  }

  async function waitForOpenClawConnected(page: Page, timeoutMs = 120000) {
    const connectDeadline = Date.now() + timeoutMs;
    let connectedSince: number | null = null;
    while (Date.now() < connectDeadline) {
      const health = await page.request.get("/api/health/openclaw");
      const data = await health.json();
      if (data.connected) {
        connectedSince ??= Date.now();
        if (Date.now() - connectedSince >= 5000) return;
      } else {
        connectedSince = null;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`OpenClaw did not connect within ${timeoutMs}ms`);
  }

  test("Pinchy agent responds to messages via OpenClaw", async ({ page }) => {
    // 1. Login
    await login(page);

    // 2. Use Smithers (created during setup) — already in OpenClaw config at startup,
    // no hot-reload required. Testing hot-reload reliability is an infrastructure
    // concern; the config-schema unit test ensures the schema stays valid.
    //
    // Smithers is the Pinchy onboarding agent. Its config wires up three internal plugins:
    //   - pinchy-context: saves user/org context gathered during the onboarding interview
    //   - pinchy-docs: reads platform documentation on demand so Smithers answers
    //                  questions about Pinchy from the live docs
    //   - pinchy-audit: logs every tool execution to the Pinchy audit trail
    const agentId = await getSmithersAgentId(page);

    // 3. Navigate to the agent's chat page
    await page.goto(`/chat/${agentId}`);
    await expect(page).toHaveURL(`/chat/${agentId}`, { timeout: 10000 });

    // 4. Wait for OpenClaw to connect (Smithers is already in the config)
    await waitForOpenClawConnected(page);

    // 5. Wait for the chat input to appear
    const input = page.getByPlaceholder(/send a message/i);
    await expect(input).toBeVisible({ timeout: 10000 });

    // 6. Send a message
    await input.fill("Hello, are you there?");
    await input.press("Enter");

    // 7. Verify the fake Ollama response appears
    await expect(page.getByText(FAKE_OLLAMA_RESPONSE)).toBeVisible({
      timeout: 30000,
    });
  });

  test("PDF attachment is accepted, persisted, and logged in the audit trail", async ({ page }) => {
    await login(page);
    const agentId = await getSmithersAgentId(page);
    await page.goto(`/chat/${agentId}`);
    await waitForOpenClawConnected(page);

    const input = page.getByPlaceholder(/send a message/i);
    await expect(input).toBeVisible({ timeout: 10000 });

    // Minimal valid PDF — %PDF- magic bytes are enough for file-type@22 detection
    const minimalPdf = Buffer.from(
      "%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n" +
        "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
        "3 0 obj<</Type/Page/MediaBox[0 0 3 3]>>endobj\n" +
        "xref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n" +
        "0000000058 00000 n \n0000000115 00000 n \n" +
        "trailer<</Size 4/Root 1 0 R>>\nstartxref\n190\n%%EOF"
    );

    // Click the attachment button and set the file via the native file chooser
    const [fileChooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.locator(".aui-composer-add-attachment").click(),
    ]);
    await fileChooser.setFiles([
      {
        name: "test-document.pdf",
        mimeType: "application/pdf",
        buffer: minimalPdf,
      },
    ]);

    // Wait for the upload chip to flip to ready (CheckCircle, text-green-600).
    // Without this, the WS frame can be sent before POST /uploads finishes —
    // the message goes through without attachmentIds and no file.upload.attached
    // audit event fires, making this test race-flaky.
    const readyChip = page
      .locator(".text-green-600")
      .locator("xpath=ancestor::*[@class and contains(@class,'rounded-lg')]")
      .first();
    await expect(readyChip).toBeVisible({ timeout: 20000 });

    // Send a message alongside the PDF
    await input.fill("What does this document say?");
    await page.keyboard.press("Enter");

    // The fake Ollama responds regardless of attachment content. Use .first()
    // because the response may appear in both the streaming chunk render and
    // the canonical history reconcile within the test window.
    await expect(page.getByText(FAKE_OLLAMA_RESPONSE).first()).toBeVisible({ timeout: 30000 });

    // Verify the two-phase upload audit chain was written:
    //  - file.upload.staged on POST /uploads
    //  - file.upload.attached on send-time materialization
    // Detail shape is flat (filename / mimeType on the entry itself) — the
    // legacy `detail.attachment.{filename,detectedMimeType}` shape went away
    // with the rewrite.
    const deadline = Date.now() + 15000;
    let foundStaged = false;
    let foundAttached = false;
    while (Date.now() < deadline) {
      const stagedRes = await page.request.get("/api/audit?eventType=file.upload.staged&limit=10");
      expect(stagedRes.status()).toBe(200);
      const staged = await stagedRes.json();
      foundStaged = staged.entries.some(
        (entry: {
          resource: string | null;
          outcome: string | null;
          detail: { filename?: string; mimeType?: string } | null;
        }) =>
          entry.resource === `agent:${agentId}` &&
          entry.outcome === "success" &&
          entry.detail?.filename === "test-document.pdf" &&
          entry.detail?.mimeType === "application/pdf"
      );

      const attachedRes = await page.request.get(
        "/api/audit?eventType=file.upload.attached&limit=10"
      );
      expect(attachedRes.status()).toBe(200);
      const attached = await attachedRes.json();
      foundAttached = attached.entries.some(
        (entry: { outcome: string | null; detail: { filename?: string } | null }) =>
          entry.outcome === "success" && entry.detail?.filename === "test-document.pdf"
      );

      if (foundStaged && foundAttached) break;
      await new Promise((r) => setTimeout(r, 500));
    }

    expect(foundStaged).toBe(true);
    expect(foundAttached).toBe(true);
  });

  test("Domain Lock allows OpenClaw tool calls to write audit entries", async ({ page }) => {
    await login(page);
    const agentId = await getSmithersAgentId(page);

    const lockRes = await page.request.post("/api/settings/domain", {
      headers: {
        Origin: "https://localhost:7779",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "localhost:7779",
      },
    });
    expect(lockRes.status()).toBe(200);

    try {
      await page.goto(`/chat/${agentId}`);
      await waitForOpenClawConnected(page);

      const input = page.getByPlaceholder(/send a message/i);
      await expect(input).toBeVisible({ timeout: 10000 });
      await input.fill(`${FAKE_OLLAMA_DOMAIN_LOCK_TOOL_TRIGGER}: What Pinchy docs exist?`);
      await input.press("Enter");

      // Assert on the audit entry, NOT the streamed reply text. This test's
      // contract is its name — "tool calls write audit entries" — and the
      // `tool.docs_list` entry can only exist if OpenClaw fully dispatched the
      // tool, so it's a strictly stronger signal than "the reply rendered".
      //
      // The previous `getByText(...).toBeVisible()` gate on the streamed reply
      // was a CI-only flake (failed on main too — run 26644436880 — on a no-op
      // commit): under CI load the browser intermittently didn't paint the
      // second-round stream within 30 s, even though the server-side dispatch +
      // audit had already succeeded. The sibling pinchy-context probe below
      // asserts purely on the audit API and is reliable; we match that. UI
      // rendering of replies is covered separately by "Pinchy agent responds to
      // messages via OpenClaw". (#448)
      const deadline = Date.now() + 30000;
      let foundAuditEntry = false;
      while (Date.now() < deadline) {
        const auditRes = await page.request.get("/api/audit?eventType=tool.docs_list&limit=10");
        expect(auditRes.status()).toBe(200);
        const audit = await auditRes.json();
        foundAuditEntry = audit.entries.some(
          (entry: {
            resource: string | null;
            outcome: string | null;
            detail: { toolName?: string } | null;
          }) =>
            entry.resource === `agent:${agentId}` &&
            entry.outcome === "success" &&
            entry.detail?.toolName === "docs_list"
        );
        if (foundAuditEntry) break;
        await new Promise((r) => setTimeout(r, 500));
      }

      expect(foundAuditEntry).toBe(true);
    } finally {
      await page.request.delete("/api/settings/domain");
    }
  });
});

// ── Plugin behavior: pinchy-context ─────────────────────────────────────────
// Proves pinchy-context loaded correctly and registerTool() worked end-to-end.
// Smithers is the personal onboarding agent and has pinchy_save_user_context
// in its allowed tools by default — no agent creation needed.
test.describe("Plugin behavior — pinchy-context", () => {
  test("pinchy_save_user_context dispatches via fake-LLM and writes audit entry", async ({
    page,
  }) => {
    await login(page);
    const agentId = await getSmithersAgentId(page);
    await page.goto(`/chat/${agentId}`);
    await waitForOpenClawConnected(page);

    const input = page.getByPlaceholder(/send a message/i);
    await expect(input).toBeVisible({ timeout: 10000 });
    await input.fill(`${FAKE_OLLAMA_CONTEXT_SAVE_USER_TOOL_TRIGGER}: save my context`);
    await input.press("Enter");

    const deadline = Date.now() + 30000;
    let found = false;
    while (Date.now() < deadline) {
      const res = await page.request.get(
        "/api/audit?eventType=tool.pinchy_save_user_context&limit=10"
      );
      expect(res.status()).toBe(200);
      const audit = await res.json();
      found = audit.entries.some(
        (entry: { resource: string | null; detail: { toolName?: string } | null }) =>
          entry.resource === `agent:${agentId}` &&
          entry.detail?.toolName === "pinchy_save_user_context"
      );
      if (found) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(found).toBe(true);
  });
});

// ── Plugin behavior: pinchy-files ────────────────────────────────────────────
// Proves pinchy-files loaded correctly and registerTool() worked end-to-end.
//
// Reuses the existing Smithers agent (already has its workspace + agent
// directory created by the setup wizard) and temporarily grants it
// pinchy_ls / pinchy_read plus a /data allow-list via PATCH. Creating a brand
// new agent here would hit EACCES because the integration suite bind-mounts
// /tmp/pinchy-integration-openclaw into OpenClaw (root in container) while
// Pinchy runs on the host as a non-root user — mkdir of a new
// agents/<UUID>/agent subdir then fails. The probe's purpose is only to prove
// registerTool() fires + the audit hook posts; the agent identity does not
// matter, so reuse is the simpler, more robust path.
//
// SKIPPED (tracked in #427): reusing Smithers fails — PATCH allowedTools
// on a personal agent returns 400 ("Cannot change permissions for personal
// agents"). The pre-#196 /tmp-ownership blocker on the create-new-agent
// path is gone (the integration stack now runs Pinchy in a container with
// uid 999 matching production), but the personal-agent permission rule
// still prevents the easier reuse path. Re-enable once Pinchy supports either
// (a) creating a shared agent via API for tests, or (b) overriding the
// permissions guard for the integration admin.
//
// This block is kept for the work #427 will do, NOT as coverage: since #834
// the plugin-tool-coverage guard drops matches inside skipped blocks, so the
// `pinchy_ls` reference below counts for nothing. (It used to count, and the
// comment here used to say so — a guard a never-running test satisfies
// reports on a string, not on a test.) pinchy-files' real dispatch coverage
// is the running `pinchy_generate_file` probe further down this file and the
// `pinchy_read` probe in upload-and-send.spec.ts.
test.describe("Plugin behavior — pinchy-files", () => {
  test.skip("pinchy_ls dispatches via fake-LLM and writes audit entry", async ({ page }) => {
    await login(page);
    const agentId = await getSmithersAgentId(page);

    const beforeRes = await page.request.get(`/api/agents/${agentId}`);
    expect(beforeRes.status()).toBe(200);
    const before = (await beforeRes.json()) as {
      allowedTools: string[] | null;
      pluginConfig: Record<string, unknown> | null;
    };
    const originalAllowedTools = before.allowedTools ?? [];
    const originalPluginConfig = before.pluginConfig ?? null;

    const patchRes = await page.request.patch(`/api/agents/${agentId}`, {
      data: {
        allowedTools: [...new Set([...originalAllowedTools, "pinchy_ls", "pinchy_read"])],
        pluginConfig: {
          ...(originalPluginConfig ?? {}),
          "pinchy-files": { allowed_paths: ["/data"] },
        },
      },
    });
    expect(patchRes.status()).toBe(200);

    try {
      await waitForOpenClawConnected(page);

      await page.goto(`/chat/${agentId}`);
      await expect(page).toHaveURL(`/chat/${agentId}`, { timeout: 10000 });

      const input = page.getByPlaceholder(/send a message/i);
      await expect(input).toBeVisible({ timeout: 10000 });
      await input.fill(`${FAKE_OLLAMA_FILES_LS_TOOL_TRIGGER}: list knowledge base files`);
      await input.press("Enter");

      const deadline = Date.now() + 30000;
      let found = false;
      while (Date.now() < deadline) {
        const res = await page.request.get("/api/audit?eventType=tool.pinchy_ls&limit=10");
        expect(res.status()).toBe(200);
        const audit = await res.json();
        found = audit.entries.some(
          (entry: { resource: string | null; detail: { toolName?: string } | null }) =>
            entry.resource === `agent:${agentId}` && entry.detail?.toolName === "pinchy_ls"
        );
        if (found) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(found).toBe(true);
    } finally {
      await page.request.patch(`/api/agents/${agentId}`, {
        data: {
          allowedTools: originalAllowedTools,
          pluginConfig: originalPluginConfig,
        },
      });
    }
  });

  // Skipped (tracked in #427) for the same reasons as pinchy_ls above, and
  // likewise NOT counted as coverage since #834. The .docx extraction it
  // would exercise is covered by docx-extract.test.ts and the pinchy_read
  // DOCX integration block in pinchy-files/index.test.ts.
  test.skip("pinchy_read dispatches on .docx via fake-LLM and writes audit entry", async ({
    page,
  }) => {
    await login(page);
    const agentId = await getSmithersAgentId(page);

    const beforeRes = await page.request.get(`/api/agents/${agentId}`);
    expect(beforeRes.status()).toBe(200);
    const before = (await beforeRes.json()) as {
      allowedTools: string[] | null;
      pluginConfig: Record<string, unknown> | null;
    };
    const originalAllowedTools = before.allowedTools ?? [];
    const originalPluginConfig = before.pluginConfig ?? null;

    const patchRes = await page.request.patch(`/api/agents/${agentId}`, {
      data: {
        allowedTools: [...new Set([...originalAllowedTools, "pinchy_ls", "pinchy_read"])],
        pluginConfig: {
          ...(originalPluginConfig ?? {}),
          "pinchy-files": { allowed_paths: ["/data"] },
        },
      },
    });
    expect(patchRes.status()).toBe(200);

    try {
      await waitForOpenClawConnected(page);

      await page.goto(`/chat/${agentId}`);
      await expect(page).toHaveURL(`/chat/${agentId}`, { timeout: 10000 });

      const input = page.getByPlaceholder(/send a message/i);
      await expect(input).toBeVisible({ timeout: 10000 });
      await input.fill(`${FAKE_OLLAMA_FILES_READ_DOCX_TOOL_TRIGGER}: read the briefing docx`);
      await input.press("Enter");

      const deadline = Date.now() + 30000;
      let found = false;
      while (Date.now() < deadline) {
        const res = await page.request.get("/api/audit?eventType=tool.pinchy_read&limit=10");
        expect(res.status()).toBe(200);
        const audit = await res.json();
        found = audit.entries.some(
          (entry: { resource: string | null; detail: { toolName?: string } | null }) =>
            entry.resource === `agent:${agentId}` && entry.detail?.toolName === "pinchy_read"
        );
        if (found) break;
        await new Promise((r) => setTimeout(r, 500));
      }
      expect(found).toBe(true);
    } finally {
      await page.request.patch(`/api/agents/${agentId}`, {
        data: {
          allowedTools: originalAllowedTools,
          pluginConfig: originalPluginConfig,
        },
      });
    }
  });
});

// ── Plugin behavior: pinchy-knowledge ────────────────────────────────────────
// DISPATCH-COVERAGE ONLY. Proves the pinchy-knowledge plugin loaded into
// OpenClaw, its registerTool("knowledge_search") took effect, the tool is
// callable, Pinchy's internal POST /api/internal/knowledge/search route is
// reached, and a `tool.knowledge_search` audit row fires end-to-end.
//
// The probe agent is granted knowledge_search but NO pinchy-files
// `allowed_paths`, so the route resolves `allowedPaths = []` and `retrieve()`
// short-circuits to `[]` WITHOUT ever calling the embedder — the fake-ollama
// server needs no /api/embed support. The tool returns "No matching passages
// found" with a success outcome, which is exactly the audit signal this guard
// needs. The REAL data path (ingested docs, RRF ranking, citations, page
// links) is verified by Task 14's end-to-end check, not here.
//
// Uses a fresh SHARED custom agent because Smithers is personal and PATCH
// allowedTools on a personal agent returns 400 ("Cannot change permissions
// for personal agents", #427); a custom shared agent accepts the grant.
test.describe.serial("Plugin behavior — pinchy-knowledge", () => {
  let agentId: string;

  test.beforeAll(async ({ browser }) => {
    // The config-regen wait — plus recovery from OC's hardcoded config.apply
    // rate limit (a toggle + extra stability waits) — can far exceed the 120 s
    // per-test default; give the setup hook its own generous budget so the
    // dispatch test stays focused. `ensureAgentDispatchable` self-bounds to
    // ~360 s, so this 420 s budget leaves margin for its own informative
    // give-up error to surface instead of a bare Playwright timeout.
    test.setTimeout(420_000);
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await login(page);

      // Name must stay <=30 chars (agent-name schema cap): "KB-Dispatch-"
      // (12) + a 13-digit epoch = 25, safely under the limit — a bare
      // `KnowledgeDispatch-${Date.now()}` was 31 and 400'd here.
      const createRes = await page.request.post("/api/agents", {
        data: { name: `KB-Dispatch-${Date.now()}`, templateId: "custom" },
      });
      expect(createRes.status(), await createRes.text()).toBe(201);
      agentId = ((await createRes.json()) as { id: string }).id;

      // Grant knowledge_search and NOTHING else — crucially no pinchy-files
      // allowed_paths, so the route's allowedPaths stays [] (clean
      // empty-success path, no embedder needed).
      const patchRes = await page.request.patch(`/api/agents/${agentId}`, {
        data: { allowedTools: ["knowledge_search"] },
      });
      expect(patchRes.status(), await patchRes.text()).toBe(200);

      // Wait for OC to settle after the create+PATCH regens, then confirm the
      // new agent is actually in OC's runtime agents.list before dispatching —
      // with recovery from OC's hardcoded config.apply rate limit
      // (heypinchy/pinchy#901).
      await ensureAgentDispatchable({
        agentId,
        allowedTools: ["knowledge_search"],
        fetchHealth: async () => {
          const r = await page.request.get("/api/health/openclaw");
          return { ok: r.ok(), json: () => r.json() };
        },
        fetchDispatch: async (id) => {
          const r = await page.request.get(`/api/health/openclaw?agentId=${id}`);
          return { ok: r.ok(), json: () => r.json() };
        },
        setAllowedTools: async (tools) => {
          const r = await page.request.patch(`/api/agents/${agentId}`, {
            data: { allowedTools: tools },
          });
          expect(r.status(), await r.text()).toBe(200);
        },
      });
    } finally {
      await context.close();
    }
  });

  test.afterAll(async ({ browser }) => {
    if (!agentId) return;
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await login(page);
      await page.request.delete(`/api/agents/${agentId}`);
    } finally {
      await context.close();
    }
  });

  test("knowledge_search dispatches via fake-LLM and writes audit entry", async ({
    page,
  }, testInfo) => {
    testInfo.setTimeout(180_000);
    await login(page);

    await page.goto(`/chat/${agentId}`);
    await expect(page).toHaveURL(`/chat/${agentId}`, { timeout: 10_000 });

    const input = page.getByPlaceholder(/send a message/i);
    await expect(input).toBeVisible({ timeout: 10_000 });
    await input.fill(`${FAKE_OLLAMA_KNOWLEDGE_SEARCH_TOOL_TRIGGER}: search the knowledge base`);
    await input.press("Enter");

    const found = await pollAuditForTool(page, {
      toolName: "knowledge_search",
      agentId,
      deadlineMs: 160_000,
    });
    expect(found).toBe(true);
  });
});

// ── Plugin behavior: pinchy-files generate_file (#788) ──────────────────────
// DISPATCH + DELIVERY COVERAGE. Proves pinchy_generate_file registered,
// dispatched, wrote its output under the agent's workbench, AND that the file
// round-trips end to end through the #703 delivery path as a downloadable
// artifact — not just that the tool ran.
//
// Uses a fresh SHARED custom agent, same reasoning as the pinchy-knowledge
// block above: Smithers is personal and PATCH allowedTools 400s on personal
// agents ("Cannot change permissions for personal agents", #427).
//
// Only `pinchy_write` needs to be granted. build.ts gates pinchy-files'
// `write_paths` (which includes the workbench zone) on
// `allowedTools.includes("pinchy_write")` alone (build.ts:579-606), and
// pinchy_generate_file's own registerTool context (index.ts) requires a
// `.../workbench` write path to exist before the tool becomes available at
// all. OpenClaw's per-agent `tools.allow` names every Pinchy plugin tool for
// every agent (tool-registry.ts computeAllowedTools — only the memory built-ins
// vary, on the `pinchy_memory` grant), so pinchy_generate_file never needs to
// appear in allowedTools itself.
test.describe.serial("Plugin behavior — pinchy-files generate_file", () => {
  let agentId: string;

  test.beforeAll(async ({ browser }) => {
    // The config-regen wait can exceed the 120 s per-test default; give the
    // setup hook its own generous budget so the dispatch test stays focused.
    test.setTimeout(300_000);
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await login(page);

      // Name must stay <=30 chars (agent-name schema cap).
      const createRes = await page.request.post("/api/agents", {
        data: { name: `GenFileDispatch-${Date.now()}`, templateId: "custom" },
      });
      expect(createRes.status(), await createRes.text()).toBe(201);
      agentId = ((await createRes.json()) as { id: string }).id;

      const patchRes = await page.request.patch(`/api/agents/${agentId}`, {
        data: { allowedTools: ["pinchy_write"] },
      });
      expect(patchRes.status(), await patchRes.text()).toBe(200);

      // Wait for OC to settle after the create+PATCH regens, then confirm the
      // new agent is actually in OC's runtime agents.list before dispatching.
      await waitForOpenClawStable(async () => {
        const r = await page.request.get("/api/health/openclaw");
        return { ok: r.ok(), json: () => r.json() };
      });
      await waitForAgentDispatchable(
        async (id) => {
          const r = await page.request.get(`/api/health/openclaw?agentId=${id}`);
          return { ok: r.ok(), json: () => r.json() };
        },
        agentId,
        { deadlineMs: 120_000 }
      );
    } finally {
      await context.close();
    }
  });

  test.afterAll(async ({ browser }) => {
    if (!agentId) return;
    const context = await browser.newContext();
    const page = await context.newPage();
    try {
      await login(page);
      await page.request.delete(`/api/agents/${agentId}`);
    } finally {
      await context.close();
    }
  });

  test("pinchy_generate_file dispatches, succeeds, and the file downloads via the #703 delivery route", async ({
    page,
  }, testInfo) => {
    testInfo.setTimeout(300_000);
    await login(page);

    await page.goto(`/chat/${agentId}`);
    await expect(page).toHaveURL(`/chat/${agentId}`, { timeout: 10_000 });

    const input = page.getByPlaceholder(/send a message/i);
    await expect(input).toBeVisible({ timeout: 10_000 });
    await input.fill(`${FAKE_OLLAMA_GENERATE_FILE_TOOL_TRIGGER}: generate a csv export`);
    await input.press("Enter");

    const found = await pollAuditForTool(page, {
      toolName: "pinchy_generate_file",
      agentId,
      deadlineMs: 160_000,
    });
    expect(found).toBe(true);

    // outcome=success, not merely a row existing: a validation error inside
    // generateFile (or a failed write/chown) still emits an audited row, just
    // with outcome=failure — see the odoo ref-tool dispatch probes for the
    // same reasoning.
    const entry = await pollAuditForEvent(page, {
      eventType: "tool.pinchy_generate_file",
      predicate: (e) => e.resource === `agent:${agentId}`,
      deadlineMs: 30_000,
    });
    expect(entry.outcome).toBe("success");

    // Delivery round-trip (#703): deliverRunArtifacts polls artifacts.list
    // AFTER the run completes and writes the agent_delivered_files grant
    // asynchronously, so the download may not be authorized the instant the
    // tool's own audit row lands — poll until the serve route 200s.
    const deadline = Date.now() + 30_000;
    let downloadOk = false;
    while (Date.now() < deadline) {
      const res = await page.request.get(`/api/agents/${agentId}/artifacts/e2e-export.csv`);
      if (res.status() === 200) {
        expect(res.headers()["content-type"]).toContain("text/csv");
        // The RESOLVED header off a real Next.js server, not the one the route
        // handler asked for. next.config.ts's `/(.*)` rule sets
        // X-Frame-Options: DENY and OVERRIDES the handler's SAMEORIGIN, so
        // without a per-route relaxation in next.config.ts this route serves
        // perfect bytes that the browser then refuses to embed
        // (net::ERR_BLOCKED_BY_RESPONSE → blank PDF viewer). Asserting it here,
        // against the production image, is the only layer that sees the value
        // a user's browser actually gets.
        //
        // Limit worth knowing: this artifact is a CSV, so a pass proves the
        // header, not that an <embed> renders. Nothing in CI drives the PDF
        // lightbox end to end — that was verified by hand when the defect was
        // reproduced.
        expect(res.headers()["x-frame-options"]).toBe("SAMEORIGIN");
        downloadOk = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(downloadOk).toBe(true);

    // The chip itself (#1298): a CSV has no viewer, so the chip must be the
    // download — and the model's `MEDIA:<path>` line must not reach the reply.
    // Checked live, then again after a reload, where the text comes from
    // history and the chip from the delivery grant.
    //
    // "File generated: …" is also the only check that the plugin knew it was in
    // the web chat: the fake model says it only when the tool result reported a
    // delivery. That hangs on the channel the real OpenClaw gives a Pinchy run,
    // which no unit test with a hand-written ctx can see.
    for (const phase of ["live", "reload"] as const) {
      if (phase === "reload") await page.reload();
      const chip = page.getByRole("link", { name: "Download e2e-export.csv" });
      await expect(chip, phase).toBeVisible({ timeout: 30_000 });
      await expect(chip, phase).toHaveAttribute(
        "href",
        `/api/agents/${agentId}/artifacts/e2e-export.csv`
      );
      await expect(page.getByText("File generated: coverage probe complete."), phase).toBeVisible();
      await expect(page.getByText("MEDIA:", { exact: false }), phase).toHaveCount(0);
      const [download] = await Promise.all([page.waitForEvent("download"), chip.click()]);
      expect(download.suggestedFilename(), phase).toBe("e2e-export.csv");
    }
  });
});

// ── Plugin behavior: pinchy-approvals ────────────────────────────────────────
// Proves the pinchy-approvals before_tool_call gate loaded and enforces the
// per-agent confirmation policy end-to-end: a tool an admin marked as
// "require confirmation" is BLOCKED (no tool.<name> dispatch) and instead
// produces an approval.requested record; the acting user can then approve it
// via the decision route (approval.granted). Mirrors the pinchy-files probe:
// gate pinchy_ls on Smithers, trigger it, assert the audit lifecycle.
test.describe("Plugin behavior — pinchy-approvals", () => {
  test("a gated tool is blocked into an approval request the user can grant", async ({ page }) => {
    await login(page);
    const agentId = await getSmithersAgentId(page);

    const beforeRes = await page.request.get(`/api/agents/${agentId}`);
    expect(beforeRes.status()).toBe(200);
    const before = (await beforeRes.json()) as {
      pluginConfig: Record<string, unknown> | null;
    };
    const originalPluginConfig = before.pluginConfig ?? null;

    // Gate an existing Smithers tool via a pluginConfig-ONLY patch. Smithers is a
    // personal agent — the route blocks `allowedTools` changes on personal agents,
    // but a pluginConfig change is allowed. pinchy_save_user_context is already in
    // Smithers' default tools (the pinchy-context probe above proves it dispatches),
    // so no allowedTools change and no agent creation is needed. Restored in the
    // finally block below.
    const patchRes = await page.request.patch(`/api/agents/${agentId}`, {
      data: {
        pluginConfig: {
          ...(originalPluginConfig ?? {}),
          "pinchy-approvals": { confirmTools: ["pinchy_save_user_context"] },
        },
      },
    });
    expect(patchRes.status(), await patchRes.text()).toBe(200);

    try {
      await waitForOpenClawConnected(page);
      await page.goto(`/chat/${agentId}`);
      await expect(page).toHaveURL(`/chat/${agentId}`, { timeout: 10000 });

      const input = page.getByPlaceholder(/send a message/i);
      await expect(input).toBeVisible({ timeout: 10000 });
      await input.fill(`${FAKE_OLLAMA_CONTEXT_SAVE_USER_TOOL_TRIGGER}: save my context`);
      await input.press("Enter");

      // The gate blocks the call and records approval.requested for this agent.
      const requested = await pollAuditForEvent(page, {
        eventType: "approval.requested",
        predicate: (e) => {
          const detail = e.detail as { toolName?: string; request?: { id?: string } } | null;
          return (
            detail?.toolName === "pinchy_save_user_context" &&
            typeof detail?.request?.id === "string"
          );
        },
        deadlineMs: 30000,
      });
      const requestId = (requested.detail as { request: { id: string } }).request.id;

      // The acting user grants their own pending confirmation — immediately,
      // and deliberately so. `approval.requested` is written from inside
      // gate-check, so this decision can reach the route before OpenClaw's
      // approval broadcast reaches Pinchy. Do not "stabilise" this by waiting
      // first: that window is the thing under test, and closing it is the
      // route's job (`awaitApprovalLink`), not the test's.
      const decision = await page.request.post(`/api/approvals/${requestId}/decision`, {
        data: { decision: "approve" },
      });
      // Assert the ROUTE'S OWN ANSWER first, and compare it WHOLE.
      //
      // The route already knows why a decision did not reach the parked call —
      // it puts `resumeError` in this body, one sentence per branch
      // (nothing-waiting / refused / unreachable). This probe used to throw
      // that response away and assert only the audit row's `outcome`, so its
      // one live failure read
      //
      //     Expected: "success"   Received: "failure"
      //
      // and named none of the three. Diagnosing it took the CI gateway log,
      // which is only dumped on failure — so even the comparison against a
      // green run was worthless, because that run had captured nothing.
      //
      // The matcher is the load-bearing part, and `toMatchObject` is the wrong
      // one: it prints the RECEIVED object pruned to the expected keys, so an
      // unexpected `resumeError` never reaches the diff and the failure still
      // reads `resumed: false` and stops there — the same silence, one level
      // down. `toEqual` prints the body as it came, which is the whole point.
      // The status is asserted off the raw text because a non-200 body is
      // `{ error }` and need not be JSON at all.
      const decisionBody = await decision.text();
      expect(decision.status(), decisionBody).toBe(200);
      expect(JSON.parse(decisionBody)).toEqual({ ok: true, status: "approved", resumed: true });

      // The decision is recorded as approval.granted — and `resumed` says it
      // reached the parked call. Asserting only that the row exists would pass
      // just as happily over a run that stays parked until it times out, which
      // is the failure #1132 is about.
      const granted = await pollAuditForEvent(page, {
        eventType: "approval.granted",
        predicate: (e) => e.resource === `approval:${requestId}`,
        deadlineMs: 15000,
      });
      // Same reasoning, same matcher. Named fields rather than the whole detail
      // here, because that object also carries the request, agent, requester,
      // approver, tool name and args digest — values this probe has no business
      // pinning. The three below are the ones the route writes when a resume
      // did not happen, and `toEqual` ignores a key whose value is undefined,
      // so the happy path matches the two-field expectation while a red run
      // prints the reason.
      const grantedDetail = granted.detail as {
        resumed?: boolean;
        resumeReason?: string;
        resumeDetail?: string;
      };
      expect({
        outcome: granted.outcome,
        resumed: grantedDetail.resumed,
        resumeReason: grantedDetail.resumeReason,
        resumeDetail: grantedDetail.resumeDetail,
      }).toEqual({ outcome: "success", resumed: true });

      // The runtime reports back that it let the call through…
      await pollAuditForEvent(page, {
        eventType: "approval.consumed",
        predicate: (e) => e.resource === `approval:${requestId}`,
        deadlineMs: 20000,
      });

      // …and the tool actually runs, in the same turn, with nobody prompting
      // the agent again. This is the whole feature: everything above is
      // bookkeeping about a call that either resumes or does not.
      await pollAuditForTool(page, {
        toolName: "pinchy_save_user_context",
        agentId,
        deadlineMs: 30000,
      });
    } finally {
      await page.request.patch(`/api/agents/${agentId}`, {
        data: { pluginConfig: originalPluginConfig },
      });
    }
  });
});
