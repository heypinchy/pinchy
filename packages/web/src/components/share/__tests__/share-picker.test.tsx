// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom";
import { SharePicker } from "../share-picker";
import type { Agent } from "@/components/agent-list";

const { readSharedPayload, sweepStaleShares } = vi.hoisted(() => ({
  readSharedPayload: vi.fn(),
  sweepStaleShares: vi.fn(),
}));

vi.mock("@/lib/share-target/share-cache", () => ({
  readSharedPayload,
  sweepStaleShares,
}));

const push = vi.fn();
const mockSearchParams = { current: new URLSearchParams("share_id=abc") };

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: vi.fn() }),
  useSearchParams: () => mockSearchParams.current,
}));

const agents: Agent[] = [
  {
    id: "a1",
    name: "Buchhaltung",
    isPersonal: true,
    model: "gpt",
    tagline: null,
    starterPrompts: [],
    avatarSeed: null,
  },
  {
    id: "a2",
    name: "Smithers",
    isPersonal: true,
    model: "gpt",
    tagline: null,
    starterPrompts: [],
    avatarSeed: null,
  },
];

describe("SharePicker", () => {
  beforeEach(() => {
    mockSearchParams.current = new URLSearchParams("share_id=abc");
    readSharedPayload.mockReset();
    sweepStaleShares.mockReset();
    sweepStaleShares.mockResolvedValue(undefined);
    push.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Navigates with `?keep&share=<id>`, not just `?share=<id>`: a bare
  // `/chat/<agentId>` redirects server-side to the user's most-recently-
  // interacted chat (see chat/[agentId]/page.tsx), and a Next.js redirect()
  // drops the query string — so `share` would be lost before any client
  // code could read it whenever the agent already has chat history. `?keep`
  // skips that redirect so the page renders <Chat> directly with `share`
  // intact for use-share-intake.ts to pick up.
  it("lists agents and navigates to the chosen agent's chat carrying the share id, keeping the default chat", async () => {
    readSharedPayload.mockResolvedValue({
      files: [],
      title: "",
      text: "please book this",
      url: "",
    });

    render(<SharePicker agents={agents} />);

    expect(await screen.findByText("Buchhaltung")).toBeInTheDocument();
    expect(screen.getByText("Smithers")).toBeInTheDocument();

    await userEvent.click(screen.getByText("Buchhaltung"));

    expect(push).toHaveBeenCalledWith("/chat/a1?keep&share=abc");
  });

  it("shows an empty state when the share id is unknown", async () => {
    readSharedPayload.mockResolvedValue(null);

    render(<SharePicker agents={agents} />);

    expect(await screen.findByText(/nothing to share/i)).toBeInTheDocument();
  });

  it("sweeps stale previewed-but-unsent shares on mount", async () => {
    readSharedPayload.mockResolvedValue({ files: [], title: "", text: "hi", url: "" });

    render(<SharePicker agents={agents} />);

    await waitFor(() => expect(sweepStaleShares).toHaveBeenCalledTimes(1));
    expect(sweepStaleShares).toHaveBeenCalledWith(60 * 60 * 1000);
  });

  it("shows a retry-specific empty state when the SW-miss fallback redirected with ?error=retry", async () => {
    // The server fallback route (share-target/route.ts) redirects here with
    // ?error=retry and no share_id when a stale SW let the POST hit the
    // network. That's a distinct situation from an expired/unknown share, so
    // the copy should tell the user the share was interrupted, not "expired".
    mockSearchParams.current = new URLSearchParams("error=retry");

    render(<SharePicker agents={agents} />);

    expect(await screen.findByText(/sharing didn't go through/i)).toBeInTheDocument();
    expect(readSharedPayload).not.toHaveBeenCalled();
  });

  it("shows the empty state when the cache read fails", async () => {
    readSharedPayload.mockRejectedValueOnce(new Error("cache read failed"));

    render(<SharePicker agents={agents} />);

    expect(await screen.findByText(/nothing to share/i)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /back to your agents/i })).toBeInTheDocument();
  });

  // The primary orange is 2.78:1 on white; link text needs 4.5:1.
  it("writes the empty state's link in the accent orange", async () => {
    readSharedPayload.mockResolvedValue(null);

    render(<SharePicker agents={agents} />);

    const link = await screen.findByRole("link", { name: /back to your agents/i });
    expect(link).toHaveClass("text-primary-accent");
    expect(link).not.toHaveClass("text-primary");
  });

  it("shows the shared file's name when a file payload is present", async () => {
    readSharedPayload.mockResolvedValue({
      files: [new File(["x"], "invoice.pdf", { type: "application/pdf" })],
      title: "",
      text: "",
      url: "",
    });

    render(<SharePicker agents={agents} />);

    expect(await screen.findByText("invoice.pdf")).toBeInTheDocument();
  });

  it("shows an image preview element for a shared image", async () => {
    readSharedPayload.mockResolvedValue({
      files: [new File(["x"], "photo.jpg", { type: "image/jpeg" })],
      title: "",
      text: "",
      url: "",
    });
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: vi.fn(() => "blob:mock-url") }));

    render(<SharePicker agents={agents} />);

    const img = await screen.findByRole("img", { name: /photo.jpg/i });
    expect(img).toHaveAttribute("src", "blob:mock-url");
  });
});
