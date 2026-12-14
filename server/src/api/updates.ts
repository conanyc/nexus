/**
 * Update check against GitHub Releases.
 *
 * Publishing convention (scripts/release.mjs): every release is tagged `v<version>` and carries two exe
 * assets. The check is read-only and unauthenticated — public releases need no token, so no credential ever
 * leaves the machine. Network failures are reported as data (`error`), never thrown at the UI layer.
 *
 * Parsing and version comparison are pure functions so they can be tested without network access.
 */

export const UPDATE_REPO = 'conanyc/nexus';
export const RELEASES_API = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;
/** GitHub aborts unauthenticated clients that omit a UA header */
const USER_AGENT = 'nexus-update-check';
/** Keep the Settings page responsive on a slow or filtered network */
const FETCH_TIMEOUT_MS = 8000;

export interface ReleaseAsset {
  name: string;
  size: number;
  downloadUrl: string;
}

export interface UpdateInfo {
  /** Currently installed version, from package.json */
  current: string;
  /** Whether a newer published release exists; null when the check failed */
  available: boolean | null;
  /** Latest release version without the leading `v`; null when the check failed */
  latest: string | null;
  /** Tag name as published, e.g. `v0.1.1` */
  tag: string | null;
  /** Release page URL */
  url: string | null;
  /** ISO publish timestamp */
  publishedAt: string | null;
  /** Release notes (Markdown, truncated) */
  notes: string | null;
  /** exe assets, newest release only */
  assets: ReleaseAsset[];
  /** Human-readable reason when the check could not complete */
  error: string | null;
  /** When this check ran */
  checkedAt: string;
}

interface RawRelease {
  tag_name?: unknown;
  name?: unknown;
  html_url?: unknown;
  published_at?: unknown;
  body?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets?: unknown;
}

/**
 * Compare two dotted numeric versions (`1.2.3` vs `1.2.4`). Returns -1 / 0 / 1, or null when either side is
 * not parseable. A leading `v` and a prerelease suffix are tolerated; pre-releases sort below their stable
 * counterpart. We deliberately avoid a semver dependency — release tags are plain `v<major.minor.patch>`.
 */
export function compareVersions(a: string, b: string): number | null {
  const parse = (raw: string): number[] | null => {
    const m = String(raw ?? '')
      .trim()
      .match(/^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  }
  return 0;
}

/** Extract the version from a release tag, tolerating the `v` prefix used by our release script */
export function versionFromTag(tag: string): string | null {
  const m = String(tag ?? '')
    .trim()
    .match(/^v?(\d+\.\d+\.\d+(?:[-+].*)?)$/);
  return m ? m[1] : null;
}

/**
 * Map the GitHub `/releases/latest` payload into the UI-facing shape.
 * Drafts/prereleases and tags without a version are rejected so a bad publish cannot be offered as an update.
 */
export function parseLatestRelease(raw: unknown, current: string, checkedAt = new Date().toISOString()): UpdateInfo {
  const base: UpdateInfo = {
    current,
    available: null,
    latest: null,
    tag: null,
    url: null,
    publishedAt: null,
    notes: null,
    assets: [],
    error: null,
    checkedAt,
  };
  if (!raw || typeof raw !== 'object') return { ...base, error: 'GitHub 返回的数据格式不正确' };
  const r = raw as RawRelease;
  if (r.draft === true || r.prerelease === true) {
    return { ...base, error: '最新发布是草稿或预发布版本，已跳过' };
  }
  const tag = typeof r.tag_name === 'string' ? r.tag_name.trim() : '';
  const latest = versionFromTag(tag);
  if (!latest) return { ...base, error: `无法识别的 Release tag：${tag || '(空)'}` };

  const assets: ReleaseAsset[] = Array.isArray(r.assets)
    ? r.assets.flatMap((a) => {
        if (!a || typeof a !== 'object') return [];
        const item = a as Record<string, unknown>;
        if (typeof item.name !== 'string' || typeof item.browser_download_url !== 'string') return [];
        return [{
          name: item.name,
          size: typeof item.size === 'number' ? item.size : 0,
          downloadUrl: item.browser_download_url,
        }];
      })
    : [];
  const cmp = compareVersions(latest, current);
  return {
    ...base,
    available: cmp === null ? null : cmp > 0,
    latest,
    tag,
    url: typeof r.html_url === 'string' ? r.html_url : `https://github.com/${UPDATE_REPO}/releases/tag/${tag}`,
    publishedAt: typeof r.published_at === 'string' ? r.published_at : null,
    notes: typeof r.body === 'string' ? r.body.slice(0, 4000) : null,
    assets,
    error: cmp === null ? `无法比较版本：${current} 与 ${latest}` : null,
  };
}

/** Build the failure result without leaking raw network errors (they may include proxy credentials) */
export function updateCheckError(current: string, reason: string, checkedAt = new Date().toISOString()): UpdateInfo {
  return {
    current,
    available: null,
    latest: null,
    tag: null,
    url: `https://github.com/${UPDATE_REPO}/releases`,
    publishedAt: null,
    notes: null,
    assets: [],
    error: reason,
    checkedAt,
  };
}

/** Query the latest published release; the caller supplies the installed version */
export async function checkForUpdates(current: string): Promise<UpdateInfo> {
  const checkedAt = new Date().toISOString();
  try {
    const res = await fetch(RELEASES_API, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': USER_AGENT,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    // 404 means the repo has no release yet: report "up to date" rather than an error
    if (res.status === 404) {
      return { ...updateCheckError(current, '', checkedAt), available: false, error: null };
    }
    if (!res.ok) return updateCheckError(current, `GitHub API 返回 HTTP ${res.status}`, checkedAt);
    return parseLatestRelease(await res.json(), current, checkedAt);
  } catch (e) {
    const name = e instanceof Error ? e.name : '';
    const reason = name === 'TimeoutError' || name === 'AbortError'
      ? '检查超时，请稍后重试'
      : '无法连接 GitHub，请检查网络或代理设置';
    return updateCheckError(current, reason, checkedAt);
  }
}
