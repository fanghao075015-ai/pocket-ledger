# 项目技术上下文

## Dependencies
- **framer-motion** - 页面过渡与弹窗动画（AnimatePresence / motion.div）
- **@supabase/supabase-js** - Meoo Cloud 数据库客户端
- **react-router-dom** - HashRouter，预览跳转路径须写成 `/#/records`
- **@emotion/is-prop-valid** - framer-motion 可选依赖，缺失会导致 webpack `Module not found` 且 dev server ELIFECYCLE 退出

## Architecture
- **数据访问分层**：`src/services/dataService.ts` 统一封装读写，组件层禁止直接触碰 supabase client；编辑记录必须走 `updateTransaction(id, patch)`
- **模块级 Store**：`src/services/appStore.ts` 用 `useSyncExternalStore` 持有 types / stats / transactions / chart 四类快照；写操作只做局部插删 + `markDirty`，只标脏不清 data
- **Tab 常驻显隐**：`AppContent` 用 CSS `hidden` 保持各 tab 挂载，规避 unmount → useEffect 重跑 → state 归零；判定标准是「切 Tab 不发重复请求」
- **requestQueue.ts 不可改**：后端限流每秒 5 并发，串行队列 P1 > P2 > P3 + minInterval 250ms 是硬约束
- **两级缓存必须同时失效**：读接口同时存在 localStorage 持久缓存 + requestQueue 内存缓存（ttl + staleWhileRevalidate），写操作后只清 localStorage 无效，必须再调用对应 `invalidate*Cache()`
- **缓存键按 paramsKey 分键**：真实键名 = 前缀 + `JSON.stringify(params)`，失效走 `lsRemoveByPrefix` 整体清除；所有调用方必须传入完全相同的字段集合与 null/undefined 取值，否则缓存永不命中
- **派生值不能只活在组件 useState**：Tab 常驻显隐下组件不重挂载 → `useEffect([])` 只跑一次 → 其他页面的写操作推不到它。范式：收口到 dataService 模块级缓存 + `subscribe*` 广播 + 写入口 force 回源；组件侧用 ref 读依赖避免订阅 effect 反复重挂
- **切片缓存命中条件必须含服务端校准时间戳**：`fillSlice` 会把 `dirty` 清成 false，只要切片曾以「未标脏」姿态留在内存，只看 `!needsLoad` 的判定就会 resolve 旧值。已为 transactions / stats / chart 分别配 `*ServerSyncAt` + `invalidate*ServerSync()`。**local-first 定稿后 TTL 从 10s 放宽到 30min**——主链路 loader 直接读 IDB 即时准确，serverSyncAt 仅作 IDB 不可用时的降级回源节流阀
- **失效函数只能单向接线**：严禁 dataService import appStore（页面层把 loader 注入 appStore，反向 import 形成循环依赖）。local-first 下 UI 写入口（App.tsx / DetailPage）**已删除全部 invalidate*ServerSync() 调用**（写即落 IDB、读即出本地，无需强制回源）；函数本体保留仅供降级链路与 bootstrap 后的 markDirty 使用
- **服务层错误契约**：写操作封装统一「失败即 throw」，成功返回记录对象或 void，不返回 `{ data, error }`
- **Edge Function 响应必须结构校验后才能落缓存/广播**：网关过载会返回 200 + 残缺 JSON，校验须在 `lsSet` 与广播之前执行；读取侧同样要丢弃历史版本污染过的键并强制回源。**统计聚合的校验必须覆盖接口全部必填字段**（income/cashExpense/nonCashExpense/ranking/dailyRanking/expenseTypes/startTime/endTime），不能只查数值字段 —— 否则「结构看似完整但缺 startTime/endTime」的残缺响应能穿过校验被落盘，冷启动读出来当成有效缓存 → appStore.loadStats 因 _paramsKey 匹配 + staleSync 未超时直接短路返回零值快照 → 统计页长期 ¥0
- **组件内直连 supabase 的降级查询必须检查 error**：失败严禁用零值覆盖已渲染数字。区间聚合一律收口到 dataService，内部 `if (error) throw` + `if (!Array.isArray(data)) throw`——null（被拒/截断）与空数组（真的没流水）是两回事
- **金额筛选口径唯一收口在 `normalizeAmountKeyword`**：`transactions.amount_text` 是生成列 `amount::text`，numeric(10,2) 恒带两位小数（"15.00"），而 JS 里 `String(15.00)` 丢成 "15"。服务端 `ilike('amount_text', %kw%)` 与 DetailPage 客户端二次过滤必须共用该函数产出关键词、并统一以 `amount_text` 作比对源，否则两端对同一笔记录结论相反 → 表现为「筛选失效 / 列表被滤空」
- **金额筛选的总开关是 `filterAmountMode === 'eq'`，不是 `filterAmountMin` 有值**：服务端 ilike 分支与客户端 `filteredTransactions` 首行都以 mode 为前置条件。输入框 `onChange` 若只写 `setFilterAmountMin` 而不派生 mode，两处会**同时静默短路**——查询照发、列表原样返回，观感就是「输入后毫无反应」。现由 `normalizeAmountKeyword(next) ? 'eq' : 'none'` 在 onChange 内同步派生，清除按钮与重置也须一并置回 `'none'`
- **「点击柱子只看单日」的正确实现是收窄 `startDate/endDate`，不是补传 `selectedDate`**：`functions/get-stats/index.ts` 的区间优先级为 `startDate/endDate` > `selectedDate`，而 monthly 视图下 `chartStartDate/chartEndDate` 恒为整月 —— 只传 `selectedDate` 会被区间短路、顶部数字仍是全月值。范式：`buildStatsParams()` 内当 `viewMode !== 'daily' && selectedChartDate` 时把两个日期都收成那一天，并把 `selectedChartDate` 加进该 `useCallback` 依赖数组（否则参数永远算旧值）。同理 `fetchSummaryDataFallback` 的回退查询也必须同口径收窄，不然聚合一旦失败顶部又退回全月值
- **同一页里「排行榜更新但顶部数字不更新」这类分裂，先确认两者是不是同一个写入者**：排行榜走独立的 supabase 查询 effect（自己按 `selectedChartDate` 过滤），顶部数字走 `fetchSummaryData → buildStatsParams`。刷新 effect 的依赖数组里**有** `selectedChartDate` 不代表参数里**用了**它 —— 必须逐层看到最终出网参数，不能凭「effect 重跑了」就认为数据会变
- **「消费撤回」是内置保留类型**：`VIRTUAL_WITHDRAWAL_TYPE_ID = -1`，可行性依据是 `transactions.category_id` 为无外键裸 INTEGER。分类名统一走 `resolveTransactionTypeName(record, lookup)`
- **明细页分页与卡片等高**：`TRANSACTIONS_PER_PAGE` 是跨文件契约（冷启动快照精确键、App.tsx 预热的 listParamsKey 各复刻一份字面量），改动必须同步，否则 paramsKey 永不相等
- **明细页卡片高度写死为 `CARD_FIXED_H = 108px`**：彻底放弃动态测量（useLayoutEffect + ResizeObserver + rAF），避免冷启动/Tab切换/视口变化时的竞态导致卡片偶发降级为原始高度。5 张卡片 × 108px + 4 个间距 × 12px = 588px，适配主流手机视口
- **明细页日期筛选走服务端**：`DateRangePicker` 只产出 `YYYY-MM-DD` 字符串，组件层不做时间换算，不用客户端过滤实现跨月查询
- **明细页筛选持久化用 sessionStorage**：语义是「本次会话内保留、关闭重开即重置」
- **备注一律单行截断**：用 `truncate`，不能用 `line-clamp-1`（flex 子项里可用宽解析失真）
- **iOS Safari input 缩放防护**：所有 `<input>` 元素的 font-size 必须 ≥ 16px（Tailwind `text-base`），否则 iOS Safari 会自动缩放页面导致布局错乱。金额筛选下拉框的 input 已从 `text-xs` 改为 `text-base`
- **local-first 下写入口零失效调用**：所有写函数同步 await IDB 成功即返回（云端由 syncService 后台推送），组件层读的是同一份 IDB → 无「脏缓存」概念。stats/chart 聚合也在本地重算（aggregateStatsLocal），不再依赖服务端计算准确性；派生缓存作废（invalidateEstimatedRemainingCache / invalidateRemainingMoneyCache）仍保留在 dataService 写函数内部
- **「预计剩余金额」跨页复用同一派生缓存**：记账页（AccountingForm）备注栏下方展示的值与统计页 RemainingMoneyCard 完全同源，均走 dataService 的 `getCachedEstimatedRemaining()`（首帧同步读）+ `subscribeEstimatedRemaining()`（后台重算后广播）。记账页自身无需触发计算 —— App 写入口已调用 `computeLatestEstimatedRemaining(true)`，值会自动推给两个页面
- **订阅回调里的 null 是「作废/失败」信号，不是「值为空」**：`subscribeEstimatedRemaining` 收到 null 时必须保持原值，绝不能 `setState(null)` 把已渲染的数字刷成空或退回「计算中…」
- **统计页卡片堆叠容器高度由 JS measure() 写入**：`.card-stack` 内两张卡片是 `position:absolute`（脱离文档流），容器 height = `offset + topCard.offsetHeight`，必须靠 useLayoutEffect 实测撑高；RO 只观察 `.card-stack-item > *` 内容层（容器与卡片根不观察，防自激循环）。柱状图用 framer-motion `height:'auto'` 动画展开，isChartOpen 变化时同步 measure() 读到的是动画起始态（height=0）→ 容器偏矮 → 底部内容拉到底被截断。修复范式：给 motion.div 加 `onAnimationComplete` 自增 `stackMeasureTick` 并把它加入 measure effect 依赖数组，动画落定后强制重测一次
- **measure() 写 container.style.height 必须先临时禁用 CSS transition**：`.card-stack` 带 `transition: height 0.5s`，JS 写入新高度会走缓动；若此后内容层不再变化（RO 无回调、动画已结束），容器实际高度永久停在缓动中途的偏矮快照 → 表现为"拉到底仍截断一小截"（比动画起始态误差小得多，易误判为测量逻辑没修好）。范式：写入前 `transition:none`，`void offsetHeight` 强制回流后立即恢复过渡
- **local-first 架构定稿（2026-11-27，退役后修订见下条）**：`src/services/localStore.ts` 封装 IndexedDB（DB `pocket-ledger` **v2**，8 业务表 + syncQueue + kv + meta store），openDB 单连接复用 + 3s 超时兜底 + unavailable 标志。**IDB 是唯一真相源**。每行携带内部字段 `_syncState`（pending/synced）`_updatedAt` `_deleted`（软删除墓碑）；本地新增记录用**负数临时 id**（nextLocalId）。~~无痕时自动降级回纯云端链路~~——退役后 IDB 不可用即应用不可用（已知接受的取舍）
- **云端数据库退役定稿（2026-11-29）**：`localStore.ts` 导出常量 `CLOUD_DB_DISABLED = true` 为总开关——Supabase 彻底退出数据链路，IDB 是唯一存储、GitHub 快照是唯一异地备份。接线收口三处：①dataService 全部「IDB 不可用→纯云端降级」分支头部 `if (local.CLOUD_DB_DISABLED) cloudRetired()`（抛错短路，调用方 catch 保持原值）；②syncService 的 queueSync/bootstrapLocalFirst/pullMerge/flushSyncNow/pushAllToCloud 五入口短路（bootstrap 只清 syncQueue，不再注册 online/visibilitychange 拉平监听）；③组件层 supabase 直连必须清零（漏改即该功能静默失效，见下条 PostSalaryCard 教训）。**后果与契约**：负数临时 id 永久保留（applyRealId 不再执行）；多端自动拉平失效，换设备/浏览器恢复数据须在设置页导入 GitHub 快照（restoreFromSnapshot 主路径走 IDB replaceAll，无需改动）；github_backup:config 按浏览器隔离，每台设备需单独配置 PAT；无痕/无 IDB 环境应用不可用属已知接受的取舍；数据库表原样保留，回滚只需把开关置 false
- **PostSalaryCard（发薪后支出卡）是退役改造的漏网点**：卡片内曾残留 3 处 supabase 直查——fetchSalaryRecords（历史发薪列表）、fetchPostSalaryChartData（柱状图），且 fetchPostSalaryDataFromDB 入口 guard 位于本地计算之前导致本地链路被误杀。现统一改走 dataService：新增 `fetchSalaryRecords(salaryTypeId)`（getLocalTransactions + sortTxDesc 过滤 income/工资类型/非虚拟）与 `getLocalTransactions()`；组件内同名局部函数须改名（openSalaryRecords）避免递归遮蔽 import。排行榜数字本体走 fetchPostSalaryRangeStats / fetchPostSalaryData 的 local-first 分支，不受影响
- **「选了历史发薪记录后顶部数字对、排行榜暂无数据」真根因 = ref 当触发器**：switchToSalaryPeriod 把 `postSalaryDataReadyRef` 置 false，但「统一数据监听」effect 依赖数组里没有该 ref → React 不因 ref 变化重跑 effect → 区间聚合从未执行。范式：**凡想用「重置某状态」来驱动 effect 重跑的，该状态必须是 state（如 statsReloadTick 计数器 bump），ref 永远不行**。同理「排行榜为空兜底补算」不能只看 readyRef——readyRef 在 loadPostSalaryData 成功路径被无条件置 true，已加独立标记 `hasComputedRankingRef`（仅 fetchPostSalaryStatsUnified 成功时置位、切换区间时复位）
- **「发薪后支出没默认选中最新一条」= 冷启动竞态无重试**：salaryType 由 incomeTypes 快照派生，若 effect 首跑时类型未就绪或首次回源抛错，[salaryType] 依赖的 effect 之后永不再跑 → 卡片空态直到手动选记录。修复范式：为「一次性初始化」类 effect 配 `hasLoadedOnceRef`（仅成功建立区间时置位），另挂一个重试 effect 依赖 [salaryType, postSalaryRanking]，未成功时再试；成功后永不重复触发
- **读路径纯本地**：所有读函数头部 `readLiveRows('table')`（过滤 `_deleted` 墓碑）命中即本地处理返回；IDB 不可用才走原 supabase/requestQueue 降级链路。统计聚合 `aggregateStatsLocal`（输出必须通过 isUsableStatsAggregate 全字段校验后广播 statsLiveCache）、备注建议 `aggregateNoteSuggestionsLocal`（count≥2 高频在前）均在本地计算——**get-stats / get-note-suggestions Edge Function 的前端调用已退役**（函数本体保留供降级分支使用）
- **syncService.ts 职责**：串行消费 syncQueue（P1 级节流复用 requestQueue 约束）、指数退避重试、bootstrapLocalFirst（v1 存量行补标 synced → 本地空表则 pullFullMirror 建镜像 / 否则按 TTL pullMerge 增量合并 → 恢复未推完队列）、flushSyncNow（手动立即推送）、pushAllToCloud（备份还原后整表推送）、invalidateCloudCaches
- **TX_IDB_SNAPSHOT_KEY='cache:tx_idb_firstpage'**：IDB 首屏快照的 localStorage 影子键（同步可读供冷启动首帧出数），由 `writeTxIdbSnapshot` 维护、`invalidateTransactionCache` 同时清除影子键 + `kvRemoveByPrefixV('tx:')`
- **bootstrap 双段接线**：App.tsx 初始化 useEffect 先 `bootstrapLocalMirror({...})`（回调注入 prime 函数填切片首帧，严禁 dataService import appStore），再 `.then(() => bootstrapLocalFirst())`（云端同步引导），最后 `.then(() => appStore.markDirty(['stats','chart']))`（pullMerge 可能更新本地流水 → 下次视图激活以最新数据重算聚合，local-first 下 loader 零网络）
- **多端拉平（切换时同步）**：syncService 注册 `visibilitychange` → `syncOnResume()`：先 drain 本地队列，**队列非空则跳过合并**（本机变更未推完时绝不让云端覆盖），排空后 `pullMerge(force=true)` 强制增量合并（TTL 5min、前台最小间隔 30s），有合入即 `invalidateCloudCaches()` + `notifyRemoteDataChanged()`（广播收口在 dataService，App.tsx 订阅后 markDirty）。pending 行的冲突规则：默认本地为准，仅 force 且本地 `_updatedAt` 落后于云端 `updated_at` 时才采纳云端
- **appStore.primeTypesFromLocal / primeTransactionsFromLocal 契约**：fillSlice 后强制 `dirty=true`、**不写 *ServerSyncAt**（保证降级链路仍会回源校准）；切片已 ready 且不脏则跳过，与乐观局部更新互不干扰
- **备份还原 local-first**：`restoreFromSnapshot` 逐表 `local.replaceAll` 打 `{_syncState:'pending', _deleted:false}` 标覆盖 IDB 后立即回执用户，`pushAllToCloud()` 异步推云端（失败不阻断）；导出源 fetchAllRowsDirect 改为 IDB（stripLocalFields 去内部字段）。schemaVersion 2 契约不变，v1 旧文件天然兼容
- **settings 两表单行配置语义**：本地取唯一存活行原位合并；云端由 syncSettingsRow 按现有唯一行 update，负数临时 id 推送后原位替换
- **amount_text 本地补齐**：本地写金额时必须生成 `Number(amount).toFixed(2)` 口径的 amount_text（服务端生成列恒两位小数），否则 normalizeAmountKeyword 金额筛选两端分叉
- **IDB 兜底分支严禁回写 localStorage**：`fetchRemainingMoney` 的 IDB 快照只作首帧展示、不 `lsSet`——一旦落盘，「LS 非空即短路」的所有下游链路会长期把陈旧镜像当有效缓存；同理 `invalidateRemainingMoneyCache()` 必须同时清 LS 键 + lsWriteQueue（只清 requestQueue 内存缓存不够，LS 旧列表会永久残留）
- **「本期剩余金额记录错误」真根因 = 读取侧无条件信任持久化脏 LS 键**：手机端昨天迁移前残留的 `cache:remaining_money` 是持久的，不会随代码更新消失。两处必须同时修：① `fetchRemainingMoney(forceRefresh?)` 新增强制回源开关（true 时先 removeItem+invalidate 三层再走网络），组件挂载 effect / loadData / recalcFromSource 全部传 true，本地值仅作首帧占位不再短路 return；② 列表缓存失效收口到唯一写出口 `insertRemainingMoney`/`deleteRemainingMoney` 内部调 `invalidateRemainingMoneyCache()`（原先只清派生值、靠调用方补刀，漏补即脏）。教训：凡「LS 非空即短路」的读函数，写后刷新必须有 force 通道，否则持久化脏键永不自愈
- **数据备份最终形态：浏览器下载 JSON 快照 + 同源导入还原**（收口 `src/services/backupEmailService.ts`，文件名沿用历史，EmailJS 依赖已移除）。选型链：坚果云 WebDAV 真机实测被 CORS 拦截 → EmailJS 免费版不支持附件（Personal $9/月起才有）→ 用户选定每月手动触发下载。模板契约：快照 `{ schemaVersion: 2, app:'pocket-ledger', exportedAt, counts, tables:{transactions, expense_types, income_types, remaining_money, annual_income_settings, disposable_income_settings, amount_history, salary_plans} }`；annual/disposable 两张 settings 表在快照里是**单对象或 null**（fetch 返回非数组），`restoreFromSnapshot` 写入前必须归一化成数组。v1 旧文件缺 `amount_history`/`salary_plans` 键 → 归一空数组后 continue，天然兼容无需迁移代码。还原是**合并式**（用户明确要求可区分覆盖/新增后改造）：逐表先 `select('id')` 取库内现有 id 集合，备份内同 id 记录走 update 覆盖、新 id 分批（500/批）insert，库里多出的数据保留不删——失败可安全重试，不存在半程清空风险。返回 `{inserted, updated}` 供 UI 回显。保留原 id 是因为 `transactions.category_id` 引用类型 id，跨表必须同批还原才不断链。上次备份时间存 localStorage `backup:last_at`
- **GitHub 备份（浏览器直连 Contents API）**：`src/services/githubBackupService.ts`，用户自备细粒度 PAT（仅目标仓库 Contents: Write）存 localStorage `github_backup:config`。上传走 `PUT /repos/{owner}/{repo}/contents/{path}`，**必须先 GET 拿现有 sha** 才能 update（缺 sha 报 409）；base64 编码必须走 TextEncoder（中文备注会让 btoa 直接抛错）。固定路径+sha update 天然满足「覆盖式」——GitHub 永远保留最新快照。GitHub API 无 CORS 限制（区别于坚果云 WebDAV 被拦的历史教训）
- **GitHub 自动同步策略（脏标记+防抖，2026-11-29 定稿）**：任何业务写入口调 `markGithubBackupDirty()` → 60s 防抖合并（连续记账只传一次）→ `doSync()` 上传全量快照；最小间隔 10s、失败保留脏标 1h 后重试、`online` 事件立即重试、启动时 `maybeAutoBackupToGithub()` 恢复跨会话遗留脏标 + 超 24h 兜底补传。`cfg.autoSync === false` 时 doSync 短路（仅手动上传）；旧字段名 `autoDaily` 已全局改为 `autoSync`。写入口清单：App.tsx（记账/加类型/改名/停用）、DetailPage（撤回/删除/编辑保存）、RemainingMoneyCard（增删）、AnnualIncomeCard / DisposableIncomeCard（upsert）、PlaceholderPage（salary_plans 增删清空/置位）、EditModal（amount_history 镜像）——**新增业务写表时必须同步补 `markGithubBackupDirty()`，否则该表变更不会触发备份**
- **AUTO_SYNC_TABLES 八表**：syncService 的 IDB↔云端同步与 pullMerge 已含 `amount_history`、`salary_plans`；这两表历史上由组件直写 supabase 绕过 IDB，现已在写成功后 `localUpsert`/`localDelete` 镜像回 IDB（PlaceholderPage 的 `mirrorFlagUpdates` 用全量重拉+`localUpsertMany` 处理「一次改多行」的置位 update），保证 GitHub 快照（读 IDB）不缺数据
- **废弃表清理完成（2026-11-27）**：`expense_type_keywords`、`income_type_keywords`、`settings` 三张零调用方遗留表已经用户确认高危操作后 DROP（迁移 `20261127_034325_drop_legacy_tables.sql`）；删前全量留底导出至素材库 `ledger-legacy-tables-archive.json`（76+3+2 条）。配套删除 `src/utils/textParser.ts` 与 App.tsx 死 import；types.ts 再生成后 dataService.ts 顶部悬空的 `type Setting = Database['public']['Tables']['settings']['Row']` 必须同步删除（该文件仅此一处引用）

