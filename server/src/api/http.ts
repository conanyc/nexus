/**
 * Management-plane HTTP API (REST + SSE), also hosting the frontend static assets.
 * Listens only on 127.0.0.1 to avoid exposing the management plane to the LAN.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import { discovery } from '../discovery/service.ts';
import { cliService, getJob, installCli, listJobs, gatewayBase } from '../cli/service.ts';
import { CLI_TOOLS, getTool } from '../cli/catalog.ts';
import { modelOptions, OVERRIDE_TOOLS } from '../cli/model-choice.ts';
import { containersRepo } from '../store/containers.repo.ts';
import { providersStore } from '../config/store.ts';
import { findPreset, findPresetModel, PRESETS } from '../config/presets.ts';
import { gateway } from '../gateway/server.ts';
import { usageRepo } from '../usage/repo.ts';
import { db, pruneOldData } from '../db.ts';
import { bus, emit, logActivity } from '../core/events.ts';
import { loadSettings, saveSettings, paths } from '../core/config.ts';
import { probeEndpoint, probeModelFor } from '../core/upstream-probe.ts';
import type { ProbeResult } from '../core/upstream-probe.ts';
import { docker } from '../docker/engine.ts';
import { LOCAL_WINDOWS_ID } from '../nodes/local-windows.ts';
import { createBackup, queryLogs, restoreBackup, versionInfo } from './system.ts';
import { checkForUpdates } from './updates.ts';
import type { Settings } from '../domain/types.ts';

/**
 * Frontend static asset directory.
 * In the desktop (Electron) build, the main process points ANM_WEB_DIST at resources/web;
 * when running from source, it falls back to web/dist in the repository.
 */
const WEB_DIST = process.env.ANM_WEB_DIST
  ? path.resolve(process.env.ANM_WEB_DIST)
  : path.resolve(import.meta.dirname, '../../../web/dist');

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(payload);
}

function readJson(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.ico': 'image/x-icon',
};

function serveStatic(res: http.ServerResponse, pathname: string): boolean {
  if (!fs.existsSync(WEB_DIST)) return false;
  const rel = pathname === '/' ? '/index.html' : pathname;
  let file = path.join(WEB_DIST, rel);
  if (!file.startsWith(WEB_DIST)) return false;
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(WEB_DIST, 'index.html');
  if (!fs.existsSync(file)) return false;
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
  return true;
}

/** Overview aggregation: fetch all first-screen data in one request to reduce round trips */
function overview() {
  const containers = discovery.listContainers();
  const managed = containers.filter((c) => c.managed);
  return {
    node: discovery.getNode(),
    platform: discovery.platform(),
    containers,
    providers: providersStore.list(),
    gateway: gateway.status(),
    jobs: listJobs().filter((j) => j.status === 'running'),
    usage: {
      h24: usageRepo.summary('24h'),
      d7: usageRepo.summary('7d'),
      series: usageRepo.timeseries('7d'),
      byContainer: usageRepo.breakdown('7d', 'container'),
      byModel: usageRepo.breakdown('7d', 'model'),
    },
    activity: db.prepare('SELECT * FROM activity ORDER BY id DESC LIMIT 40').all(),
    managedCount: managed.length,
    readyCount: managed.filter((c) => c.cliStatus === 'ready').length,
  };
}

