import React, { useEffect, useRef, useState } from 'react';
import {
  BackupSnapshot,
  downloadBackupCsv,
  downloadBackupJson,
  getLastBackupAt,
  isBackupStale,
  parseBackupFile,
  restoreFromSnapshot,
} from '../services/backupEmailService';
import { flushSyncNow, subscribeSyncState, getPendingSyncCount } from '../services/syncService';
import {
  clearGithubBackupConfig,
  clearRemoteNewerHint,
  fetchBackupFromGithub,
  fetchGithubUsername,
  getGithubBackupConfig,
  getGithubBackupState,
  GithubBackupConfig,
  saveGithubBackupConfig,
  uploadBackupToGithub,
  verifyGithubRepo,
} from '../services/githubBackupService';

type CardState =
  | { phase: 'idle' }
  | { phase: 'downloading' }
  | { phase: 'exportingCsv' }
  | { phase: 'uploading' }
  | { phase: 'restoring' }
  | { phase: 'pushingGithub' }
  | { phase: 'pullingGithub' }
  | { phase: 'verifyingGithub' }
  | { phase: 'ok'; message: string }
  | { phase: 'fail'; message: string };

const fmtDateTime = (iso: string) => {
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return iso;
  }
};

const EmailBackupCard: React.FC = () => {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<CardState>({ phase: 'idle' });
  const [lastBackup, setLastBackup] = useState<string | null>(() => getLastBackupAt());
  const [pending, setPending] = useState<{
    snapshot: BackupSnapshot;
    fileName: string;
    source: 'file' | 'github';
    remoteNote?: string;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // 每月备份提醒：超过 30 天未备份（或从未备份）时，每次进入应用弹一次轻提示。
  // 用 ref 记录本次会话是否已提醒过 + 上次提醒日期，避免切 Tab / 重渲染反复打扰。
  const [remind, setRemind] = useState(false);
  const remindedRef = useRef(false);
  useEffect(() => {
    if (remindedRef.current) return;
    if (!isBackupStale()) return;
    remindedRef.current = true;
    setRemind(true);
    console.log('[local-backup] 触发月度备份提醒', { lastBackup: getLastBackupAt() });
  }, []);

  const busy =
    state.phase === 'downloading' ||
    state.phase === 'exportingCsv' ||
    state.phase === 'uploading' ||
    state.phase === 'restoring' ||
    state.phase === 'pushingGithub' ||
    state.phase === 'pullingGithub' ||
    state.phase === 'verifyingGithub';

  // ---- GitHub 备份配置 ----
  const [ghCfg, setGhCfg] = useState<GithubBackupConfig | null>(() => getGithubBackupConfig());
  const [ghEditing, setGhEditing] = useState(false);
  // 排查日志：确认组件实际加载的配置状态（旧文案问题若复现，看这里 ghCfg 是否为异常真值）
  console.log('[github-backup] EmailBackupCard 初始化', {
    hasConfig: !!ghCfg,
    path: typeof window !== 'undefined' ? window.location.hash : '',
  });
  const [ghForm, setGhForm] = useState<GithubBackupConfig>(() => ({
    token: '',
    owner: '',
    repo: '',
    path: 'backups/pocket-ledger.json',
    branch: 'main',
    autoSync: true,
  }));
  const [ghState, setGhState] = useState(() => getGithubBackupState());
  const [showAdvanced, setShowAdvanced] = useState(false);

  const startEditGithub = () => {
    setGhForm(
      ghCfg
        ? { ...ghCfg }
        : { token: '', owner: '', repo: '', path: 'backups/pocket-ledger.json', branch: 'main', autoSync: true }
    );
    setGhEditing(true);
  };

  const handleSaveGithub = async () => {
    const token = ghForm.token.trim();
    const repo = ghForm.repo.trim();
    if (!token || !repo) {
      setState({ phase: 'fail', message: '请填写 Token 和仓库名' });
      return;
    }
    setState({ phase: 'verifyingGithub' });
    try {
      // owner 留空时用 Token 自动识别账号；路径/分支未填走默认值
      const owner = ghForm.owner.trim() || (await fetchGithubUsername(token));
      const cfg: GithubBackupConfig = {
        token,
        owner,
        repo,
        path: ghForm.path.trim().replace(/^\/+/, '') || 'backups/pocket-ledger.json',
        branch: ghForm.branch.trim() || 'main',
        autoSync: ghForm.autoSync,
      };
      await verifyGithubRepo(cfg);
      saveGithubBackupConfig(cfg);
      setGhCfg(cfg);
      setGhEditing(false);
      console.log('[github-backup] 配置已保存', { owner: cfg.owner, repo: cfg.repo, path: cfg.path });
      setState({ phase: 'ok', message: `校验通过，备份将写入 ${cfg.owner}/${cfg.repo}（Token 仅存本机）` });
    } catch (err: any) {
      console.warn('[github-backup] 配置校验失败', err?.message);
      setState({ phase: 'fail', message: `校验失败：${err?.message ?? '未知错误'}` });
    }
  };

  const handlePushGithub = async () => {
    if (!ghCfg) return;
    // 手动上传允许覆盖云端，但必须二次确认
    const ok = window.confirm(
      '将用本机当前数据整体覆盖云端快照（GitHub 上只保留最新一份）。\n如果本机数据可能是空的或不完整，建议先去 GitHub 网页确认历史版本。继续上传吗？'
    );
    if (!ok) return;
    setState({ phase: 'pushingGithub' });
    try {
      const count = await uploadBackupToGithub(ghCfg, { force: true });
      clearRemoteNewerHint(false);
      setGhState(getGithubBackupState());
      setLastBackup(getLastBackupAt());
      setRemind(false);
      setState({ phase: 'ok', message: `已上传 ${count} 笔流水的快照到 ${ghCfg.owner}/${ghCfg.repo}` });
    } catch (err: any) {
      setGhState(getGithubBackupState());
      setState({ phase: 'fail', message: `上传失败：${err?.message ?? '未知错误'}。本地数据不受影响` });
    }
  };

  // 从 GitHub 拉回快照（只读）→ 预览确认 → 合并还原
  const handlePullGithub = async () => {
    if (!ghCfg) return;
    setState({ phase: 'pullingGithub' });
    setPending(null);
    try {
      const remote = await fetchBackupFromGithub(ghCfg);
      const snap = remote.snapshot as BackupSnapshot;
      const sizeKb = Math.round(remote.size / 1024);
      setPending({
        snapshot: snap,
        fileName: `${ghCfg.owner}/${ghCfg.repo}/${ghCfg.path}`,
        source: 'github',
        remoteNote: `${sizeKb}KB${remote.commitDate ? ` · 最后提交 ${fmtDateTime(remote.commitDate)}` : ''}`,
      });
      setState({ phase: 'idle' });
    } catch (err: any) {
      setState({ phase: 'fail', message: `读取失败：${err?.message ?? '未知错误'}` });
    }
  };

  // 云端更新冲突：用云端覆盖本机（合并式，不会删本机独有记录）
  const handleAcceptRemote = async () => {
    if (!ghCfg) return;
    setState({ phase: 'pullingGithub' });
    try {
      const remote = await fetchBackupFromGithub(ghCfg);
      const { inserted, updated } = await restoreFromSnapshot(remote.snapshot as BackupSnapshot);
      clearRemoteNewerHint(true);
      setGhState(getGithubBackupState());
      setState({
        phase: 'ok',
        message: `已用云端快照覆盖本机：新增 ${inserted} 条、更新 ${updated} 条（合并式，本机独有的记录保留）。建议重进应用查看数据`,
      });
    } catch (err: any) {
      setState({ phase: 'fail', message: `读取云端失败：${err?.message ?? '未知错误'}` });
    }
  };

  const handleClearGithub = () => {
    clearGithubBackupConfig();
    setGhCfg(null);
    setGhEditing(false);
    setState({ phase: 'ok', message: '已移除 GitHub 备份配置（如需彻底放心，请到 GitHub 上撤销该 Token）' });
  };

  const handleExportCsv = async () => {
    setState({ phase: 'exportingCsv' });
    try {
      const count = await downloadBackupCsv();
      setState({ phase: 'ok', message: `已导出 ${count} 笔流水的 CSV 明细，可用表格软件直接打开查看` });
    } catch (err: any) {
      console.log('[local-backup] CSV 导出失败', err);
      setState({ phase: 'fail', message: `CSV 导出失败：${err?.message ?? '未知错误'}` });
    }
  };

  const handleDownload = async () => {
    setState({ phase: 'downloading' });
    try {
      const count = await downloadBackupJson();
      setLastBackup(getLastBackupAt());
      setRemind(false);
      setState({
        phase: 'ok',
        message: `已生成含 ${count} 笔流水的备份文件并开始下载，请转存到「文件」App 或微信收藏等安全位置`,
      });
    } catch (err: any) {
      console.log('[local-backup] 下载失败', err);
      setState({ phase: 'fail', message: `备份失败：${err?.message ?? '未知错误'}` });
    }
  };

  const handlePickFile = () => {
    setPending(null);
    setState({ phase: 'idle' });
    fileInputRef.current?.click();
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // 允许再次选择同一文件
    e.target.value = '';
    if (!file) return;
    setState({ phase: 'uploading' });
    try {
      const snapshot = await parseBackupFile(file);
      setPending({ snapshot, fileName: file.name, source: 'file' });
      setState({ phase: 'idle' });
    } catch (err: any) {
      setState({ phase: 'fail', message: err?.message ?? '备份文件解析失败' });
    }
  };

  const handleRestore = async () => {
    if (!pending) return;
    setState({ phase: 'restoring' });
    try {
      const { inserted, updated } = await restoreFromSnapshot(pending.snapshot);
      setPending(null);
      setState({
        phase: 'ok',
        message: `还原成功：新增 ${inserted} 条、更新 ${updated} 条，已写入本机。建议重进应用以加载最新数据`,
      });
    } catch (err: any) {
      console.log('[local-backup] 还原失败', err);
      setState({ phase: 'fail', message: `还原失败：${err?.message ?? '未知错误'}。合并式还原不会清空旧数据，可安全重试` });
    }
  };

  // local-first：待同步状态 + 手动立即同步入口
  const [syncState, setSyncState] = useState<{ pending: number; syncing: boolean }>({ pending: 0, syncing: false });
  useEffect(() => subscribeSyncState(setSyncState), []);

  const handleSyncNow = async () => {
    console.log('[sync] 手动立即同步点击, pending:', syncState.pending);
    try {
      await flushSyncNow();
      const remain = getPendingSyncCount();
      setState({ phase: 'ok', message: remain > 0 ? `已尝试推送，仍有 ${remain} 条待同步（网络恢复后自动重试）` : '所有记录已同步到云端' });
    } catch (err: any) {
      setState({ phase: 'fail', message: `同步失败：${err?.message ?? '未知错误'}` });
    }
  };

  const inputCls =
    'w-full bg-gray-50 rounded-xl px-3 py-2.5 text-base text-gray-800 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 border border-gray-100';

  return (
    <div className="bg-white rounded-2xl shadow-lg shadow-gray-200/50 overflow-hidden">
      <button
        type="button"
        onClick={() => {
          setOpen((v) => {
            const next = !v;
            // 未配置 GitHub 备份时展开即自动进入配置表单，减少一步点击
            if (next && !getGithubBackupConfig()) setGhEditing(true);
            console.log('[github-backup] 数据备份卡片', { open: next, ghEditing: !getGithubBackupConfig() });
            return next;
          });
        }}
        className="w-full flex items-center justify-between gap-3 px-6 py-5 text-left active:bg-gray-50 transition-colors"
      >
        <span className="flex items-baseline gap-2 min-w-0">
          <span className="text-lg font-semibold text-gray-800 shrink-0">数据备份</span>
          {!open && (
            <span className={`text-xs truncate ${ghCfg ? 'text-gray-400' : 'text-indigo-500'}`}>
              {ghCfg
                ? (lastBackup ? `上次备份 ${fmtDateTime(lastBackup)}` : '导出备份文件 · 支持一键还原')
                : 'GitHub 自动备份 · 未开启，点此设置'}
            </span>
          )}
        </span>
        <span className="flex items-center gap-2 shrink-0">
          <span className="text-xs text-gray-400">{open ? '收起' : '展开'}</span>
          <svg
            viewBox="0 0 20 20"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={`w-4 h-4 text-gray-400 transition-transform duration-300 ${open ? 'rotate-180' : ''}`}
          >
            <path d="M5 8l5 5 5-5" />
          </svg>
        </span>
      </button>

      {open && (
        <div className="px-6 pb-5 border-t border-gray-50 space-y-3 pt-4">
          {remind && (
            <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-amber-50 text-amber-700 text-xs leading-relaxed">
              <span>距上次备份已超过 30 天，建议点右侧「备份数据 (JSON)」</span>
              <button
                type="button"
                onClick={() => setRemind(false)}
                className="shrink-0 text-amber-500 underline"
              >
                知道了
              </button>
            </div>
          )}
          {syncState.pending > 0 && (
            <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-gray-50 text-gray-600 text-xs leading-relaxed">
              <span>
                <i className={`fas ${syncState.syncing ? 'fa-circle-notch fa-spin' : 'fa-cloud-arrow-up'} mr-1.5 text-amber-500`}></i>
                {syncState.pending} 条记录待同步到云端
              </span>
              <button
                type="button"
                onClick={handleSyncNow}
                className="shrink-0 text-indigo-500 underline"
              >
                立即同步
              </button>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <button
              onClick={handleExportCsv}
              disabled={busy}
              className="px-4 py-2.5 bg-white border border-gray-200 text-gray-700 rounded-xl text-sm font-medium active:scale-[0.98] transition-all disabled:opacity-50"
            >
              {state.phase === 'exportingCsv' ? '导出中...' : '导出明细 (CSV)'}
            </button>
            <button
              onClick={handleDownload}
              disabled={busy}
              className="px-4 py-2.5 bg-indigo-500 text-white rounded-xl text-sm font-medium shadow-lg shadow-indigo-500/30 active:scale-[0.98] transition-all disabled:opacity-50"
            >
              {state.phase === 'downloading' ? '打包中...' : '备份数据 (JSON)'}
            </button>
          </div>

          <div className="border-t border-dashed border-gray-100 pt-3">
            <div className="flex items-center justify-between mb-2">
              <span className="text-sm font-medium text-gray-700">
                <i className="fab fa-github mr-1.5 text-gray-600"></i>GitHub 云备份
              </span>
              {ghCfg && !ghEditing && (
                <button type="button" onClick={startEditGithub} className="text-xs text-indigo-500 underline">
                  修改配置
                </button>
              )}
            </div>
            {!ghCfg && !ghEditing && (
              <p className="text-xs text-gray-400 leading-relaxed mb-2">
                可把每日数据快照自动提交到你的 GitHub 私有仓库。需要一个仅授予该仓库「Contents: Write」权限的
                Personal Access Token，Token 只保存在本机浏览器。
              </p>
            )}
            {ghCfg && !ghEditing && (
              <div className="space-y-2">
                <p className="text-xs text-gray-500 leading-relaxed">
                  目标：<span className="font-mono text-gray-700">{ghCfg.owner}/{ghCfg.repo} · {ghCfg.path}</span>
                  {ghCfg.autoSync !== false && <span className="ml-1.5 text-emerald-600">· 自动同步已开启（改动后约 1 分钟覆盖上传）</span>}
                </p>
                <p className="text-xs text-gray-400">
                  上次上传：{ghState.lastUploadAt ? fmtDateTime(ghState.lastUploadAt) : '尚未上传'}
                  {!ghState.remoteNewer && ghState.lastError && (
                    <span className="ml-1.5 text-red-500">（最近失败：{ghState.lastError}）</span>
                  )}
                </p>
                {ghState.remoteNewer && (
                  <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 space-y-2">
                    <p className="text-xs text-amber-800 leading-relaxed">
                      云端备份比本机新
                      {ghState.remoteNewer.commitDate ? `（最后写入 ${fmtDateTime(ghState.remoteNewer.commitDate)}）` : ''}
                      ，已暂停自动上传。要让哪边覆盖哪边？
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        onClick={handleAcceptRemote}
                        disabled={busy}
                        className="px-3 py-2 bg-amber-500 text-white rounded-xl text-xs font-medium active:scale-[0.98] transition-all disabled:opacity-50"
                      >
                        {state.phase === 'pullingGithub' ? '读取中...' : '用云端覆盖本机'}
                      </button>
                      <button
                        onClick={handlePushGithub}
                        disabled={busy}
                        className="px-3 py-2 bg-white border border-amber-300 text-amber-700 rounded-xl text-xs font-medium active:scale-[0.98] transition-all disabled:opacity-50"
                      >
                        仍用本机覆盖云端
                      </button>
                    </div>
                  </div>
                )}
                <div className="grid grid-cols-2 gap-3">
                  <button
                    onClick={handlePushGithub}
                    disabled={busy}
                    className="px-4 py-2.5 bg-gray-800 text-white rounded-xl text-sm font-medium shadow-lg shadow-gray-800/20 active:scale-[0.98] transition-all disabled:opacity-50"
                  >
                    {state.phase === 'pushingGithub' ? '上传中...' : '立即上传快照'}
                  </button>
                  <button
                    onClick={handleClearGithub}
                    disabled={busy}
                    className="px-4 py-2.5 bg-white border border-gray-200 text-gray-500 rounded-xl text-sm font-medium active:scale-[0.98] transition-all disabled:opacity-50"
                  >
                    移除配置
                  </button>
                </div>
                <button
                  onClick={handlePullGithub}
                  disabled={busy}
                  className="w-full px-4 py-2.5 bg-white border border-indigo-200 text-indigo-600 rounded-xl text-sm font-medium active:scale-[0.98] transition-all disabled:opacity-50"
                >
                  {state.phase === 'pullingGithub' ? '正在读取 GitHub 快照...' : '从 GitHub 恢复（读取云端快照）'}
                </button>
              </div>
            )}
            {ghEditing && (
              <div className="space-y-2.5">
                <input
                  type="password"
                  autoComplete="off"
                  placeholder="粘贴 GitHub Token（ghp_ / github_pat_ 开头）"
                  value={ghForm.token}
                  onChange={(e) => setGhForm((f) => ({ ...f, token: e.target.value }))}
                  className={inputCls}
                />
                <input
                  type="text"
                  autoCapitalize="none"
                  placeholder="仓库名，如 ledger-backup"
                  value={ghForm.repo}
                  onChange={(e) => setGhForm((f) => ({ ...f, repo: e.target.value }))}
                  className={inputCls}
                />
                <label className="flex items-center gap-2 px-1 text-sm text-gray-600">
                  <input
                    type="checkbox"
                    checked={ghForm.autoSync !== false}
                    onChange={(e) => setGhForm((f) => ({ ...f, autoSync: e.target.checked }))}
                    className="w-4 h-4 accent-indigo-500"
                  />
                  数据变更后自动同步（防抖合并上传，GitHub 始终保留最新快照）
                </label>
                <button
                  type="button"
                  onClick={() => setShowAdvanced((v) => !v)}
                  className="text-xs text-gray-400 underline"
                >
                  {showAdvanced ? '收起高级选项' : '修改备份路径 / 分支（可选）'}
                </button>
                {showAdvanced && (
                  <>
                    <input
                      type="text"
                      autoCapitalize="none"
                      placeholder="文件路径（默认 backups/pocket-ledger.json）"
                      value={ghForm.path}
                      onChange={(e) => setGhForm((f) => ({ ...f, path: e.target.value }))}
                      className={inputCls}
                    />
                    <input
                      type="text"
                      autoCapitalize="none"
                      placeholder="分支（默认 main）"
                      value={ghForm.branch}
                      onChange={(e) => setGhForm((f) => ({ ...f, branch: e.target.value }))}
                      className={inputCls}
                    />
                  </>
                )}
                <div className="grid grid-cols-2 gap-3">
                  <button
                    onClick={handleSaveGithub}
                    disabled={busy}
                    className="px-4 py-2.5 bg-indigo-500 text-white rounded-xl text-sm font-medium shadow-lg shadow-indigo-500/30 active:scale-[0.98] transition-all disabled:opacity-50"
                  >
                    {state.phase === 'verifyingGithub' ? '校验中...' : '保存并校验'}
                  </button>
                  <button
                    onClick={() => setGhEditing(false)}
                    disabled={busy}
                    className="px-4 py-2.5 bg-white border border-gray-200 text-gray-700 rounded-xl text-sm font-medium active:scale-[0.98] transition-all disabled:opacity-50"
                  >
                    取消
                  </button>
                </div>
                <p className="text-[11px] text-gray-400 leading-relaxed">
                  Token 请在 GitHub「Settings → Developer settings → Fine-grained tokens」创建：只选中这一个备份仓库、
                  权限只勾 Contents: Read and write。账号名会自动识别，无需手填。
                </p>
              </div>
            )}
          </div>

          <div className="border-t border-dashed border-gray-100 pt-3">
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              onChange={handleFileChange}
              className={inputCls + ' mb-3'}
            />
            {state.phase === 'uploading' ? (
              <p className="text-sm text-gray-500 text-center">正在读取并校验备份文件...</p>
            ) : pending ? (
              <div className="bg-amber-50 rounded-xl p-3 space-y-2">
                <p className="text-sm text-amber-800 leading-relaxed">
                  {pending.source === 'github' ? '已读取云端快照：' : '备份文件有效：'}
                  {pending.fileName}
                  {pending.remoteNote && (
                    <>
                      <br />
                      {pending.remoteNote}
                    </>
                  )}
                  <br />
                  导出时间 {fmtDateTime(pending.snapshot.exportedAt)}，共{' '}
                  {pending.snapshot.counts.transactions ?? 0} 笔流水。
                </p>
                <p className="text-xs text-amber-700">
                  合并式还原：按 id 覆盖更新同一条记录，本地有、备份里没有的记录会保留，不会被清空。
                </p>
                <button
                  onClick={handleRestore}
                  disabled={busy}
                  className="w-full px-4 py-2.5 bg-amber-500 text-white rounded-xl text-sm font-medium shadow-lg shadow-amber-500/30 active:scale-[0.98] transition-all disabled:opacity-50"
                >
                  {state.phase === 'restoring' ? '正在合并还原...' : '确认合并还原'}
                </button>
              </div>
            ) : (
              <button
                onClick={handlePickFile}
                disabled={busy}
                className="w-full px-4 py-2.5 bg-white border border-gray-200 text-gray-700 rounded-xl text-sm font-medium active:scale-[0.98] transition-all disabled:opacity-50"
              >
                选择备份文件还原
              </button>
            )}
          </div>

          {state.phase === 'ok' && (
            <div className="px-3 py-2 rounded-xl bg-emerald-50 text-emerald-700 text-sm leading-relaxed">
              {state.message}
            </div>
          )}
          {state.phase === 'fail' && (
            <div className="px-3 py-2 rounded-xl bg-red-50 text-red-600 text-sm leading-relaxed">
              {state.message}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default EmailBackupCard;