## What Didn't Work
- ❌ Swarms 子任务批量做「多点小改」（同一文件多处插调用）落地不完整：App.tsx 只改了 import、DetailPage.tsx 漏了调用点还挤坏格式、RemainingMoneyCard Edit 匹配失败 → 教训：多点接线类改动由父 Agent 直接并行 Edit，Swarms 完成后必须逐项 grep 核验补刀
- ❌ GitHub 备份字段 `autoDaily` 随防抖策略改造改名 `autoSync` 时，接口与组件（EmailBackupCard 五处）必须同批改完，否则 tsc 报缺属性；旧 localStorage 配置无该键时用 `!== false` 判定保持默认开启（向后兼容）
- ❌ 客户端二次过滤用 `String(t.amount).includes(keyword)` → 与服务端 `amount_text`（"15.00"）格式不一致，整数金额必然分叉 → 改为共用 `normalizeAmountKeyword` + 统一比对 `amount_text`
- ❌ 把关键词无条件补零成 `"15.00"` → 模糊筛选退化成精确等于（实测输入 `3` 时命中从 154 个值骤降到 9 个）→ 正确做法是按输入形态分流：不含小数点用裸子串，含小数点才补齐
- ❌ 去尾零归一（`"15."` → `"15"`）→ 会连 `15.50` 一起命中，与服务端口径再次分叉
- ❌ 金额筛选用 `eq` 精确匹配 numeric → 浮点精度导致匹配失败 → 改用文本包含匹配
- ❌ 组件里写 `const { error } = await deleteRemainingMoney(id)` → 该函数返回 `Promise<void>`，解构抛 TypeError 且发生在 DB 删除成功之后 → 改为 try/catch/finally
- ❌ Edge Function `select('*')` 返回整月原始交易并写入 localStorage → 数据量增长后响应体膨胀、易超时，表现为「本月小结」长期 ¥0 → 改为只查聚合所需列
- ❌ 无超时的 `fetch` + 失败静默 `console.error` → Promise 永不 settle，UI 既无 loading 也无 error 出口 → 加 AbortController 超时、重试、陈旧缓存降级
- ❌ `loadData()` 写成 `if (data && data.length > 0)` 才 setState → 删除最后一条时列表不清空 → 改为无条件覆盖
- ❌ 把派生值的计算搬到服务层后仍沿用「按传入记录算」的签名 → 与模块级缓存「永远取最新一笔」冲突 → 改为 `computeLatestEstimatedRemaining(force)`
- ❌ 为消除闪空值而给派生缓存去掉 TTL、改成只由事件失效，却未审计全部写入口 → 结果从「最多错 10 秒」升级成「一直显示旧值」。去掉时间兜底前必须逐个确认写入口，更稳的做法是把下沉到服务层写函数内部
- ❌ 在 dataService 顶部 `import from './appStore'` 接线失效函数 → 循环依赖 → 回退为只在 UI 写入口单向调用
- ❌ 引入 staleSync 时间戳时误删 loader 成功路径里的 `set(paramsKey, Date.now())` → 时间戳恒 0、每次激活都打网络 → 教训：新增判定条件时必须同时审计「谁负责刷新这个状态」
- ❌ 探索结论建议「在 requestQueue 的 CacheKeys 里新增缓存键」→ 该文件是不可改硬约束；新增缓存键一律在 dataService 侧自定义
- ❌ 候选浮层「被 iOS 键盘顶起裁切」连修两轮都在调测算阈值 → 真因是两套坐标系混算 → 第三轮删掉全部测算改文档流内展开才修好；同一现象连修两次没变好，说明几何模型本身错了
- ❌ 为躲「blur 先于 click」给候选项绑 `onPointerDown + preventDefault` → 滚动手势也产生 pointerdown，用户下滑即误选 → 改为只绑 `onClick` + 失焦延迟关闭
- ❌ 用 `useEffect` + rAF 给卡片加入场 class → 预览 iframe 隐藏态时 rAF 被节流，class 永远加不上 → opacity 恒 0、内容永久不可见 → 改纯 CSS keyframes
- ❌ 堆叠卡片保留 `motion.div` 又叠加 CSS translateY → framer-motion 持续写 inline transform 覆盖 CSS 位移 → 卡片根节点改普通 div
- ❌ 用 `useEffect` + ResizeObserver 测量写 `--stack-offset` → effect 在绘制后才跑，首帧按兜底值渲染 → 改 `useLayoutEffect`
- ❌ 堆叠卡片顶部投影带 `offset-y` 或负 `spread` → 投影非四边均匀，交界处看起来缺边 → 必须写成 `0 0 <blur> <spread>` 双零偏移
- ❌ 渐隐遮罩用 `top: calc(...)` 定位到裁切线 → 裁切基准算错就整块跑出可视区 → 正确写法 `inset: 0` + 多段 linear-gradient，渐变终点收在 transparent
- ❌ typecheck 报 `Cannot find name 'normalizeAmountText'` 类错误时先看是否改名漏改调用点：本次 `normalizeAmountText` → `normalizeAmountKeyword` 需同步 dataService 服务端分支与 DetailPage import/使用三处
- ❌ 明细页卡片等高动态测量（useLayoutEffect + ResizeObserver + 双 rAF）→ 冷启动/Tab切换/视口变化时仍偶发读到过渡态 clientHeight → 卡片降级为原始高度 → 最终改为写死 `CARD_FIXED_H = 108px`，彻底放弃动态测量
- ❌ 记账成功后调用 `invalidateTransactionsServerSync()` → 清空时间戳 → 切回明细页时 staleSync=true → 强制全量重载 → 用户感知"加载一会儿" → 移除该调用，信任乐观插入的内存快照
- ❌ 同一文件内 import 别名重复声明（`computeLatestEstimatedRemaining as computeLatestEstimatedRemainingService`，而顶部已 import 同名函数）→ 属多余改动，webpack 虽不报错但语义混乱 → 删除别名，复用既有 import
- ❌ localStore 用 `await tx.done` 判定事务结果 → TS lib.dom 不含 IDBTransaction.done（Safari 兼容风险 + tsc TS2339）→ 改 `tx.addEventListener('complete'/'error'/'abort')` 事件回调 resolve
- ❌ supabase `.update(settings)` 直传含 id 的对象 → 生成类型要求 update payload 的 id 为 undefined（TS2345/TS2769）→ 写为 `.update({ ...settings, id: undefined })` 消解

