/**
 * 节点发现（设计文档 4.2 / 流程 A）
 *  - 本地 Docker：Engine API 列表 + /events 流实时监听
 *  - 纳管规则：容器名/镜像名命中关键词，或人工注册
 */
import { docker, LOCAL_NODE_ID, platformLabel } from '../docker/engine.ts';
import { ensureLocalWindowsNode, isLocalWindows } from '../nodes/local-windows.ts';
import { containersRepo, virtualKeyFor } from '../store/containers.repo.ts';
import { logActivity, emit } from '../core/events.ts';
import { loadSettings } from '../core/config.ts';
import type { AnmContainer, AnmNode, ContainerStatus } from '../domain/types.ts';

export class DiscoveryService {
  private stopEvents: (() => void) | null = null;
  private node: AnmNode = {
    id: LOCAL_NODE_ID,
    name: '本地 Docker',
    type: 'local',
    host: docker.hostLabel,
    status: 'offline',
    lastSeenAt: new Date().toISOString(),
  };
  /** docker 侧实时状态缓存 */
  private runtime = new Map<string, { status: ContainerStatus; createdAt: string }>();
  private heartbeat: NodeJS.Timeout | null = null;

  /** 新纳管的运行中容器回调（用于自动探测） */
  onManagedRunning?: (c: AnmContainer) => void;

  getNode(): AnmNode {
    return { ...this.node, host: docker.hostLabel };
  }

  listContainers(): AnmContainer[] {
    return containersRepo.list().map((c) => ({
      ...c,
      status: isLocalWindows(c.id) ? 'running' : (this.runtime.get(c.id)?.status ?? 'exited'),
    }));
  }

  getContainer(id: string): AnmContainer | null {
    const c = containersRepo.get(id);
    if (!c) return null;
    return { ...c, status: isLocalWindows(c.id) ? 'running' : (this.runtime.get(id)?.status ?? 'exited') };
  }

  /** 全量同步一次：Docker 列表 → 本地库 → 按规则纳管 */
  async refresh(reason = 'refresh'): Promise<AnmContainer[]> {
    // Windows 本机节点始终存在；Docker 不可用时也不影响它
    ensureLocalWindowsNode();
    const settings = loadSettings();
    const keywords = settings.keywords.map((k) => k.toLowerCase()).filter(Boolean);
    let raw: Awaited<ReturnType<typeof docker.listContainers>>;
    try {
      const v = await docker.version();
      this.node = {
        ...this.node,
        status: 'online',
        dockerVersion: v.Version,
        lastSeenAt: new Date().toISOString(),
      };
      raw = await docker.listContainers(true);
    } catch (e) {
      this.node = { ...this.node, status: 'offline', lastSeenAt: new Date().toISOString() };
      logActivity('error', 'docker', `Docker Engine 不可用：${(e as Error).message}`);
      emit('container', { refresh: true });
      return this.listContainers();
    }

    const seen = new Set<string>();
    let newlyManaged = 0;
    for (const c of raw) {
      const name = (c.Names?.[0] || c.Id.slice(0, 12)).replace(/^\//, '');
      const created = new Date((c.Created || 0) * 1000).toISOString();
      seen.add(c.Id);
      this.runtime.set(c.Id, { status: (c.State as ContainerStatus) || 'exited', createdAt: created });

      const before = containersRepo.get(c.Id);
      const domain = containersRepo.upsert({
        id: c.Id,
        name,
        image: c.Image,
        nodeId: LOCAL_NODE_ID,
        createdAt: created,
      });

      if (!domain.managed) {
        const haystack = `${name} ${c.Image}`.toLowerCase();
        const hit = keywords.find((k) => haystack.includes(k));
        if (hit) {
          containersRepo.patch(c.Id, {
            managed: true,
            matchedBy: `关键词: ${hit}`,
            virtualKey: domain.virtualKey ?? virtualKeyFor(c.Id),
          });
          newlyManaged++;
          logActivity('info', 'discovery', `命中关键词「${hit}」，自动纳管容器 ${name}`, c.Id);
        }
      } else if (before && !before.virtualKey) {
        containersRepo.patch(c.Id, { virtualKey: virtualKeyFor(c.Id) });
      }

      // 已纳管且正在运行 → 触发自动探测
      const after = containersRepo.get(c.Id)!;
      if (after.managed && c.State === 'running' && this.onManagedRunning && (!before?.lastProbeAt || !before.managed)) {
        this.onManagedRunning(after);
      }
    }

    // 容器被销毁 → 清理记录（本机节点不是 Docker 容器，必须跳过）
    for (const c of containersRepo.list()) {
      if (isLocalWindows(c.id)) continue;
      if (!seen.has(c.id)) {
        this.runtime.delete(c.id);
        containersRepo.remove(c.id);
        logActivity('warn', 'discovery', `容器 ${c.name} 已不存在，移出管理列表`, c.id);
      }
    }

    if (newlyManaged > 0 || reason !== 'refresh') {
      logActivity('success', 'discovery', `节点同步完成：${raw.length} 个容器，${newlyManaged} 个新纳管`);
    }
    emit('container', { refresh: true });
    return this.listContainers();
  }

  /** 启动 /events 监听 + 心跳 */
  async start(): Promise<void> {
    await this.refresh('boot');
    this.stopEvents = docker.streamEvents(
      (evt) => {
        const action = evt.Action || evt.status || '';
        if (['start', 'restart', 'unpause', 'die', 'stop', 'destroy', 'kill', 'create'].includes(action)) {
          void this.refresh(`event:${action}`);
        }
      },
      (e) => logActivity('warn', 'discovery', `事件流断开，3 秒后重连：${e.message}`),
    );
    this.heartbeat = setInterval(() => void this.refresh('heartbeat'), 30_000);
  }

  stop(): void {
    this.stopEvents?.();
    if (this.heartbeat) clearInterval(this.heartbeat);
  }

  /** 手动注册 / 取消纳管 */
  setManaged(id: string, managed: boolean): AnmContainer {
    const c = containersRepo.get(id);
    if (!c) throw new Error('容器不存在');
    if (managed) {
      containersRepo.patch(id, {
        managed: true,
        matchedBy: '手动注册',
        virtualKey: c.virtualKey ?? virtualKeyFor(id),
      });
      logActivity('success', 'discovery', `手动纳管容器 ${c.name}`, id);
      const updated = containersRepo.get(id)!;
      if (this.runtime.get(id)?.status === 'running') this.onManagedRunning?.(updated);
    } else {
      containersRepo.patch(id, { managed: false, matchedBy: null });
      logActivity('warn', 'discovery', `取消纳管容器 ${c.name}`, id);
    }
    emit('container', { refresh: true });
    return this.getContainer(id)!;
  }

  platform(): string {
    return platformLabel();
  }
}

export const discovery = new DiscoveryService();
