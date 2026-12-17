"use client";

import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { ModelPicker } from "@/components/model-picker";
import { useModelCapabilities } from "@/hooks/use-model-capabilities";
import { apiGet, apiPut, errorMessage } from "@/lib/api-client";
import { attachCapabilities } from "@/lib/model-capabilities/attach-capabilities";
import { markToolBlockedModels } from "@/lib/model-resolver/blocklist";
import type { SetDefaultAgentModelInput } from "@/lib/schemas/default-agent-model";

const URL = "/api/settings/providers/default-model";

interface DefaultModelState {
  model: string | null;
  problem: string | null;
}

interface ProviderModels {
  id: string;
  name: string;
  models: { id: string; name: string }[];
}

/**
 * The org-wide model every new agent starts on — shared, template and each
 * user's personal Smithers. Unset means Pinchy keeps choosing per agent from the
 * default provider. Existing agents keep their model; this only steers creation.
 */
export function DefaultAgentModelSettings({
  providersVersion = 0,
}: {
  /**
   * Bumped by the settings page whenever a provider is added, changed or
   * removed. The tab stays mounted, so without it the card would keep the
   * model list and the saved default's problem from first load.
   */
  providersVersion?: number;
} = {}) {
  const [state, setState] = useState<DefaultModelState | null>(null);
  const [providers, setProviders] = useState<ProviderModels[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      apiGet<DefaultModelState>(URL, { signal: controller.signal }),
      apiGet<{ providers: ProviderModels[] }>("/api/providers/models", {
        signal: controller.signal,
      }),
    ])
      .then(([current, models]) => {
        setState(current);
        setProviders(models.providers);
        setLoadFailed(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadFailed(true);
      });
    return () => controller.abort();
  }, [providersVersion]);

  const { data: capabilities } = useModelCapabilities();
  // Same filtering as the per-agent picker: a tool-blocked model is shown but
  // disabled, since every agent runs a function-calling loop.
  const pickerProviders = useMemo(
    () => markToolBlockedModels(attachCapabilities(providers, capabilities)),
    [providers, capabilities]
  );

  async function save(model: string | null) {
    setSaving(true);
    setSaveError(null);
    try {
      const next = await apiPut<DefaultModelState, SetDefaultAgentModelInput>(URL, { model });
      setState(next);
      toast.success(model ? "New agents will start on this model" : "Back to automatic choice");
    } catch (e) {
      setSaveError(errorMessage(e, "We couldn't save the default model"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Default model for new agents</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* A failed reload after a provider change keeps the card that works;
            the error only stands in for a card that never loaded. */}
        {loadFailed && !state ? (
          <p role="alert" className="text-sm text-destructive">
            We couldn&apos;t load the default model. Reload the page to try again.
          </p>
        ) : !state ? (
          <p>Loading...</p>
        ) : (
          <>
            <p className="text-sm text-muted-foreground">
              {state.model
                ? "Every new agent starts on this model, including each user's personal Smithers. Existing agents keep theirs, and you can still change any agent's model in its settings."
                : "Pinchy picks a model for each new agent from your default provider. Choose one here to put every new agent on the same model, for example a cheaper one."}
            </p>

            <div className="space-y-2">
              <Label htmlFor="default-agent-model">Default model</Label>
              <div className="max-w-sm">
                <ModelPicker
                  // The picker is uncontrolled; remount it when the saved value
                  // changes so "Use automatic choice" empties the trigger.
                  key={state.model ?? "automatic"}
                  id="default-agent-model"
                  aria-invalid={saveError ? true : undefined}
                  value={state.model ?? ""}
                  deprecatedModelId={state.model ?? undefined}
                  onChange={(model) => void save(model)}
                  providers={pickerProviders}
                />
              </div>
            </div>

            {saveError && (
              <p role="alert" className="text-sm text-destructive">
                {saveError}
              </p>
            )}

            {!saveError && state.model && state.problem && (
              <p role="alert" className="text-sm text-amber-700 dark:text-amber-500">
                {state.problem.replace(/\.\s*$/, "")}. New agents get the automatic choice until you
                pick another model.
              </p>
            )}

            {state.model && (
              <Button variant="outline" disabled={saving} onClick={() => void save(null)}>
                Use automatic choice
              </Button>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
