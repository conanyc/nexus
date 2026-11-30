/**
 * 容器运行时自愈（依赖自动补齐）
 *
 * 目标：用户点「一键安装」时，不再因为容器里缺 Node / Python / pip 就停下来让人手动装。
 * 全部动作都在运行中的容器里通过 docker exec 完成，不重启容器、不改镜像。
 *
 * 降级策略（从省事到费事）：
 *   Node   → 已有且版本够用 → 直接用
 *          → 官方 tarball（可换国内镜像）装到 /usr/local，软链进 PATH
 *          → Alpine/musl 用 apk add nodejs
 *   Python → 已有且版本够用 → 直接用
 *          → 缺 pip：ensurepip → 包管理器 → uv
 *          → 版本不够（如 3.10 装不了要 3.12 的包）：用 uv 拉一个独立解释器
 *
 * 任何一步失败都返回结构化原因，由上层原样展示，不假装成功。
 */
import { docker } from '../docker/engine.ts';
import { versionAtLeast } from './catalog.ts';

export interface EnsureOutcome {
  ok: boolean;
  /** 逐条动作，写进任务步骤展示给用户 */
  actions: string[];
  reason?: string;
  /**
   * 走 uv 路线时给出的等价安装命令（例如 `uv tool install kimi-cli`）。
   * 上层拿到它就替换掉原始的 `pip install ...`，因为 uv 装的解释器里没有全局 pip。
   */
  pipCommand?: string;
}

type Logger = (label: string, detail?: string) => void;

async function sh(
  containerId: string,
  script: string,
  timeoutMs = 120000,
): Promise<{ exitCode: number; output: string }> {
  return docker.exec(containerId, ['/bin/sh', '-c', script], { timeoutMs });
}

/** 探测容器里能不能下载（有没有 curl/wget） */
async function hasDownloader(containerId: string): Promise<boolean> {
  const r = await sh(containerId, 'command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1', 15000);
  return r.exitCode === 0;
}

const DL_HELPER = [
  '# 统一下载：优先 curl，退回 wget；$1=url $2=输出文件',
  'anm_dl() {',
  '  if command -v curl >/dev/null 2>&1; then',
  '    curl -fsSL --connect-timeout 10 -m 600 -o "$2" "$1"',
  '  elif command -v wget >/dev/null 2>&1; then',
  '    wget -q -T 30 -O "$2" "$1"',
  '  else',
  '    return 127',
  '  fi',
  '}',
].join('\n');

/* ------------------------------------------------------------------ */
/* Node                                                               */
/* ------------------------------------------------------------------ */

/** 需要的 Node 主次版本。默认 22.19：Codex 与当前 Kimi 的 npm 包都要求 >= 22 */
const NODE_TARGET = '22.19.0';

/**
 * 确保容器内有可用 Node（且版本不低于 min）。
 * 返回的 actions 会被写进任务步骤，用户能看到「补装了什么」。
 */