## Lessons
- 本项目 `pnpm run build` 的 webpack 编译是绿灯门禁，但脚本尾部还会跑 `tsc --noEmit` 并输出**大量既有类型错误**（NodeJS namespace、supabase 生成类型与手写 interface 不匹配、PlaceholderPage 遗留标识符等）。判断是否自己引入问题要用 `git diff` 对照报错行是否在本次改动范围内，不要试图全量清理
- 沙箱 Bash 管道里 `> /tmp/x.json` 会被「管道路径超出允许的项目目录」拦截，重定向目标须落在 /home/project 内；`for` 循环等 Shell 控制结构不被支持，批量命令要展开写
- `meoo-cli cloud query` 重定向到文件时落盘的是纯 JSON（无 output 信封），经 Bash 工具返回时才有 `j.output` 字符串信封，解析要两种都兼容；单次最多返回 100 行，全量比对需 `LIMIT/OFFSET` 分页
- 预览截图 `--path "/records"` 恒返回 navigation_timeout：路由是 HashRouter，真实路径形如 `/#/xxx`。省略 `--path` 拍用户当前实际页即可
- 涉及「数值文本匹配」的功能，凡是 DB 侧有 generated text 列，前端比对必须以该列为准；JS number 转字符串会丢尾随零，这是隐性口径分裂的高发点
- Meoo 预览环境（iframe/webview）中 CSS `100dvh` 可能不等于实际可见视口高度，导致依赖 `dvh` 做精确布局的容器（如明细页卡片等高推导的外层容器）偏矮或偏高。需要精确视口高度的场景一律用 `window.innerHeight` + resize 监听，不依赖 CSS `dvh` 单位
- iOS Safari 对 font-size < 16px 的 input 会自动缩放页面，修复方式是将所有 input 的字体设为 `text-base`（16px）或更大
- 涉及 DOM 尺寸测量的动态布局方案，在 Tab 常驻显隐（display:none↔block）+ 视口单位变化 + 冷启动等多重竞态下极难稳定；当修复成本超过收益时，写死固定值是更可靠的选择
- 乐观更新（prependTransaction）后的缓存失效策略需区分数据类型：transactions 列表可直接信任本地插入结果，无需立即回源；但 stats/chart 等聚合数据必须保留 invalidate*ServerSync()，因其值依赖服务端计算、本地无法准确推导

