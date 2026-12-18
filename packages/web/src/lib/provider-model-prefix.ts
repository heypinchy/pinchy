/**
 * The model prefix a built-in provider's models carry.
 *
 * `ollama-local` is the one provider whose settings name and model namespace
 * differ: its models are emitted as `ollama/…`. The DELETE route (which
 * migrates agents off the prefix), the deletion preview (#949, which counts
 * them) and model validation (which names the provider a model belongs to)
 * all need this mapping, and a second copy would let them disagree. It lives
 * in its own db-free module so the validation path does not pull in `@/db`.
 */
export function builtInModelPrefix(provider: string): string {
  return provider === "ollama-local" ? "ollama/" : `${provider}/`;
}
