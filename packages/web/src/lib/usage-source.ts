/**
 * Classify a usage record by its `sessionKey` into one of four buckets
 * shown on the Usage Dashboard:
 *
 *   - "chat":   direct browser/Telegram chat with an agent
 *               (sessionKey shape: `agent:<agentId>:direct:<userId>`)
 *   - "plugin": LLM calls made by a plugin outside of agent sessions,
 *               e.g. pinchy-files vision API for scanned PDFs
 *               (sessionKey shape: `plugin:<pluginId>`)
 *   - "indexing": OCR the knowledge-base indexer ran on scanned pages
 *               (sessionKey shape: `kb-index:<jobId>`). Its own bucket because
 *               a first full index of a corpus of scans can outspend every
 *               chat on the instance, and "system" would hide that.
 *   - "system": everything else — main/heartbeat, cron jobs, webhooks,
 *               and any unrecognized shape (fail-safe default).
 */

export type UsageSource = "chat" | "system" | "plugin" | "indexing";

export function classifyUsageSource(sessionKey: string): UsageSource {
  if (sessionKey.startsWith("plugin:")) return "plugin";
  if (sessionKey.startsWith("kb-index:")) return "indexing";
  if (/^agent:[^:]+:direct:/.test(sessionKey)) return "chat";
  return "system";
}
