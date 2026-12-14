import { tr, trt } from '../lib/i18n.ts';
import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Database,
  Download,
  FileText,
  Info,
  Monitor,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { PageHeader } from '../components/PageHeader.tsx';
import { Badge, Button, Field, Input, Panel, PanelHead, Select, Toggle } from '../components/ui.tsx';
import { ConfirmDialog } from '../components/Dialog.tsx';
import { useToast } from '../components/Toast.tsx';
import { api } from '../lib/api.ts';
import { CLI_LABEL } from '../lib/format.ts';
import { applyTheme, type Theme } from '../lib/theme.ts';
import { setLang } from '../lib/i18n.ts';
import type { PageProps } from '../lib/page.ts';
import type { Settings } from '../lib/types.ts';

interface VersionInfo {
  version: string;
  platform: string;
  arch: string;
  node: string;
  electron: string | null;
  uptimeSeconds: number;
  startedAt: string;
}
interface UpdateInfo {
  current: string;
  available: boolean | null;
  latest: string | null;
  tag: string | null;
  url: string | null;
  publishedAt: string | null;
  notes: string | null;
  assets: { name: string; size: number; downloadUrl: string }[];
  error: string | null;
  checkedAt: string;
}
interface LogRow {
  ts: string;
  level: string;
  kind: string;
  message: string;
  containerId: string | null;
}
interface BackupResult {
  fileName: string;
  data: string;
  files: string[];
}

const TOOL_DEFAULTS: Record<string, string> = {
  claude: 'npm install -g @anthropic-ai/claude-code',
  codex: 'npm install -g @openai/codex',
  // Kimi has officially deprecated the PyPI kimi-cli; the current release is a single-binary install, no Node / Python needed
  kimi: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
};

