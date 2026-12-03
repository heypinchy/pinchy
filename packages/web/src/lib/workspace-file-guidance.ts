// Guidance for the two user-edited workspace files. It is shown as the editor's
// placeholder and never written to disk: whatever is in SOUL.md / AGENTS.md is
// part of the agent's prompt.

type GuidedFile = "SOUL.md" | "AGENTS.md";

export const EDITOR_PLACEHOLDER: Record<GuidedFile, string> = {
  "SOUL.md": `For example:\nYou are a helpful project manager. You are structured, concise,\nand always keep track of deadlines and action items.`,
  "AGENTS.md": `For example:\nYou answer questions about our company's HR policies.\nAlways cite the specific document and section number.\nIf unsure, say so rather than guessing.`,
};

// What new workspaces used to be seeded with. People who do not read HTML typed
// their instructions inside the comment. Existing files stay as they are; an
// untouched one is only presented as empty. Do not edit these strings.
const LEGACY_SEED = new Set([
  `<!-- Describe your agent's personality here. For example:\nYou are a helpful project manager. You are structured, concise,\nand always keep track of deadlines and action items. -->`,
  `<!-- Define your agent's instructions here. For example:\nYou answer questions about our company's HR policies.\nAlways cite the specific document and section number.\nIf unsure, say so rather than guessing. -->`,
]);

export function withoutLegacySeed(content: string): string {
  return LEGACY_SEED.has(content.trim()) ? "" : content;
}