export async function ensureNode(containerId: string, min: string | undefined, log: Logger): Promise<EnsureOutcome> {
  const actions: string[] = [];
  const probe = await sh(
    containerId,
    'printf "v=%s|" "$(node -v 2>/dev/null)"; printf "npm=%s|" "$(npm -v 2>/dev/null)"; ' +
      'printf "arch=%s|" "$(uname -m)"; printf "musl=%s" "$([ -f /lib/libc.musl-x86_64.so.1 ] && echo 1 || echo 0)"',
    20000,
  );
  const out = probe.output;
  const nodeVer = out.match(/v=([^|]*)/)?.[1]?.trim() || '';
  const npmVer = out.match(/npm=([^|]*)/)?.[1]?.trim() || '';
  const arch = out.match(/arch=([^|]*)/)?.[1]?.trim() || '';
  const musl = out.match(/musl=(\d)/)?.[1] === '1';

  if (nodeVer && npmVer && versionAtLeast(nodeVer, min)) {
    return { ok: true, actions: [`已有 Node ${nodeVer} / npm ${npmVer}`] };
  }
  if (nodeVer && !npmVer) {
    // node 在但 npm 缺：极可能是精简镜像删了 npm，补装比换 node 轻
    log('补装 npm', `检测到 Node ${nodeVer}，缺少 npm`);
    const addNpm = await sh(
      containerId,
      'command -v apk >/dev/null && apk add --no-cache npm || (command -v apt-get >/dev/null && (apt-get update -qq && apt-get install -y -qq npm)) || true',
      420000,
    );
    if (addNpm.exitCode === 0) {
      const ok = await sh(containerId, 'npm -v', 20000);
      if (ok.exitCode === 0) return { ok: true, actions: [`补装 npm ${ok.output.trim()}`] };
    }
  }

  if (!(await hasDownloader(containerId))) {
    return {
      ok: false,
      actions,
      reason: '容器里没有 curl / wget，无法自动下载 Node。请给镜像装 curl，或用离线方式提供 Node。',
    };
  }

  // Alpine / musl：官方 glibc tarball 跑不起来，走 apk
  if (musl) {
    log('用 apk 安装 Node', 'Alpine/musl 镜像，官方 tarball 不适用');
    const r = await sh(containerId, 'apk add --no-cache nodejs npm', 420000);
    actions.push('apk add nodejs npm');
    if (r.exitCode === 0) {
      const v = await sh(containerId, 'node -v', 20000);
      return { ok: true, actions: [...actions, `Node ${v.output.trim()}`] };
    }
    return { ok: false, actions, reason: `apk 安装 Node 失败：${r.output.slice(-300)}` };
  }

  const archName = /^(aarch64|arm64)$/i.test(arch) ? 'arm64' : /^(x86_64|amd64)$/i.test(arch) ? 'x64' : null;
  if (!archName) {
    return { ok: false, actions, reason: `容器架构 ${arch || '未知'} 没有对应的 Node 二进制（仅支持 x64 / arm64）。` };
  }

  const dest = `/usr/local/node-${NODE_TARGET}`;
  log('下载 Node 运行时', `${NODE_TARGET} · linux-${archName} → ${dest}`);

  const script = [
    'set -e',
    DL_HELPER,
    `VER="${NODE_TARGET}"`,
    `ARCH="${archName}"`,
    `DEST="${dest}"`,
    'TMP=/tmp/anm-node.tar.gz',
    'GOT=0',
    // 官方源优先，失败退回国内镜像，避免内网/跨境下载卡死
    'for BASE in https://nodejs.org/dist https://npmmirror.com/mirrors/node; do',
    '  if anm_dl "$BASE/v$VER/node-v$VER-linux-$ARCH.tar.gz" "$TMP"; then GOT=1; echo "ANM_MIRROR=$BASE"; break; fi',
    '  echo "ANM_MIRROR_FAIL=$BASE"',
    'done',
    '[ "$GOT" = "1" ] || { echo ANM_DL_FAIL; exit 11; }',
    'mkdir -p "$DEST"',
    'tar -xzf "$TMP" -C "$DEST" --strip-components=1 || { echo ANM_TAR_FAIL; exit 12; }',
    // 软链进 /usr/local/bin（通常排在 /usr/bin 之前，能盖住旧版本）
    'ln -sf "$DEST/bin/node" /usr/local/bin/node',
    'ln -sf "$DEST/bin/npm" /usr/local/bin/npm',
    'ln -sf "$DEST/bin/npx" /usr/local/bin/npx',
    'hash -r 2>/dev/null || true',
    // 关键：默认 npm 前缀跟着 node 走，全局包会装进 $DEST/bin（不在 PATH）；
    // 改成 /usr/local 后，npm install -g 的产物才会落到 /usr/local/bin
    '"$DEST/bin/npm" config set prefix /usr/local --location=global >/dev/null 2>&1 || true',
    'rm -f "$TMP"',
    'echo "ANM_NODE_OK=$(node -v 2>/dev/null) npm=$(npm -v 2>/dev/null) prefix=$(npm config get prefix 2>/dev/null)"',
  ].join('\n');

  const r = await sh(containerId, script, 900000);
  const mirror = r.output.match(/ANM_MIRROR=(\S+)/)?.[1];
  if (r.output.includes('ANM_NODE_OK')) {
    const v = r.output.match(/ANM_NODE_OK=(.*)/)?.[1]?.trim() ?? '';
    actions.push(`下载 Node ${NODE_TARGET}（${mirror ?? '官方源'}）`, `软链 node/npm/npx → /usr/local/bin`, v);
    return { ok: true, actions };
  }
  if (r.output.includes('ANM_DL_FAIL')) {
    return { ok: false, actions, reason: 'Node 下载失败：官方源与 npmmirror 都不可达，请检查容器网络或代理设置。' };
  }
  return { ok: false, actions, reason: `Node 安装失败：${r.output.slice(-300)}` };
}