export function SettingsPage({ refresh }: PageProps) {
  const toast = useToast();
  const [settings, setSettings] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Settings | null>(null);
  const [keywordInput, setKeywordInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmPrune, setConfirmPrune] = useState(false);

  const [version, setVersion] = useState<VersionInfo | null>(null);
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [logs, setLogs] = useState<LogRow[]>([]);
  const [logLevel, setLogLevel] = useState('');
  const [confirmRestore, setConfirmRestore] = useState<string | null>(null);
  const [busyBackup, setBusyBackup] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    void api.get<Settings>('/api/settings').then((s) => {
      setSettings(s);
      setDraft(s);
      // When the server theme differs from the local cache, sync from the server
      if (s.theme) applyTheme(s.theme);
    });
    void api.get<VersionInfo>('/api/system/version').then(setVersion).catch(() => setVersion(null));
    void loadLogs();
  }, []);

  const checkUpdate = async () => {
    setCheckingUpdate(true);
    try {
      const info = await api.get<UpdateInfo>('/api/system/update-check');
      setUpdate(info);
      if (info.error) toast.push(info.error, 'error');
      else if (info.available === false) toast.push(tr("当前已是最新版本"), 'success');
      else if (info.available === true) toast.push(trt`发现新版本 ${info.tag ?? info.latest ?? ''}`, 'info');
    } catch (e) {
      toast.push((e as Error).message, 'error');
    } finally {
      setCheckingUpdate(false);
    }
  };

  const loadLogs = async (level = '') => {
    try {
      const q = new URLSearchParams({ limit: '100' });
      if (level) q.set('level', level);
      const r = await api.get<{ rows: LogRow[] }>(`/api/system/logs?${q}`);
      setLogs(r.rows);
    } catch {
      setLogs([]);
    }
  };

  if (!draft) {
    return (
      <>
        <PageHeader title={tr("设置")} />
        <Panel className="p-6">
          <p className="text-xs text-ink-faint">{tr("加载中…")}</p>
        </Panel>
      </>
    );
  }

  const dirty = JSON.stringify(settings) !== JSON.stringify(draft);

  const save = async () => {
    setBusy(true);
    try {
      const next = await api.patch<Settings>('/api/settings', {
        keywords: draft.keywords,
        gatewayPort: Number(draft.gatewayPort) || 8899,
        gatewayBind: draft.gatewayBind,
        publicHost: draft.publicHost,
        autoProbe: draft.autoProbe,
        installOverrides: draft.installOverrides,
        usdCnyRate: Number(draft.usdCnyRate) || 7.1,
        theme: draft.theme ?? 'system',
        language: draft.language ?? 'zh',
        launchAtStartup: !!draft.launchAtStartup,
        startMinimized: !!draft.startMinimized,
      });
      setSettings({ ...next, dataDir: settings?.dataDir });
      setDraft({ ...next, dataDir: settings?.dataDir });
      if (next.theme) applyTheme(next.theme);
      if (next.language) setLang(next.language);
      await refresh();
      toast.push(tr("设置已保存；若修改了端口或绑定地址，请到「网关」页重启网关"), 'success');
    } catch (e) {
      toast.push((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const addKeyword = () => {
    const v = keywordInput.trim().toLowerCase();
    if (!v) return;
    if (draft.keywords.includes(v)) {
      toast.push(tr("关键词已存在"), 'warn');
      return;
    }
    setDraft({ ...draft, keywords: [...draft.keywords, v] });
    setKeywordInput('');
  };

  const downloadBackup = async () => {
    setBusyBackup(true);
    try {
      const b = await api.post<BackupResult>('/api/system/backup');
      // base64 → Uint8Array (browser native, no dependency on Node Buffer)
      const bin = atob(b.data);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = b.fileName;
      a.click();
      URL.revokeObjectURL(url);
      toast.push(trt`备份已下载：${b.fileName}（含 ${b.files.join('、')}）`, 'success');
    } catch (e) {
      toast.push((e as Error).message, 'error');
    } finally {
      setBusyBackup(false);
    }
  };

  const doRestore = async (data: string) => {
    setConfirmRestore(null);
    try {
      const r = await api.post<{ restored: string[]; needRestart: boolean }>('/api/system/restore', { data });
      toast.push(trt`已恢复 ${r.restored.join('、')}；请重启应用使数据库生效`, 'success');
    } catch (e) {
      toast.push((e as Error).message, 'error');
    }
  };

  const onPickBackup = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const raw = String(reader.result ?? '');
      // Accept both a dropped JSON backup package (containing base64 data) and raw base64
      try {
        const parsed = JSON.parse(raw) as { data?: string };
        if (parsed.data) setConfirmRestore(parsed.data);
        else setConfirmRestore(btoa(unescape(encodeURIComponent(raw))));
      } catch {
        setConfirmRestore(btoa(unescape(encodeURIComponent(raw))));
      }
    };
    reader.readAsText(file);
  };

  const downloadLogs = () => {
    const text = logs
      .slice()
      .reverse()
      .map((l) => `${l.ts}\t[${l.level.toUpperCase()}]\t${l.kind}\t${l.message}`)
      .join('\n');
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `nexus-logs-${new Date().toISOString().slice(0, 10)}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <>
      <PageHeader
        title={tr("设置")}
        actions={
          <Button variant="primary" onClick={() => void save()} disabled={!dirty || busy}>
            <Save className="size-3.5" />
            {busy ? tr("保存中…") : dirty ? tr("保存修改") : tr("已保存")}
          </Button>
        }
      />

      <div className="grid items-start gap-4 xl:grid-cols-2">
        {/* Appearance / language / startup behavior */}
        <Panel>
          <PanelHead title={tr("外观与语言")} desc={tr("主题即时生效")} />
          <div className="space-y-3 px-5 py-4">
            <Field label={tr("主题")}>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    ['light', tr("浅色")],
                    ['dark', tr("深色")],
                    ['system', tr("跟随系统")],
                  ] as [Theme, string][]
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => {
                      setDraft({ ...draft, theme: value });
                      applyTheme(value);
                    }}
                    aria-pressed={draft.theme === value}
                    className={`flex items-center justify-center gap-1.5 rounded-md border px-2 py-2 text-[11.5px] transition-colors duration-150 ${
                      draft.theme === value
                        ? 'border-accent bg-accent/10 text-accent'
                        : 'border-line bg-canvas text-ink-dim hover:border-line-strong'
                    }`}
                  >
                    <Monitor className="size-3.5" />
                    {label}
                  </button>
                ))}
              </div>
            </Field>
            <Field label={tr("界面语言")}>
              <Select
                value={draft.language ?? 'zh'}
                onChange={(e) => {
                  const lang = e.target.value as 'zh' | 'en';
                  setDraft({ ...draft, language: lang });
                  setLang(lang);
                }}
              >
                <option value="zh">{tr("简体中文")}</option>
                <option value="en">English</option>
              </Select>
            </Field>
          </div>
        </Panel>

        <Panel>
          <PanelHead title={tr("启动行为")} desc={tr("桌面端生效")} />
          <div className="space-y-3 px-5 py-4">
            <div className="flex items-center justify-between rounded-md border border-line bg-canvas px-3 py-2.5">
              <p className="text-[12.5px] text-ink">{tr("开机自动启动")}</p>
              <Toggle
                checked={!!draft.launchAtStartup}
                label={tr("开机自动启动")}
                onChange={(v) => setDraft({ ...draft, launchAtStartup: v })}
              />
            </div>
            <div className="flex items-center justify-between rounded-md border border-line bg-canvas px-3 py-2.5">
              <p className="text-[12.5px] text-ink">{tr("启动时最小化到托盘")}</p>
              <Toggle
                checked={!!draft.startMinimized}
                label={tr("启动时最小化到托盘")}
                onChange={(v) => setDraft({ ...draft, startMinimized: v })}
              />
            </div>
            <p className="text-[11px] text-ink-faint text-pretty">{tr("这两项由桌面端读取设置生效；修改后下次启动应用起作用。")}</p>
          </div>
        </Panel>

        <Panel>
          <PanelHead title={tr("纳管关键词")} desc={tr("名称或镜像命中即自动纳管")} />
          <div className="px-5 py-4">
            <div className="flex flex-wrap gap-1.5">
              {draft.keywords.map((k) => (
                <span
                  key={k}
                  className="inline-flex items-center gap-1 rounded-md border border-line bg-surface-2 py-1 pr-1 pl-2 font-mono text-[11.5px] text-ink-dim"
                >
                  {k}
                  <button
                    type="button"
                    aria-label={trt`移除关键词 ${k}`}
                    onClick={() => setDraft({ ...draft, keywords: draft.keywords.filter((x) => x !== k) })}
                    className="rounded p-0.5 text-ink-faint transition-colors duration-150 hover:bg-surface-3 hover:text-err"
                  >
                    <X className="size-3" />
                  </button>
                </span>
              ))}
              {!draft.keywords.length ? <p className="text-xs text-ink-faint">{tr("还没有关键词，容器将不会被自动纳管")}</p> : null}
            </div>
            <div className="mt-3 flex gap-2">
              <Input
                value={keywordInput}
                onChange={(e) => setKeywordInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    addKeyword();
                  }
                }}
                placeholder={tr("新增关键词，如 riscv / toolchain")}
                aria-label={tr("新增纳管关键词")}
              />
              <Button onClick={addKeyword} className="shrink-0 whitespace-nowrap">
                <Plus className="size-3.5" />{tr("\n                添加\n              ")}</Button>
            </div>
          </div>
        </Panel>

        <Panel>
          <PanelHead title={tr("网关")} />
          <div className="space-y-3 px-5 py-4">
            <div className="grid grid-cols-2 gap-3">
              <Field label={tr("网关端口")} hint={tr("修改后需重启网关")}>
                <Input
                  value={draft.gatewayPort}
                  onChange={(e) => setDraft({ ...draft, gatewayPort: Number(e.target.value.replace(/\D/g, '')) || 0 })}
                  inputMode="numeric"
                />
              </Field>
              <Field label={tr("绑定地址")} hint={tr("容器访问需 0.0.0.0，勿暴露公网")}>
                <Select value={draft.gatewayBind} onChange={(e) => setDraft({ ...draft, gatewayBind: e.target.value })}>
                  <option value="0.0.0.0">{tr("0.0.0.0（容器可达）")}</option>
                  <option value="127.0.0.1">{tr("127.0.0.1（仅本机）")}</option>
                </Select>
              </Field>
            </div>
            <Field
              label={tr("容器可达主机名")}
              hint={tr("Docker Desktop 用默认值；Linux 填宿主机 IP")}
            >
              <Input
                value={draft.publicHost}
                onChange={(e) => setDraft({ ...draft, publicHost: e.target.value })}
                placeholder="host.docker.internal"
              />
            </Field>
            <div className="flex items-center justify-between rounded-md border border-line bg-canvas px-3 py-2.5">
              <div>
                <p className="text-[12.5px] text-ink">{tr("自动探测新纳管容器")}</p>
              </div>
              <Toggle
                checked={draft.autoProbe}
                label={tr("自动探测新纳管容器")}
                onChange={(v) => setDraft({ ...draft, autoProbe: v })}
              />
            </div>
            <div className="flex items-center justify-between rounded-md border border-line bg-canvas px-3 py-2.5">
              <div>
                <p className="text-[12.5px] text-ink">{tr("管理面端口")}</p>
                <p className="text-[11px] text-ink-faint">{tr("固定 127.0.0.1")}</p>
              </div>
              <Badge tone="muted" dot={false}><span className="num">{draft.apiPort}</span></Badge>
            </div>
          </div>
        </Panel>

        <Panel className="xl:col-span-2">
          <PanelHead title={tr("计价")} desc={tr("统一人民币记账；美元定价按汇率折算")} />
          <div className="grid gap-3 px-5 py-4 sm:grid-cols-3">
            <Field label={tr("1 美元 = ？人民币")}>
              <Input
                value={String(draft.usdCnyRate ?? 7.1)}
                onChange={(e) => setDraft({ ...draft, usdCnyRate: Number(e.target.value.replace(/[^\d.]/g, '')) || 0 })}
                inputMode="decimal"
              />
            </Field>
          </div>
        </Panel>

        <Panel className="xl:col-span-2">
          <PanelHead title={tr("CLI 安装命令覆盖")} desc={tr("留空用官方安装方式；填了只执行这条命令")} />
          <div className="grid gap-3 px-5 py-4 md:grid-cols-3">
            {(['claude', 'codex', 'kimi'] as const).map((tool) => (
              <Field key={tool} label={CLI_LABEL[tool]}>
                <Input
                  value={draft.installOverrides[tool] ?? ''}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      installOverrides: { ...draft.installOverrides, [tool]: e.target.value },
                    })
                  }
                  placeholder={TOOL_DEFAULTS[tool]}
                />
              </Field>
            ))}
          </div>
        </Panel>

        <Panel className="xl:col-span-2">
          <PanelHead title={tr("数据与维护")} />
          <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
            <div className="min-w-0">
              <p className="flex items-center gap-1.5 text-[12.5px] text-ink">
                <Database className="size-3.5 text-ink-faint" />{tr("\n                数据目录\n              ")}</p>
              <p className="mt-0.5 truncate font-mono text-[11px] text-ink-faint">{settings?.dataDir ?? '—'}</p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void refresh()}>
                <RefreshCw className="size-3.5" />{tr("\n                重新同步节点\n              ")}</Button>
              <Button onClick={() => void downloadBackup()} disabled={busyBackup}>
                <Download className="size-3.5" />
                {busyBackup ? tr("打包中…") : tr("导出备份")}
              </Button>
              <Button onClick={() => fileRef.current?.click()}>
                <Upload className="size-3.5" />{tr("\n                导入恢复\n              ")}</Button>
              <input ref={fileRef} type="file" accept=".json,application/json" className="hidden" onChange={onPickBackup} aria-label={tr("选择备份文件")} />
              <Button variant="danger" onClick={() => setConfirmPrune(true)}>
                <Trash2 className="size-3.5" />{tr("\n                清理 90 天前流水\n              ")}</Button>
            </div>
          </div>
          <div className="border-t border-line px-5 py-2.5">
            <p className="text-[11px] text-ink-faint text-pretty">{tr("\n              备份包含数据库、设置与密钥（用于解密已存的 Key），请妥善保管。恢复前会自动留存当前文件副本。\n            ")}</p>
          </div>
        </Panel>

        {/* Logs */}
        <Panel className="xl:col-span-2">
          <PanelHead
            title={tr("日志")}
            desc={tr("最近 100 条活动记录")}
            actions={
              <div className="flex items-center gap-2">
                <Select
                  aria-label={tr("日志级别筛选")}
                  className="w-28"
                  value={logLevel}
                  onChange={(e) => {
                    setLogLevel(e.target.value);
                    void loadLogs(e.target.value);
                  }}
                >
                  <option value="">{tr("全部级别")}</option>
                  <option value="error">{tr("错误")}</option>
                  <option value="warn">{tr("警告")}</option>
                  <option value="success">{tr("成功")}</option>
                  <option value="info">{tr("信息")}</option>
                </Select>
                <Button variant="ghost" onClick={downloadLogs} aria-label={tr("导出日志")}>
                  <Download className="size-3.5" />
                </Button>
              </div>
            }
          />
          <div className="max-h-72 overflow-auto px-5 py-3">
            {logs.length ? (
              <div className="space-y-1 font-mono text-[10.5px]">
                {logs.map((l, i) => (
                  <div key={i} className="flex gap-2.5 border-b border-line/50 py-1 last:border-0">
                    <span className="shrink-0 text-ink-faint">{l.ts.slice(11, 19)}</span>
                    <span
                      className={`w-12 shrink-0 ${
                        l.level === 'error' ? 'text-err' : l.level === 'warn' ? 'text-warn' : l.level === 'success' ? 'text-ok' : 'text-ink-faint'
                      }`}
                    >
                      {l.level}
                    </span>
                    <span className="shrink-0 text-ink-dim">{l.kind}</span>
                    <span className="min-w-0 text-ink-dim break-all">{tr(l.message)}</span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="py-6 text-center text-xs text-ink-faint">{tr("暂无日志记录")}</p>
            )}
          </div>
        </Panel>

        {/* About */}
        <Panel className="xl:col-span-2">
          <PanelHead
            title={tr("关于")}
            actions={
              <Button variant="secondary" onClick={() => void checkUpdate()} disabled={checkingUpdate}>
                <Info className="size-3.5" />{checkingUpdate ? tr("检查中…") : tr("检查更新")}</Button>
            }
          />
          <div className="flex flex-wrap items-center gap-4 px-5 py-4">
            <img src="/nexus-mark.svg" alt="" width={48} height={48} draggable={false} className="size-12 shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-2 text-[14px] font-semibold text-ink">
                Nexus <Badge tone="info" dot={false}>v{version?.version ?? '0.1.0'}</Badge>
              </p>
              <p className="mt-0.5 flex items-center gap-1.5 text-[11.5px] text-ink-faint">
                <CheckCircle2 className="size-3.5 text-ok" />{tr("\n                统一管理 Windows 本机与 Docker 节点里的 Claude / Codex / Kimi\n              ")}</p>
              <p className="mt-1 font-mono text-[10.5px] text-ink-faint">
                {version ? `${version.platform}/${version.arch} · Node ${version.node}${version.electron ? ` · Electron ${version.electron}` : ''}` : tr("环境信息加载中…")}
              </p>
            </div>
            <Button variant="secondary" onClick={() => void api.get<VersionInfo>('/api/system/version').then(setVersion)}>
              <RefreshCw className="size-3.5" />{tr("\n              刷新信息\n            ")}</Button>
          </div>
          {update ? (
            <div className="border-t border-line px-5 py-4">
              <div className="flex flex-wrap items-center gap-2">
                {update.available === true ? (
                  <Badge tone="warn" dot={false}>{trt`新版本 ${update.latest ?? ''} 可下载`}</Badge>
                ) : update.available === false ? (
                  <Badge tone="ok" dot={false}>{tr("已是最新版本")}</Badge>
                ) : (
                  <Badge tone="muted" dot={false}>{tr("检查未完成")}</Badge>
                )}
                <span className="text-[11px] text-ink-faint">
                  {trt`当前 v${update.current}`}{update.tag ? ` · ${update.tag}` : ''}
                  {update.publishedAt ? ` · ${new Date(update.publishedAt).toLocaleDateString()}` : ''}
                </span>
              </div>
              {update.error ? <p className="mt-2 text-[11.5px] text-err">{update.error}</p> : null}
              {update.notes ? (
                <pre className="mt-3 max-h-40 overflow-auto whitespace-pre-wrap rounded-md border border-line bg-surface-2 p-3 font-sans text-[11px] leading-relaxed text-ink-dim">{update.notes}</pre>
              ) : null}
              {update.assets.length > 0 ? (
                <div className="mt-3 flex flex-wrap gap-2">
                  {update.assets.map((a) => (
                    <a
                      key={a.name}
                      href={a.downloadUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex h-8 items-center gap-1.5 rounded-md border border-line bg-surface-2 px-3 text-[12px] text-ink hover:border-line-strong hover:bg-surface-3"
                    >
                      <Download className="size-3.5" />
                      {a.name}
                      {a.size ? <span className="text-ink-faint">{(a.size / 1048576).toFixed(1)} MB</span> : null}
                    </a>
                  ))}
                </div>
              ) : null}
              {update.url ? (
                <a href={update.url} target="_blank" rel="noreferrer" className="mt-2 inline-block text-[11px] text-accent hover:underline">
                  {tr("查看 GitHub Release")} ↗
                </a>
              ) : null}
            </div>
          ) : null}
        </Panel>
      </div>

      <ConfirmDialog
        open={confirmPrune}
        onClose={() => setConfirmPrune(false)}
        title={tr("清理历史流水？")}
        desc={tr("删除 90 天前的用量记录与活动日志，不可撤销。")}
        confirmLabel={tr("确认清理")}
        onConfirm={async () => {
          setConfirmPrune(false);
          try {
            await api.post('/api/maintenance/prune');
            await refresh();
            toast.push(tr("历史数据已清理"), 'success');
          } catch (e) {
            toast.push((e as Error).message, 'error');
          }
        }}
      />

      <ConfirmDialog
        open={!!confirmRestore}
        onClose={() => setConfirmRestore(null)}
        title={tr("从备份恢复数据？")}
        desc={tr("这会覆盖当前的数据库、设置与密钥。恢复前会自动留存当前文件副本，完成后需重启应用。请确认备份来源可信。")}
        confirmLabel={tr("确认恢复")}
        onConfirm={async () => {
          if (confirmRestore) await doRestore(confirmRestore);
        }}
      />
    </>
  );
}
