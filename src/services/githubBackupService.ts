/**
 * GitHub 备份服务（浏览器直连 GitHub Contents API）
 *
 * 用户自行创建细粒度 PAT（仅授予目标仓库 Contents: Write），token 存本机
 * localStorage。备份内容 = buildBackupSnapshot() 生成的 JSON 快照，上传到
 * 指定仓库的固定路径并原位覆盖（永远保留最新数据）；更新文件需先 GET 拿最新 sha。
 *
 * 同步策略：脏标记 + 防抖合并
 * - 业务写入口调用 markGithubBackupDirty() → 60s 空闲后合并为一次上传
 *   （连续快速记账只产生一个 commit；距上次成功 <10s 时自动补足最小间隔）
 * - 失败保留脏标，每小时重试一次；应用启动时若仍脏则补传
 * - 离线恢复（online 事件）立即重试；全程静默，失败只记状态不打扰用户
 */
import { buildBackupSnapshot, getLastBackupAt } from './backupEmailService';

const LS_CONFIG_KEY = 'github_backup:config';
const LS_STATE_KEY = 'github_backup:state';

export interface GithubBackupConfig {
  token: string;
  owner: string;
  repo: string;
  /** 仓库内文件路径，如 backups/pocket-ledger.json */
  path: string;
  /** 分支，默认 main */
  branch: string;
  /** 是否开启自动同步（数据变更后防抖上传，覆盖 GitHub 上的旧快照） */
  autoSync: boolean;
}

/** 用 Token 换取当前账号登录名（owner 可留空时自动补全） */
export async function fetchGithubUsername(token: string): Promise<string> {
  const res = await fetch('https://api.github.com/user', {
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: `Bearer ${token}`,
    },
  });
  if (res.status === 401) throw new Error('Token 无效或已过期，请重新生成');
  if (!res.ok) throw new Error(`GitHub 返回 ${res.status}`);
  const data = await res.json();
  if (!data?.login) throw new Error('无法识别该 Token 对应的账号');
  return data.login as string;
}

export interface GithubBackupState {
  lastUploadAt: string | null;
  lastError: string | null;
  /** 下次最早尝试时间（失败退避） */
  nextRetryAt?: number;
  /** 跨会话仍待上传的脏标（崩溃/退出后自愈补传） */
  pendingDirty?: boolean;
  /** 检测到云端比本机新（另一台设备写过），待用户决定用哪边覆盖 */
  remoteNewer?: { commitDate: string; detectedAt: number };
}

const readJson = <T,>(key: string): T | null => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
};

const writeJson = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 无痕模式等场景静默跳过 */
  }
};

export function getGithubBackupConfig(): GithubBackupConfig | null {
  const cfg = readJson<GithubBackupConfig>(LS_CONFIG_KEY);
  if (!cfg || !cfg.token || !cfg.owner || !cfg.repo || !cfg.path) return null;
  return cfg;
}

export function saveGithubBackupConfig(cfg: GithubBackupConfig) {
  writeJson(LS_CONFIG_KEY, cfg);
}

export function clearGithubBackupConfig() {
  try {
    localStorage.removeItem(LS_CONFIG_KEY);
  } catch {
    /* ignore */
  }
}

export function getGithubBackupState(): GithubBackupState {
  return readJson<GithubBackupState>(LS_STATE_KEY) ?? { lastUploadAt: null, lastError: null };
}

function setState(patch: Partial<GithubBackupState>) {
  const next = { ...getGithubBackupState(), ...patch };
  writeJson(LS_STATE_KEY, next);
}

/** UTF-8 安全的 base64（btoa 只认 latin1，中文备注必须走 TextEncoder） */
function utf8ToBase64(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

async function githubFetch(url: string, cfg: GithubBackupConfig, init?: RequestInit): Promise<Response> {
  const res = await fetch(url, {
    ...init,
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: `Bearer ${cfg.token}`,
      ...(init?.headers ?? {}),
    },
  });
  if (res.status === 401) throw new Error('Token 无效或已过期，请重新生成');
  if (res.status === 403) throw new Error('Token 权限不足（需要该仓库的 Contents: Write）');
  if (res.status === 404) throw new Error('仓库或分支不存在，请检查 owner/repo/branch');
  if (res.status === 409) throw new Error('文件冲突，请稍后重试');
  if (!res.ok) {
    let detail = '';
    try {
      const body = await res.json();
      detail = body?.message ?? '';
    } catch {
      /* ignore */
    }
    throw new Error(`GitHub 返回 ${res.status}${detail ? `：${detail}` : ''}`);
  }
  return res;
}