/** Generate demo traffic: actually hit the gateway's local port, exercising the full auth → metering → persistence chain */
async function generateDemoTraffic(count = 6): Promise<{ sent: number; failures: string[] }> {
  const targets = discovery.listContainers().filter((c) => c.managed && c.virtualKey);
  if (!targets.length) throw new Error('还没有已纳管的容器，请先在「容器」页纳管一个运行中的容器');
  const port = loadSettings().gatewayPort;
  const failures: string[] = [];
  let sent = 0;
  for (let i = 0; i < count; i++) {
    const c = targets[i % targets.length];
    const stream = i % 2 === 0;
    const payload = JSON.stringify({
      model: i % 3 === 0 ? 'strong' : 'fast',
      max_tokens: 128,
      stream,
      messages: [{ role: 'user', content: `演示请求 #${i + 1}：请说明当前容器内的工具链版本。` }],
    });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/anthropic/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': c.virtualKey!, 'anthropic-version': '2023-06-01' },
        body: payload,
      });
      if (!res.ok) {
        failures.push(`${c.name}: HTTP ${res.status}`);
        await res.text();
      } else {
        await res.text();
        sent++;
      }
    } catch (e) {
      failures.push(`${c.name}: ${(e as Error).message}`);
    }
  }
  return { sent, failures };
}

async function testProvider(id: string): Promise<{
  ok: boolean;
  message: string;
  latencyMs: number;
  /** When all endpoints fail because the "Key was entered in the wrong plan", indicate which plan it should go in */
  suggestPreset?: string;
  endpoints: ProbeResult[];
}> {
  const p = providersStore.get(id);
  if (!p) throw new Error('提供商不存在');
  const key = providersStore.realKey(id);
  if (p.simulated || !key) {
    return {
      ok: true,
      message: '模拟上游可用（未配置真实 Key，响应由网关本地生成）',
      latencyMs: 0,
      endpoints: [],
    };
  }
  const preset = findPreset(p.presetKey);
  const started = Date.now();
  let model = probeModelFor(p);
  let results = await Promise.all(p.endpoints.map((ep) => probeEndpoint(ep, key, model)));

  // The model an alias points to may not be on the plan's allowlist (especially true for Qianfan Token Plan).
  // In that case, do not misreport "model not in plan" as "Key problem" — retry with a model from the preset.
  const modelRejected = results.some((r) => r.code === 'token_plan_person_model_not_supported');
  const fallbackModel = preset?.models[0]?.id;
  if (modelRejected && fallbackModel && fallbackModel !== model) {
    model = fallbackModel;
    results = await Promise.all(p.endpoints.map((ep) => probeEndpoint(ep, key, model)));
  }

  const passed = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);
  const ok = passed.length > 0;

  // "Key in the wrong plan" is a common failure: only suggest when all failed endpoints point to the same target plan
  const targets = [...new Set(failed.map((r) => r.suggestPreset).filter(Boolean))] as string[];
  const suggestPreset = !ok && targets.length === 1 && targets[0] !== p.presetKey ? targets[0] : undefined;

  return {
    ok,
    // The summary states only the conclusion; details go in the per-endpoint list, avoiding the same hint three times
    message: ok
      ? `${passed.length}/${results.length} 个端点可达（探测模型 ${model}）`
      : `${failed.length}/${results.length} 个端点不通`,
    latencyMs: Date.now() - started,
    suggestPreset,
    endpoints: results,
  };
}

/**
 * Move a Key from one card to another built-in plan.
 *
 * Background: Qianfan's three product lines use mutually incompatible Keys. When a user enters a plan Key
 * in a pay-as-you-go card, merely telling them to create another entry under "Add provider" makes it feel like "the software is broken".
 * This performs a server-side migration: the Key is never decrypted to the frontend nor written to any log.
 */
