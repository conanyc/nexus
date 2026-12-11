/**
 * Nexus startup entry point
 *  - Admin plane: REST + SSE + static site (127.0.0.1)
 *  - Proxy plane: AI Gateway (address reachable by containers, default 0.0.0.0)
 */
import { providersStore } from './config/store.ts';
import { discovery } from './discovery/service.ts';
import { cliService } from './cli/service.ts';
import { gateway } from './gateway/server.ts';
import { createApiServer } from './api/http.ts';
import { loadSettings, paths } from './core/config.ts';
import { logActivity } from './core/events.ts';
import { pruneOldData } from './db.ts';

const settings = loadSettings();

// 1. Data preparation
pruneOldData(90);
providersStore.seed();
providersStore.ensurePresets();

// 2. Auto-probe (newly managed running containers)
const probing = new Set<string>();
discovery.onManagedRunning = (c) => {
  if (!loadSettings().autoProbe || probing.has(c.id)) return;
  probing.add(c.id);
  void cliService
    .probe(c.id)
    .catch((e) => logActivity('warn', 'cli', `自动探测 ${c.name} 失败：${(e as Error).message}`, c.id))
    .finally(() => probing.delete(c.id));
};

// 3. Proxy plane
await gateway.start();

// 4. Admin plane
const api = createApiServer();
await new Promise<void>((resolve, reject) => {
  api.once('error', reject);
  api.listen(settings.apiPort, '127.0.0.1', () => resolve());
});

// 5. Node discovery
await discovery.start();

const line = (s = '') => process.stdout.write(`${s}\n`);
line('');
line('  Nexus · AI CLI 节点中枢');
line('  ────────────────────────────────────────────────────────────');
line(`  管理面    http://127.0.0.1:${settings.apiPort}`);
line(`  网关      http://${settings.publicHost}:${settings.gatewayPort}  (绑定 ${settings.gatewayBind})`);
line(`            /anthropic  /openai/v1  /codex/v1  /dsh/v1  /workbuddy/v1`);
line(`  数据目录  ${paths.root}`);
line(`  Docker    ${discovery.getNode().host}`);
line('');

logActivity('info', 'system', `Nexus 已启动（管理面 :${settings.apiPort}，网关 :${settings.gatewayPort}）`);

const shutdown = async () => {
  line('\n正在退出…');
  discovery.stop();
  await gateway.stop().catch(() => {});
  api.close();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