/** 空库保护阈值：远端文件大于该体积即认为「云端有真实数据」，1KB 左右的空快照不会触发 */
const REMOTE_DATA_BYTES = 20 * 1024;
/** 「本机数据明显更少」判定：远端体积是本机的 1.5 倍以上，且多出 20KB 以上 */
const OVERWRITE_RATIO = 1.5;
const OVERWRITE_DELTA_BYTES = 20 * 1024;

export type BackupGuardCode = 'REMOTE_HAS_DATA' | 'LOCAL_SMALLER' | 'REMOTE_NEWER';

export class BackupGuardError extends Error {
  code: BackupGuardCode;
  constructor(code: BackupGuardCode, message: string) {
    super(message);
    this.name = 'BackupGuardError';
    this.code = code;
  }
}

/** 远端快照最后一次提交时间（只查 commits，不下文件内容，几 KB） */
async function fetchRemoteLastCommitDate(cfg: GithubBackupConfig): Promise<number> {
  const branch = cfg.branch || 'main';
  const res = await githubFetch(
    `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(
      cfg.repo
    )}/commits?path=${encodeURIComponent(cfg.path)}&sha=${encodeURIComponent(branch)}&per_page=1`,
    cfg
  );
  const list = await res.json();
  const iso = Array.isArray(list) && list[0]?.commit?.committer?.date ? list[0].commit.committer.date : null;
  return iso ? new Date(iso).getTime() : 0;
}

/**
 * 云端是否比本机新：远端最后提交时间晚于本机上次上传超过容差。
 * 只发一次几 KB 的 commits 查询，不下载快照内容。
 */
async function detectRemoteNewer(cfg: GithubBackupConfig): Promise<{ newer: boolean; commitDate: string }> {
  const lastUploadAt = getGithubBackupState().lastUploadAt;
  const remoteAt = await fetchRemoteLastCommitDate(cfg);
  if (!remoteAt) return { newer: false, commitDate: '' };
  const localAt = lastUploadAt ? new Date(lastUploadAt).getTime() : 0;
  const newer = !localAt || remoteAt > localAt + CLOCK_TOLERANCE_MS;
  return { newer, commitDate: new Date(remoteAt).toISOString() };
}

/** 本地是否为空库（8 张表都没有数据） */
function isEmptyLocal(snapshot: any): boolean {
  const c = snapshot?.counts ?? {};
  return (
    (c.transactions ?? 0) === 0 &&
    (c.expenseTypes ?? 0) === 0 &&
    (c.incomeTypes ?? 0) === 0 &&
    (c.amountHistory ?? 0) === 0 &&
    (c.salaryPlans ?? 0) === 0
  );
}

/**
 * 把当前数据快照上传到 GitHub，返回流水笔数。
 *
 * @param force 手动上传时传 true，跳过「空库不覆盖远端」保护（仍会二次确认由 UI 负责）
 */
