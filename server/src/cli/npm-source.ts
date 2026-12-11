/**
 * npm 安装源选择与「失败重试」加固（容器与 Windows 本机共用）。
 *
 * 真实故障（用户实测）：国内网络装 @anthropic-ai/claude-code 时，registry.npmjs.org 往往不是「连不上」，
 * 而是「元数据能拿、tarball 极慢」，于是一键安装在 900s 超时被杀；随后换镜像重试时，
 * 上一次留下的半成品目录（node_modules/.staging、写了一半的包目录）又让 npm 报 ENOTEMPTY / EEXIST，
 * 从而两次都失败。用户手动执行下面三行却总能成功：
 *   npm config set registry https://registry.npmmirror.com
 *   npm install -g @anthropic-ai/claude-code
 *   npm config set registry https://registry.npmjs.org
 *
 * 因此这里做四件事：
 *  1. 用「真实包元数据」而不是 registry 根路径做探测（根路径是 CDN 边缘节点，通了不代表能装），按实测耗时决定顺序；
 *  2. 每次尝试都加上 --fetch-timeout / --fetch-retries，让一条死连接在 1 分钟内失败，而不是吃掉整个任务超时；
 *  3. 重试前清理上次中断留下的半成品目录与 .staging，否则重试必然撞锁；
 *  4. 最后一条 npm 路线用临时 userconfig 钉住镜像源（等价于 npm config set registry，
 *     但装完即弃、绝不改用户的 ~/.npmrc），对作用域内的生命周期脚本同样生效。
 *
 * 全部为纯函数，便于脱网单测。
 */

/** npm 官方源 */
export const NPM_OFFICIAL_REGISTRY = 'https://registry.npmjs.org';

/** 探测时单次请求上限（毫秒）：超过即认为「慢」，不值得先试 */
export const REGISTRY_PROBE_TIMEOUT_MS = 8000;

/** 判定「官方源明显更慢」的水位线：低于它就不折腾，仍走官方源 */
const SLOW_FLOOR_MS = 1500;

/** 网络加固参数：默认 npm 单请求超时 5 分钟、重试 2 次，坏网络下单这一步就能耗掉整个任务 */
const FAST_FAIL_ARGS = '--fetch-retries=1 --fetch-timeout=60000';

export interface RegistrySample {
  /** HTTP 状态码；000 表示连不上 / 超时 */
  code: string;
  /** 实际耗时（毫秒） */
  ms: number;
}

export const EMPTY_SAMPLE: RegistrySample = { code: '000', ms: 0 };

/** 把 `@anthropic-ai/claude-code` 转成 registry 元数据地址（scope 的 / 必须编码） */
export function npmPackumentUrl(registry: string, pkg: string): string {
  const base = registry.replace(/\/+$/, '');
  // Catalogs may pin a tag (`@scope/name@latest`): the packument address carries no version, and
  // `…%2fdsh-tui@latest` answers 404 on both npmjs and npmmirror. That 404 used to be read as
  // "registry unreachable", so the mirror was skipped and the probe always reported a dead mirror.
  const spec = pkg.trim().replace(/@[^/@]*$/, '');
  return `${base}/${spec.replace('/', '%2f')}`;
}

/**
 * 解析 curl `-w "%{http_code} %{time_total}"` 的输出（也兼容 wget 分支拼出来的 `200 3`）。
 * curl 被 `-m` 掐断时仍会打印一行 000，命令失败分支可能再补一行，所以取第一行合法样本。
 */
export function parseRegistrySample(raw: string): RegistrySample {
  const lines = (raw ?? '').split('\n').map((l) => l.trim());
  for (const line of lines) {
    const m = line.match(/^(\d{3})\s+([\d.]+)$/);
    if (!m) continue;
    const sec = Number(m[2]);
    return { code: m[1], ms: Number.isFinite(sec) ? Math.round(sec * 1000) : 0 };
  }
  return EMPTY_SAMPLE;
}