function moveKeyToPreset(
  id: string,
  presetKey: string,
  typedKey?: string,
): { ok: true; targetId: string; targetName: string; created: boolean; keyMoved: boolean; sourceId: string } {
  const src = providersStore.get(id);
  if (!src) throw new Error('提供商不存在');
  const preset = findPreset(presetKey);
  if (!preset) throw new Error('目标方案不存在');
  if (src.presetKey === presetKey) throw new Error('这张卡片已经是目标方案了');

  // Prefer the Key just entered in the UI but not yet saved; otherwise use the stored one
  const key = (typedKey ?? '').trim() || providersStore.realKey(id);
  if (!key) throw new Error('这张卡片没填真实 Key，没有可迁移的内容');

  const existing = providersStore.list().find((p) => p.presetKey === presetKey);
  let targetId: string;
  let targetName: string;
  let created = false;
  let keyMoved = true;

  if (existing) {
    targetId = existing.id;
    targetName = existing.name;
    if (existing.hasKey) {
      // The target card already has a Key: do not overwrite it; only clear the source card, so another valid Key of the user's is not lost
      keyMoved = false;
    } else {
      providersStore.update(existing.id, { apiKey: key });
    }
  } else {
    const p = providersStore.create({
      presetKey,
      name: preset.name,
      kind: preset.kind,
      baseUrl: preset.baseUrl,
      apiKey: key,
    });
    targetId = p.id;
    targetName = p.name;
    created = true;
  }

  // Revert the source card to mock upstream to avoid future misuse
  providersStore.update(id, { apiKey: '' });
  logActivity('success', 'config', `Key 已从「${src.name}」改填到「${targetName}」`);
  return { ok: true, targetId, targetName, created, keyMoved, sourceId: id };
}