export async function uploadBackupToGithub(cfg: GithubBackupConfig, opts?: { force?: boolean }): Promise<number> {
  const snapshot = await buildBackupSnapshot();
  const json = JSON.stringify(snapshot);
  const localBytes = new TextEncoder().encode(json).length;
  const content = utf8ToBase64(json);
  const branch = cfg.branch || 'main';
  const encodedPath = encodeURIComponent(cfg.path).replace(/%2F/g, '/');
  const base = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${encodedPath}`;

  // 取现有文件 sha（存在则必须带上才能 update）；顺带用同一响应的 size 做空库保护，不额外发请求
  let sha: string | undefined;
  let remoteSize = 0;
  const getRes = await githubFetch(`${base}?ref=${encodeURIComponent(branch)}`, cfg);
  if (getRes.ok) {
    const meta = await getRes.json();
    if (meta && typeof meta.sha === 'string') sha = meta.sha;
    if (meta && typeof meta.size === 'number') remoteSize = meta.size;
  }

  // 保护零：云端更新。远端最后写入晚于本机上次上传 → 另一台设备写过，先让用户选方向
  if (!opts?.force) {
    const { newer, commitDate } = await detectRemoteNewer(cfg);
    if (newer) {
      const msg = '云端备份比本机新（另一台设备写过），已暂停上传。请选择「用云端覆盖本机」或「仍用本机覆盖云端」';
      setState({ remoteNewer: { commitDate, detectedAt: Date.now() }, lastError: msg });
      throw new BackupGuardError('REMOTE_NEWER', msg);
    }
  }

  // 保护一：空库覆盖。本机没有任何数据，而云端已有真实备份 → 拒绝自动覆盖
  if (!opts?.force && remoteSize > REMOTE_DATA_BYTES) {
    if (isEmptyLocal(snapshot)) {
      const kb = Math.round(remoteSize / 1024);
      throw new BackupGuardError(
        'REMOTE_HAS_DATA',
        `本机是空库，云端已有约 ${kb}KB 备份。为避免覆盖历史数据，已停止自动上传；请先在「数据备份 → 从 GitHub 恢复」把数据拉回本机`
      );
    }
    // 保护二：少量/旧数据覆盖更完整的数据。体积是免费拿到的，不需要下载远端内容
    if (remoteSize > localBytes * OVERWRITE_RATIO && remoteSize - localBytes > OVERWRITE_DELTA_BYTES) {
      const remoteKb = Math.round(remoteSize / 1024);
      const localKb = Math.max(1, Math.round(localBytes / 1024));
      throw new BackupGuardError(
        'LOCAL_SMALLER',
        `云端备份约 ${remoteKb}KB，本机当前只有 ${localKb}KB（${snapshot.counts.transactions ?? 0} 笔流水），可能正在用较少的数据覆盖更完整的备份。已暂停自动上传：可先「从 GitHub 恢复」合并，确认要用本机数据覆盖时再点「立即上传快照」`
      );
    }
  }

  const dateTag = new Date().toISOString().slice(0, 10);
  const body: Record<string, unknown> = {
    message: `backup: ${snapshot.counts.transactions ?? 0} 笔流水 (${dateTag})`,
    content,
    branch,
  };
  if (sha) body.sha = sha;

  await githubFetch(base, cfg, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  setState({ lastUploadAt: new Date().toISOString(), lastError: null, remoteNewer: undefined });
  return snapshot.counts.transactions ?? 0;
}

export interface RemoteBackup {
  snapshot: any;
  /** 远端文件大小（字节） */
  size: number;
  sha: string;
  /** 最近一次提交时间 */
  commitDate: string | null;
}

/**
 * 从 GitHub 拉取备份快照（只读）。
 * 供「从 GitHub 恢复」使用：手机丢失/清缓存后无需去网页下载文件。
 */
export async function fetchBackupFromGithub(cfg: GithubBackupConfig): Promise<RemoteBackup> {
  const branch = cfg.branch || 'main';
  const encodedPath = encodeURIComponent(cfg.path).replace(/%2F/g, '/');
  const url = `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(
    cfg.repo
  )}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;

  const res = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github.raw+json',
      'X-GitHub-Api-Version': '2022-11-28',
      Authorization: `Bearer ${cfg.token}`,
    },
  });
  if (res.status === 401) throw new Error('Token 无效或已过期，请重新生成');
  if (res.status === 403) throw new Error('Token 权限不足（需要该仓库的 Contents: Read）');
  if (res.status === 404) {
    throw new Error(`备份文件不存在：${cfg.owner}/${cfg.repo}/${cfg.path}（分支 ${branch}）`);
  }
  if (!res.ok) throw new Error(`GitHub 返回 ${res.status}`);

  const text = await res.text();
  let snapshot: any;
  try {
    snapshot = JSON.parse(text);
  } catch {
    throw new Error('远端文件不是合法的备份 JSON');
  }
  if (!snapshot || !snapshot.tables || typeof snapshot.tables !== 'object') {
    throw new Error('远端文件不是本应用的备份快照（缺少 tables 字段）');
  }

  // 提交时间：顺手取一次 metadata，失败不影响还原
  let commitDate: string | null = null;
  try {
    const meta = await githubFetch(
      `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/commits?path=${encodeURIComponent(cfg.path)}&sha=${encodeURIComponent(branch)}&per_page=1`,
      cfg
    );
    const list = await meta.json();
    commitDate = Array.isArray(list) && list[0]?.commit?.committer?.date ? list[0].commit.committer.date : null;
  } catch {
    /* ignore */
  }

  return { snapshot, size: text.length, sha: '', commitDate };
}

