import { SwarmError, type ModelInfo } from "./types.js";

const DEFAULT_MODELS: ModelInfo[] = [
  {
    id: "gemini-2.5-pro",
    display_name: "Gemini 2.5 Pro",
    provider: "gemini",
    suggested: true,
    quota_remaining: 1.0,
    quota_resets: "",
    quota_note: "",
  },
  {
    id: "claude-sonnet-4",
    display_name: "Claude Sonnet 4",
    provider: "anthropic",
    suggested: true,
    quota_remaining: 1.0,
    quota_resets: "",
    quota_note: "",
  },
  {
    id: "gpt-4o",
    display_name: "GPT-4o",
    provider: "openai",
    suggested: true,
    quota_remaining: 1.0,
    quota_resets: "",
    quota_note: "",
  },
  {
    id: "local-deterministic",
    display_name: "Local Deterministic",
    provider: "local",
    suggested: true,
    quota_remaining: 1.0,
    quota_resets: "",
    quota_note: "Built-in zero-key runner",
  },
  {
    id: "claude-opus-4",
    display_name: "Claude Opus 4",
    provider: "anthropic",
    suggested: false,
    quota_remaining: 1.0,
    quota_resets: "",
    quota_note: "",
  },
  {
    id: "o3-mini",
    display_name: "o3-mini",
    provider: "openai",
    suggested: false,
    quota_remaining: 1.0,
    quota_resets: "",
    quota_note: "",
  },
];

export class ModelRegistry {
  private readonly models = new Map<string, ModelInfo>();
  public creditsEnabled = false;
  public lowQuotaThreshold = 0.15;

  constructor(initialModels: ModelInfo[] = DEFAULT_MODELS) {
    for (const m of initialModels) {
      this.models.set(m.id, { ...m });
    }
  }

  public registerModel(model: ModelInfo): void {
    this.models.set(model.id, { ...model });
  }

  public listModels(all = false): ModelInfo[] {
    const items = Array.from(this.models.values());
    if (all) return items.map((m) => ({ ...m }));
    return items.filter((m) => m.suggested).map((m) => ({ ...m }));
  }

  public resolveModel(idOrDisplay: string): ModelInfo {
    const query = idOrDisplay.trim();
    const direct = this.models.get(query);
    if (direct) return { ...direct };

    const lower = query.toLowerCase();
    for (const m of this.models.values()) {
      if (m.id.toLowerCase() === lower || m.display_name.toLowerCase() === lower) {
        return { ...m };
      }
    }
    throw new SwarmError("UNKNOWN_MODEL", `Unknown model "${idOrDisplay}"`, 400);
  }

  public assertQuotaAvailable(modelId: string): ModelInfo {
    const model = this.resolveModel(modelId);
    if (model.quota_remaining <= 0 && !this.creditsEnabled) {
      throw new SwarmError(
        "QUOTA_EXHAUSTED",
        `Model "${model.id}" quota is exhausted${model.quota_resets ? ` (resets ${model.quota_resets})` : ""}`,
        429,
      );
    }
    return model;
  }

  public setQuota(modelId: string, remaining: number, resets = "", note = ""): void {
    const m = this.models.get(modelId);
    if (!m) {
      throw new SwarmError("UNKNOWN_MODEL", `Unknown model "${modelId}"`, 400);
    }
    m.quota_remaining = Math.max(0, Math.min(1, remaining));
    m.quota_resets = resets;
    m.quota_note = note;
  }

  public isLowQuota(modelId: string): boolean {
    const m = this.models.get(modelId);
    if (!m) return false;
    return m.quota_remaining > 0 && m.quota_remaining <= this.lowQuotaThreshold;
  }
}
