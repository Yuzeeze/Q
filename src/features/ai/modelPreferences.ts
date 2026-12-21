import { providers, reasoningEfforts, type AiModel, type Provider, type ReasoningEffort } from '../../../shared/ai.ts';

const CUSTOM_MODELS_STORAGE_KEY = 'q.ai.customModels.v1';
const MODEL_CONFIG_STORAGE_KEY = 'q.ai.modelConfig.v1';
const CUSTOM_MODEL_ID_PATTERN = /^[a-zA-Z0-9_.:/-]{1,200}$/;
export type CustomModelMap = Partial<Record<Provider, string[]>>;
export type SelectedModelMap = Partial<Record<Provider, string>>;
export type ReasoningChoiceMap = Record<string, ReasoningEffort>;

interface StoredModelConfig {
  provider?: Provider;
  models?: SelectedModelMap;
  reasoningEfforts?: ReasoningChoiceMap;
}

function isProvider(value: unknown): value is Provider {
  return typeof value === 'string' && (providers as readonly string[]).includes(value);
}

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (reasoningEfforts as readonly string[]).includes(value);
}

function readModelConfig(): StoredModelConfig {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(MODEL_CONFIG_STORAGE_KEY) ?? '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const record = raw as Record<string, unknown>;
    const config: StoredModelConfig = {};
    if (isProvider(record.provider)) {
      config.provider = record.provider;
    }
    if (record.models && typeof record.models === 'object' && !Array.isArray(record.models)) {
      const models: SelectedModelMap = {};
      for (const provider of providers) {
        const value = (record.models as Record<string, unknown>)[provider];
        if (typeof value === 'string' && CUSTOM_MODEL_ID_PATTERN.test(value)) {
          models[provider] = value;
        }
      }
      if (Object.keys(models).length) config.models = models;
    }
    if (record.reasoningEfforts && typeof record.reasoningEfforts === 'object' && !Array.isArray(record.reasoningEfforts)) {
      const efforts: ReasoningChoiceMap = {};
      for (const [modelId, value] of Object.entries(record.reasoningEfforts as Record<string, unknown>)) {
        if (CUSTOM_MODEL_ID_PATTERN.test(modelId) && isReasoningEffort(value)) {
          efforts[modelId] = value;
        }
      }
      if (Object.keys(efforts).length) config.reasoningEfforts = efforts;
    }
    return config;
  } catch {
    return {};
  }
}

function writeModelConfig(config: StoredModelConfig): void {
  try {
    localStorage.setItem(MODEL_CONFIG_STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Local storage is optional; model preferences still work for this session.
  }
}

export function loadSelectedProvider(fallback: Provider = 'chatgpt'): Provider {
  return readModelConfig().provider ?? fallback;
}

export function saveSelectedProvider(provider: Provider): void {
  const config = readModelConfig();
  config.provider = provider;
  writeModelConfig(config);
}

export function loadSelectedModel(provider: Provider): string {
  return readModelConfig().models?.[provider] ?? '';
}

export function saveSelectedModel(provider: Provider, model: string): void {
  const config = readModelConfig();
  const models: SelectedModelMap = { ...config.models };
  if (model && CUSTOM_MODEL_ID_PATTERN.test(model)) {
    models[provider] = model;
  } else {
    delete models[provider];
  }
  if (Object.keys(models).length) config.models = models;
  else delete config.models;
  writeModelConfig(config);
}

export function loadReasoningChoices(): ReasoningChoiceMap {
  return readModelConfig().reasoningEfforts ?? {};
}

export function saveReasoningChoice(
  model: string,
  value: string,
  current: ReasoningChoiceMap = loadReasoningChoices(),
): ReasoningChoiceMap {
  const next: ReasoningChoiceMap = { ...current };
  if (!model || !CUSTOM_MODEL_ID_PATTERN.test(model)) return next;
  if (isReasoningEffort(value)) {
    next[model] = value;
  } else {
    delete next[model];
  }
  const config = readModelConfig();
  if (Object.keys(next).length) config.reasoningEfforts = next;
  else delete config.reasoningEfforts;
  writeModelConfig(config);
  return next;
}

export function resolvePreferredModel(list: AiModel[], preferred: string, current = ''): string {
  if (current && list.some((model) => model.slug === current)) return current;
  if (preferred && list.some((model) => model.slug === preferred)) return preferred;
  return pickDefaultModel(list);
}

function readCustomModels(): CustomModelMap {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(CUSTOM_MODELS_STORAGE_KEY) ?? '{}');
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const map: CustomModelMap = {};
    for (const provider of providers) {
      const list = (raw as Record<string, unknown>)[provider];
      if (!Array.isArray(list)) continue;
      const ids = Array.from(new Set(
        list.filter((id): id is string => typeof id === 'string' && CUSTOM_MODEL_ID_PATTERN.test(id)),
      ));
      if (ids.length) map[provider] = ids;
    }
    return map;
  } catch {
    return {};
  }
}

function writeCustomModels(map: CustomModelMap): void {
  try {
    localStorage.setItem(CUSTOM_MODELS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Local storage is optional; custom models still work for this session.
  }
}

export function loadCustomModels(provider: Provider): string[] {
  return readCustomModels()[provider] ?? [];
}

export function addCustomModels(
  provider: Provider,
  input: string,
): { customModels: string[]; added: string[]; invalid: string[] } {
  const parts = input.split(/[\n,，;；]+/).map((part) => part.trim()).filter(Boolean);
  const invalid = parts.filter((id) => !CUSTOM_MODEL_ID_PATTERN.test(id));
  const valid = Array.from(new Set(parts.filter((id) => CUSTOM_MODEL_ID_PATTERN.test(id))));
  const map = readCustomModels();
  const existing = map[provider] ?? [];
  const customModels = Array.from(new Set([...existing, ...valid]));
  if (customModels.length) map[provider] = customModels;
  else delete map[provider];
  writeCustomModels(map);
  return { customModels, added: valid.filter((id) => !existing.includes(id)), invalid };
}

export function removeCustomModel(provider: Provider, id: string): string[] {
  const map = readCustomModels();
  const next = (map[provider] ?? []).filter((modelId) => modelId !== id);
  if (next.length) map[provider] = next;
  else delete map[provider];
  writeCustomModels(map);
  return next;
}

export function mergeModels(base: AiModel[], custom: string[]): AiModel[] {
  const seen = new Set(base.map((model) => model.slug));
  const merged = [...base];
  for (const id of custom) {
    if (seen.has(id)) continue;
    seen.add(id);
    merged.push({ slug: id, displayName: id });
  }
  return merged;
}

const preferredModelSlugs = ['deepseek-chat', 'deepseek-reasoner', 'gpt-6-luna', 'deepseek-flash'];

export function pickDefaultModel(list: AiModel[]): string {
  for (const slug of preferredModelSlugs) {
    if (list.some((model) => model.slug === slug)) return slug;
  }
  return (list.find((model) => model.slug.includes('flash')) ?? list[0])?.slug ?? '';
}
