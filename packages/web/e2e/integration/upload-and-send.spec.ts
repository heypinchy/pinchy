// packages/web/e2e/integration/upload-and-send.spec.ts
//
// Happy-path E2E: upload a PDF, send it, assert the message bubble uses the
// /api/agents/.../uploads/ URL (never a blob: URL), and assert zero 404s on
// any uploads fetch.
//
// Runs inside the full integration Docker stack (fake Ollama + OpenClaw + DB).
// To run locally: pnpm -C packages/web test:integration --grep "upload and send"
import { test, expect } from "@playwright/test";
import path from "path";
import { login, getSmithersAgentId, waitForOpenClawConnected } from "./helpers";
import {
  FAKE_OLLAMA_RESPONSE,
  FAKE_OLLAMA_PDF_ATTACHMENT_READ_TOOL_TRIGGER,
} from "../shared/fake-ollama/fake-ollama-server";
import { pollAuditForTool } from "../shared/dispatch-probe";

test.describe("upload and send — happy path", () => {
  test("PDF upload chip reaches ready state and message embed uses uploads URL with zero 404s", async ({
    page,
  }) => {
    // ── 1. Monitor for 404s on uploads endpoints before anything loads ────────
    const failedUploadFetches: string[] = [];
    page.on("response", (response) => {
      if (response.url().includes("/uploads/") && response.status() === 404) {
        failedUploadFetches.push(response.url());
      }
    });

    // ── 2. Login and navigate to Smithers ─────────────────────────────────────
    await login(page);
    const agentId = await getSmithersAgentId(page);
    await page.goto(`/chat/${agentId}`);
    await expect(page).toHaveURL(`/chat/${agentId}`, { timeout: 10000 });

    // ── 3. Wait for OpenClaw to be connected ──────────────────────────────────
    await waitForOpenClawConnected(page);

    const input = page.getByLabel("Message input");
    await expect(input).toBeVisible({ timeout: 10000 });

    // ── 4. Click the attachment button and upload test.pdf ────────────────────
    const fixturesDir = path.join(__dirname, "../fixtures");
    const [fileChooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.locator(".aui-composer-add-attachment").click(),
    ]);
    await fileChooser.setFiles(path.join(fixturesDir, "test.pdf"));

    // ── 5. Wait for the upload chip to show a green check (state = ready) ─────
    // The UploadChip renders a CheckCircle (text-green-600) when state = "ready".
    // We locate the chip by the filename text and assert the check icon is present
    // as a sibling. Using the aria-label "Remove upload" button as a stable
    // anchor ensures the chip container is what we found.
    const uploadChipContainer = page.locator('[aria-label="Remove upload"]').locator("..");
    await expect(uploadChipContainer).toBeVisible({ timeout: 15000 });

    // The CheckCircle SVG renders inside the chip only when state is "ready".
    // Lucide renders SVGs with role="img" — we look for the green-600 class.
    // Timeout covers network round-trip to POST /api/agents/.../uploads
    const readyChip = page
      .locator(".text-green-600")
      .locator("xpath=ancestor::*[@class and contains(@class,'rounded-lg')]")
      .first();
    await expect(readyChip).toBeVisible({ timeout: 20000 });

    // ── 6. Send the message ───────────────────────────────────────────────────
    await input.fill("What does this document say?");
    await page.keyboard.press("Enter");

    // ── 7. Wait for the fake Ollama response to THIS message ──────────────────
    // Every integration spec shares one session, so replies with the same text
    // are already on screen from earlier specs: matching the text anywhere
    // passes before this turn has even started, and the next test then presses
    // Enter while the run is still active — which sends nothing. So the newest
    // bubble has to be the reply that follows our own message.
    await expect(page.locator('[data-role="user"]').last()).toContainText(
      "What does this document say?",
      { timeout: 10000 }
    );
    const newestBubble = page.locator('[data-role="user"], [data-role="assistant"]').last();
    await expect(newestBubble).toHaveAttribute("data-role", "assistant", { timeout: 30000 });
    await expect(newestBubble).toContainText(FAKE_OLLAMA_RESPONSE, { timeout: 30000 });
    await expect(page.getByRole("button", { name: "Stop generating" })).toBeHidden({
      timeout: 30000,
    });

    // ── 8. Assert the user message contains the filename ─────────────────────
    // After send the composer chip disappears and the message bubble renders
    // AttachmentPreview / FilePart which shows the filename in the DOM.
    const userMessageRegion = page.locator('[data-role="user"]').last();
    await expect(userMessageRegion.getByText("test.pdf")).toBeVisible({ timeout: 10000 });

    // ── 9. Assert the embed/img in the message uses the uploads API URL ───────
    // AttachmentPreview renders <embed src="/api/agents/.../uploads/test.pdf" ...>
    // for PDFs. We verify the src attribute starts with the expected path so we
    // know the client is not serving a blob: URL from memory.
    const expectedUrlPrefix = `/api/agents/${agentId}/uploads/`;

    // Check <embed> (PDF) or <img> (image) — PDF fixture lands as <embed>
    const embedOrImg = userMessageRegion.locator("embed, img[src*='/uploads/']").first();
    await expect(embedOrImg).toBeAttached({ timeout: 10000 });
    const srcValue = await embedOrImg.getAttribute("src");
    expect(srcValue).toBeTruthy();
    expect(srcValue!.startsWith(expectedUrlPrefix)).toBe(true);
    expect(srcValue!.startsWith("blob:")).toBe(false);

    // ── 10. Assert zero 404s from uploads fetches ─────────────────────────────
    expect(failedUploadFetches).toHaveLength(0);
  });

  // The tool-EXECUTING coverage that was missing and let the v0.5.8 PDF bug
  // ship: an uploaded PDF must be analyzed via `pinchy_read` (pinchy-files' own
  // PDF subsystem), NOT OpenClaw's built-in `pdf` tool — which resolves its
  // model only against the per-agent catalog and fails "Unknown model" for the
  // common (built-in-provider) case. This drives the read end-to-end against
  // real OpenClaw + pinchy-files and asserts the pinchy_read dispatch lands.
  test("uploaded PDF is analyzed via pinchy_read (not OpenClaw's built-in pdf tool)", async ({
    page,
  }) => {
    await login(page);
    const agentId = await getSmithersAgentId(page);
    await page.goto(`/chat/${agentId}`);
    await expect(page).toHaveURL(`/chat/${agentId}`, { timeout: 10000 });
    await waitForOpenClawConnected(page);

    const input = page.getByLabel("Message input");
    await expect(input).toBeVisible({ timeout: 10000 });

    const fixturesDir = path.join(__dirname, "../fixtures");
    const [fileChooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.locator(".aui-composer-add-attachment").click(),
    ]);
    await fileChooser.setFiles(path.join(fixturesDir, "test.pdf"));

    const readyChip = page
      .locator(".text-green-600")
      .locator("xpath=ancestor::*[@class and contains(@class,'rounded-lg')]")
      .first();
    await expect(readyChip).toBeVisible({ timeout: 20000 });

    await input.fill(`${FAKE_OLLAMA_PDF_ATTACHMENT_READ_TOOL_TRIGGER}: summarize the attached PDF`);
    // Enter sends nothing while a run is active (Stop replaces Send).
    await expect(page.getByRole("button", { name: "Send message" })).toBeEnabled({
      timeout: 30000,
    });
    await page.keyboard.press("Enter");

    // The decisive assertion: a tool.pinchy_read audit for this agent — proving
    // the uploaded PDF was read via pinchy_read on the real stack. With the old
    // routing the agent was told to use the `pdf` tool, which fails to resolve.
    const found = await pollAuditForTool(page, { toolName: "pinchy_read", agentId });
    expect(found).toBe(true);
  });

  // The coverage gap that let the paste regression ship: the file-picker path
  // above was re-wired onto the two-phase upload pipeline in #342 and stayed
  // green, while paste — a first-class feature since 9fbb91e3c — silently
  // broke, because no spec ever exercised it. Cmd+V and right-click → Paste
  // both deliver the same native `paste` event with the bitmap in
  // `clipboardData.files`, so dispatching that event covers both, against real
  // Chromium rather than a jsdom approximation of the clipboard.
  //
  // Scope: this stops at the ready chip and deliberately does NOT send. Once
  // `addPendingUpload` has the file, paste and the file picker are the same
  // code — the upload → send → uploads-URL half is already covered by the
  // happy path above, and re-asserting it here would buy nothing. It would
  // also cost: every integration spec shares ONE OpenClaw session, so a second
  // producer of fake-ollama's generic reply pollutes the specs that assert on
  // it (agent-chat.spec.ts). The regression lives entirely in whether a paste
  // reaches the pipeline at all, which is exactly what the chip proves.
  test("pasted screenshot reaches the upload pipeline", async ({ page }) => {
    const failedUploadFetches: string[] = [];
    page.on("response", (response) => {
      if (response.url().includes("/uploads/") && response.status() === 404) {
        failedUploadFetches.push(response.url());
      }
    });

    await login(page);
    const agentId = await getSmithersAgentId(page);
    await page.goto(`/chat/${agentId}`);
    await expect(page).toHaveURL(`/chat/${agentId}`, { timeout: 10000 });
    await waitForOpenClawConnected(page);

    const input = page.getByLabel("Message input");
    await expect(input).toBeVisible({ timeout: 10000 });

    // Paste a real 1x1 PNG. Built in-page rather than read from a fixture
    // because the bytes must live in a browser-side `File` inside a real
    // DataTransfer to reach `clipboardData.files` — the shape the OS clipboard
    // produces for a screenshot. The server content-sniffs uploads, so these
    // have to be valid PNG magic bytes, not arbitrary filler.
    await input.focus();
    await page.evaluate(() => {
      const PNG_1X1_BASE64 =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
      const bytes = Uint8Array.from(atob(PNG_1X1_BASE64), (c) => c.charCodeAt(0));
      const file = new File([bytes], "screenshot.png", { type: "image/png" });
      const dt = new DataTransfer();
      dt.items.add(file);
      const textarea = document.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Message input"]'
      );
      if (!textarea) throw new Error("composer textarea not found");
      textarea.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })
      );
    });

    // THE REGRESSION: the paste must produce an upload chip that reaches
    // "ready" (green check = POST /uploads returned 200). Before the fix the
    // paste was swallowed by assistant-ui's built-in handler — it threw "No
    // matching adapter found for file" into its own try/catch and no chip ever
    // appeared.
    const readyChip = page
      .locator(".text-green-600")
      .locator("xpath=ancestor::*[@class and contains(@class,'rounded-lg')]")
      .first();
    await expect(readyChip).toBeVisible({ timeout: 20000 });

    expect(failedUploadFetches).toHaveLength(0);
  });
});
