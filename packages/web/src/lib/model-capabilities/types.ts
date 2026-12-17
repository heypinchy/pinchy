/**
 * Shared capability types — no DB imports, safe for client components.
 *
 * Only capabilities with real consumers exist here. `documents`, `audio` and
 * `video` were removed: PDFs route via OpenClaw's `pdf` tool (the agent model
 * never receives PDF bytes), and audio/video files are not uploadable at all
 * (see ALLOWED_ATTACHMENT_MIMES, #321).
 */

export type ModelCapabilities = {
  vision: boolean;
  longContext: boolean;
  tools: boolean;
};

/**
 * What `GET /api/models/capabilities` reports per model. Vision is always
 * there. Tools and long context are left out for a model whose capabilities
 * Pinchy detected rather than curated (`models.source = "detected"`, e.g. a
 * local Ollama model): detection only reads vision, so a stored `false` there
 * means "not known", and the server treats it so (`modelCapabilityStatus`).
 */
export type ReportedModelCapabilities = Pick<ModelCapabilities, "vision"> &
  Partial<Omit<ModelCapabilities, "vision">>;