export function formatMs(ms: number): string {
  if (ms <= 0) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`;
}

/** 2xx/3xx 且有耗时数据才算可用；慢到超时被 curl 掐断时 code 会是 000 */
export function registryUsable(s: RegistrySample): boolean {
  return /^[23]\d\d$/.test(s.code) && s.ms > 0;
}

/**
 * 决定先试哪个源。
 * 只有「镜像可用且官方明显更慢/不可用」时才把镜像提前 —— 镜像同步有延迟，
 * 网络好的时候没有理由绕路。
 */
export function pickNpmSource(
  official: RegistrySample,
  mirror: RegistrySample | null,
): { mirrorFirst: boolean; reason: string } {
  if (!mirror) return { mirrorFirst: false, reason: `仅配置了 npm 官方源（${official.code}）` };
  if (!registryUsable(mirror)) {
    return { mirrorFirst: false, reason: `镜像不可达（${mirror.code}），仍先试官方源` };
  }
  if (!registryUsable(official)) {
    return { mirrorFirst: true, reason: `官方源不可达（${official.code}），先用国内镜像` };
  }
  const slower = official.ms > Math.max(SLOW_FLOOR_MS, mirror.ms * 2);
  if (slower) {
    return {
      mirrorFirst: true,
      reason: `官方源较慢（${formatMs(official.ms)} vs 镜像 ${formatMs(mirror.ms)}），先用国内镜像`,
    };
  }
  return { mirrorFirst: false, reason: `官方源可用（${formatMs(official.ms)}），优先官方源` };
}

export interface NpmAttempt {
  label: string;
  /** 展示给用户、并实际执行的命令 */
  cmd: string;
  /** 设了就表示这条命令要用临时 userconfig 钉住该 registry（等价 npm config set registry，但不落盘到用户配置） */
  pinRegistry?: string;
  /** true 表示脚本类路线（依赖 curl），容器缺 curl 时直接跳过 */
  script?: boolean;
}

/**
 * npm 路线顺序：官方源 → 镜像（--registry）→ 镜像（临时 userconfig）→ 官方原生脚本。
 * mirrorFirst 只调换前三条里镜像的位置，原生脚本始终兜底在最后。
 */
export function buildNpmAttempts(opts: {
  baseCmd: string;
  mirrorRegistry?: string | null;
  mirrorFirst?: boolean;
  officialLabel?: string;
  fallbackCommand?: string | null;
}): NpmAttempt[] {
  const { baseCmd, mirrorRegistry, mirrorFirst, fallbackCommand } = opts;
  const officialLabel = opts.officialLabel ?? 'npm 官方源';
  const base = withNpmFastFail(baseCmd);
  const official: NpmAttempt = { label: officialLabel, cmd: base };
  const primary: NpmAttempt[] = [official];
  if (mirrorRegistry) {
    const host = mirrorRegistry.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    primary.push(
      { label: `国内镜像 ${host}`, cmd: `${base} --registry=${mirrorRegistry}` },
      { label: `镜像 ${host}（临时改 npm 源）`, cmd: base, pinRegistry: mirrorRegistry },
    );
  }
  if (mirrorFirst && mirrorRegistry) {
    // 镜像两条整体前移，官方源退到其后（仍然保留，镜像装不上时还有一次机会）
    const mirrorRoutes = primary.filter((a) => a !== official);
    primary.splice(0, primary.length, ...mirrorRoutes, official);
  }
  if (fallbackCommand) primary.push({ label: '官方原生脚本', cmd: fallbackCommand, script: true });
  return primary;
}

/** 给 npm 安装命令补上快速失败参数（脚本类路线不加，避免污染 shell 管道） */
export function withNpmFastFail(cmd: string): string {
  if (!/^\s*npm(\.cmd)?\s+(install|i|ci)\b/.test(cmd)) return cmd;
  if (/--fetch-timeout/.test(cmd)) return cmd;
  return `${cmd.trimEnd()} ${FAST_FAIL_ARGS}`;
}

/** `@anthropic-ai/claude-code` → { scope: '@anthropic-ai', name: 'claude-code' }；无 scope 时 scope 为空串 */
export function splitNpmPackage(pkg: string): { scope: string; name: string } {
  // Catalogs may pin a tag (`@scope/name@latest`); the directory on disk carries no version, so drop it here
  const spec = pkg.trim().replace(/@[^/@]*$/, '');
  const m = spec.match(/^(@[^/]+)\/(.+)$/);
  return m ? { scope: m[1], name: m[2] } : { scope: '', name: spec };
}

/** 容器内探测两个源的脚本：curl 优先，wget 兜底；输出 ANM_REG_OFF=/ANM_REG_MIR= */
export function buildRegistryProbeScript(officialUrl: string, mirrorUrl: string): string {
  return [
    'anm_reg_probe() {',
    '  if command -v curl >/dev/null 2>&1; then',
    `    curl -sS -o /dev/null -m ${Math.round(REGISTRY_PROBE_TIMEOUT_MS / 1000)} --speed-limit 1024 --speed-time 4 -w "%{http_code} %{time_total}" "$1" 2>/dev/null || echo "000 0"`,
    '  elif command -v wget >/dev/null 2>&1; then',
    '    S=$(date +%s)',
    '    if wget -q -T 8 -t 1 -O /dev/null "$1" >/dev/null 2>&1; then echo "200 $(( $(date +%s) - S ))"; else echo "000 0"; fi',
    '  else',
    '    echo "000 0"',
    '  fi',
    '}',
    `printf 'ANM_REG_OFF=%s\\n' "$(anm_reg_probe '${officialUrl}')"`,
    `printf 'ANM_REG_MIR=%s\\n' "$(anm_reg_probe '${mirrorUrl}')"`,
  ].join('\n');
}

/** 解析探测脚本输出 */
export function parseRegistryProbeOutput(raw: string): { official: RegistrySample; mirror: RegistrySample } {
  const off = raw.match(/ANM_REG_OFF=(.*)/)?.[1] ?? '';
  const mir = raw.match(/ANM_REG_MIR=(.*)/)?.[1] ?? '';
  return { official: parseRegistrySample(off), mirror: parseRegistrySample(mir) };
}

/**
 * Windows 本机的同类探测。
 * curl.exe 从 Win10 1803 起随系统提供，实测比 Invoke-WebRequest 更接近 npm 的真实行为；
 * 没有 curl.exe 时退回 Invoke-WebRequest（只取状态码，不碰 Content，避免 byte[] 转换报错）。
 */
export function buildRegistryProbeScriptWindows(officialUrl: string, mirrorUrl: string): string {
  return [
    'function Probe-Registry($url) {',
    '  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue',
    '  if ($curl) {',
    `    $out = & curl.exe -sS -o NUL -m ${Math.round(REGISTRY_PROBE_TIMEOUT_MS / 1000)} --speed-limit 1024 --speed-time 4 -w "%{http_code} %{time_total}" $url 2>$null`,
    '    if ($out) { return ($out | Select-Object -First 1) }',
    '    return "000 0"',
    '  }',
    '  try {',
    '    $sw = [Diagnostics.Stopwatch]::StartNew()',
    '    $r = Invoke-WebRequest -Uri $url -TimeoutSec 8 -UseBasicParsing -ErrorAction Stop',
    '    $sw.Stop()',
    '    return ("{0} {1}" -f $r.StatusCode, [math]::Round($sw.Elapsed.TotalSeconds, 3))',
    '  } catch { return "000 0" }',
    '}',
    `Write-Output ("ANM_REG_OFF=" + (Probe-Registry "${officialUrl}"))`,
    `Write-Output ("ANM_REG_MIR=" + (Probe-Registry "${mirrorUrl}"))`,
  ].join('\n');
}

/**
 * 容器内清理上次中断留下的半成品（包目录 + 平台子包 + .staging）。
 * 只删本次要装的这个包，不动别的全局包。
 */
export function npmCleanupScript(pkg: string): string {
  const { scope, name } = splitNpmPackage(pkg);
  const prefixed = scope ? `${scope}/${name}` : name;
  // .staging 里残留的临时目录会让下一次安装报 ENOTEMPTY；
  // 有 scope 的只清该 scope 下的暂存，没有 scope 的按包名前缀清
  const stagingClean = scope
    ? `rm -rf "$ANM_ROOT/.staging/${scope}" 2>/dev/null || true`
    : `rm -rf "$ANM_ROOT"/.staging/${name}* 2>/dev/null || true`;
  return [
    'ANM_ROOT="$(npm root -g 2>/dev/null)"',
    '[ -n "$ANM_ROOT" ] || ANM_ROOT=/usr/local/lib/node_modules',
    `rm -rf "$ANM_ROOT/${prefixed}" "$ANM_ROOT"/${prefixed}-* 2>/dev/null || true`,
    stagingClean,
    'echo ANM_CLEAN_OK',
  ].join('\n');
}

/** Windows 本机同样的清理（PowerShell） */
export function npmCleanupPowerShell(pkg: string): string {
  const { scope, name } = splitNpmPackage(pkg);
  const lines = [
    '$root = (npm root -g 2>$null | Select-Object -First 1)',
    'if (-not $root) { $root = Join-Path $env:APPDATA "npm\\node_modules" }',
    '$root = "$root".Trim()',
    `$ErrorActionPreference = "SilentlyContinue"`,
  ];
  if (scope) {
    // 主包与同 scope 的平台子包（如 @anthropic-ai/claude-code-win32-x64）
    lines.push(
      `$scopeDir = Join-Path $root "${scope}"`,
      'if (Test-Path $scopeDir) {',
      `  Get-ChildItem -LiteralPath $scopeDir -Filter "${name}*" | Remove-Item -Force -Recurse`,
      '}',
      // .staging 里残留的临时目录会让下一次安装报 ENOTEMPTY
      `$staging = Join-Path $root ".staging\\${scope}"`,
      'if (Test-Path $staging) { Remove-Item -LiteralPath $staging -Force -Recurse }',
    );
  } else {
    lines.push(
      `$pkgDir = Join-Path $root "${name}"`,
      'if (Test-Path $pkgDir) { Remove-Item -LiteralPath $pkgDir -Force -Recurse }',
      `Get-ChildItem -LiteralPath $root -Filter "${name}-*" | Remove-Item -Force -Recurse`,
      '$staging = Join-Path $root ".staging"',
      `if (Test-Path $staging) { Get-ChildItem -LiteralPath $staging -Filter "${name}*" | Remove-Item -Force -Recurse }`,
    );
  }
  lines.push('Write-Output "ANM_CLEAN_OK"');
  return lines.join('\n');
}

/**
 * 容器内临时 userconfig 的前置脚本：把用户 ~/.npmrc 里除 registry 之外的配置原样带过去，
 * 再补一行镜像 registry。等价于用户的 `npm config set registry <mirror>` + 安装 + 还原，
 * 但只作用这一条命令、绝不落盘到用户全局配置。
 * 调用方负责在命令结束后删除 $tmpRc。
 */
export function tempUserconfigPreludePosix(registry: string, tmpRc: string): string[] {
  return [
    `ANM_TMPRC=${tmpRc}`,
    `{ if [ -f "$HOME/.npmrc" ]; then grep -v -i '^[[:space:]]*registry[[:space:]]*=' "$HOME/.npmrc" || true; fi; ` +
      `echo 'registry=${registry}'; } > "$ANM_TMPRC"`,
  ];
}

/** Windows 本机的临时 userconfig 包装（PowerShell） */
export function wrapWithTempUserconfigPowerShell(cmd: string, registry: string): string {
  return [
    '$src = Join-Path $env:USERPROFILE ".npmrc"',
    '$tmp = Join-Path $env:TEMP ("anm-npmrc-" + [guid]::NewGuid().ToString("N"))',
    '$lines = @()',
    'if (Test-Path $src) { $lines = @(Get-Content -LiteralPath $src -ErrorAction SilentlyContinue | Where-Object { $_ -notmatch "^\\s*registry\\s*=" }) }',
    `$lines += "registry=${registry}"`,
    'Set-Content -LiteralPath $tmp -Value $lines -Encoding ASCII',
    '$rc = 1',
    'try {',
    `  ${cmd} "--userconfig=$tmp"`,
    '  $rc = $LASTEXITCODE',
    '} finally {',
    '  Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue',
    '}',
    'exit $rc',
  ].join('\n');
}

/** 全部路线失败时给用户的下一步：把用户实测有效的手工命令直接给出来，省得再去翻日志 */
export function npmFailureHint(pkg: string, mirrorRegistry: string): string {
  return [
    `网络不通导致安装失败时，可手动执行（装完记得把源改回去）：`,
    `npm config set registry ${mirrorRegistry}`,
    `npm install -g ${pkg}`,
    `npm config set registry ${NPM_OFFICIAL_REGISTRY}`,
  ].join('\n');
}