## 冷启动性能约束（2026-12-27）
- **CSS 必须走独立文件**：生产环境用 `mini-css-extract-plugin` 产出 `app.[hash].css`，禁止回退到 `style-loader`（CSS 变成 JS 字符串 → 主包 +54KB、首屏要等 JS 执行完才上样式）。开发环境仍用 style-loader 保热更新
- **依赖拆包**：`optimization.splitChunks` 把 node_modules 固定到 `vendor.[hash].js`，`runtimeChunk: 'single'`。应用代码改动只让 `main.[hash].js` 失效，vendor 走浏览器缓存
- **Font Awesome 只引子集**：`index.html` 引 `fontawesome/subset.css`，字体是裁剪过的 `fa-solid-900-subset.woff2`(≈2.7KB) + `fa-brands-400-subset.woff2`。**新增/更换图标后必须跑 `npm run icons` 重新生成**（脚本扫 src 里的 `fa-*` 类，动态拼接的类名扫不到，需在脚本 `used |= {...}` 里补）。禁止再引 CDN 的 `all.min.css`
- **index.html 不放 base64 图标**：图标改为同源 `apple-touch-icon.png`，模板体积从 72KB 降到 2KB（HTML 是首字节关键路径）
- **Service Worker 只缓存带指纹的静态资源，绝不缓存 HTML**：`public/sw.js` 对 `navigate` 请求直接放行网络，保证打开永远是部署后的最新版本；JS/CSS/字体命中缓存后后台再更新，缓存条目上限 60 条。新增 `?v=` 破缓存依赖 HTML 走网络这一点成立
- **首屏占位**：`index.html` 的 `#boot-splash` 在 `#root` 非空时自动隐藏，弱网下不再白屏。它是纯 CSS 控制，不要改成 JS 移除（会跟 React 首帧抢时序）

