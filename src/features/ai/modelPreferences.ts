import { providers, type AiModel, type Provider } from '../../../shared/ai.ts';

export const CUSTOM_MODELS_STORAGE_KEY = 'q.ai.customModels.v1';
export const CUSTOM_MODEL_ID_PATTERN = /^[a-zA-Z0-9_.:/-]{1,200}$/;
export type CustomModelMap = Partial<Record<Provider, string[]>>;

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
