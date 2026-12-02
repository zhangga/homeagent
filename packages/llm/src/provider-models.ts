import { readLocalCodexCatalogModels } from "./codex-transport-config.ts";

/** Union of reasoning levels exposed by the supported Codex models. */
export const CODEX_REASONING_EFFORTS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type CodexReasoningEffort = (typeof CODEX_REASONING_EFFORTS)[number];

const ULTRA_REASONING_EFFORTS: readonly CodexReasoningEffort[] = [
  "low", "medium", "high", "xhigh", "max", "ultra",
];
const LUNA_REASONING_EFFORTS: readonly CodexReasoningEffort[] = [
  "low", "medium", "high", "xhigh", "max",
];
const STANDARD_REASONING_EFFORTS: readonly CodexReasoningEffort[] = [
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
];
const LEGACY_CODEX_REASONING_EFFORTS: readonly CodexReasoningEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
];

// Codex CLI 0.169.1, verified 2026-11-18. Legacy entries keep their reasoning
// levels for saved configurations, frozen runs and archives.
export const CODEX_MODEL_CATALOG: ReadonlyArray<{
  id: string;
  efforts: readonly CodexReasoningEffort[];
  legacy?: boolean;
}> = [
  { id: "gpt-6.2-sol", efforts: ULTRA_REASONING_EFFORTS },
  { id: "gpt-6.2-astra", efforts: ULTRA_REASONING_EFFORTS },
  { id: "gpt-6.1-terra", efforts: ULTRA_REASONING_EFFORTS },
  { id: "gpt-6.1-sol", efforts: ULTRA_REASONING_EFFORTS },
  { id: "gpt-6-astra", efforts: ULTRA_REASONING_EFFORTS },
  { id: "gpt-6-luna", efforts: LUNA_REASONING_EFFORTS },
  { id: "gpt-6-sol", efforts: ULTRA_REASONING_EFFORTS, legacy: true },
  { id: "gpt-5.6-sol", efforts: ULTRA_REASONING_EFFORTS, legacy: true },
  { id: "gpt-5.6-terra", efforts: ULTRA_REASONING_EFFORTS, legacy: true },
  { id: "gpt-5.6-luna", efforts: LUNA_REASONING_EFFORTS, legacy: true },
  { id: "gpt-5.5", efforts: STANDARD_REASONING_EFFORTS, legacy: true },
  { id: "gpt-5.4", efforts: STANDARD_REASONING_EFFORTS, legacy: true },
  { id: "gpt-5.4-mini", efforts: STANDARD_REASONING_EFFORTS, legacy: true },
  { id: "gpt-5.3-codex-spark", efforts: LEGACY_CODEX_REASONING_EFFORTS, legacy: true },
];

/** Reasoning choices verified for the selected Codex model. */
export function codexReasoningEffortsForModel(
  model?: string,
): readonly CodexReasoningEffort[] {
  return CODEX_MODEL_CATALOG.find(entry => entry.id === model)?.efforts ?? [];
}

export function isCodexReasoningEffortSupported(
  model: string | undefined,
  effort: string,
): effort is CodexReasoningEffort {
  return codexReasoningEffortsForModel(model).includes(effort as CodexReasoningEffort);
}

/** Catalog updates must not invalidate immutable Agent revisions or archives. */
export function isPersistedCodexReasoningEffortSupported(
  model: string | undefined,
  effort: string,
): effort is CodexReasoningEffort {
  return isCodexReasoningEffortSupported(model, effort)
    || (effort === "none"
      && (model === "gpt-5.6-sol" || model === "gpt-5.6-terra" || model === "gpt-5.6-luna"));
}

/** Curated model ids for the built-in network gateway (Anthropic). */
export const GATEWAY_MODELS = ["claude-sonnet-5", "claude-haiku-4-5-20251001", "claude-opus-4-8"];

export const CURATED_CLI_MODELS = {
  claude: ["sonnet", "opus", "haiku", "claude-sonnet-4-6", "claude-opus-4-8"],
  codex: CODEX_MODEL_CATALOG.filter(model => !model.legacy).map(model => model.id),
  agy: [
    "gemini-4-neon-medium",
    "gemini-4-neon-high",
    "gemini-4-neon-xhigh",
    "gemini-4-neon-low",
    "gemini-4-carbon-high",
    "gemini-4-carbon-medium",
    "gemini-4-carbon-low",
    "gemini-4-hydrogen-medium",
    "gemini-4-hydrogen-high",
    "gemini-4-hydrogen-xhigh",
    "gemini-4-hydrogen-low",
    "gemini-pro-orchestrator-neon",
    "gemini-pro-orchestrator",
    "gemini-3.7-flash-high",
    "gemini-3.7-flash-medium",
    "gemini-3.1-pro-high",
  ],
  "trae-cli": ["openrouter-3o", "openrouter-sonnet", "openrouter-gpt-5"],
} as const;

/** The curated CLI model catalog, keyed by provider id. */
export function curatedProviderModels(): Record<string, string[]> {
  return {
    claude: [...CURATED_CLI_MODELS.claude],
    codex: [...CURATED_CLI_MODELS.codex],
    agy: [...CURATED_CLI_MODELS.agy],
    "trae-cli": [...CURATED_CLI_MODELS["trae-cli"]],
  };
}

/**
 * Curated model ids per CLI provider id. Drives the provider-dependent Model
 * dropdown (mew shows different models per provider). Free-text is still
 * accepted elsewhere. The picker uses the maintained catalogs offline.
 */
export async function providerModels(): Promise<Record<string, string[]>> {
  const catalogs = curatedProviderModels();
  const dynamicCodexModels = readLocalCodexCatalogModels();
  if (dynamicCodexModels.length > 0) {
    const merged: string[] = [];
    const seen = new Set<string>();
    for (const id of [...dynamicCodexModels, ...(catalogs.codex ?? [])]) {
      if (seen.has(id)) continue;
      seen.add(id);
      merged.push(id);
    }
    catalogs.codex = merged;
  }
  return catalogs;
}
