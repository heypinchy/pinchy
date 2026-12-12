/**
 * What an RPC client receives when OpenClaw 2026.12's config writer refuses a
 * write as unsafe: one generic text, no reasons and no sizes. Kept honest by
 * `integration/openclaw-config-size-drop-against-oc.test.ts`.
 */
export const OPENCLAW_SAFETY_REJECTION =
  "Error: OpenClaw blocked this config update because it looked like it could overwrite or remove existing settings. Your current config was left unchanged. Correct the proposed update so it preserves existing settings, then retry. If the saved config is already invalid, run openclaw doctor --fix first.: code=CONFIG_WRITE_REJECTED";