// ---- 脏标记 + 防抖合并自动同步 ----

const DEBOUNCE_MS = 60 * 1000; // 写后空闲 60s 合并为一次上传
const MIN_INTERVAL_MS = 10 * 1000; // 连续快速记账时两次上传的最小间隔
const RETRY_MS = 60 * 60 * 1000; // 失败后每小时重试

let dirty = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let syncingNow = false;

/** 业务写入口调用：标脏并调度防抖上传（离线/未配置也保留脏标，等网络或启动补传） */
export function markGithubBackupDirty(): void {
  dirty = true;
  const st = getGithubBackupState();
  if (!st.pendingDirty) setState({ pendingDirty: true });
  scheduleDebounce();
}

export function isGithubBackupDirty(): boolean {
  return dirty;
}

function scheduleDebounce(): void {
  if (timer) clearTimeout(timer);
  let delay = DEBOUNCE_MS;
  const last = getGithubBackupState().lastUploadAt;
  if (last) {
    const since = Date.now() - new Date(last).getTime();
    if (since >= 0 && since < MIN_INTERVAL_MS) delay = Math.min(delay, MIN_INTERVAL_MS - since);
  }
  timer = setTimeout(() => {
    timer = null;
    doSync().catch(() => {});
  }, delay);
}

async function doSync(): Promise<void> {
  if (syncingNow || !dirty) return;
  const cfg = getGithubBackupConfig();
  if (!cfg) return; // 未配置：脏标保留，配置完成后自然触发
  if (cfg.autoSync === false) return; // 用户关闭自动同步：仅手动上传，脏标保留
  syncingNow = true;
  try {
    const count = await uploadBackupToGithub(cfg);
    dirty = false;
    setState({ pendingDirty: false, nextRetryAt: undefined });
    console.log('[github-backup] 自动备份完成', { count });
  } catch (err: any) {
    // 保护类错误（空库 / 云端更新）不是临时故障，重试也不会成功，直接停手等用户处理
    if (err instanceof BackupGuardError) {
      dirty = false;
      setState({ lastError: err.message, pendingDirty: false, nextRetryAt: undefined });
      console.warn('[github-backup] 已暂停自动上传:', err.code, err.message);
      return;
    }
    setState({ lastError: err?.message ?? '未知错误', nextRetryAt: Date.now() + RETRY_MS });
    console.warn('[github-backup] 自动备份失败（不影响本地数据），1 小时后随下次触发重试:', err);
    // 失败保留脏标；若页面仍开着，1h 后再试一次
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      doSync().catch(() => {});
    }, RETRY_MS);
  } finally {
    syncingNow = false;
  }
}

/** 距上次成功上传超过该时长，启动时才下载远端快照做一次冲突检测（避免每次上传都拉内容） */
const CONFLICT_CHECK_AFTER_MS = 30 * 60 * 1000;
/** 远端 exportedAt 比本机 lastUploadAt 新出这个容差，才认定「另一台设备写过」 */
const CLOCK_TOLERANCE_MS = 60 * 1000;

/**
 * App 启动时调用：恢复跨会话遗留的脏标（崩溃/退出自愈），满足条件立即静默补传。
 *
 * 启动时如果距上次上传已超过 30 分钟，先拉一次远端快照比对 exportedAt：
 * 云端比本机新 → 认定另一台设备写过，暂停自动上传（交给用户决定），避免互相覆盖。
 */
