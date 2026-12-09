/**
 * CLI install job for the local Windows machine.
 * Steps mirror the container version (detect → dependencies → install → configure → verify), with commands run via PowerShell.
 */
import { getTool, parseProbe, versionAtLeast } from './catalog.ts';
import { addJob, emitJob, type Job, type JobStep } from './jobs.ts';
import { windowsCliService, WINDOWS_PROBE_SCRIPT } from './windows-service.ts';
import { formatMs, npmFailureHint } from './npm-source.ts';
import { loadSettings } from '../core/config.ts';
import { powershell } from '../nodes/local-windows.ts';
import { logActivity, emit } from '../core/events.ts';
import { containersRepo } from '../store/containers.repo.ts';

export async function installWindowsCli(nodeId: string, toolId: string): Promise<Job> {
  const tool = getTool(toolId);
  if (!tool) throw new Error(`未知 CLI：${toolId}`);
  if (tool.installable === false) throw new Error(`${tool.name} 随自身安装包提供，Nexus 只纳管它的自定义模型配置`);
  const node = containersRepo.get(nodeId);
  if (!node) throw new Error('本机节点不存在');

  const job: Job = {
    id: `job_${Date.now().toString(36)}`,
    kind: 'install',
    title: `安装 ${tool.name}（Windows 本机）`,
    containerId: nodeId,
    tool: toolId,
    status: 'running',
    steps: [],
    output: '',
    startedAt: new Date().toISOString(),
  };
  addJob(job);
  logActivity('info', 'cli', `开始安装 ${tool.name} → Windows 本机`, nodeId);

  const begin = (label: string, detail?: string): number => {
    job.steps.push({ label, status: 'running', detail });
    emitJob({ ...job });
    return job.steps.length - 1;
  };
  const finish = (i: number, status: JobStep['status'], detail?: string): void => {
    job.steps[i].status = status;
    if (detail) job.steps[i].detail = detail;
    emitJob({ ...job });
  };

  void (async () => {
    try {
      /* 1. Environment detection */
      const envStep = begin('检测 Windows 环境');
      const probe0 = await powershell(WINDOWS_PROBE_SCRIPT, 30000);
      const self = parseProbe(tool, probe0.output, null, '');
      finish(
        envStep,
        'success',
        [
          'Windows',
          self.host.arch ?? '',
          self.runtimeVersions.node ? `Node ${self.runtimeVersions.node}` : '未装 Node',
          self.runtimeVersions.npm ? `npm ${self.runtimeVersions.npm}` : '',
        ]
          .filter(Boolean)
          .join(' · '),
      );

      /* 2. Dependency check: no automatic installation on the host (to avoid modifying the user's system); give clear guidance when missing */
      if (tool.requiresRuntime !== 'none') {
        const rtStep = begin(`检查 ${tool.requiresRuntime === 'node' ? 'Node.js / npm' : 'Python'} 运行时`);
        const ok = tool.requiresRuntime === 'node'
          ? !!self.runtimes.npm && versionAtLeast(self.runtimeVersions.node, tool.minRuntime)
          : !!self.runtimes.python3 && versionAtLeast(self.runtimeVersions.python3, tool.minRuntime);
        finish(
          rtStep,
          ok ? 'success' : 'error',
          ok
            ? `${self.runtimeVersions.node ?? self.runtimeVersions.python3 ?? ''}（满足 ≥ ${tool.minRuntime ?? '任意'}）`
            : `需要 ${tool.requiresRuntime === 'node' ? 'Node.js' : 'Python'} ≥ ${tool.minRuntime ?? '任意'}，请先安装（Windows 本机不自动改动系统运行时）`,
        );
        if (!ok) {
          job.status = 'error';
          job.error = `本机缺少 ${tool.requiresRuntime} ${tool.minRuntime ?? ''}，请先安装后重试`;
          job.finishedAt = new Date().toISOString();
          emitJob({ ...job });
          return;
        }
      } else {
        const rtStep = begin('运行时依赖');
        finish(rtStep, 'skipped', `${tool.name} 为单二进制分发，不需要 Node / Python`);
      }

      /* 3. Already-installed check */
      const checkStep = begin('检查是否已安装');
      const installed = self.installed;
      finish(checkStep, 'success', installed ? `已存在 ${self.binPath}` : '未安装');

      /* 4. Install (automatically tries the next install source on failure) */
      if (!installed) {
        // Same reasoning as the container path: pick the source by real package-metadata latency, because
        // npmjs.org's root answers from a CDN edge even on links where the actual tarballs crawl for minutes.
        let mirrorFirst = false;
        const npmTool =
          tool.install.manager === 'npm' &&
          !!tool.mirrorRegistry &&
          !loadSettings().installOverrides[toolId]?.trim();
        if (npmTool && tool.mirrorRegistry) {
          const srcStep = begin('选择安装源');
          const probed = await windowsCliService.probeNpmSources(tool.install.pkg, tool.mirrorRegistry);
          mirrorFirst = probed.pick.mirrorFirst;
          finish(
            srcStep,
            'success',
            `官方 ${probed.official.code}/${formatMs(probed.official.ms)} · 镜像 ${probed.mirror.code}/${formatMs(probed.mirror.ms)} → ${probed.pick.reason}`,
          );
        }

        const attempts = await windowsCliService.installCommand(toolId, mirrorFirst);
        for (let i = 0; i < attempts.length; i++) {
          const a = attempts[i];
          // An interrupted npm run leaves a half-written tree; retrying on top of it fails with ENOTEMPTY / EEXIST
          if (i > 0 && npmTool) {
            const cleanStep = begin('清理上次中断的残留');
            const clean = await windowsCliService.cleanPartialInstall(tool.install.pkg);
            finish(cleanStep, clean.exitCode === 0 ? 'success' : 'skipped', '半成品包目录与 .staging');
          }
          const step = begin(
            `安装 CLI · ${a.label}`,
            a.pinRegistry ? `${a.cmd}（临时 userconfig 指向镜像，不改用户 npm 配置）` : a.cmd,
          );
          const r = await windowsCliService.runInstall(a.cmd, 900000, { pinRegistry: a.pinRegistry });
          job.output = r.output;
          if (r.exitCode === 0) {
            finish(step, 'success', i === 0 ? '安装完成' : `${a.label} 安装成功`);
            break;
          }
          finish(step, 'error', `退出码 ${r.exitCode}${i + 1 < attempts.length ? '，自动换下一种方式重试' : ''}`);
          if (i === attempts.length - 1) {
            const hint = npmTool && tool.mirrorRegistry ? `\n${npmFailureHint(tool.install.pkg, tool.mirrorRegistry)}` : '';
            throw new Error(`安装失败：${r.output.slice(-500)}${hint}`);
          }
        }
      } else {
        const skip = begin('安装 CLI');
        finish(skip, 'skipped', `已安装 ${self.binPath}，跳过`);
      }

      /* 5. Configure */
      const cfgStep = begin('接入网关配置');
      const cfg = await windowsCliService.configure(nodeId, toolId);
      finish(cfgStep, 'success', cfg.detail);

      /* 6. Verify */
      const verifyStep = begin('校验可执行与配置');
      const v = await windowsCliService.verify(toolId);
      const probeAfter = await windowsCliService.probe(nodeId);
      const entry = probeAfter.tools.find((t) => t.tool === toolId)?.result;
      const cfgOk = entry?.configMatchesGateway ?? false;
      const ok = v.installed && cfgOk;
      finish(
        verifyStep,
        ok ? 'success' : 'error',
        ok
          ? `${v.version || tool.bin} · 配置已指向网关`
          : `installed=${v.installed} · configMatchesGateway=${cfgOk}`,
      );

      job.status = ok ? 'success' : 'error';
      job.finishedAt = new Date().toISOString();
      emitJob({ ...job });
      logActivity(ok ? 'success' : 'error', 'cli', `Windows 本机：${tool.name} ${ok ? '已就绪' : '安装后校验失败'}`, nodeId);
      emit('container', { id: nodeId });
    } catch (e) {
      job.status = 'error';
      job.error = (e as Error).message;
      job.finishedAt = new Date().toISOString();
      const running = job.steps.findIndex((s) => s.status === 'running');
      if (running >= 0) job.steps[running].status = 'error';
      emitJob({ ...job });
      logActivity('error', 'cli', `Windows 本机：安装失败 — ${(e as Error).message}`, nodeId);
    }
  })();

  return job;
}