export function createApiServer(): http.Server {
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url || '/', 'http://localhost');
      const seg = url.pathname.split('/').filter(Boolean);
      const method = req.method || 'GET';
      const q = url.searchParams;

      if (!url.pathname.startsWith('/api')) {
        if (serveStatic(res, url.pathname)) return;
        json(res, 404, { error: 'not_found' });
        return;
      }

      try {
        // ---- SSE ----
        if (url.pathname === '/api/events') {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          res.write(': connected\n\n');
          const onEvent = (evt: unknown) => res.write(`data: ${JSON.stringify(evt)}\n\n`);
          bus.on('event', onEvent);
          const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
          req.on('close', () => {
            clearInterval(ping);
            bus.off('event', onEvent);
          });
          return;
        }

        // ---- Basic ----
        if (url.pathname === '/api/health') return json(res, 200, { ok: true, ts: new Date().toISOString() });
        if (url.pathname === '/api/overview') return json(res, 200, overview());
        if (url.pathname === '/api/cli-catalog') return json(res, 200, CLI_TOOLS);
        if (url.pathname === '/api/nodes') {
          const os = await import('node:os');
          return json(res, 200, [
            discovery.getNode(),
            {
              id: LOCAL_WINDOWS_ID,
              name: 'Windows 本机',
              type: 'local',
              host: os.hostname(),
              status: 'online',
              lastSeenAt: new Date().toISOString(),
            },
          ]);
        }
        if (url.pathname === '/api/jobs') return json(res, 200, listJobs());
        // Selectable models for a protocol (used by the container detail page to choose a model per CLI)
        if (url.pathname === '/api/models' && method === 'GET') {
          const protocol = q.get('protocol') ?? 'anthropic';
          const need = protocol === 'openai' ? 'openai' : protocol === 'codex' || protocol === 'responses' ? 'responses' : 'anthropic';
          return json(res, 200, modelOptions(need));
        }

        // ---- Containers ----
        if (seg[1] === 'containers') {
          if (seg.length === 2) return json(res, 200, discovery.listContainers());
          const id = seg[2];
          const container = discovery.getContainer(id);
          if (!container) return json(res, 404, { error: '容器不存在或未纳管' });

          if (seg.length === 3 && method === 'GET') {
            let inspect = null;
            // The local node has no Docker inspect; construct data of the same shape so the detail page needs no branch rendering
            if (id === LOCAL_WINDOWS_ID) {
              const os = await import('node:os');
              // Shape matches the raw return of docker.inspect(); mapped below into the frontend structure uniformly
              inspect = {
                Id: LOCAL_WINDOWS_ID,
                Name: `/${os.hostname()}`,
                Created: new Date().toISOString(),
                State: { Status: 'running', StartedAt: new Date().toISOString() },
                Config: { Image: 'Windows 宿主机', Env: [], Cmd: null },
                Mounts: [],
                HostConfig: { NetworkMode: 'host' },
              };
            } else {
              try {
                inspect = await docker.inspect(id);
              } catch {
                /* Container may have been deleted */
              }
            }
            return json(res, 200, {
              container,
              inspect: inspect
                ? {
                    name: inspect.Name.replace(/^\//, ''),
                    image: inspect.Config.Image,
                    created: inspect.Created,
                    state: inspect.State,
                    env: (inspect.Config.Env ?? []).filter((e) => !/KEY|TOKEN|SECRET/i.test(e)).slice(0, 24),
                    mounts: inspect.Mounts.map((m) => `${m.Source} → ${m.Destination}`),
                    networkMode: inspect.HostConfig.NetworkMode,
                    cmd: inspect.Config.Cmd,
                  }
                : null,
              gatewayBase: gatewayBase(id),
              installOverrides: loadSettings().installOverrides,
            });
          }

          if (seg[3] === 'manage' && method === 'POST') {
            if (id === LOCAL_WINDOWS_ID) return json(res, 400, { error: '本机节点始终纳管，不能取消' });
            const body = await readJson(req);
            return json(res, 200, discovery.setManaged(id, !!body.managed));
          }

          if (seg[3] === 'probe' && method === 'POST') {
            const result = await cliService.probe(id);
            return json(res, 200, result);
          }

          if (seg[3] === 'gateway-check' && method === 'POST') {
            return json(res, 200, await cliService.gatewayCheck(id));
          }

          // Container-level model overrides: specify a real model name per CLI; pass null / empty string to restore the default.
          // After saving, click "Reconfigure" for that CLI to write it into the container's config file.
          if (seg[3] === 'models' && method === 'PATCH') {
            const b = await readJson(req);
            const cur = containersRepo.get(id);
            if (!cur) return json(res, 404, { error: '容器不存在' });
            const next = { ...cur.modelOverrides };
            for (const tool of OVERRIDE_TOOLS) {
              if (!(tool in b)) continue;
              const v = b[tool];
              if (v === null || v === undefined || v === '') delete next[tool];
              else if (typeof v === 'string') next[tool] = v.trim();
            }
            const updated = containersRepo.patch(id, { modelOverrides: next });
            logActivity('info', 'cli', `已更新 ${updated.name} 的模型选择`, id);
            emit('container', { id, models: next });
            return json(res, 200, next);
          }

          if (seg[3] === 'cli') {
            if (seg.length === 4 && method === 'GET') {
              const result = await cliService.probe(id);
              return json(res, 200, result);
            }
            const toolId = seg[4];
            const action = seg[5];
            const tool = getTool(toolId);
            if (!tool) return json(res, 404, { error: `未知 CLI：${toolId}` });

            if (action === 'install' && method === 'POST') {
              if (tool.installable === false) {
                return json(res, 400, { error: `${tool.name} 随自身安装包提供，Nexus 不支持一键安装` });
              }
              const job = await installCli(id, toolId);
              return json(res, 202, job);
            }
            if (action === 'configure' && method === 'POST') {
              return json(res, 200, await cliService.configure(id, toolId));
            }
            if (action === 'uninstall' && method === 'POST') {
              return json(res, 200, await cliService.uninstall(id, toolId));
            }
            if (action === 'config' && method === 'DELETE') {
              await cliService.removeConfig(id, toolId);
              return json(res, 200, { ok: true });
            }
          }
          return json(res, 404, { error: '未知的容器接口' });
        }

        // ---- Jobs ----
        if (seg[1] === 'jobs' && seg[2]) {
          const job = getJob(seg[2]);
          return job ? json(res, 200, job) : json(res, 404, { error: '任务不存在' });
        }

        // ---- Providers ----
        if (seg[1] === 'providers') {
          // Built-in presets: the UI relies on them for URLs and model lists
          if (seg.length === 3 && seg[2] === 'presets' && method === 'GET') return json(res, 200, PRESETS);
          if (seg.length === 2) {
            if (method === 'GET') return json(res, 200, providersStore.list());
            if (method === 'POST') {
              const b = await readJson(req);
              return json(
                res,
                201,
                providersStore.create({
                  name: b.name,
                  kind: b.kind,
                  baseUrl: b.baseUrl,
                  apiKey: b.apiKey,
                  presetKey: b.presetKey ?? null,
                  endpoints: Array.isArray(b.endpoints) ? b.endpoints : undefined,
                  keyScope: b.keyScope === 'plan' ? 'plan' : undefined,
                }),
              );
            }
          }
          const id = seg[2];
          if (seg.length === 3) {
            if (method === 'PATCH') return json(res, 200, providersStore.update(id, await readJson(req)));
            if (method === 'DELETE') {
              providersStore.remove(id);
              return json(res, 200, { ok: true });
            }
            if (method === 'GET') {
              const p = providersStore.get(id);
              return p ? json(res, 200, p) : json(res, 404, { error: 'not found' });
            }
          }
          if (seg[3] === 'test' && method === 'POST') return json(res, 200, await testProvider(id));
          // Move the Key to another built-in plan (one-click fix when the Key is in the wrong card)
          if (seg[3] === 'move-preset' && method === 'POST') {
            const b = await readJson(req);
            const target = typeof b.presetKey === 'string' ? b.presetKey : '';
            if (!target) return json(res, 400, { error: 'presetKey 必填' });
            const typed = typeof b.apiKey === 'string' ? b.apiKey : undefined;
            return json(res, 200, moveKeyToPreset(id, target, typed));
          }
          if (seg[3] === 'aliases') {
            if (method === 'POST') {
              const b = await readJson(req);
              const provider = providersStore.get(id);
              if (!provider) return json(res, 404, { error: '提供商不存在' });

              // Choose a model from a built-in preset: the user need not enter the model name or prices
              const preset = findPreset(provider.presetKey);
              const modelId = typeof b.modelId === 'string' ? b.modelId : '';
              const pm = modelId ? findPresetModel(preset, modelId) : null;
              const realModel = String(pm?.id ?? b.realModel ?? '').trim();
              const alias = String(b.alias ?? pm?.id ?? '').trim();
              if (!alias || !realModel) return json(res, 400, { error: '别名和模型名都要填' });

              const num = (v: unknown, fallback: number) =>
                v === '' || v === null || v === undefined ? fallback : Number(v) || 0;

              return json(
                res,
                200,
                providersStore.upsertAlias({
                  providerId: id,
                  alias,
                  realModel,
                  inputPrice: num(b.inputPrice, pm?.input ?? 0),
                  outputPrice: num(b.outputPrice, pm?.output ?? 0),
                  currency: b.currency === 'CNY' ? 'CNY' : b.currency === 'USD' ? 'USD' : (preset?.currency ?? 'USD'),
                }),
              );
            }
            if (method === 'DELETE' && seg[4]) {
              providersStore.removeAlias(id, decodeURIComponent(seg[4]));
              return json(res, 200, { ok: true });
            }
          }
          return json(res, 404, { error: '未知的提供商接口' });
        }

        // ---- Gateway ----
        if (seg[1] === 'gateway') {
          if (seg.length === 2) return json(res, 200, { ...gateway.status(), requests: gateway.recentRequests(50) });
          if (seg[2] === 'requests') return json(res, 200, gateway.recentRequests(Number(q.get('limit') ?? 50)));
          if (seg[2] === 'restart' && method === 'POST') {
            await gateway.stop();
            await gateway.start();
            return json(res, 200, gateway.status());
          }
        }

        // ---- Usage ----
        if (seg[1] === 'usage') {
          const range = q.get('range') ?? '7d';
          if (seg[2] === 'summary') return json(res, 200, usageRepo.summary(range));
          if (seg[2] === 'timeseries') return json(res, 200, usageRepo.timeseries(range));
          if (seg[2] === 'breakdown') return json(res, 200, usageRepo.breakdown(range, (q.get('dim') as any) ?? 'container'));
          if (seg[2] === 'records')
            return json(
              res,
              200,
              usageRepo.records({
                range,
                containerId: q.get('containerId') ?? undefined,
                model: q.get('model') ?? undefined,
                limit: Number(q.get('limit') ?? 100),
                offset: Number(q.get('offset') ?? 0),
              }),
            );
          if (seg[2] === 'export.csv') {
            const csv = usageRepo.csv(range);
            res.writeHead(200, {
              'content-type': 'text/csv; charset=utf-8',
              'content-disposition': `attachment; filename="nexus-usage-${range}.csv"`,
            });
            res.end('\uFEFF' + csv);
            return;
          }
          if (seg[2] === 'containers') return json(res, 200, usageRepo.recentContainers());
        }

        // ---- Activity ----
        if (seg[1] === 'activity') {
          const limit = Math.min(Number(q.get('limit') ?? 50), 200);
          return json(res, 200, db.prepare('SELECT * FROM activity ORDER BY id DESC LIMIT ?').all(limit));
        }

        // ---- Settings ----
        if (seg[1] === 'settings') {
          if (method === 'GET') return json(res, 200, { ...loadSettings(), dataDir: paths.root });
          if (method === 'PATCH') {
            const patch = (await readJson(req)) as Partial<Settings>;
            const next = saveSettings(patch);
            await discovery.refresh('settings');
            return json(res, 200, next);
          }
        }

        // ---- System: version / logs / backup / restore ----
        if (url.pathname === '/api/system/version' && method === 'GET') {
          return json(res, 200, versionInfo());
        }
        if (url.pathname === '/api/system/update-check' && method === 'GET') {
          // Never returns a non-2xx for network failure: the UI renders `error` as inline state
          return json(res, 200, await checkForUpdates(versionInfo().version));
        }
        if (url.pathname === '/api/system/logs' && method === 'GET') {
          const level = q.get('level') ?? undefined;
          const kind = q.get('kind') ?? undefined;
          const limit = q.get('limit') ?? undefined;
          return json(res, 200, queryLogs({ level, kind, limit: limit ? Number(limit) : 100 }));
        }
        if (url.pathname === '/api/system/backup' && method === 'POST') {
          const backup = await createBackup();
          logActivity('info', 'system', `已创建数据备份（含 ${backup.files.join('、')}）`);
          return json(res, 200, backup);
        }
        if (url.pathname === '/api/system/restore' && method === 'POST') {
          const b = (await readJson(req)) as { data?: string };
          if (!b.data || typeof b.data !== 'string') return json(res, 400, { error: '缺少备份数据' });
          const result = restoreBackup(b.data);
          logActivity('warn', 'system', `已从备份恢复：${result.restored.join('、')}`);
          return json(res, 200, result);
        }

        // ---- Maintenance ----
        if (url.pathname === '/api/demo/traffic' && method === 'POST') {
          const b = await readJson(req);
          return json(res, 200, await generateDemoTraffic(Number(b.count ?? 6)));
        }
        if (url.pathname === '/api/maintenance/prune' && method === 'POST') {
          pruneOldData(90);
          return json(res, 200, { ok: true });
        }

        return json(res, 404, { error: `未知接口 ${method} ${url.pathname}` });
      } catch (e) {
        const message = (e as Error).message;
        if (/未知|不存在|未运行|缺少|失败|超过/.test(message) || (e as any).status === undefined) {
          return json(res, 400, { error: message });
        }
        return json(res, 500, { error: message });
      }
    })();
  });

  // No timeout for long-lived SSE connections
  server.setTimeout(0);
  server.keepAliveTimeout = 65_000;
  return server;
}