/* ------------------------------------------------------------------ */
/* Python                                                             */
/* ------------------------------------------------------------------ */

/**
 * 确保容器内有 python3 + pip，且版本不低于 min。
 * 注意：Kimi 已改为单二进制安装，不再需要 Python；
 * 这条路径留给用户自定义的 pip 安装命令（例如仍想装 PyPI 上的工具）。
 */
export async function ensurePython(
  containerId: string,
  min: string | undefined,
  log: Logger,
  pkg?: string,
): Promise<EnsureOutcome> {
  const actions: string[] = [];
  const probe = await sh(
    containerId,
    'printf "py=%s|" "$(python3 -V 2>&1)"; printf "pip=%s|" "$(command -v pip3 || command -v pip)"; ' +
      'printf "pkg=%s|" "$(for m in apt-get apk dnf yum microdnf; do command -v $m >/dev/null && { echo $m; break; }; done)"; ' +
      'printf "os=%s" "$(. /etc/os-release 2>/dev/null; echo ${ID:-unknown})"',
    25000,
  );
  const out = probe.output;
  const pyRaw = out.match(/py=([^|]*)/)?.[1]?.trim() || '';
  const pipPath = out.match(/pip=([^|]*)/)?.[1]?.trim() || '';
  const pkgMgr = out.match(/pkg=([^|]*)/)?.[1]?.trim() || '';
  const osId = out.match(/os=(.*)/)?.[1]?.trim() || '';

  const pyOk = !!pyRaw && versionAtLeast(pyRaw, min);
  if (pyOk && pipPath) return { ok: true, actions: [`已有 ${pyRaw} · pip ${pipPath}`] };

  // 版本够但缺 pip：先试 ensurepip（不需要网络包管理器，最轻）
  if (pyOk && !pipPath) {
    log('补装 pip', 'Python 已就绪，只缺 pip');
    const e = await sh(containerId, 'python3 -m ensurepip --upgrade >/dev/null 2>&1 && echo OK', 120000);
    const e2 =
      e.output.includes('OK')
        ? e
        : await sh(
            containerId,
            'python3 -m pip --version >/dev/null 2>&1 && echo OK || ' +
              '(apt-get update -qq && apt-get install -y -qq python3-pip && echo OK) 2>&1 | tail -3',
            420000,
          );
    if (e2.output.includes('OK')) {
      const v = await sh(containerId, 'python3 -m pip --version', 25000);
      actions.push('python3 -m ensurepip');
      return { ok: true, actions: [...actions, v.output.trim().slice(0, 80)] };
    }
    return { ok: false, actions, reason: 'Python 在，但 pip 补装失败（ensurepip 与包管理器都没成功）。' };
  }

  // Python 缺失或版本过低
  const needNewer = !!pyRaw && !pyOk;
  log(
    needNewer ? `升级 Python（需 ≥ ${min}）` : '安装 Python',
    needNewer ? `当前 ${pyRaw}` : '容器内没有 python3',
  );

  if (!needNewer && pkgMgr) {
    // 直接装系统 Python，最快
    const cmd =
      pkgMgr === 'apk'
        ? 'apk add --no-cache python3 py3-pip'
        : pkgMgr === 'apt-get'
          ? 'apt-get update -qq && apt-get install -y -qq python3 python3-pip python3-venv'
          : pkgMgr === 'microdnf'
            ? 'microdnf install -y python3 python3-pip'
            : `${pkgMgr} install -y python3 python3-pip`;
    const r = await sh(containerId, `${cmd} 2>&1 | tail -5`, 600000);
    actions.push(`${pkgMgr} 安装 python3 + pip`);
    const check = await sh(containerId, 'python3 -V && (command -v pip3 || command -v pip)', 25000);
    if (check.exitCode === 0) {
      return { ok: true, actions: [...actions, check.output.trim().replace(/\n/g, ' · ')] };
    }
    // 系统包管理器给的版本仍可能偏低，继续走 uv
    actions.push(`${pkg} 装完仍不可用，转用 uv`);
  }

  // 版本不够 / 没有包管理器：用 uv 拉一个独立解释器（uv 自带 CPython 下载，不动系统 Python）
  if (!(await hasDownloader(containerId))) {
    return {
      ok: false,
      actions,
      reason: `容器内缺少 python3${min ? ` ≥ ${min}` : ''}，且没有 curl/wget 无法自动下载。请改用不依赖 Python 的安装方式。`,
    };
  }

  // 3.12 是当前主流 AI CLI 包（含已归档的 kimi-cli）的最低要求，低于它装了也用不了
  const uvVer = '3.12';
  log('用 uv 安装独立 Python', `目标 ${uvVer}（不影响系统 Python）`);
  const uvScript = [
    'set -e',
    DL_HELPER,
    'if ! command -v uv >/dev/null 2>&1; then',
    '  if command -v curl >/dev/null 2>&1; then',
    '    curl -LsSf https://astral.sh/uv/install.sh | sh >/dev/null 2>&1 || { echo ANM_UV_FAIL; exit 21; }',
    '  else',
    '    anm_dl https://astral.sh/uv/install.sh /tmp/anm-uv.sh && sh /tmp/anm-uv.sh >/dev/null 2>&1 || { echo ANM_UV_FAIL; exit 21; }',
    '  fi',
    'fi',
    'UV="$(command -v uv || echo "$HOME/.local/bin/uv")"',
    '[ -x "$UV" ] || { echo ANM_UV_FAIL; exit 22; }',
    `"$UV" python install ${uvVer} >/dev/null 2>&1 || { echo ANM_PY_FAIL; exit 23; }`,
    'echo "ANM_UV_OK=$("$UV" --version 2>/dev/null)"',
    'echo "ANM_PY_OK=$("$UV" python find ' + uvVer + ' 2>/dev/null)"',
  ].join('\n');

  const r = await sh(containerId, uvScript, 900000);
  if (r.output.includes('ANM_UV_OK')) {
    const uvV = r.output.match(/ANM_UV_OK=(.*)/)?.[1]?.trim() ?? '';
    const pyPath = r.output.match(/ANM_PY_OK=(.*)/)?.[1]?.trim() ?? '';
    actions.push('安装 uv', uvV, `uv python install ${uvVer}`, pyPath);
    // uv 拉的解释器没有全局 pip，把安装命令换成 uv tool install（装到 ~/.local/bin）
    return { ok: true, actions, pipCommand: pkg ? `uv tool install --python ${uvVer} ${pkg}` : undefined };
  }
  return {
    ok: false,
    actions,
    reason: `Python ${uvVer} 自动安装失败：${r.output.slice(-240) || '网络或 uv 源不可达'}`,
  };
}
