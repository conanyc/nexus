/**
 * Model selection decision: container-level override > provider default model > alias inference.
 *
 * Background: there used to be no "default model" concept, and the backend took aliases[0] from each card during config injection,
 * so multiple containers on the same vendor could only be pinned to one model. The decision is now centralized here,
 * with the container version (service.ts) and the Windows local version (windows-service.ts) sharing one priority order.
 */
import { providersStore } from '../config/store.ts';
import { findPreset } from '../config/presets.ts';
import type { CliToolId, EndpointProtocol, ModelProvider } from '../domain/types.ts';

/**
 * Tools that can hold a per-node model override.
 *
 * Single source of truth: the PATCH handler writes these keys, the repo deserializes them, and overrideOf
 * reads them. Each of those used to spell the list out itself, so adding a tool in only one place made its
 * selection persist and then silently disappear on read (observed with dsh-tui).
 *
 * workbuddy is excluded on purpose: its model lives per models.json entry, not per node.
 */
export const OVERRIDE_TOOLS = ['claude', 'codex', 'kimi', 'dsh-tui'] as const satisfies readonly CliToolId[];

export function isOverrideTool(id: string): id is (typeof OVERRIDE_TOOLS)[number] {
  return (OVERRIDE_TOOLS as readonly string[]).includes(id);
}

export interface ModelOption {
  providerId: string;
  providerName: string;
  /** Real model name (this is what gets written into the CLI config) */
  model: string;
  /** UI display name (an alias or a preset name with a Chinese annotation) */
  label: string;
  /** Whether this is the provider's default model */
  isDefault: boolean;
  hasKey: boolean;
  simulated: boolean;
}

/** Default model for a single card: explicit selection > first alias > first preset model */
export function providerDefaultModel(p: ModelProvider): string | null {
  if (p.defaultModel?.trim()) return p.defaultModel.trim();
  const fromAlias = p.aliases.find((a) => a.realModel)?.realModel;
  if (fromAlias) return fromAlias;
  return findPreset(p.presetKey)?.models?.[0]?.id ?? null;
}

/**
 * List all selectable models for a protocol, for the container detail page dropdown.
 * Cards with a real Key come first; within a card, the default model comes first.
 */
export function modelOptions(need: EndpointProtocol): ModelOption[] {
  const out: ModelOption[] = [];
  const seen = new Set<string>();
  for (const p of providersStore.list()) {
    if (!p.enabled || !providersStore.supports(p, need)) continue;
    const def = providerDefaultModel(p);
    const preset = findPreset(p.presetKey);
    const entries: { model: string; label: string }[] = [];
    for (const a of p.aliases) if (a.realModel) entries.push({ model: a.realModel, label: a.alias });
    for (const m of preset?.models ?? []) entries.push({ model: m.id, label: m.label || m.id });
    if (def && !entries.some((e) => e.model === def)) entries.unshift({ model: def, label: def });
    for (const e of entries) {
      const k = `${p.id}:${e.model}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({
        providerId: p.id,
        providerName: p.name,
        model: e.model,
        label: e.label,
        isDefault: e.model === def,
        hasKey: p.hasKey,
        simulated: p.simulated,
      });
    }
  }
  out.sort((a, b) => {
    if (a.hasKey !== b.hasKey) return a.hasKey ? -1 : 1;
    if (a.providerId !== b.providerId) return a.providerName.localeCompare(b.providerName);
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return 0;
  });
  return out;
}

/** Find the provider that owns a given real model; prefer one with a real Key, then a simulated card */
export function findModelOwner(model: string, need: EndpointProtocol): ModelProvider | null {
  const all = providersStore.list().filter(
    (p) =>
      p.enabled &&
      providersStore.supports(p, need) &&
      (p.defaultModel === model ||
        p.aliases.some((a) => a.realModel === model) ||
        (findPreset(p.presetKey)?.models ?? []).some((m) => m.id === model)),
  );
  return all.find((p) => p.hasKey && !p.simulated) ?? all[0] ?? null;
}

/** The keys of container modelOverrides are CLI ids; narrow them here to avoid string-index pollution */
export function overrideOf(
  overrides: Record<string, string | undefined> | undefined,
  toolId: string,
): string | null {
  if (!overrides) return null;
  if (!isOverrideTool(toolId)) return null;
  const v = overrides[toolId];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}