## 备注历史候选：常驻一行（2026-12-29，取代原下拉浮层）
- **形态**：`NoteSuggestionBar` 挂在「类型选项」与备注输入框之间，是文档流里的常驻一行，**不再有下拉浮层**（`NoteSuggestions.tsx` 已删除）。一行放不下时横向滚动（`.no-scrollbar` 隐藏滚动条），不换行——换行会把备注框往下推
- **自动加载**：`useEffect` 依赖 `noteParamsKey`，换类型/分类立刻按新键重取（首帧先同步灌入 `getCachedNoteSuggestions` 的缓存，行内内容瞬时切换）；不再依赖聚焦触发
- **零几何补偿**：因为不再有浮层，`noteWrapRef` / `ensureNoteAreaVisible` / 失焦延迟关闭那一整套「跟软键盘抢几何」的代码已全部移除。**不要因为「备注框聚焦」再引入 scrollIntoView 补偿**——输入框本身高度小，iOS 原生滚动足够
- **空态不占位**：无候选时整行不渲染（`return null`），只在该分类真的没有历史备注时消失；失败且有缓存时仍展示缓存，失败且无缓存时给一条「加载失败，点击重试」灰条
- **候选是开关**：备注已等于该候选时再点一次＝清空（`setNote(prev => prev === selected ? '' : selected)`），不要改成「总是写入」
- **输入即收窄但不会消失**：用户输入时按包含关系过滤，**命中为空则回落到完整池子**，避免打到一半这一行忽然消失造成空窗
