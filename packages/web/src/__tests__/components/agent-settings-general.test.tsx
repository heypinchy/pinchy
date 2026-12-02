// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import "@testing-library/jest-dom";
import { AgentSettingsGeneral } from "@/components/agent-settings-general";
import { useModelCapabilities } from "@/hooks/use-model-capabilities";

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-model-capabilities", () => ({
  useModelCapabilities: vi.fn(() => ({
    data: undefined,
    isLoading: false,
    error: undefined,
    refetch: vi.fn(),
  })),
}));

describe("AgentSettingsGeneral", () => {
  const defaultAgent = {
    id: "agent-1",
    name: "Smithers",
    model: "anthropic/claude-sonnet-4-6",
    isPersonal: false,
    tagline: "Your reliable assistant",
  };
  const defaultProviders = [
    {
      id: "anthropic",
      name: "Anthropic",
      models: [
        { id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4" },
        { id: "anthropic/claude-opus-4-20250514", name: "Claude Opus 4" },
      ],
    },
    {
      id: "openai",
      name: "OpenAI",
      models: [{ id: "openai/gpt-5.4", name: "GPT-4o" }],
    },
  ];

  it("should render a Name label and input pre-filled with agent name", () => {
    render(
      <AgentSettingsGeneral agent={defaultAgent} providers={defaultProviders} onChange={vi.fn()} />
    );

    expect(screen.getByLabelText(/name/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/name/i)).toHaveValue("Smithers");
  });

  it("should render tagline input pre-filled with agent tagline", () => {
    render(
      <AgentSettingsGeneral agent={defaultAgent} providers={defaultProviders} onChange={vi.fn()} />
    );

    expect(screen.getByLabelText(/tagline/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/tagline/i)).toHaveValue("Your reliable assistant");
  });

  it("should render a Model label and a select trigger", () => {
    render(
      <AgentSettingsGeneral agent={defaultAgent} providers={defaultProviders} onChange={vi.fn()} />
    );

    expect(screen.getByText("Model")).toBeInTheDocument();
    expect(screen.getByRole("combobox")).toBeInTheDocument();
  });

  it("should show the currently selected model in the select trigger", () => {
    render(
      <AgentSettingsGeneral agent={defaultAgent} providers={defaultProviders} onChange={vi.fn()} />
    );

    expect(screen.getByRole("combobox")).toHaveTextContent("Claude Sonnet 4");
  });

  it("should only show providers that have models", () => {
    const providersWithEmpty = [...defaultProviders, { id: "google", name: "Google", models: [] }];

    render(
      <AgentSettingsGeneral
        agent={defaultAgent}
        providers={providersWithEmpty}
        onChange={vi.fn()}
      />
    );

    // Google should not appear because it has no models
    // The trigger should still show only the selected model
    expect(screen.getByRole("combobox")).toHaveTextContent("Claude Sonnet 4");
  });

  it("should have maxLength attribute on name input", () => {
    render(
      <AgentSettingsGeneral agent={defaultAgent} providers={defaultProviders} onChange={vi.fn()} />
    );

    expect(screen.getByLabelText(/name/i)).toHaveAttribute("maxLength", "30");
  });

  describe("canDelete prop", () => {
    it("should render Delete Agent button when canDelete is true", () => {
      render(
        <AgentSettingsGeneral
          agent={defaultAgent}
          providers={defaultProviders}
          canDelete={true}
          onChange={vi.fn()}
        />
      );

      expect(screen.getByRole("button", { name: /delete agent/i })).toBeInTheDocument();
    });

    it("should render Danger Zone heading when canDelete is true", () => {
      render(
        <AgentSettingsGeneral
          agent={defaultAgent}
          providers={defaultProviders}
          canDelete={true}
          onChange={vi.fn()}
        />
      );

      expect(screen.getByText("Danger Zone")).toBeInTheDocument();
    });

    it("should NOT render Delete Agent button when canDelete is false", () => {
      render(
        <AgentSettingsGeneral
          agent={defaultAgent}
          providers={defaultProviders}
          canDelete={false}
          onChange={vi.fn()}
        />
      );

      expect(screen.queryByRole("button", { name: /delete agent/i })).not.toBeInTheDocument();
    });

    it("should NOT render Delete Agent button when canDelete is undefined", () => {
      render(
        <AgentSettingsGeneral
          agent={defaultAgent}
          providers={defaultProviders}
          onChange={vi.fn()}
        />
      );

      expect(screen.queryByRole("button", { name: /delete agent/i })).not.toBeInTheDocument();
    });
  });

  describe("agent type display", () => {
    it("should show 'Shared agent' for non-personal agents", () => {
      render(
        <AgentSettingsGeneral
          agent={{ ...defaultAgent, isPersonal: false }}
          providers={defaultProviders}
          onChange={vi.fn()}
        />
      );
      expect(screen.getByText("Shared agent")).toBeInTheDocument();
    });

    it("says memory is shared across the team when the agent has memory", () => {
      render(
        <AgentSettingsGeneral
          agent={{ ...defaultAgent, isPersonal: false, allowedTools: ["pinchy_memory"] }}
          providers={defaultProviders}
          onChange={vi.fn()}
        />
      );
      expect(screen.getByText(/memory from all user conversations is shared/i)).toBeInTheDocument();
    });

    it("does not claim shared memory when the agent has no memory", () => {
      // Custom Agents start without the Memory permission (#1275).
      render(
        <AgentSettingsGeneral
          agent={{ ...defaultAgent, isPersonal: false, allowedTools: [] }}
          providers={defaultProviders}
          onChange={vi.fn()}
        />
      );
      expect(screen.queryByText(/memory from all user conversations/i)).not.toBeInTheDocument();
      expect(screen.getByText(/doesn't keep memory/i)).toBeInTheDocument();
      // Uploads and created files persist in the agent's workspace whatever
      // the Memory permission says. The agent reads them in every member's
      // chats; members can't download each other's uploads themselves.
      expect(
        screen.getByText(/files in its workspace in every member's conversations/i)
      ).toBeInTheDocument();
      expect(screen.queryByText(/nothing carries over/i)).not.toBeInTheDocument();
    });

    it("should show 'Personal agent' for personal agents", () => {
      render(
        <AgentSettingsGeneral
          agent={{ ...defaultAgent, isPersonal: true }}
          providers={defaultProviders}
          onChange={vi.fn()}
        />
      );
      expect(screen.getByText("Personal agent")).toBeInTheDocument();
      expect(screen.getByText(/this agent is private to its owner/i)).toBeInTheDocument();
    });
  });

  describe("model compatibility", () => {
    it("should render incompatible Ollama models as disabled in dropdown", async () => {
      const providersWithIncompat = [
        {
          id: "ollama-local",
          name: "Ollama (Local)",
          models: [
            { id: "ollama/qwen2.5:7b", name: "qwen2.5:7b (7B)", compatible: true as const },
            {
              id: "ollama/phi3:mini",
              name: "phi3:mini (3.8B)",
              compatible: false as const,
              incompatibleReason: "Not compatible — does not support agent tools",
            },
          ],
        },
      ];

      render(
        <AgentSettingsGeneral
          agent={{ ...defaultAgent, model: "ollama/qwen2.5:7b" }}
          providers={providersWithIncompat}
          onChange={vi.fn()}
        />
      );

      // Open the dropdown
      await userEvent.click(screen.getByRole("combobox"));

      // Find all option roles — incompatible model should be aria-disabled
      const options = screen.getAllByRole("option");
      const disabledOption = options.find((o) => o.textContent?.includes("phi3:mini"));
      expect(disabledOption).toBeDefined();
      expect(disabledOption).toHaveAttribute("aria-disabled", "true");
    });

    it("should show incompatibility reason for disabled models", async () => {
      const providersWithIncompat = [
        {
          id: "ollama-local",
          name: "Ollama (Local)",
          models: [
            { id: "ollama/qwen2.5:7b", name: "qwen2.5:7b (7B)", compatible: true as const },
            {
              id: "ollama/phi3:mini",
              name: "phi3:mini (3.8B)",
              compatible: false as const,
              incompatibleReason: "Not compatible — does not support agent tools",
            },
          ],
        },
      ];

      render(
        <AgentSettingsGeneral
          agent={{ ...defaultAgent, model: "ollama/qwen2.5:7b" }}
          providers={providersWithIncompat}
          onChange={vi.fn()}
        />
      );

      await userEvent.click(screen.getByRole("combobox"));
      expect(screen.getByText("Not compatible — does not support agent tools")).toBeInTheDocument();
    });

    it("should not disable cloud provider models without compatible field", async () => {
      render(
        <AgentSettingsGeneral
          agent={defaultAgent}
          providers={defaultProviders}
          onChange={vi.fn()}
        />
      );

      await userEvent.click(screen.getByRole("combobox"));

      // Cloud provider models should not be disabled
      const options = screen.getAllByRole("option");
      const sonnetOption = options.find((o) => o.textContent?.includes("Claude Sonnet 4"));
      expect(sonnetOption).toBeDefined();
      expect(sonnetOption).not.toHaveAttribute("aria-disabled", "true");
    });
  });

  describe("tools-blocklist guard", () => {
    const providersWithBlocked = [
      {
        id: "ollama-cloud",
        name: "Ollama Cloud",
        models: [
          { id: "ollama-cloud/gemini-3-flash-preview", name: "gemini-3-flash-preview" },
          { id: "ollama-cloud/qwen3-vl:235b", name: "qwen3-vl" },
        ],
      },
    ];

    it("warns when the agent's current model is blocklisted for tool use", () => {
      render(
        <AgentSettingsGeneral
          agent={{ ...defaultAgent, model: "ollama-cloud/gemini-3-flash-preview" }}
          providers={providersWithBlocked}
          onChange={vi.fn()}
        />
      );

      // Scope to the alert: the block reason also appears in the disabled
      // picker option, so assert it specifically inside the warning banner.
      const alert = screen.getByRole("alert");
      expect(within(alert).getByText(/unreliable for tool use/i)).toBeInTheDocument();
      expect(within(alert).getByText(/Preview models/i)).toBeInTheDocument();
    });

    it("shows no warning when the current model is reliable", () => {
      render(
        <AgentSettingsGeneral
          agent={{ ...defaultAgent, model: "ollama-cloud/qwen3-vl:235b" }}
          providers={providersWithBlocked}
          onChange={vi.fn()}
        />
      );

      expect(screen.queryByText(/unreliable for tool use/i)).not.toBeInTheDocument();
    });

    it("disables a blocklisted model in the dropdown so it cannot be picked", async () => {
      render(
        <AgentSettingsGeneral
          agent={{ ...defaultAgent, model: "ollama-cloud/qwen3-vl:235b" }}
          providers={providersWithBlocked}
          onChange={vi.fn()}
        />
      );

      await userEvent.click(screen.getByRole("combobox"));

      const options = screen.getAllByRole("option");
      const blockedOption = options.find((o) => o.textContent?.includes("gemini-3-flash-preview"));
      expect(blockedOption).toBeDefined();
      expect(blockedOption).toHaveAttribute("aria-disabled", "true");
    });
  });

  describe("deprecated model (no longer available)", () => {
    const allowlistedProviders = [
      {
        id: "anthropic",
        name: "Anthropic",
        models: [
          { id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4" },
          { id: "anthropic/claude-opus-4-20250514", name: "Claude Opus 4" },
        ],
      },
    ];

    it("should NOT inject a synthetic option when agent.model is in the allowlist", async () => {
      render(
        <AgentSettingsGeneral
          agent={{ ...defaultAgent, model: "anthropic/claude-sonnet-4-6" }}
          providers={allowlistedProviders}
          onChange={vi.fn()}
        />
      );

      await userEvent.click(screen.getByRole("combobox"));

      const options = screen.getAllByRole("option");
      const noLongerAvailableOption = options.find((o) =>
        o.textContent?.includes("no longer available")
      );
      expect(noLongerAvailableOption).toBeUndefined();
    });

    it("should inject a synthetic option at the top when agent.model is NOT in the allowlist", async () => {
      render(
        <AgentSettingsGeneral
          agent={{ ...defaultAgent, model: "ollama-cloud/kimi-k2-thinking" }}
          providers={allowlistedProviders}
          onChange={vi.fn()}
        />
      );

      await userEvent.click(screen.getByRole("combobox"));

      const options = screen.getAllByRole("option");
      expect(options[0]).toHaveTextContent("ollama-cloud/kimi-k2-thinking (no longer available)");
    });

    it("should show the deprecated model as the currently selected value when it is not in the allowlist", () => {
      render(
        <AgentSettingsGeneral
          agent={{ ...defaultAgent, model: "ollama-cloud/kimi-k2-thinking" }}
          providers={allowlistedProviders}
          onChange={vi.fn()}
        />
      );

      // The combobox trigger should show the deprecated model label
      expect(screen.getByRole("combobox")).toHaveTextContent(
        "ollama-cloud/kimi-k2-thinking (no longer available)"
      );
    });

    it("should allow selecting a different model, replacing the deprecated one", async () => {
      const onChange = vi.fn();
      render(
        <AgentSettingsGeneral
          agent={{ ...defaultAgent, model: "ollama-cloud/kimi-k2-thinking" }}
          providers={allowlistedProviders}
          onChange={onChange}
        />
      );

      await userEvent.click(screen.getByRole("combobox"));
      const options = screen.getAllByRole("option");
      const sonnetOption = options.find((o) => o.textContent?.includes("Claude Sonnet 4"));
      expect(sonnetOption).toBeDefined();
      await userEvent.click(sonnetOption!);

      await waitFor(() => {
        expect(onChange).toHaveBeenCalledWith(
          expect.objectContaining({ model: "anthropic/claude-sonnet-4-6" }),
          true
        );
      });
    });
  });

  describe("capability icons in the model dropdown", () => {
    const allCaps = {
      vision: true,
      longContext: true,
      tools: true,
    };

    it("merges the capability map into the picker so models show capability icons", async () => {
      vi.mocked(useModelCapabilities).mockReturnValue({
        data: {
          "anthropic/claude-sonnet-4-6": allCaps,
          "anthropic/claude-opus-4-20250514": allCaps,
          "openai/gpt-5.4": { ...allCaps, vision: false },
        },
        isLoading: false,
        error: undefined,
        refetch: vi.fn(),
      });

      // providers come in WITHOUT capabilities (as from /api/providers/models);
      // the component must join them with the capability map.
      render(
        <AgentSettingsGeneral
          agent={defaultAgent}
          providers={defaultProviders}
          onChange={vi.fn()}
        />
      );

      await userEvent.click(screen.getByRole("combobox"));

      // The two vision+document Anthropic models render the vision and document
      // icons; the text-only GPT model does not add a vision icon. Document
      // badges were removed with the dead documents capability.
      expect(screen.getAllByLabelText("Supports image input").length).toBeGreaterThan(0);
      expect(screen.queryByLabelText("Supports document input")).not.toBeInTheDocument();
    });
  });

  describe("model picker anchor", () => {
    it("should have id='model' on the model picker wrapper", () => {
      render(
        <AgentSettingsGeneral
          agent={defaultAgent}
          providers={defaultProviders}
          onChange={vi.fn()}
        />
      );

      expect(document.getElementById("model")).toBeInTheDocument();
    });
  });

  describe("onChange behavior", () => {
    it("should NOT render a Save button", () => {
      const onChange = vi.fn();
      render(
        <AgentSettingsGeneral
          agent={defaultAgent}
          providers={defaultProviders}
          onChange={onChange}
        />
      );

      expect(screen.queryByRole("button", { name: /save/i })).not.toBeInTheDocument();
    });

    it("should call onChange when name field changes", async () => {
      const onChange = vi.fn();
      render(
        <AgentSettingsGeneral
          agent={defaultAgent}
          providers={defaultProviders}
          onChange={onChange}
        />
      );

      await userEvent.clear(screen.getByLabelText(/name/i));
      await userEvent.type(screen.getByLabelText(/name/i), "Jeeves");

      await waitFor(() => {
        expect(onChange).toHaveBeenCalledWith(
          expect.objectContaining({ name: "Jeeves" }),
          true // isDirty
        );
      });
    });

    it("should call onChange with isDirty=false when values match defaults", () => {
      const onChange = vi.fn();
      render(
        <AgentSettingsGeneral
          agent={defaultAgent}
          providers={defaultProviders}
          onChange={onChange}
        />
      );

      // onChange is called on initial render with isDirty=false
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Smithers",
          tagline: "Your reliable assistant",
          model: "anthropic/claude-sonnet-4-6",
        }),
        false
      );
    });
  });
});

// The tab stays mounted across a save; the page only hands it the refetched agent.
describe("AgentSettingsGeneral baseline after a save", () => {
  const agent = {
    id: "agent-1",
    name: "Ada",
    model: "anthropic/claude-sonnet-4-6",
    tagline: "",
    starterPrompts: ["Hello"],
  };
  const providers = [
    {
      id: "anthropic",
      name: "Anthropic",
      models: [{ id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4" }],
    },
  ];

  function setup() {
    const onChange = vi.fn();
    const view = render(
      <AgentSettingsGeneral agent={agent} providers={providers} onChange={onChange} />
    );
    const saved = (patch: Partial<typeof agent>) =>
      view.rerender(
        <AgentSettingsGeneral
          agent={{ ...agent, ...patch }}
          providers={providers}
          onChange={onChange}
        />
      );
    const expectLast = (values: object, isDirty: boolean) =>
      waitFor(() =>
        expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining(values), isDirty)
      );
    return { saved, expectLast };
  }

  async function retype(element: HTMLElement, text: string) {
    await userEvent.clear(element);
    await userEvent.type(element, text);
  }

  it("is clean once the saved values are back, and dirty when renaming back", async () => {
    const { saved, expectLast } = setup();
    await retype(screen.getByLabelText(/name/i), "Grace");

    saved({ name: "Grace" });
    await expectLast({ name: "Grace" }, false);

    await retype(screen.getByLabelText(/name/i), "Ada");
    await expectLast({ name: "Ada" }, true);
  });

  it("is dirty when a starter prompt goes back to its old text", async () => {
    const { saved, expectLast } = setup();
    await retype(screen.getByDisplayValue("Hello"), "Hi");

    saved({ starterPrompts: ["Hi"] });
    await expectLast({ starterPrompts: ["Hi"] }, false);

    await retype(screen.getByDisplayValue("Hi"), "Hello");
    await expectLast({ starterPrompts: ["Hello"] }, true);
  });

  it("drops the blank rows the save did not keep", async () => {
    const { saved, expectLast } = setup();
    await retype(screen.getByDisplayValue("Hello"), "Hi ");
    await userEvent.click(screen.getByRole("button", { name: /add prompt/i }));

    saved({ starterPrompts: ["Hi"] });

    await expectLast({ starterPrompts: ["Hi"] }, false);
  });

  it("is clean when the save stored the same prompts as before", async () => {
    const { saved, expectLast } = setup();
    await retype(screen.getByLabelText(/name/i), "Grace");
    await userEvent.click(screen.getByRole("button", { name: /add prompt/i }));

    saved({ name: "Grace" });

    await expectLast({ name: "Grace", starterPrompts: ["Hello"] }, false);
  });

  it("keeps a value changed back while the save was running", async () => {
    const { saved, expectLast } = setup();
    // "Grace" was sent, then the field went back to "Ada" before the answer.
    await retype(screen.getByLabelText(/name/i), "Grace");
    await retype(screen.getByLabelText(/name/i), "Ada");

    saved({ name: "Grace" });

    await expectLast({ name: "Ada" }, true);
    expect(screen.getByLabelText(/name/i)).toHaveValue("Ada");
  });

  it("keeps an edit typed after the save was sent", async () => {
    const { saved, expectLast } = setup();
    await retype(screen.getByLabelText(/name/i), "Grace");
    await retype(screen.getByLabelText(/tagline/i), "Typed meanwhile");

    saved({ name: "Grace" });

    await expectLast({ name: "Grace", tagline: "Typed meanwhile" }, true);
    expect(screen.getByLabelText(/tagline/i)).toHaveValue("Typed meanwhile");
  });
});
