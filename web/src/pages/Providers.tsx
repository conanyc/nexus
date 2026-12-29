import { tr, trt } from '../lib/i18n.ts';
import { useEffect, useState } from 'react';
import { ArrowRightLeft, Boxes, ExternalLink, KeyRound, Plus, RefreshCw, Trash2, Zap } from 'lucide-react';
import { PageHeader } from '../components/PageHeader.tsx';
import {
  Badge,
  Button,
  Field,
  Input,
  Panel,
  Select,
  Skeleton,
  Toggle,
} from '../components/ui.tsx';
import { Dialog, ConfirmDialog } from '../components/Dialog.tsx';
import { useToast } from '../components/Toast.tsx';
import { api } from '../lib/api.ts';
import type { Currency, ModelProvider, ProviderPreset } from '../lib/types.ts';
import type { PageProps } from '../lib/page.ts';
import { cn } from '../lib/cn.ts';

const symbolOf = (c: Currency | undefined) => (c === 'CNY' ? '¥' : '$');
const priceText = (v: number, c: Currency | undefined) => (v > 0 ? `${symbolOf(c)}${v}` : '—');

const CUSTOM = '__custom__';

const VENDOR_LABEL: Record<string, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  deepseek: 'DeepSeek',
  qianfan: tr("百度千帆"),
  kimi: tr("Kimi / 月之暗面"),
  zhipu: tr("智谱 GLM"),
  tencent: tr("腾讯云"),
};

const vendorLabel = (v: string) => VENDOR_LABEL[v] ?? v;

type TestResult = {
  ok: boolean;
  message: string;
  latencyMs: number;
  /** When all endpoints fail because the key was put in the wrong plan, which built-in plan to move it to */
  suggestPreset?: string;
  endpoints?: { label: string; protocol: string; status: number | null; ok: boolean; message: string; latencyMs: number }[];
};

type MoveResult = { targetId: string; targetName: string; created: boolean; keyMoved: boolean };

