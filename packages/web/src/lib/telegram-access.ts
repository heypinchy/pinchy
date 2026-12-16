import { regenerateOpenClawConfig } from "@/lib/openclaw-config";
import { recalculateTelegramAllowStores } from "@/lib/telegram-allow-store";

/**
 * Apply a removal to Telegram and the OpenClaw config: a deleted agent, a
 * deactivated user. The removal is committed by now, so both run whichever
 * fails.
 *
 * The recalculation rewrites every allow list from scratch, so it goes first:
 * the removed bot or user is off the lists while the old config is still
 * running, and the regenerate then takes the bot out of the config. Should both
 * fail, the regenerate's error reaches the caller and the recalculation's is
 * logged rather than lost.
 */
export async function applyTelegramRemoval(): Promise<void> {
  let recalcError: unknown = null;
  try {
    await recalculateTelegramAllowStores();
  } catch (err) {
    recalcError = err;
  }
  try {
    await regenerateOpenClawConfig();
  } catch (err) {
    if (recalcError) {
      console.error("[telegram] could not rewrite the allow lists:", recalcError);
    }
    throw err;
  }
  if (recalcError) throw recalcError;
}
