/**
 * Container runtime self-healing (automatic dependency provisioning)
 *
 * Goal: when the user clicks "One-click install", do not stop and ask for manual installation just because Node / Python / pip is missing in the container.
 * All actions are performed inside the running container via docker exec; no container restart and no image changes.
 *
 * Fallback strategy (from least to most effort):
 *   Node   → already present with sufficient version → use directly
 *          → official tarball (optionally a domestic mirror) installed to /usr/local, symlinked into PATH
 *          → Alpine/musl: use apk add nodejs
 *   Python → already present with sufficient version → use directly
 *          → missing pip: ensurepip → package manager → uv
 *          → version too old (e.g. 3.10 cannot install a package requiring 3.12): pull a standalone interpreter with uv
 *
 * Any failed step returns a structured reason, shown verbatim by the caller; never pretend success.
 */
import { docker } from '../docker/engine.ts';
import { versionAtLeast, versionPair } from './catalog.ts';

export interface EnsureOutcome {
  ok: boolean;
  /** Individual actions, written into job steps and shown to the user */
  actions: string[];
  reason?: string;
  /**
   * Equivalent install command when taking the uv route (e.g. `uv tool install kimi-cli`).
   * The caller uses it to replace the original `pip install ...`, because the interpreter installed by uv has no global pip.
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

/** Probe whether the container can download (has curl/wget) */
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

/** Required Node major/minor version. Default 22.19: both Codex and the current Kimi npm packages require >= 22 */
const NODE_TARGET = '22.19.0';
/**
 * Newer target for clients that outgrew Node 22: the DSH harness (`@deepseek-ai/dsh`) declares `>=24.9.0`,
 * so dsh-TUI cannot run on the 22.x line even though the TUI package itself still accepts ^22.19.
 */
const NODE_TARGET_MODERN = '24.9.0';

/** Which binary to provision: the minimum a client declares decides the line we download */
export function nodeTargetFor(min: string | undefined): string {
  const have = versionPair(min);
  return have && have[0] >= 24 ? NODE_TARGET_MODERN : NODE_TARGET;
}

/**
 * Ensure a usable Node exists in the container (with a version of at least min).
 * The returned actions are written into job steps so the user can see "what was provisioned".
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
    // Node present but npm missing: most likely a slim image removed npm; provisioning npm is lighter than replacing Node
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

  // Alpine / musl: the official glibc tarball won't run, use apk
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

  // Pick the line the client needs: Node 22 for the CLI trio, 24.9 for dsh-TUI's harness
  const target = nodeTargetFor(min);
  const dest = `/usr/local/node-${target}`;
  log('下载 Node 运行时', `${target} · linux-${archName} → ${dest}`);

  const script = [
    'set -e',
    DL_HELPER,
    `VER="${target}"`,
    `ARCH="${archName}"`,
    `DEST="${dest}"`,
    'TMP=/tmp/anm-node.tar.gz',
    'GOT=0',
    // Try the official source first, fall back to a domestic mirror on failure, to avoid internal-network/cross-border downloads hanging
    'for BASE in https://nodejs.org/dist https://npmmirror.com/mirrors/node; do',
    '  if anm_dl "$BASE/v$VER/node-v$VER-linux-$ARCH.tar.gz" "$TMP"; then GOT=1; echo "ANM_MIRROR=$BASE"; break; fi',
    '  echo "ANM_MIRROR_FAIL=$BASE"',
    'done',
    '[ "$GOT" = "1" ] || { echo ANM_DL_FAIL; exit 11; }',
    'mkdir -p "$DEST"',
    'tar -xzf "$TMP" -C "$DEST" --strip-components=1 || { echo ANM_TAR_FAIL; exit 12; }',
    // Symlink into /usr/local/bin (usually ahead of /usr/bin in PATH, overriding older versions)
    'ln -sf "$DEST/bin/node" /usr/local/bin/node',
    'ln -sf "$DEST/bin/npm" /usr/local/bin/npm',
    'ln -sf "$DEST/bin/npx" /usr/local/bin/npx',
    'hash -r 2>/dev/null || true',
    // Key point: by default the npm prefix follows node, so global packages go into $DEST/bin (not in PATH);
    // after changing it to /usr/local, npm install -g outputs land in /usr/local/bin
    '"$DEST/bin/npm" config set prefix /usr/local --location=global >/dev/null 2>&1 || true',
    'rm -f "$TMP"',
    'echo "ANM_NODE_OK=$(node -v 2>/dev/null) npm=$(npm -v 2>/dev/null) prefix=$(npm config get prefix 2>/dev/null)"',
  ].join('\n');

  const r = await sh(containerId, script, 900000);
  const mirror = r.output.match(/ANM_MIRROR=(\S+)/)?.[1];
  if (r.output.includes('ANM_NODE_OK')) {
    const v = r.output.match(/ANM_NODE_OK=(.*)/)?.[1]?.trim() ?? '';
    actions.push(`下载 Node ${target}（${mirror ?? '官方源'}）`, `软链 node/npm/npx → /usr/local/bin`, v);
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
 * Ensure python3 + pip exist in the container, with a version of at least min.
 * Note: Kimi now uses a single-binary install and no longer needs Python;
 * this path is kept for user-supplied pip install commands (e.g. still wanting a tool from PyPI).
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

  // Version sufficient but pip missing: try ensurepip first (no network package manager needed, lightest)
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

  // Python missing or version too old
  const needNewer = !!pyRaw && !pyOk;
  log(
    needNewer ? `升级 Python（需 ≥ ${min}）` : '安装 Python',
    needNewer ? `当前 ${pyRaw}` : '容器内没有 python3',
  );

  if (!needNewer && pkgMgr) {
    // Install the system Python directly, fastest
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
    // The version from the system package manager may still be too old; continue with uv
    actions.push(`${pkg} 装完仍不可用，转用 uv`);
  }

  // Version too old / no package manager: pull a standalone interpreter with uv (uv downloads its own CPython, leaving the system Python untouched)
  if (!(await hasDownloader(containerId))) {
    return {
      ok: false,
      actions,
      reason: `容器内缺少 python3${min ? ` ≥ ${min}` : ''}，且没有 curl/wget 无法自动下载。请改用不依赖 Python 的安装方式。`,
    };
  }

  // 3.12 is the minimum required by mainstream AI CLI packages (including the archived kimi-cli); older versions are unusable even if installed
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
    // The interpreter pulled by uv has no global pip; replace the install command with uv tool install (installs into ~/.local/bin)
    return { ok: true, actions, pipCommand: pkg ? `uv tool install --python ${uvVer} ${pkg}` : undefined };
  }
  return {
    ok: false,
    actions,
    reason: `Python ${uvVer} 自动安装失败：${r.output.slice(-240) || '网络或 uv 源不可达'}`,
  };
}
