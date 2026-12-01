# 随身记账（pocket-ledger）

纯前端记账应用。数据保存在浏览器本地（IndexedDB），不依赖任何服务端数据库；可选地把数据快照备份到你自己的 GitHub 仓库（浏览器直连 GitHub Contents API，Token 只存在本机 localStorage）。

## 功能

- 记一笔：支出 / 收入，现金 / 非现
- 统计：月度、年度、自定义区间，柱状图与分类排行
- 明细：分页列表、按类型树筛选、编辑与删除
- 收入设置：年薪、可支配收入、发薪计划
- 备份：GitHub 仓库快照自动同步（防抖合并、失败重试）

## 本地开发

```bash
npm install
npm run dev          # http://localhost:3266
npm run typecheck
```

## 构建

```bash
npm run build        # 产物在 dist/
```

构建产物是纯静态文件，可直接放到任意静态托管（GitHub Pages / Vercel / Netlify / Nginx）。

## 部署到 GitHub Pages

仓库已内置 `.github/workflows/deploy.yml`：推送到 `main` 后自动构建并发布。

首次需要在仓库 **Settings → Pages → Build and deployment → Source** 选择 **GitHub Actions**。

访问地址：`https://<用户名>.github.io/<仓库名>/`

## GitHub 备份怎么用

1. 在 GitHub 创建（或用现有的）一个仓库，用于存放备份快照，例如 `pocket-ledger-data`
2. 生成 Fine-grained token：仓库 Settings → Developer settings → Fine-grained tokens，权限只勾选目标仓库的 **Contents: Read and write**
3. 打开应用 → 设置 → GitHub 备份，填入 token、仓库 owner/repo、快照路径（如 `backups/pocket-ledger.json`）
4. 打开自动同步后，记账数据变化会在空闲 60 秒后以一次提交覆盖写入该文件；切后台/关页面时会立即补传一次，超过 20 小时未备份也会自动补一次（等效每天一次）
5. 换手机或清了浏览器数据时，直接点「从 GitHub 恢复」读取该文件，确认笔数与时间后合并还原

**合并还原的语义**：按 id 覆盖同一条记录，本地有、备份里没有的记录会保留，不会被清空。

**防止误覆盖的三道保护**

- 空库保护：本机没有任何数据、而云端备份已超过 20KB 时，自动上传会被拦下并提示先「从 GitHub 恢复」，避免新设备把历史备份冲成空快照
- 冲突保护：启动时若发现云端快照的 `exportedAt` 比本机上次上传更新（说明另一台设备写过），暂停自动上传，等你自己决定
- 手动保护：「立即上传快照」会二次确认，确认后才允许强制覆盖

> Token 只保存在本机浏览器 localStorage 中，不会上传到任何服务器。备份仓库建议设为私有。

## 目录结构

```
src/
  App.tsx                 # 路由与主框架
  pages/                  # 统计、明细等页面
  components/             # 卡片、图表、列表、弹窗
  services/               # 本地存储、数据聚合、GitHub 备份、同步
  supabase/               # 空壳客户端与类型定义（无地址、无密钥、不发请求）
  utils/                  # 日期、排序工具
```

## 说明

- 云端数据库逻辑已退役：`src/services/localStore.ts` 中 `CLOUD_DB_DISABLED = true`，所有数据读写走本地 IndexedDB。
- 历史数据库迁移脚本、Edge Function、云端环境配置已移除；`src/supabase/client.ts` 是一个不含地址与密钥的空壳，被历史调用点引用时立即返回「已退役」，不产生任何网络请求。
- 底部导航贴底显示，并在 iOS 上通过 `env(safe-area-inset-bottom)` 自动避开 home 指示条。
