import { tr, trt } from '../lib/i18n.ts';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Download,
  Loader2,
  RefreshCw,
  Settings2,
  Trash2,
  XCircle,
} from 'lucide-react';
import { PageHeader } from '../components/PageHeader.tsx';
import { Badge, Button, CodeBlock, CopyButton, KV, Panel, PanelHead, Select, Skeleton } from '../components/ui.tsx';
import { ConfirmDialog } from '../components/Dialog.tsx';
import { useToast } from '../components/Toast.tsx';
import { api } from '../lib/api.ts';
import { CLI_LABEL, CLI_STATUS_META, containerStatusMeta, fmtDateTime, relTime } from '../lib/format.ts';

const JOB_STATUS_LABEL: Record<string, string> = { running: tr("进行中"), success: tr("已完成"), error: tr("失败") };
import type { PageProps } from '../lib/page.ts';
import type { AnmContainer, Job, ProbeEntry, ProbeResponse } from '../lib/types.ts';
import { cn } from '../lib/cn.ts';

interface ModelOption {
  providerId: string;
  providerName: string;
  model: string;
  label: string;
  isDefault: boolean;
  hasKey: boolean;
  simulated: boolean;
}

interface DetailPayload {
  container: AnmContainer;
  inspect: {
    name: string;
    image: string;
    created: string;
    state: { Status: string; StartedAt: string };
    env: string[];
    mounts: string[];
    networkMode: string;
    cmd: string[] | null;
  } | null;
  gatewayBase: string;
}

interface ToolMeta {
  id: string;
  protocol: 'anthropic' | 'codex' | 'openai';
  endpoint: string;
  configType: 'env' | 'file';
  requiresRuntime: 'node' | 'python' | 'none';
  configHint: string;
  /** Windows host only: WorkBuddy has no in-container presence */
  localOnly?: boolean;
  /** Shipped by its own installer; Nexus only takes over its config */
  installable?: boolean;
  /** One credential/model per config entry, so a single node-level model override does not apply */
  perEntryModel?: boolean;
}

const TOOLS: ToolMeta[] = [
  { id: 'claude', protocol: 'anthropic', endpoint: '/anthropic', configType: 'env', requiresRuntime: 'node', configHint: '~/.claude/settings.json' },
  { id: 'codex', protocol: 'codex', endpoint: '/codex/v1', configType: 'file', requiresRuntime: 'node', configHint: '~/.codex/config.toml' },
  // Kimi Code CLI is a single-binary distribution, no Node/Python needed; config is written to TOML, it does not read env vars
  { id: 'kimi', protocol: 'openai', endpoint: '/openai/v1', configType: 'file', requiresRuntime: 'none', configHint: '~/.kimi-code/config.toml' },
  // dsh-TUI keeps its provider route in the profile patch layer; taking it over registers a route pointing at /dsh/v1
  { id: 'dsh-tui', protocol: 'openai', endpoint: '/dsh/v1', configType: 'file', requiresRuntime: 'node', configHint: '$DSH_HOME/profiles/dsh-tui/cordis.patch.yml' },
  // WorkBuddy keeps one url+Key per custom model; taking it over rewrites every entry instead of injecting one base URL
  { id: 'workbuddy', protocol: 'openai', endpoint: '/workbuddy/v1', configType: 'file', requiresRuntime: 'none', configHint: '~/.workbuddy/models.json', localOnly: true, installable: false, perEntryModel: true },
];

/** Count model entries in a WorkBuddy models.json payload; masked keys keep it valid JSON */
function countModels(raw?: string | null): number {
  if (!raw) return 0;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.length;
    const list = (parsed as { models?: unknown }).models;
    return Array.isArray(list) ? list.length : 0;
  } catch {
    return 0;
  }
}

function StepIcon({ status }: { status: string }) {
  if (status === 'success') return <CheckCircle2 className="size-3.5 text-ok" />;
  if (status === 'error') return <XCircle className="size-3.5 text-err" />;
  if (status === 'running') return <Loader2 className="size-3.5 animate-spin text-accent" />;
  return <CircleDashed className="size-3.5 text-ink-faint" />;
}