function AliasEditor({
  provider,
  presets,
  onSaved,
}: {
  provider: ModelProvider;
  presets: ProviderPreset[];
  onSaved: () => Promise<void>;
}) {
  const toast = useToast();
  const preset = presets.find((p) => p.key === provider.presetKey) ?? null;
  const hasPresetModels = !!preset?.models.length;

  const [modelId, setModelId] = useState('');
  const [alias, setAlias] = useState('');
  const [realModel, setRealModel] = useState('');
  const [inputPrice, setInputPrice] = useState('');
  const [outputPrice, setOutputPrice] = useState('');
  const [busy, setBusy] = useState(false);

  const currency: Currency = preset?.currency ?? 'USD';

  const pickModel = (id: string) => {
    setModelId(id);
    const m = preset?.models.find((x) => x.id === id);
    if (!m) return;
    setRealModel(m.id);
    setInputPrice(m.input === undefined ? '' : String(m.input));
    setOutputPrice(m.output === undefined ? '' : String(m.output));
    setAlias((prev) => prev || m.id);
  };

  const save = async () => {
    const finalModel = modelId === CUSTOM ? realModel.trim() : modelId;
    if (!finalModel) {
      toast.push(tr("先选一个模型"), 'error');
      return;
    }
    setBusy(true);
    try {
      await api.post(`/api/providers/${provider.id}/aliases`, {
        alias: alias.trim() || finalModel,
        modelId: modelId === CUSTOM ? undefined : modelId || undefined,
        realModel: finalModel,
        inputPrice,
        outputPrice,
      });
      await onSaved();
      setModelId('');
      setAlias('');
      setRealModel('');
      setInputPrice('');
      setOutputPrice('');
      toast.push(tr("别名已保存"), 'success');
    } catch (e) {
      toast.push((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const picked = preset?.models.find((m) => m.id === modelId);

  return (
    <div className="border-t border-line px-5 py-3">
      <div className="grid gap-2 sm:grid-cols-6">
        <div className="sm:col-span-4">
          {hasPresetModels ? (
            <Select
              value={modelId}
              onChange={(e) => {
                if (e.target.value === CUSTOM) {
                  setModelId(CUSTOM);
                  setRealModel('');
                  setInputPrice('');
                  setOutputPrice('');
                } else {
                  pickModel(e.target.value);
                }
              }}
              aria-label={tr("选择模型")}
            >
              <option value="">{tr("选择模型…")}</option>
              {preset!.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {tr(m.label)}（{tr(m.context)}）
                </option>
              ))}
              <option value={CUSTOM}>{tr("自定义模型名…")}</option>
            </Select>
          ) : (
            <Input
              value={realModel}
              onChange={(e) => setRealModel(e.target.value)}
              placeholder={tr("真实模型名")}
              aria-label={tr("真实模型名")}
            />
          )}
        </div>

        {hasPresetModels && modelId === CUSTOM ? (
          <Input
            value={realModel}
            onChange={(e) => setRealModel(e.target.value)}
            placeholder={tr("真实模型名，比如 ernie-5.1")}
            aria-label={tr("真实模型名")}
            className="sm:col-span-6"
          />
        ) : null}

        <Input
          value={alias}
          onChange={(e) => setAlias(e.target.value)}
          placeholder={tr("别名（留空用模型名）")}
          aria-label={tr("模型别名")}
          className="sm:col-span-2"
        />

        <Input
          value={inputPrice}
          onChange={(e) => setInputPrice(e.target.value)}
          placeholder={trt`输入 ${symbolOf(currency)}/M`}
          aria-label={tr("输入价格 每百万 Token")}
          className="sm:col-span-2"
          inputMode="decimal"
        />
        <Input
          value={outputPrice}
          onChange={(e) => setOutputPrice(e.target.value)}
          placeholder={trt`输出 ${symbolOf(currency)}/M`}
          aria-label={tr("输出价格 每百万 Token")}
          className="sm:col-span-2"
          inputMode="decimal"
        />
        <Button variant="secondary" onClick={() => void save()} disabled={busy} className="whitespace-nowrap sm:col-span-2">
          <Plus className="size-3.5" />{tr("\n          添加别名\n        ")}</Button>
      </div>
      {picked?.note ? <p className="mt-1.5 text-[11px] text-ink-faint">{picked.note}</p> : null}
    </div>
  );
}

function ProviderCard({
  provider,
  presets,
  onChange,
}: {
  provider: ModelProvider;
  presets: ProviderPreset[];
  onChange: () => Promise<void>;
}) {
  const toast = useToast();
  const [editingKey, setEditingKey] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [test, setTest] = useState<TestResult | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const preset = presets.find((p) => p.key === provider.presetKey) ?? null;

  const presetName = (key: string) => presets.find((p) => p.key === key)?.name ?? key;

  // Detect as you type: Token Plan keys have a fixed prefix, so a key in the wrong card can be caught immediately
  const crossHint = preset?.keyCrossHints?.find((h) => {
    try {
      return new RegExp(h.pattern).test(apiKey.trim());
    } catch {
      return false;
    }
  });

  /** Move the current card's (or just-entered) key to another built-in plan */
  const movePreset = async (presetKey: string, key?: string) => {
    setBusy('move');
    try {
      const r = await api.post<MoveResult>(`/api/providers/${provider.id}/move-preset`, { presetKey, apiKey: key });
      toast.push(
        r.keyMoved
          ? trt`Key 已改填到「${r.targetName}」${r.created ? tr("（已新建该方案）") : ''}`
          : trt`「${r.targetName}」已经有 Key，只把这边的 Key 清掉了`,
        'success',
      );
      setApiKey('');
      setEditingKey(false);
      setTest(null);
      await onChange();
    } catch (e) {
      toast.push((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  const patch = async (body: Record<string, unknown>, label: string) => {
    setBusy(label);
    try {
      await api.patch(`/api/providers/${provider.id}`, body);
      await onChange();
      toast.push(
        label === 'default-model' ? tr("默认模型已保存，节点重新点「接入网关」后生效") : tr("已保存，容器不用改"),
        'success',
      );
    } catch (e) {
      toast.push((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  const runTest = async () => {
    setBusy('test');
    try {
      const res = await api.post<TestResult>(`/api/providers/${provider.id}/test`);
      setTest(res);
      // Keep the toast to the conclusion only: per-endpoint details are already in the card, repeating them in a popup would clutter the page
      toast.push(res.ok ? res.message : tr("测试没通过，原因见卡片"), res.ok ? 'success' : 'error');
    } catch (e) {
      toast.push((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Panel className={cn(!provider.enabled && 'opacity-70')}>
      <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-3.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate text-[13px] font-medium text-ink">{tr(provider.name)}</h3>
            {provider.keyScope === 'plan' ? (
              <Badge tone="warn" dot={false}>{tr("\n                套餐 Key\n              ")}</Badge>
            ) : null}
            {provider.simulated ? (
              <Badge tone="warn" dot={false}>{tr("模拟")}</Badge>
            ) : (
              <Badge tone="ok" dot={false}>{tr("真实")}</Badge>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          {preset ? (
            <a
              href={preset.docsUrl}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-1 text-[11px] text-ink-faint hover:text-accent"
            >{tr("\n              文档\n              ")}<ExternalLink className="size-3" />
            </a>
          ) : null}
          <Toggle
            checked={provider.enabled}
            label={trt`启用 ${provider.name}`}
            onChange={(v) => void patch({ enabled: v }, 'toggle')}
          />
        </div>
      </div>

      {/* Default model: the one pinned when a container connects to this card; the container can override it */}
      {(() => {
        const models = new Map<string, string>();
        for (const a of provider.aliases) if (a.realModel) models.set(a.realModel, a.alias);
        for (const m of preset?.models ?? []) if (!models.has(m.id)) models.set(m.id, m.label || m.id);
        const current = provider.defaultModel || '';
        return (
          <div className="flex flex-wrap items-center gap-2 border-b border-line px-5 py-2.5">
            <span className="shrink-0 text-[11px] text-ink-faint">{tr("默认模型")}</span>
      <Select
        aria-label={trt`${provider.name} 默认模型`}
        className="min-w-64 max-w-full"
        title={current ? trt`当前默认模型：${current}` : tr("当前自动选择第一个别名")}
        value={current}
        disabled={busy === 'default-model'}
        onChange={(e) => void patch({ defaultModel: e.target.value }, 'default-model')}
      >
        <option value="">{tr("自动（第一个别名）")}</option>
        {[...models.entries()].map(([id, label]) => (
          <option key={id} value={id} title={id}>
            {label === id ? id : `${tr(label)} · ${id}`}
          </option>
        ))}
        {current && !models.has(current) ? <option value={current}>{current}</option> : null}
      </Select>
          </div>
        );
      })()}

      <div className="flex flex-wrap items-center gap-2 border-b border-line px-5 py-2.5">
        <span className="text-[11px] text-ink-faint">
          {provider.hasKey ? tr("Key 已加密存储") : tr("未填 Key，网关返回模拟响应")}
        </span>
        <div className="ml-auto flex gap-1.5">
          <Button onClick={() => void runTest()} disabled={busy === 'test'}>
            <Zap className="size-3.5" />
            {busy === 'test' ? tr("测试中…") : tr("测试连接")}
          </Button>
          <Button onClick={() => setEditingKey((v) => !v)}>
            <KeyRound className="size-3.5" />
            {provider.hasKey ? tr("更换 Key") : tr("填入 Key")}
          </Button>
          <Button variant="ghost" onClick={() => setConfirmDelete(true)} aria-label={trt`删除 ${provider.name}`}>
            <Trash2 className="size-3.5" />
          </Button>
        </div>
      </div>

      {preset?.keyScopeNote ? (
        <p className="border-b border-line bg-warn/5 px-5 py-2 text-[11px] leading-4 text-ink-dim text-pretty">
          {tr(preset.keyScopeNote)}
        </p>
      ) : null}
      {test ? (
        <div
          className={cn(
            'mx-5 mt-3 rounded-md border px-3 py-2 text-[11.5px]',
            test.ok ? 'border-ok/25 bg-ok/5' : 'border-err/25 bg-err/5',
          )}
        >
          <p className={test.ok ? 'text-ok' : 'text-err'}>{tr(test.message)}</p>
          {test.endpoints?.length ? (
            <ul className="mt-1.5 space-y-1">
              {test.endpoints.map((e) => (
                <li key={e.label} className="flex items-baseline gap-2 text-[11px]">
                  <span className={e.ok ? 'text-ok' : 'text-err'}>{e.ok ? '●' : '○'}</span>
                  <span className="text-ink-dim">{e.label}</span>
                  <span className="text-ink-faint">{tr(e.message)}</span>
                  {e.latencyMs > 0 ? <span className="num ml-auto text-ink-faint">{e.latencyMs}ms</span> : null}
                </li>
              ))}
            </ul>
          ) : null}
          {test.suggestPreset ? (
            <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-err/20 pt-2">
              <span className="text-ink-dim">改填到「{presetName(test.suggestPreset)}」</span>
              <Button
                variant="primary"
                disabled={busy === 'move'}
                onClick={() => void movePreset(test.suggestPreset!)}
              >
                <ArrowRightLeft className="size-3.5" />
                {busy === 'move' ? tr("搬移中…") : trt`改填到「${presetName(test.suggestPreset)}」`}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      {editingKey ? (
        <div className="mx-5 mt-3 rounded-md border border-line bg-canvas p-3">
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-48 flex-1">
              <Field label={tr("真实 API Key")} hint={tr("保存后不再回显")}>
                <Input
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={preset?.keyPlaceholder ?? 'sk-…'}
                  autoComplete="off"
                />
              </Field>
            </div>
            <Button
              variant="primary"
              disabled={!apiKey.trim() || busy === 'key' || !!crossHint}
              onClick={async () => {
                await patch({ apiKey }, 'key');
                setApiKey('');
                setEditingKey(false);
              }}
            >{tr("\n              保存\n            ")}</Button>
            <Button
              variant="ghost"
              onClick={() => void patch({ apiKey: '' }, 'sim')}
              title={tr("清空已存的 Key，改回模拟响应")}
            >{tr("\n              退回模拟\n            ")}</Button>
          </div>
          {crossHint ? (
            <div className="mt-2 rounded border border-warn/40 bg-warn/5 px-2.5 py-2">
              <p className="text-[11px] leading-4 text-warn text-pretty">{tr(crossHint.message)}</p>
              <Button
                variant="primary"
                className="mt-2"
                disabled={busy === 'move'}
                onClick={() => void movePreset(crossHint.suggestPreset, apiKey)}
              >
                <ArrowRightLeft className="size-3.5" />
                {busy === 'move' ? tr("搬移中…") : trt`改填到「${presetName(crossHint.suggestPreset)}」`}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="mt-1.5">
        {provider.aliases.length ? (
          <table className="w-full text-left text-[12px]">
            <thead>
              <tr className="border-b border-line text-[10.5px] text-ink-faint">
                <th scope="col" className="px-5 py-1.5 font-medium">{tr("别名")}</th>
                <th scope="col" className="px-3 py-1.5 font-medium">{tr("真实模型")}</th>
                <th scope="col" className="px-3 py-1.5 text-right font-medium">{tr("输入 /M")}</th>
                <th scope="col" className="px-3 py-1.5 text-right font-medium">{tr("输出 /M")}</th>
                <th scope="col" className="px-5 py-1.5 text-right font-medium">{tr("操作")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {provider.aliases.map((a) => (
                <tr key={a.alias}>
                  <td className="px-5 py-1.5 font-mono text-accent">{a.alias}</td>
                  <td className="px-3 py-1.5 font-mono text-ink-dim">{a.realModel}</td>
                  <td className="num px-3 py-1.5 text-right text-ink-dim">{priceText(a.inputPrice, a.currency)}</td>
                  <td className="num px-3 py-1.5 text-right text-ink-dim">{priceText(a.outputPrice, a.currency)}</td>
                  <td className="px-5 py-1.5 text-right">
                    <Button
                      variant="ghost"
                      onClick={async () => {
                        await api.del(`/api/providers/${provider.id}/aliases/${encodeURIComponent(a.alias)}`);
                        await onChange();
                        toast.push(tr("别名已删除"), 'warn');
                      }}
                    >{tr("\n                      删除\n                    ")}</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="px-5 py-3 text-[11px] text-ink-faint">{tr("暂无别名")}</p>
        )}
      </div>

      <AliasEditor provider={provider} presets={presets} onSaved={onChange} />

      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title={trt`删除提供商「${provider.name}」？`}
        desc={tr("模型别名会一起删除。")}
        confirmLabel={tr("删除")}
        onConfirm={async () => {
          setConfirmDelete(false);
          try {
            await api.del(`/api/providers/${provider.id}`);
            await onChange();
            toast.push(tr("提供商已删除"), 'warn');
          } catch (e) {
            toast.push((e as Error).message, 'error');
          }
        }}
      />
    </Panel>
  );
}

export function ProvidersPage({ overview, refresh }: PageProps) {
  const toast = useToast();
  const [presets, setPresets] = useState<ProviderPreset[]>([]);
  const [open, setOpen] = useState(false);
  const [presetKey, setPresetKey] = useState('');
  const [form, setForm] = useState({ name: '', kind: 'openai' as 'openai' | 'anthropic', baseUrl: '', apiKey: '' });
  const [busy, setBusy] = useState(false);

  const providers = overview?.providers ?? [];

  useEffect(() => {
    void api
      .get<ProviderPreset[]>('/api/providers/presets')
      .then(setPresets)
      .catch(() => setPresets([]));
  }, []);

  const chosen = presets.find((p) => p.key === presetKey) ?? null;
  const vendors = [...new Set(presets.map((p) => p.vendor))];

  const create = async () => {
    if (!presetKey) {
      toast.push(tr("先选一个供应商"), 'error');
      return;
    }
    if (presetKey === CUSTOM && (!form.name.trim() || !form.baseUrl.trim())) {
      toast.push(tr("名称和 Base URL 都要填"), 'error');
      return;
    }
    setBusy(true);
    try {
      await api.post(
        '/api/providers',
        presetKey === CUSTOM
          ? { ...form }
          : { presetKey, apiKey: form.apiKey, name: chosen?.name, kind: chosen?.kind, baseUrl: chosen?.baseUrl },
      );
      await refresh();
      setOpen(false);
      setPresetKey('');
      setForm({ name: '', kind: 'openai', baseUrl: '', apiKey: '' });
      toast.push(tr("提供商已创建"), 'success');
    } catch (e) {
      toast.push((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <PageHeader
        title={tr("提供商")}
        actions={
          <>
            <Button onClick={() => void refresh()}>
              <RefreshCw className="size-3.5" />{tr("\n              刷新\n            ")}</Button>
            <Button variant="primary" onClick={() => setOpen(true)}>
              <Plus className="size-3.5" />{tr("\n              新增提供商\n            ")}</Button>
          </>
        }
      />

      {!overview ? (
        <div className="grid gap-4 xl:grid-cols-2">
          <Skeleton className="h-64 w-full" />
          <Skeleton className="h-64 w-full" />
        </div>
      ) : providers.length ? (
        <div className="grid gap-4 xl:grid-cols-2">
          {providers.map((p) => (
            <ProviderCard key={p.id} provider={p} presets={presets} onChange={refresh} />
          ))}
        </div>
      ) : (
        <Panel className="p-8 text-center">
          <Boxes className="mx-auto size-6 text-ink-faint" />
          <p className="mt-2 text-sm text-ink">{tr("还没有配置提供商")}</p>
          <Button variant="primary" className="mt-4" onClick={() => setOpen(true)}>{tr("\n            新增提供商\n          ")}</Button>
        </Panel>
      )}

      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        title={tr("新增提供商")}
        width="max-w-2xl"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>{tr("取消")}</Button>
            <Button variant="primary" onClick={() => void create()} disabled={busy}>
              {busy ? tr("创建中…") : tr("创建")}
            </Button>
          </>
        }
      >
          <div className="space-y-3">
            {vendors.map((v) => (
              <div key={v}>
                <p className="mb-1.5 text-[10.5px] font-medium tracking-wide text-ink-faint">{vendorLabel(v)}</p>
                <div className="grid gap-2 sm:grid-cols-2">
                  {presets
                    .filter((p) => p.vendor === v)
                    .map((p) => (
                      <button
                        key={p.key}
                        type="button"
                        onClick={() => setPresetKey(p.key)}
                        aria-pressed={presetKey === p.key}
                        className={cn(
                          'rounded-md border px-3 py-2 text-left transition-colors duration-150',
                          presetKey === p.key
                            ? 'border-accent/50 bg-accent/5'
                            : 'border-line bg-surface hover:border-line-strong hover:bg-surface-2',
                        )}
                      >
                        <p className="flex items-center justify-between gap-2 text-[12.5px] font-medium text-ink">
                          <span className="truncate">{tr(p.name)}</span>
                          {presetKey === p.key ? (
                            <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-hidden="true" />
                          ) : null}
                        </p>
                        <p className="num mt-0.5 text-[10.5px] text-ink-faint">
                          {p.endpoints.length} 端点 · {p.models.length} 个模型
                        </p>
                        {p.keyScope === 'plan' ? (
                          <p className="mt-0.5 text-[10.5px] text-warn">{tr("需套餐 Key")}</p>
                        ) : null}
                      </button>
                    ))}
                </div>
              </div>
            ))}
            <div>
              <p className="mb-1.5 text-[10.5px] font-medium tracking-wide text-ink-faint">{tr("其他")}</p>
              <button
                type="button"
                onClick={() => setPresetKey(CUSTOM)}
                aria-pressed={presetKey === CUSTOM}
                className={cn(
                  'w-full rounded-md border px-3 py-2 text-left transition-colors duration-150',
                  presetKey === CUSTOM
                    ? 'border-accent/50 bg-accent/5'
                    : 'border-line bg-surface hover:border-line-strong hover:bg-surface-2',
                )}
              >
                <p className="text-[12.5px] font-medium text-ink">{tr("自定义")}</p>
              </button>
            </div>

          {chosen ? (
            <div className="rounded-md border border-line bg-canvas px-3 py-2">
              <p className="num text-[11px] text-ink-faint">
                {chosen.models.length} 个模型
              </p>
              {chosen.keyScopeNote ? (
                <p className="mt-1.5 text-[11px] leading-4 text-warn text-pretty">{tr(chosen.keyScopeNote)}</p>
              ) : null}
            </div>
          ) : null}

          {presetKey === CUSTOM ? (
            <>
              <Field label={tr("显示名称")}>
                <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder={tr("例如 公司网关")} />
              </Field>
              <Field label={tr("协议类型")}>
                <Select
                  value={form.kind}
                  onChange={(e) => setForm({ ...form, kind: e.target.value as 'openai' | 'anthropic' })}
                >
                  <option value="openai">{tr("openai（OpenAI 兼容）")}</option>
                  <option value="anthropic">{tr("anthropic（Claude 原生）")}</option>
                </Select>
              </Field>
              <Field label="Base URL">
                <Input
                  value={form.baseUrl}
                  onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                  placeholder="https://api.example.com/v1"
                />
              </Field>
            </>
          ) : null}

          <Field label={tr("API Key（可选）")} hint={tr("留空先用模拟响应")}>
            <Input
              type="password"
              value={form.apiKey}
              onChange={(e) => setForm({ ...form, apiKey: e.target.value })}
              placeholder={chosen?.keyPlaceholder ?? 'sk-…'}
              autoComplete="off"
            />
          </Field>
        </div>
      </Dialog>
    </>
  );
}
