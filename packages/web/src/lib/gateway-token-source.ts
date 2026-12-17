import { randomBytes } from "crypto";
import { getSettingIfDecryptable, setSetting } from "@/lib/settings";
import { readGatewayTokenUncached } from "@/lib/gateway-token-reader";

const SETTING_KEY = "openclaw_gateway_token";

/**
 * Returns the gateway auth token, generating and persisting a new one if none
 * exists. Priority order:
 *   1. Settings DB (authoritative once set).
 *   2. Existing openclaw.json / secrets.json — OpenClaw generates its own token
 *      at first startup when the config has no token (happens with the Pinchy-first
 *      startup order: Pinchy boots before OpenClaw, seeds a minimal config without
 *      a token, OpenClaw fills it in). Adopting this token keeps the client
 *      connection intact when regenerateOpenClawConfig() runs during setup.
 *   3. Fresh random token (48 hex chars, 24 random bytes).
 *
 * Step 2 reads the files uncached (`readGatewayTokenUncached`), never the
 * token `readGatewayToken` remembers while openclaw.json is mid-rewrite: what
 * lands here is persisted as the authoritative token, so it comes only from
 * what the files say now. The conscious trade-off: if the DB setting is still
 * empty (a legacy install whose migrateGatewayTokenToDb() found nothing) and
 * that first call meets an unreadable openclaw.json, Pinchy generates a
 * fresh token once instead of adopting the remembered one. The next config
 * regeneration writes it out and the gateway picks it up — a one-time token
 * change, exactly what happened here before the reader remembered tokens.
 *
 * The token is stored encrypted. If the stored value can no longer be
 * decrypted (a lost or replaced encryption key), step 1 is skipped: the token
 * in openclaw.json is the one OpenClaw trusts, and adopting it keeps Pinchy
 * connected instead of failing every boot. A database error is not such a
 * case and still fails the call.
 */
export async function getOrCreateGatewayToken(): Promise<string> {
  // A database error propagates and fails the boot, as before encryption: it
  // says nothing about the stored token, so it must not replace it.
  const stored = await getSettingIfDecryptable(SETTING_KEY);
  if ("undecryptable" in stored) {
    const err = stored.undecryptable;
    console.error(
      "[pinchy] Stored gateway token cannot be decrypted; adopting the one in openclaw.json:",
      err instanceof Error ? err.message : err
    );
  } else if (stored.value) {
    return stored.value;
  }

  const configToken = readGatewayTokenUncached();
  if (configToken) {
    await setSetting(SETTING_KEY, configToken, true);
    return configToken;
  }

  const token = randomBytes(24).toString("hex");
  await setSetting(SETTING_KEY, token, true);
  return token;
}
