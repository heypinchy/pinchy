"use client";

import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { ModelPicker } from "@/components/model-picker";
import { useModelCapabilities } from "@/hooks/use-model-capabilities";
import { apiGet, apiPut, errorMessage } from "@/lib/api-client";
import { attachCapabilities } from "@/lib/model-capabilities/attach-capabilities";
import { markToolBlockedModels } from "@/lib/model-resolver/blocklist";
import type { SetRefusalFallbackInput } from "@/lib/schemas/refusal-fallback";

const URL = "/api/settings/providers/refusal-fallback";

const providerOf = (model: string) => model.slice(0, model.indexOf("/"));

interface RefusalFallbackState {
  model: string | null;
  allowCrossProvider: boolean;
  problem: string | null;
}

interface ProviderModels {
  id: string;
  name: string;
  models: { id: string; name: string }[];
}

/**
 * The model a refused chat turn goes to once (server/chat-refusal-fallback.ts).
 * Off until picked. The cross-provider choice is asked only when there is
 * another provider to cross to, and starts off: data residency is the admin's
 * call, never a side effect of naming a fallback.
 */
interface RefusalFallbackSettingsProps {
  /**
   * Changes whenever a provider was added, removed or changed elsewhere on the
   * page. Both things this card says depend on the providers: whether the
   * saved model can still run, and whether there is another provider to
   * cross to. So it reads again, and keeps what it shows meanwhile.
   */
  refreshKey?: number;
}

export function RefusalFallbackSettings({ refreshKey }: RefusalFallbackSettingsProps = {}) {
  const [state, setState] = useState<RefusalFallbackState | null>(null);
  const [providers, setProviders] = useState<ProviderModels[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      apiGet<RefusalFallbackState>(URL, { signal: controller.signal }),
      apiGet<{ providers: ProviderModels[] }>("/api/providers/models", {
        signal: controller.signal,
      }),
    ])
      .then(([current, models]) => {
        setState(current);
        setProviders(models.providers);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadFailed(true);
      });
    return () => controller.abort();
  }, [refreshKey]);

  const { data: capabilities } = useModelCapabilities();
  // Same filtering as the per-agent picker: a tool-blocked model is shown but
  // disabled, since the fallback runs the same function-calling loop.
  const pickerProviders = useMemo(
    () => markToolBlockedModels(attachCapabilities(providers, capabilities)),
    [providers, capabilities]
  );

  async function save(next: SetRefusalFallbackInput, success: string) {
    setSaving(true);
    setSaveError(null);
    try {
      setState(await apiPut<RefusalFallbackState, SetRefusalFallbackInput>(URL, next));
      toast.success(success);
    } catch (e) {
      setSaveError(errorMessage(e, "We couldn't save the fallback model"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>When the provider refuses</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {loadFailed && !state ? (
          <p role="alert" className="text-sm text-destructive">
            We couldn&apos;t load the fallback model. Reload the page to try again.
          </p>
        ) : !state ? (
          <p>Loading...</p>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              {state.model
                ? "When a provider declines a request, Pinchy sends it once more to this model. Each switch is recorded in the audit trail and priced at this model's rate. It only does so when the agent used no tools yet, or only Pinchy's read-only ones."
                : "Safety filters sometimes decline harmless questions. Right now the request fails and the user is told the provider declined. Pick a model here and Pinchy sends a declined request to it once, so a cheaper everyday model can lean on a stronger one only when it has to."}
            </p>

            <div className="space-y-2">
              <Label htmlFor="refusal-fallback-model">Fallback model</Label>
              <div className="max-w-sm">
                <ModelPicker
                  // The picker is uncontrolled; remount it when the saved value
                  // changes so "Turn off" empties the trigger.
                  key={state.model ?? "off"}
                  id="refusal-fallback-model"
                  aria-invalid={saveError ? true : undefined}
                  value={state.model ?? ""}
                  deprecatedModelId={state.model ?? undefined}
                  onChange={(model) =>
                    void save(
                      {
                        model,
                        // Consent was given for one provider; a model on another
                        // one asks again.
                        allowCrossProvider:
                          state.allowCrossProvider &&
                          state.model !== null &&
                          providerOf(model) === providerOf(state.model),
                      },
                      "Declined requests will get a second try on this model"
                    )
                  }
                  providers={pickerProviders}
                />
              </div>
            </div>

            {state.model && providers.length > 1 && (
              <div className="flex items-start gap-2">
                <Checkbox
                  id="refusal-fallback-cross-provider"
                  checked={state.allowCrossProvider}
                  disabled={saving}
                  onCheckedChange={(checked) =>
                    void save(
                      { model: state.model, allowCrossProvider: checked === true },
                      checked === true
                        ? "Agents on other providers will use it too"
                        : "Only agents on the same provider will use it"
                    )
                  }
                />
                <div className="space-y-1">
                  <Label htmlFor="refusal-fallback-cross-provider" className="cursor-pointer">
                    Also use it for agents on other providers
                  </Label>
                  <p className="text-sm text-muted-foreground">
                    While this is off, a declined request stays with the provider you chose for that
                    agent. Turn it on only if your data may also go to this model&apos;s provider.
                  </p>
                </div>
              </div>
            )}

            {saveError && (
              <p role="alert" className="text-sm text-destructive">
                {saveError}
              </p>
            )}

            {!saveError && state.model && state.problem && (
              <p role="alert" className="text-sm text-amber-700 dark:text-amber-500">
                {state.problem.replace(/\.\s*$/, "")}. Refused requests fail until you pick another
                model.
              </p>
            )}

            {state.model && (
              <Button
                variant="outline"
                disabled={saving}
                onClick={() =>
                  void save(
                    { model: null, allowCrossProvider: false },
                    "Refusal fallback turned off"
                  )
                }
              >
                Turn off
              </Button>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
