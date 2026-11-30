/**
 * 模型选择决策：容器级覆盖 > 提供商默认模型 > 别名推断。
 *
 * 背景：以前没有"默认模型"概念，后端在配置注入时取每张卡的 aliases[0]，
 * 导致同一厂商的多个容器只能钉到同一个模型。现在把决策收敛到这里，
 * 容器版（service.ts）与 Windows 本机版（windows-service.ts）共用一套优先级。
 */
import { providersStore } from '../config/store.ts';
import { findPreset } from '../config/presets.ts';
import type { EndpointProtocol, ModelProvider } from '../domain/types.ts';

export interface ModelOption {
  providerId: string;
  providerName: string;
  /** 真实模型名（写进 CLI 配置的就是它） */
  model: string;
  /** 界面展示名（别名或有中文标注的预设名） */
  label: string;
  /** 是否为该提供商的默认模型 */
  isDefault: boolean;
  hasKey: boolean;
  simulated: boolean;
}

/** 单张卡的默认模型：显式勾选 > 第一个别名 > 预设第一个模型 */
export function providerDefaultModel(p: ModelProvider): string | null {
  if (p.defaultModel?.trim()) return p.defaultModel.trim();
  const fromAlias = p.aliases.find((a) => a.realModel)?.realModel;
  if (fromAlias) return fromAlias;
  return findPreset(p.presetKey)?.models?.[0]?.id ?? null;
}

/**
 * 列出某协议下所有可勾选的模型，供容器详情页下拉。
 * 有真实 Key 的卡排前面，同卡内默认模型排前面。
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

/** 找到拥有某真实模型的提供商；优先有真实 Key 的，其次模拟卡 */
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

/** 容器 modelOverrides 的键就是 CLI id，这里做一次窄化，避免 string 索引污染 */
export function overrideOf(
  overrides: Record<string, string | undefined> | undefined,
  toolId: string,
): string | null {
  if (!overrides) return null;
  if (toolId !== 'claude' && toolId !== 'codex' && toolId !== 'kimi') return null;
  const v = overrides[toolId];
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}
