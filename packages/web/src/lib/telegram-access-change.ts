import { regenerateOpenClawConfig } from "@/lib/openclaw-config";
import { recalculateTelegramAllowStores } from "@/lib/telegram-allow-store";

/**
 * Apply a change that can give Telegram access to some users and take it from
 * others: a role change, a member-access switch. The change is committed by
 * now, so both steps run whichever fails — skipping the recalculation would
 * leave a demoted or barred user with access they lost.
 *
 * The config goes first: a user newly let onto a personal agent's bot needs
 * their peer binding. Recalculating without it lets nobody in early.
 * pinchy-audit holds back a sender OpenClaw does not route to their own agent
 * yet (`routeTo` in telegram-allow-store.ts), and the recalculation is retried
 * until it does. Should both fail, the config's error reaches the caller and
 * the recalculation's is logged rather than lost.
 */
export async function applyTelegramAccessChange(): Promise<void> {
  let configError: unknown = null;
  try {
    await regenerateOpenClawConfig();
  } catch (err) {
    configError = err;
  }
  try {
    await recalculateTelegramAllowStores();
  } catch (err) {
    if (!configError) throw err;
    console.error("[telegram] could not rewrite the allow lists:", err);
  }
  if (configError) throw configError;
}
