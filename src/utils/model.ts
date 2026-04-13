import { PROVIDERS as PROVIDER_DEFS } from '@/providers';

export interface Model {
  id: string;
  displayName: string;
}

export interface ReasoningEffort {
  id: ReasoningEffortId;
  displayName: string;
}

export type ReasoningEffortId = 'none' | 'low' | 'medium' | 'high' | 'xhigh';

interface Provider {
  displayName: string;
  providerId: string;
  models: Model[];
}

export const OPENAI_CODEX_MODEL_PREFIX = 'openai-codex:';

export const DEFAULT_REASONING_EFFORT: ReasoningEffortId = 'medium';

export const REASONING_EFFORTS: ReasoningEffort[] = [
  { id: 'none', displayName: 'None' },
  { id: 'low', displayName: 'Low' },
  { id: 'medium', displayName: 'Medium' },
  { id: 'high', displayName: 'High' },
  { id: 'xhigh', displayName: 'XHigh' },
];

function codexModel(id: string, displayName: string): Model {
  return { id: `${OPENAI_CODEX_MODEL_PREFIX}${id}`, displayName };
}

const PROVIDER_MODELS: Record<string, Model[]> = {
  'openai-codex': [
    codexModel('gpt-5.4', 'GPT 5.4'),
    codexModel('gpt-5.4-mini', 'GPT 5.4 Mini'),
    codexModel('gpt-5.3-codex', 'GPT 5.3 Codex'),
    codexModel('gpt-5.3-codex-spark', 'GPT 5.3 Codex Spark'),
    codexModel('gpt-5.2', 'GPT 5.2'),
  ],
  openai: [
    { id: 'gpt-5.4', displayName: 'GPT 5.4' },
    { id: 'gpt-4.1', displayName: 'GPT 4.1' },
  ],
  anthropic: [
    { id: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6' },
    { id: 'claude-opus-4-6', displayName: 'Opus 4.6' },
  ],
  google: [
    { id: 'gemini-3-flash-preview', displayName: 'Gemini 3 Flash' },
    { id: 'gemini-3.1-pro-preview', displayName: 'Gemini 3.1 Pro' },
  ],
  xai: [
    { id: 'grok-4-0709', displayName: 'Grok 4' },
    { id: 'grok-4-1-fast-reasoning', displayName: 'Grok 4.1 Fast Reasoning' },
  ],
  moonshot: [{ id: 'kimi-k2-5', displayName: 'Kimi K2.5' }],
  deepseek: [
    { id: 'deepseek-chat', displayName: 'DeepSeek V3' },
    { id: 'deepseek-reasoner', displayName: 'DeepSeek R1' },
  ],
};

export const PROVIDERS: Provider[] = PROVIDER_DEFS.map((provider) => ({
  displayName: provider.displayName,
  providerId: provider.id,
  models: PROVIDER_MODELS[provider.id] ?? [],
}));

export function getModelsForProvider(providerId: string): Model[] {
  const provider = PROVIDERS.find((entry) => entry.providerId === providerId);
  return provider?.models ?? [];
}

export function getModelIdsForProvider(providerId: string): string[] {
  return getModelsForProvider(providerId).map((model) => model.id);
}

export function getDefaultModelForProvider(providerId: string): string | undefined {
  const models = getModelsForProvider(providerId);
  return models[0]?.id;
}

export function getReasoningEffortsForCodexModel(modelId: string): ReasoningEffort[] {
  const codexModelId = stripOpenAICodexModelPrefix(modelId);
  if (codexModelId === 'gpt-5.3-codex-spark') {
    return REASONING_EFFORTS.filter((effort) => effort.id !== 'none');
  }
  return REASONING_EFFORTS;
}

export function getReasoningEffortsForProvider(providerId: string, modelId?: string): ReasoningEffort[] {
  if (providerId !== 'openai-codex') return [];
  return modelId ? getReasoningEffortsForCodexModel(modelId) : REASONING_EFFORTS;
}

export function getDefaultReasoningEffortForProvider(providerId: string): ReasoningEffortId | undefined {
  return providerId === 'openai-codex' ? DEFAULT_REASONING_EFFORT : undefined;
}

export function normalizeReasoningEffort(value: unknown): ReasoningEffortId | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'minimal') return 'none';
  return REASONING_EFFORTS.some((effort) => effort.id === normalized)
    ? normalized as ReasoningEffortId
    : undefined;
}

export function stripOpenAICodexModelPrefix(modelId: string): string {
  return modelId.startsWith(OPENAI_CODEX_MODEL_PREFIX)
    ? modelId.slice(OPENAI_CODEX_MODEL_PREFIX.length)
    : modelId;
}

export function normalizeReasoningEffortForCodexModel(
  value: unknown,
  modelId: string,
): ReasoningEffortId | undefined {
  const effort = normalizeReasoningEffort(value);
  if (!effort) return undefined;
  const supported = getReasoningEffortsForCodexModel(modelId).some((entry) => entry.id === effort);
  return supported ? effort : DEFAULT_REASONING_EFFORT;
}

export function getModelDisplayName(modelId: string): string {
  const normalizedId = modelId.replace(/^(ollama|openrouter|openai-codex):/, '');

  for (const provider of PROVIDERS) {
    const model = provider.models.find((entry) => entry.id === normalizedId || entry.id === modelId);
    if (model) {
      return model.displayName;
    }
  }

  return normalizedId;
}