export function maybeAutoBackupToGithub(): void {
  const cfg = getGithubBackupConfig();
  if (!cfg) return;
  const state = getGithubBackupState();
  const last = state.lastUploadAt ? new Date(state.lastUploadAt).getTime() : 0;

  const needCheck = !last || Date.now() - last > CONFLICT_CHECK_AFTER_MS;
  const runSync = () => {
    if (state.pendingDirty) {
      dirty = true;
      doSync().catch(() => {});
      return;
    }
    // 兜底：超过 20h 从未成功上传过（期间可能漏标），强制补传一次 —— 等效「每天至少一次」
    if (!last || Date.now() - last > 20 * 60 * 60 * 1000) {
      dirty = true;
      doSync().catch(() => {});
    }
  };

  if (!needCheck || cfg.autoSync === false) {
    runSync();
    return;
  }

  // 只查 commits（几 KB），不下载快照内容
  detectRemoteNewer(cfg)
    .then(({ newer, commitDate }) => {
      if (newer) {
        setState({
          remoteNewer: { commitDate, detectedAt: Date.now() },
          lastError:
            '云端备份比本机新（另一台设备写过），已暂停上传。请选择「用云端覆盖本机」或「仍用本机覆盖云端」',
          nextRetryAt: undefined,
        });
        console.warn('[github-backup] 检测到云端更新，暂停自动上传', { commitDate, lastUploadAt: state.lastUploadAt });
        return;
      }
      runSync();
    })
    .catch((err) => {
      // 网络/权限问题不阻断常规补传，交给正常上传的错误处理提示
      console.warn('[github-backup] 启动冲突检测跳过:', err?.message);
      runSync();
    });
}

/**
 * 立即上传（不等 60s 防抖）。
 * 用户诉求：关页面/切后台前把积压改动落盘，避免「关标签页前最后 60s 的记账」要等下次打开才补传。
 */
export function flushGithubBackup(reason = 'manual'): void {
  if (!dirty) return;
  const cfg = getGithubBackupConfig();
  if (!cfg || cfg.autoSync === false) return; // 关闭自动同步时只允许手动上传
  const st = getGithubBackupState();
  // 刚上传过就别重复写 commit
  if (st.lastUploadAt && Date.now() - new Date(st.lastUploadAt).getTime() < 5000) return;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  console.log('[github-backup] 触发立即上传', { reason });
  doSync().catch(() => {});
}

// 网络恢复时若有积压脏标，立即重试
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    if (dirty) doSync().catch(() => {});
  });
  // 切后台 / 关页面：iOS 会冻结定时器，这里抢在上传窗口内落盘（失败仍有脏标 + 启动补传兜底）
  window.addEventListener('pagehide', () => flushGithubBackup('pagehide'));
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushGithubBackup('hidden');
    });
  }
}

/** 校验 token 对目标仓库是否有写权限（GET repo + 检查 permissions.push） */
export async function verifyGithubRepo(cfg: GithubBackupConfig): Promise<void> {
  const res = await githubFetch(
    `https://api.github.com/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`,
    cfg
  );
  const meta = await res.json();
  if (!meta?.permissions?.push) {
    throw new Error('该 Token 对此仓库没有写入权限（Contents: Write）');
  }
}

/** 冲突已处理（例如刚合并还原过云端快照）→ 清掉提示并重置基准 */
export function clearRemoteNewerHint(markSynced = false): void {
  const patch: Partial<GithubBackupState> = { remoteNewer: undefined, lastError: null };
  if (markSynced) patch.lastUploadAt = new Date().toISOString();
  setState(patch);
}

/** 供 UI 展示的「上次 GitHub 备份」时间：与本地下载备份时间取较新者 */
export function getCombinedLastBackupAt(): string | null {
  const gh = getGithubBackupState().lastUploadAt;
  const local = getLastBackupAt();
  if (!gh) return local;
  if (!local) return gh;
  return new Date(gh) > new Date(local) ? gh : local;
}