export function ContainerDetailPage({ overview, refresh, live, navigate, containerId }: PageProps & { containerId: string }) {
  const toast = useToast();
  const [detail, setDetail] = useState<DetailPayload | null>(null);
  const [probe, setProbe] = useState<ProbeResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [confirmUninstall, setConfirmUninstall] = useState<string | null>(null);
  const [check, setCheck] = useState<{ ok: boolean; via: string; detail: string } | null>(null);
  /** Available models per protocol, used by the CLI dropdowns */
  const [models, setModels] = useState<Record<string, ModelOption[]>>({});
  const [savingModel, setSavingModel] = useState<string | null>(null);
  /** CLI card expansion state: all collapsed by default, toggle via the top-right icon */
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  /** WorkBuddy's config is per-model, so it is auto-expanded once when detected but not yet routed — otherwise the row gives no hint that there is anything to configure */
  const wbAutoExpanded = useRef(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api.get<DetailPayload>(`/api/containers/${containerId}`);
      setDetail(data);
    } catch (e) {
      toast.push((e as Error).message, 'error');
    } finally {
      setLoading(false);
    }
  }, [containerId, toast]);

  const runProbe = useCallback(async () => {
    setBusy('probe');
    try {
      const res = await api.get<ProbeResponse>(`/api/containers/${containerId}/cli`);
      setProbe(res);
      const wb = res.tools?.find((t) => t.tool === 'workbuddy');
      if (!wbAutoExpanded.current && wb?.result.installed && !wb.result.configMatchesGateway) {
        wbAutoExpanded.current = true;
        setExpanded((s) => ({ ...s, workbuddy: true }));
      }
      await refresh();
    } catch (e) {
      toast.push((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  }, [containerId, refresh, toast]);

  useEffect(() => {
    void load();
    void runProbe();
    // The model list only changes with provider config, so fetch it once when the detail view opens
    void Promise.all(
      ['anthropic', 'codex', 'openai'].map(async (p) => {
        try {
          return [p, await api.get<ModelOption[]>(`/api/models?protocol=${p}`)] as const;
        } catch {
          return [p, []] as const;
        }
      }),
    ).then((entries) => setModels(Object.fromEntries(entries)));
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containerId]);

  // Job progress polling
  useEffect(() => {
    if (pollRef.current) clearInterval(pollRef.current);
    if (!job || job.status !== 'running') return;
    pollRef.current = setInterval(async () => {
      try {
        const next = await api.get<Job>(`/api/jobs/${job.id}`);
        setJob(next);
        if (next.status !== 'running') {
          await refresh();
          await runProbe();
          if (next.status === 'success') toast.push(trt`${next.title} 完成`, 'success');
          else toast.push(next.error ?? trt`${next.title} 失败`, 'error');
        }
      } catch {
        /* Ignore a single failed poll */
      }
    }, 1200);
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [job, refresh, runProbe, toast]);

  const container = detail?.container ?? overview?.containers.find((c) => c.id === containerId) ?? null;

  const act = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    try {
      await fn();
      await refresh();
      await runProbe();
    } catch (e) {
      toast.push((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  const install = async (toolId: string) => {
    setBusy(`install:${toolId}`);
    try {
      const started = await api.post<Job>(`/api/containers/${containerId}/cli/${toolId}/install`);
      setJob(started);
      toast.push(trt`已开始安装 ${CLI_LABEL[toolId] ?? toolId}，进度见右侧任务`, 'info');
    } catch (e) {
      toast.push((e as Error).message, 'error');
    } finally {
      setBusy(null);
    }
  };

  /** Save this CLI's model selection; empty string = revert to the provider's default model */
  const saveModel = async (toolId: string, model: string) => {
    setSavingModel(toolId);
    try {
      await api.patch(`/api/containers/${containerId}/models`, { [toolId]: model || null });
      await load();
      await refresh();
      toast.push(model ? tr("模型已选择，点「接入网关」写入配置后生效") : tr("已恢复默认模型，点「重新配置」后生效"), 'success');
    } catch (e) {
      toast.push((e as Error).message, 'error');
    } finally {
      setSavingModel(null);
    }
  };

  if (loading && !detail) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-9 w-56" />
        <Skeleton className="h-40 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (!container) {
    return (
      <Panel className="p-8 text-center">
        <p className="text-sm text-ink">{tr("容器不存在或已被移除")}</p>
        <Button className="mt-4" onClick={() => navigate('/containers')}>{tr("\n          返回容器列表\n        ")}</Button>
      </Panel>
    );
  }

  const meta = CLI_STATUS_META[container.cliStatus] ?? CLI_STATUS_META.unknown;
  const local = container.nodeKind === 'windows-local' || container.id === 'local-windows';
  // Local-only clients such as WorkBuddy are hidden for Docker containers
  const tools = TOOLS.filter((t) => !t.localOnly || local);
  const base = detail?.gatewayBase ?? (local ? 'http://127.0.0.1:8899' : 'http://host.docker.internal:8899');
  const key = container.virtualKey ?? tr("（尚未生成）");

  const probeOf = (toolId: string): ProbeEntry | undefined => probe?.tools.find((t) => t.tool === toolId);

  const curlSample = `curl -s ${base}/anthropic/v1/messages \\
  -H "x-api-key: ${container.virtualKey ?? 'nm_xxxxxxxx'}" \\
  -H "anthropic-version: 2023-06-01" \\
  -H "content-type: application/json" \\
  -d '{"model":"fast","max_tokens":64,"messages":[{"role":"user","content":"hi"}]}'`;

  return (
    <>
      <PageHeader
        breadcrumb={
          <button type="button" onClick={() => navigate('/containers')} className="inline-flex items-center gap-1 hover:text-ink">
            <ArrowLeft className="size-3" />{tr("\n            节点\n          ")}</button>
        }
        title={container.name}
        desc={tr(local ? "Windows 宿主机" : container.image)}
        actions={
          <>
            <Badge tone={containerStatusMeta(container.status).tone}>{tr(containerStatusMeta(container.status).label)}</Badge>
            <Badge tone={meta.tone}>{tr(meta.label)}</Badge>
            <Button onClick={() => void runProbe()} disabled={busy === 'probe'}>
              <RefreshCw className={cn('size-3.5', busy === 'probe' && 'animate-spin')} />{tr("\n              重新探测\n            ")}</Button>
          </>
        }
      />

      <div className="grid gap-4 xl:grid-cols-3">
        <div className="space-y-4 xl:col-span-2">
          <Panel>
            <PanelHead
              title={tr("AI CLI 生命周期")}
              actions={
                <span className="text-[11px] text-ink-faint">
                  {container.lastProbeAt ? trt`探测于 ${relTime(container.lastProbeAt)}` : tr("尚未探测")}
                </span>
              }
            />
            <div className="divide-y divide-line">
              {tools.map((tool) => {
                const p = probeOf(tool.id);
                const workbuddyProjects = probe?.workbuddyProjects ?? [];
                // WorkBuddy has no single base URL, so the row shows how many custom models are actually in scope
                const modelCount = tool.perEntryModel
                  ? countModels(p?.result.configRaw) + workbuddyProjects.reduce((sum, x) => sum + x.models, 0)
                  : 0;
                // Before the first probe returns, rows must read "probing", not "not installed" — otherwise the page
                // briefly claims nothing is installed, which reads as "this client is not supported"
                const pending = !p;
                const installed = p?.result.installed ?? false;
                const configured = p?.result.configMatchesGateway ?? false;
                const runtimeOk =
                  tool.requiresRuntime === 'none'
                    ? true
                    : tool.requiresRuntime === 'node'
                      ? !!p?.result.runtimes.npm
                      : !!(p?.result.runtimes.python3 && p?.result.runtimes.pip);
                const isPrimary = container.cliTool === tool.id;

                const open = !!expanded[tool.id];
                const overrideModel = container.modelOverrides?.[tool.id as keyof NonNullable<typeof container.modelOverrides>];

                return (
                  <div key={tool.id}>
                    {/* Collapsed summary: always show CLI name and key status, icon on the right toggles expansion */}
                    <div className="flex items-center justify-between gap-3 px-5 py-3">
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-left"
                        onClick={() => setExpanded((s) => ({ ...s, [tool.id]: !open }))}
                        aria-expanded={open}
                        aria-label={trt`${open ? tr("收起") : tr("展开")} ${CLI_LABEL[tool.id]} 配置详情`}
                      >
                        <h3 className="text-[13px] font-medium text-ink">{CLI_LABEL[tool.id]}</h3>
                        {isPrimary ? <Badge tone="info" dot={false}>{tr("主 CLI")}</Badge> : null}
                        {pending ? (
                          <Badge tone="muted" dot={false}>{tr("探测中…")}</Badge>
                        ) : (
                          <>
                            <Badge tone={installed ? 'ok' : 'muted'} dot={false}>
                              {installed
                                ? tr(tool.installable === false ? "已发现" : "已安装")
                                : tr(tool.installable === false ? "未发现" : "未安装")}
                            </Badge>
                            <Badge tone={configured ? 'ok' : installed ? 'warn' : 'muted'} dot={false}>
                              {configured ? tr("已接网关") : tr("未接网关")}
                            </Badge>
                          </>
                        )}
                        {installed && tool.perEntryModel ? (
                          <span
                            className="text-[10.5px] text-ink-faint"
                            title={tr("用户级与项目级 models.json 中的自定义模型总数")}
                          >
                            {modelCount}
                            {tr(" 个自定义模型")}
                          </span>
                        ) : null}
                        {installed && overrideModel ? (
                          <span className="truncate font-mono text-[10.5px] text-ink-faint" title={overrideModel}>
                            {overrideModel}
                          </span>
                        ) : null}
                      </button>
                      <button
                        type="button"
                        className="flex size-7 shrink-0 items-center justify-center rounded-md text-ink-faint transition-colors duration-150 hover:bg-surface-2 hover:text-ink"
                        onClick={() => setExpanded((s) => ({ ...s, [tool.id]: !open }))}
                        aria-expanded={open}
                        aria-label={trt`${open ? tr("收起") : tr("展开")} ${CLI_LABEL[tool.id]} 配置详情`}
                      >
                        {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
                      </button>
                    </div>

                    {/* Expanded view: runtime / model / actions / raw config */}
                    {open ? (
                      <div className="expand-in border-t border-line px-5 py-4">
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <p className="font-mono text-[11px] text-ink-faint">
                              {p?.result.binPath ?? tr(tool.perEntryModel ? "未找到配置文件" : "未找到可执行文件")} · 协议 {tool.protocol} → {tool.endpoint}
                            </p>
                            {p && !tool.perEntryModel ? (
                              <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px]">
                                <span className="text-ink-faint">{tr("运行时")}</span>
                                {(
                                  [
                                    ['Node', p.result.runtimes.node],
                                    ['npm', p.result.runtimes.npm],
                                    ['Python', p.result.runtimes.python3],
                                    ['pip', p.result.runtimes.pip],
                                  ] as [string, string | null][]
                                ).map(([name, bin]) => (
                                  <span key={name} className={bin ? 'text-ok' : 'text-ink-faint/60'}>
                                    {name} {bin ? '✓' : '—'}
                                  </span>
                                ))}
                              </div>
                            ) : null}
                          </div>
                          {installed && !tool.perEntryModel ? (
                            <div className="flex w-full flex-wrap items-center gap-1.5" title={tr("此 CLI 单独使用的模型；留空则跟随提供商默认模型")}>
                              <span className="text-[11px] text-ink-faint">{tr("模型")}</span>
                              <Select
                                aria-label={trt`${CLI_LABEL[tool.id]} 使用模型`}
                                className="min-w-64 max-w-full"
                                title={
                                  overrideModel
                                    ? trt`当前模型：${overrideModel}`
                                    : tr("当前跟随提供商默认模型")
                                }
                                disabled={!!busy || savingModel === tool.id}
                                value={overrideModel ?? ''}
                                onChange={(e) => void saveModel(tool.id, e.target.value)}
                              >
                                <option value="">{tr("跟随提供商默认")}</option>
                                {(models[tool.protocol] ?? []).map((m) => (
                                  <option key={`${m.providerId}:${m.model}`} value={m.model}>
                                    {tr(m.model)}（{tr(m.providerName)}{m.isDefault ? tr("，默认") : ''}）
                                  </option>
                                ))}
                              </Select>
                              {savingModel === tool.id ? <span className="text-[10.5px] text-ink-faint">{tr("保存中…")}</span> : null}
                            </div>
                          ) : null}
                          <div className="flex flex-wrap items-center gap-1.5">
                            {!installed && tool.installable === false ? (
                              <p className="max-w-64 text-[11px] leading-4 text-ink-faint text-pretty">
                                {tr("请先在 WorkBuddy 中添加自定义模型（用户级或项目级），再回到这里接入网关。")}
                              </p>
                            ) : !installed ? (
                              <Button
                                variant="primary"
                                disabled={busy === `install:${tool.id}` || container.status !== 'running'}
                                onClick={() => void install(tool.id)}
                                title={local ? tr("在本机安装 CLI") : !runtimeOk ? tr("缺少 Node.js 时会在安装过程中自动补齐") : tr("在容器内安装 CLI")}
                              >
                                <Download className="size-3.5" />
                                {busy === `install:${tool.id}` ? tr("安装中…") : tr("一键安装")}
                              </Button>
                            ) : (
                              <>
                                <Button
                                  variant={configured ? 'secondary' : 'primary'}
                                  disabled={!!busy || container.status !== 'running'}
                                  onClick={() =>
                                    void act(`config:${tool.id}`, () =>
                                      api.post(`/api/containers/${containerId}/cli/${tool.id}/configure`).then(() =>
                                        toast.push(configured ? tr("已重新写入网关配置") : trt`${CLI_LABEL[tool.id]} 已接入网关`, 'success'),
                                      ),
                                    )
                                  }
                                >
                                  <Settings2 className="size-3.5" />
                                  {configured ? tr("重新配置") : tr("接入网关")}
                                </Button>
                                {configured ? (
                                  <Button
                                    disabled={!!busy}
                                    onClick={() =>
                                      void act(`remove:${tool.id}`, async () => {
                                        await api.del(`/api/containers/${containerId}/cli/${tool.id}/config`);
                                        toast.push(tr("已移除网关配置"), 'warn');
                                      })
                                    }
                                  >{tr("\n                                    移除配置\n                                  ")}</Button>
                                ) : null}
                                <Button variant="ghost" disabled={!!busy} onClick={() => setConfirmUninstall(tool.id)} aria-label={trt`卸载 ${CLI_LABEL[tool.id]}`}>
                                  <Trash2 className="size-3.5" />
                                </Button>
                              </>
                            )}
                          </div>
                        </div>

                        {!installed && p && !runtimeOk ? (
                          <p className="mt-2.5 flex items-start gap-1.5 rounded-md border border-info/25 bg-info/5 px-3 py-2 text-[11.5px] text-info text-pretty">
                            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                            {local
                              ? trt`缺少 ${tool.requiresRuntime === 'node' ? 'Node.js/npm' : 'Python'}：请先在本机安装后重试（本机安装不自动改动系统运行时）。`
                              : tr("缺少 Node.js/npm：「一键安装」会自动补齐。")}
                          </p>
                        ) : null}

                        {installed && p?.result.configRaw ? (
                          <div className="mt-2.5">
                            <CodeBlock
                              title={tool.configHint}
                              code={p.result.configRaw}
                            />
                          </div>
                        ) : null}

                        {/* WorkBuddy also reads a per-project models.json; list them here so their keys are accounted for */}
                        {local && tool.perEntryModel ? (
                          <div className="mt-3 border-t border-line pt-3">
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                              <span className="text-[11px] font-medium text-ink">{tr("项目级配置")}</span>
                              <span className="text-[10.5px] text-ink-faint">
                                {tr("WorkBuddy 已打开的项目各自的 models.json；同 id 模型覆盖用户级")}
                              </span>
                              {workbuddyProjects.length ? (
                                <Badge
                                  tone={
                                    workbuddyProjects.every((x) => x.models > 0 && x.managed === x.models) ? 'ok' : 'warn'
                                  }
                                  dot={false}
                                >
                                  {workbuddyProjects.filter((x) => x.managed > 0).length}/{workbuddyProjects.length}{' '}
                                  {tr("已纳管")}
                                </Badge>
                              ) : null}
                            </div>
                            {workbuddyProjects.length ? (
                              <div className="mt-2 space-y-1.5">
                                {workbuddyProjects.map((project) => (
                                  <details
                                    key={project.file}
                                    className="group overflow-hidden rounded-md border border-line bg-canvas"
                                  >
                                    <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 [&::-webkit-details-marker]:hidden">
                                      <ChevronRight className="size-3.5 shrink-0 text-ink-faint transition-transform duration-150 group-open:rotate-90" />
                                      <span className="min-w-0 truncate font-mono text-[11px] text-ink" title={project.root}>
                                        {project.root}
                                      </span>
                                      <Badge
                                        tone={
                                          project.models > 0 && project.managed === project.models ? 'ok' : 'warn'
                                        }
                                        dot={false}
                                      >
                                        {project.managed}/{project.models} {tr("已纳管")}
                                      </Badge>
                                    </summary>
                                    <div className="border-t border-line px-3 py-2.5">
                                      <CodeBlock
                                        title={`${project.dirName}/models.json`}
                                        code={project.configRaw ?? ''}
                                      />
                                    </div>
                                  </details>
                                ))}
                              </div>
                            ) : (
                              <p className="mt-1.5 text-[11px] leading-4 text-ink-faint text-pretty">
                                {tr("未发现项目级 models.json：WorkBuddy 打开带项目级配置的工程后，这里会列出对应文件。")}
                              </p>
                            )}
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </Panel>

          <Panel>
            <PanelHead title={tr("接入配置参考")} />
            <div className="space-y-3 px-5 py-4">
              <KV k={tr("Anthropic 端点")} v={<span className="font-mono text-[11px]">{base}/anthropic</span>} />
              <KV k={tr("OpenAI 兼容端点")} v={<span className="font-mono text-[11px]">{base}/openai/v1</span>} />
              <KV k={tr("Codex 端点")} v={<span className="font-mono text-[11px]">{base}/codex/v1</span>} />
              <KV k={tr("dsh-TUI 端点")} v={<span className="font-mono text-[11px]">{base}/dsh/v1</span>} />
              {local ? (
                <KV k={tr("WorkBuddy 端点")} v={<span className="font-mono text-[11px]">{base}/workbuddy/v1</span>} />
              ) : null}
              <KV k={tr("虚拟 Key")} v={<span className="font-mono text-[11px] text-accent">{key}</span>} />
              <CodeBlock title={local ? tr("在本机自测网关连通性") : tr("在容器内自测网关连通性")} code={curlSample} />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  disabled={busy === 'check' || container.status !== 'running'}
                  onClick={async () => {
                    setBusy('check');
                    try {
                      const res = await api.post<{ ok: boolean; via: string; detail: string }>(
                        `/api/containers/${containerId}/gateway-check`,
                      );
                      setCheck(res);
                      toast.push(
                        res.ok
                          ? trt`${local ? tr("本机") : tr("容器")} → 网关连通（via ${res.via}）`
                          : trt`连通性自检未通过${local ? '' : tr("，请检查 publicHost 设置")}`,
                        res.ok ? 'success' : 'error',
                      );
                    } catch (e) {
                      toast.push((e as Error).message, 'error');
                    } finally {
                      setBusy(null);
                    }
                  }}
                >
                  {busy === 'check' ? tr("自检中…") : local ? tr("本机自检连通性") : tr("容器内自检连通性")}
                </Button>
                {check ? (
                  <Badge tone={check.ok ? 'ok' : 'err'} dot={false}>
                    {check.ok ? trt`可达（via ${check.via}）` : tr("不可达")}
                  </Badge>
                ) : null}
              </div>
              {check && !check.ok ? (
                <pre className="max-h-32 overflow-auto rounded-md border border-line bg-canvas px-3 py-2 font-mono text-[10.5px] leading-4 text-err">
                  {check.detail || tr("无输出")}
                </pre>
              ) : null}
            </div>
          </Panel>
        </div>

        <div className="space-y-4">
          <Panel>
            <PanelHead title={tr("任务进度")} desc={job ? job.title : tr("暂无进行中的任务")} />
            {job ? (
              <div className="px-5 py-4">
                <ul className="space-y-3">
                  {job.steps.map((s, i) => (
                    <li key={i} className="flex items-start gap-2">
                      <span className="mt-0.5">
                        <StepIcon status={s.status} />
                      </span>
                      <div className="min-w-0">
                        <p className={cn('text-[12px]', s.status === 'pending' ? 'text-ink-faint' : 'text-ink')}>
                          {s.label}
                        </p>
                        {s.detail ? (
                          <p className="mt-0.5 font-mono text-[10.5px] break-words text-ink-faint">{s.detail}</p>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
                {job.error ? (
                  <p className="mt-3 rounded-md border border-err/25 bg-err/5 px-3 py-2 text-[11.5px] text-err text-pretty">
                    {job.error}
                  </p>
                ) : null}
                {job.output ? (
                  <details className="mt-3">
                    <summary className="cursor-pointer text-[11px] text-ink-faint">{tr("安装日志")}</summary>
                    <pre className="mt-1.5 max-h-40 overflow-auto rounded-md border border-line bg-canvas px-3 py-2 font-mono text-[10.5px] leading-4 text-ink-dim">
                      {job.output}
                    </pre>
                  </details>
                ) : null}
              </div>
            ) : live.jobs.length ? (
              <p className="px-5 py-4 text-xs text-ink-faint">
                最近任务：{live.jobs[0].title}（{JOB_STATUS_LABEL[live.jobs[0].status] ?? live.jobs[0].status}）
              </p>
            ) : (
              <p className="px-5 py-6 text-center text-xs text-ink-faint">{tr("暂无任务")}</p>
            )}
          </Panel>

          <Panel>
            <PanelHead title={local ? tr("节点信息") : tr("容器信息")} />
            <div className="px-5 py-3">
              <KV k={local ? tr("节点 ID") : tr("容器 ID")} v={<span className="font-mono text-[10.5px]">{container.id.slice(0, 12)}</span>} />
              <KV k={local ? tr("类型") : tr("镜像")} v={<span className="font-mono text-[10.5px]">{tr(local ? "Windows 宿主机" : container.image)}</span>} />
              <KV k={tr("网络模式")} v={detail?.inspect?.networkMode ?? '—'} mono />
              <KV k={tr("创建时间")} v={detail?.inspect?.created ? fmtDateTime(detail.inspect.created) : '—'} />
              <KV k={tr("纳入管理")} v={tr(container.matchedBy ?? "未纳管")} />
              <KV k={tr("虚拟 Key")} v={<span className="font-mono text-[10.5px]">{key}</span>} />
              {!local && detail?.inspect?.mounts.length ? (
                <div className="mt-2 border-t border-line pt-2">
                  <p className="mb-1 text-[11px] text-ink-faint">{tr("挂载")}</p>
                  <ul className="space-y-0.5">
                    {detail.inspect.mounts.slice(0, 4).map((m) => (
                      <li key={m} className="truncate font-mono text-[10.5px] text-ink-dim">
                        {m}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <div className="mt-2 flex items-center justify-between border-t border-line pt-2">
                <span className="text-[11px] text-ink-faint">{tr("复制虚拟 Key")}</span>
                <CopyButton value={container.virtualKey ?? ''} />
              </div>
            </div>
          </Panel>
        </div>
      </div>

      <ConfirmDialog
        open={!!confirmUninstall}
        onClose={() => setConfirmUninstall(null)}
        title={
          confirmUninstall === 'workbuddy'
            ? tr("移除 WorkBuddy 的网关配置？")
            : trt`卸载 ${confirmUninstall ? CLI_LABEL[confirmUninstall] : ''}？`
        }
        desc={
          confirmUninstall === 'workbuddy'
            ? tr("还原用户级与项目级 models.json 的原文件，不会卸载 WorkBuddy。")
            : confirmUninstall === 'dsh-tui'
              ? tr("移除网关配置，并删除 dsh-TUI 的全局包、可执行程序、profile 安装目录及由 Nexus 加入的 PATH 条目（其它 CLI 共用的目录会保留）。会话历史与设置不会删除。")
              : local
                ? tr("移除网关配置并卸载本机 CLI。单二进制工具只移除配置，不删除安装目录。")
                : tr("移除网关配置并卸载容器内的 CLI。不影响镜像，重新安装即可恢复。")
        }
        confirmLabel={tr("确认卸载")}
        busy={!!busy}
        onConfirm={async () => {
          const toolId = confirmUninstall!;
          setConfirmUninstall(null);
          await act(`uninstall:${toolId}`, async () => {
            await api.post(`/api/containers/${containerId}/cli/${toolId}/uninstall`);
            toast.push(trt`${CLI_LABEL[toolId]} 已卸载`, 'warn');
          });
        }}
      />
    </>
  );
}
