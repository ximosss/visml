# Vis-ML 系统架构与工程知识库

更新：2026-12-12 · 对应基线：`main`（`trackio@0.45.1` fork + Vis-ML 领域层 + Notebook 工作区）。

本文是项目当前的**活体架构与工程知识库**，供开发者与外部 coding agent 快速理解模块边界、数据流、存储与缓存表、并发与取消机制、前端调度与交互模型，以及当前已知的工程边界。早期讨论与已淘汰的嵌入式 ACP/研究页方案见[历史架构提案](BACKEND_ARCHITECTURE.md)和[设计纪要](DESIGN.md)。

相关入口：[文档索引](../README.md) · [后端指南](../guides/BACKEND.md) · [前端指南](../guides/WEB.md) · [实现状态与待办](../status/BACKEND_STATUS.md) · [Agent Skill](../../.agents/skills/visml/SKILL.md)。

---

## 1. 顶层架构与职责边界

Vis-ML 采用**单进程本机服务 + 本地 SQLite/Markdown 双源存储 + React 研究笔记本前端 + 外部 Agent CLI**的架构：

```text
训练脚本 / 多进程 Producer                外部 Coding Agent (Codex / Claude / Antigravity 等)
  │ import trackio as wandb                 │ 按 .agents/skills/visml/SKILL.md 调用 vis CLI
  │ visml.log_episode(...)                  │ (HTTP 走 localhost:7861，或 --offline 直读本地存储)
  ▼                                         ▼
┌────────────────────────────────────────────────────────────────────────────┐
│  本地存储层 (~/.vis-ml/ 或 TRACKIO_DIR，开发期隔离至 .local/data)            │
│  ├─ <project>.db (SQLite WAL)  ── Trackio 事实表 + vis_* 领域/缓存/索引表   │
│  ├─ media/ & runs/ & resources/── 原生媒体、捕获 console 日志、CAS 资源     │
│  └─ notes/ (Git 仓库)          ── Markdown 笔记与 Idea 卡片 (自动提交)      │
└────────────────────────────────────────────────────────────────────────────┘
                        ▲                               ▲
                        │ 单 worker (service.lock)      │ Vite 代理 /api/vis/v1
┌───────────────────────┴───────────────────────────────┴────────────────────┐
│  vis serve (Trackio Starlette ASGI + visml/app.py 路由与 WS /events)        │
│  ├─ Host/Origin 白名单校验 (localhost / 127.0.0.1 / ::1，无本机 token)       │
│  ├─ read_guard 并发隔离 (metric_read=4, heavy_read=2) + 断连取消 SQLite     │
│  └─ 后台 poller (1s): 恢复 Trackio JSONL inbox + 协调 sdk-shared 状态       │
└───────────────────────────────────────┬────────────────────────────────────┘
                                        │ HTTP JSON (orjson) + WebSocket (/events)
┌───────────────────────────────────────┴────────────────────────────────────┐
│  web/ (Vite + React + Tailwind v4 + shadcn/ui + ECharts)                   │
│  ├─ 固定顶栏：Overview | Ideas (Thought Blocks & Notes) | Workspace         │
│  ├─ 动态标签：#/p/{p}/run/{r} 与 #/p/{p}/view/{panel|table|trace|sample|…}  │
│  ├─ Workspace：Metrics + Rollouts (Traces / Samples) + Artifacts            │
│  ├─ 统一 4 层 Working Set + SwanLab 16 色调色板 + 冲突规避                  │
│  └─ 抢占式按需 MetricScheduler (P0/P1, 有界 LRU, 退避重试) + 实时同步       │
└────────────────────────────────────────────────────────────────────────────┘
```

### 三层代码归属

| 目录 | 职责 | 边界约定 |
|---|---|---|
| `trackio/` | 上游 fork：SDK（`init/log/finish`）、SQLite 事实表（`metrics` / `configs` / `traces` / `artifacts`）、JSONL recovery inbox、HTTP remote client、Starlette app factory | 保留 `trackio` 包名与上游 `PRAGMA user_version`；尽量少改，改动集中记录在[UPSTREAM](../development/UPSTREAM.md) |
| `visml/` | 领域服务、版本化 HTTP/WS API（`/api/vis/v1`）、`vis` CLI、增量缓存与行级索引、只读取消守卫、离线迁移/备份/项目包/run 移动 | 所有新增产品能力在此建设；不引入特定训练框架适配层；不再内置 ACP/agent 进程管理 |
| `web/` | Notebook 工作区单页应用 | 纯前端消费 `/api/vis/v1`；不保留旧 demo store 或脚本 agent；不向 `localStorage`/`sessionStorage` 写入敏感凭证 |

---

## 2. 后端模块地图（`visml/`）

| 模块 | 核心职责 |
|---|---|
| `admission.py` | 零领域依赖的 Layer-0 基础设施：移动准入锁（`admission`）、只读重定向查询、已删除移动身份保留校验、进程存活检测与公共错误类型（`Conflict` / `BackupError` / `RunMoveError`） |
| `uri.py` & `definitions.py` & `import_codec.py` | 纯无状态语法与编解码层：`vis://` 地址解析/格式化（不反向依赖对象解析器）、指标定义匹配与配置落盘（解耦 `sdk`/`shared`/`tracking`/`comparison`）、导出与 JSONL 校验编解码（解耦 `imports`/`import_jobs`） |
| `facts.py` | 公共事实与版本读端口（T02 Facts）：`db_identity`、`project_info`、`run_data_revisions`、历史 `UPDATE`/`DELETE` 变更追踪器（`vis_metrics_mutations`）、表格/媒体专用变更追踪器（`vis_table_revisions`）与共享查询内存缓存 |
| `storage.py` | `vis_migrations`（v1–v7，校验 v1 checksum，自包含 DDL 不反向导入领域模块）、项目 DB 上下文管理（SQLite PRAGMA 调优、只读连接隔离、`section="cache"` 派生写隔离与短 busy timeout）、`register_commit_hook` / `register_run_cleanup` 注册机制与安全的 `delete_run_extensions` / `delete_run_files`（`O_NOFOLLOW`） |
| `metric_projection.py` | 紧凑序列投影与 CAS 原子发布器（T06 SeriesProjection）：流式/增量曲线提取、严格读快照隔离（绝不重读更新后的共享缓存拼接旧响应）、`BEGIN IMMEDIATE` 基准令牌核对发布与短写等待退让 |
| `app.py` | Starlette ASGI 组装、`Security`（Host/Origin 校验）、单 worker `service.lock`、`poll_inbox`（带文件签名跳过空闲项目）、`/api/vis/v1/*` HTTP 路由、`/api/vis/v1/events` WebSocket（独立 `metrics_producer` / `workspace_producer` / `heartbeat_producer` 共用单路串行发送器，故障隔离与 15s `ping` 心跳）与 `orjson` 响应序列化 |
| `contracts.py` | 全部请求体 Pydantic 契约（`extra="forbid"`），含规模上限（如 `MetricQuery` 最多 200 run × 200 key、`RunQuery`/`TableQuery`/`EpisodeQuery` 单页上限 500） |
| `read_guard.py` | 重读/指标读的并发信号量（`metric_read_slots=4`、`heavy_read_slots=2`）与客户端断连监听；通过 SQLite `set_progress_handler` 在断连时及时中断长查询并返回 `499` |
| `tracking.py` | 项目与 Run CRUD/查询/排序/分组、指标目录、曲线真值查询协调（T04/T05），将紧凑缓存提取与 CAS 发布委托给 `metric_projection.py` |
| `tables.py` | `trackio.Table` 与独立 `Image/Audio/Video` 归一化为统一 `MediaRef` 与表格行；维护 `vis_table_rows` / `vis_table_key_columns` / `vis_run_table_*` 增量索引，仅通过 `facts.py` 与 `vis_table_revisions` 追踪表/媒体变化（不依赖 `tracking` 内部实现，纯标量追加不重扫表格），并提供轻量 `table_summary` 摘要端口 |
| `episodes.py` | 原生多模态 Rollout 轨迹（`vis_episodes`）写入、只读分页/过滤/动态排序、详情读取与轻量 `episode_count` 摘要端口 |
| `comparison.py` | 两 Run 对比（指标差、配置 diff、可选历史 Git 代码 diff）与 Replicate 组按精确公共 x 对齐的原始点聚合（n/mean/sample std/min/max），仅复用 `definitions.py` 纯规则，绝不消费降采样图表缓存 |
| `layouts.py` | Runs 工作区布局持久化（`vis_layouts`）：只读 `get_layout`、独立 `commit_layout` 命令与写前固定目录快照的 `save_layout`（目录故障在写前失败，不产生已提交却报 503 的幻影提交） |
| `overview.py` | 一站式项目摘要，组合 `tables.table_summary`、`episodes.episode_count`、`ideas.card_summaries` 与 `notes.list_notes` |
| `notes.py` & `ideas.py` | `<data_dir>/notes/` 下的 Markdown 笔记与 Idea 卡片直接读写、重命名、删除、全文搜索、文件树、谱系与孤立 run 分析；`notes` 不反向导入 `ideas`（旧提案锁/校验通过 `register_proposal_hook` 注入）；每次写入自动提交到本地 Git，支持可选 `expected_hash` CAS |
| `address.py` & `context_index.py` | 规范 `vis://` 对象解析（复用 `uri.py` 纯语法与 `admission.py` 只读重定向）与跨对象搜索 |
| `sdk.py` & `shared.py` & `capture.py` | Trackio SDK 扩展钩子（Git provenance、metric origin、reducer）、本机多进程 `shared` mode 协调与恢复、进程 stdout/stderr 捕获 |
| `imports.py` & `import_jobs.py` & `resources.py` | W&B 只读导出、单事务导入、断点续传 JSONL 导入任务（共享 `import_codec.py`）、本地资源 manifest（`visml.resources.v1`）导入与受管下载 |
| `backup.py` & `project_bundle.py` & `run_moves.py` & `lifecycle.py` & `diagnostics.py` | 全目录离线备份/原子恢复、单项目包导出/导入、离线 run 跨项目移动（pre/post images + journal + roll-forward + 准入锁）、产物目录与健康诊断 |
| `subscriptions.py` | 基于真实因果输入拆分缓存的工作区变更识别：`db_sections`、`notes`（仅依赖 Markdown 树签名）、`ideas`（复合版本向量：Markdown 树 + `runs` + `groups` + 跨项目 DB 签名）；通过 `storage.register_commit_hook` 订阅提交且隔离派生缓存与只读连接；为 WS 提供分区容错的 `resilient_state` |
| `cli.py` & `skill/SKILL.md` | 统一 `vis` CLI（HTTP + `--offline`）与随包分发的 Agent Skill（与 `.agents/skills/visml/SKILL.md` 保持完全同步） |

---

## 3. 存储、Schema 与增量缓存架构

### 3.1 SQLite 连接与迁移边界

- 每个项目对应 `<data_dir>/<project>.db`（WAL 模式）。`visml/storage.py::db()` 统一配置：
  - `PRAGMA foreign_keys=ON`
  - `PRAGMA busy_timeout=15000`
  - `PRAGMA synchronous=NORMAL`
  - `PRAGMA temp_store=MEMORY`
  - `PRAGMA cache_size=-64000`（约 64 MB 页缓存）
  - `PRAGMA mmap_size=268435456`（256 MB）
- `trackio/sqlite_storage.py` 写路径使用 `BEGIN IMMEDIATE`，避免多进程并发升级锁死锁。
- **迁移不变量**：不修改 Trackio 上游 `PRAGMA user_version`（2），也不修改已应用的 `vis_migrations` v1–v7 定义与 v1 checksum。历史版本遗留表（如 v1 中的 `vis_pages` / `vis_threads` / `vis_metric_cards` / `vis_analyses` 等）保留在 schema 定义中以保证旧数据库 checksum 与兼容迁移不破坏，不再由当前活跃功能写入。

### 3.2 增量缓存与行级索引表（按需幂等创建）

为支持大项目（数十万行、数千指标、大量表格与 Rollout），读路径在项目库内按需创建可重建的辅助表（删除 run 时由 `delete_run_extensions()` 统一清理）：

| 表名 | 所属模块 | 作用与失效策略 |
|---|---|---|
| `vis_revision_clock` / `vis_data_revisions` | `storage.py` (v4) | 触发器维护项目单调时钟与 per-run 数据版本号，避免删除重建同 ID 命中旧缓存 |
| `vis_metrics_mutations` + `vis_metrics_mut_update/delete` 触发器 | `tracking.py` | 追踪针对 `metrics` 表的历史 `UPDATE`/`DELETE` 变更计数，保证增量缓存不会在原地修改或删除历史点后产生静默漂移（mutation-safe） |
| `vis_run_agg_meta` | `tracking.py` | Per-run 聚合元数据缓存（行数、最后 step/timestamp 等），支持复用旧 `runs_agg` 缓存并按单 run 增量更新，避免全表扫描 |
| `vis_run_catalog_meta` / `vis_run_catalog_keys` | `tracking.py` | Per-run 指标目录缓存；目录命中时直接返回，不再全扫 `metrics` 表 |
| `vis_series_proj_v2_runs` / `vis_series_proj_v2_points` | `metric_projection.py` | 代际隔离（generation=2 + `db_instance_id` + `run_generation`）的 per-run × axis 紧凑序列投影，支持超 2,000 行分块增量追赶与整请求共享写锁预算（`PublishBudget`）；永不复用无代际的历史 v1 `vis_series_cache*` 表 |
| `vis_run_table_meta` / `vis_run_table_catalog` / `vis_table_summary_runs` / `vis_table_rows` / `vis_table_key_columns` | `tables.py` | 将 `trackio.Table` 与独立媒体按 run 增量展开并维护独立只读摘要（`read_table_summary` 三态：`current` / `stale` / `unknown`），纯标量追加不触发表扫描 |
| `vis_committed_summaries` | `committed_summary.py` | A0 已提交事实自动摘要与用户显式手工摘要账本：按实际插入行（含 `log_id` 去重）同事务增量归并，与训练端即时 `run.summary` 解耦 |
| `vis_db_instance` / `vis_run_instances` | `storage.py` & `projections.py` | 项目数据库实例标识（恢复备份时强制轮换）与 per-run 重建代次，由静态声明清单 `projections.py` 驱动冷启动统一清理 |
| `vis_episodes` | `episodes.py` (v6) | 原生轨迹主表；查询路径采用 `readonly=True` 与服务端过滤/排序/分页，不在只读请求路径做写迁移 |

---

## 4. 并发、实时同步与前端调度模型

### 4.1 后端隔离与远程隧道弹性

- **并发隔离**：`visml/app.py` 保持单 worker（`service.lock`），将 `POST /metrics/query` 隔离在 `metric_read_slots`（并发 4），将 `overview` / `compare` / `aggregate` / `tables/*` / `episodes/query` 隔离在 `heavy_read_slots`（并发 2），防止重查询饿死轻量导航或图表请求。
- **协作式取消**：客户端取消 HTTP 请求（如快速切页、翻页、切换项目）时，`read_guard` 监听 `http.disconnect` 并置位 `threading.Event`，SQLite progress handler 中断正在扫描的查询并返回 `499`。
- **SSH 隧道与远程客户端弹性**：
  - WebSocket `/api/vis/v1/events` 每 15 秒发送 `{"type": "ping", "project": project}` 心跳，及时探测半开或断开的 SSH 隧道；空闲项目通过 DB+WAL 文件签名跳过重复 SQLite 打开。
  - `trackio/remote_client.py` 细分 connect/read/write/pool 超时（10s/30s/30s/10s），将 HTTP `408`/`429`/`>=500` 与 `TimeoutError` 纳入瞬态重试。

### 4.2 前端抢占式按需调度（`MetricScheduler` & `useWorkspaceMetrics`）

- **优先级与抢占**：可见视口与展开弹窗中的图卡为 `P0`（并发 3），相邻页预取为 `P1`（并发 1，120ms 延迟）。滚动或翻页时，`P0` 立即抢占并 `AbortController.abort()` 过时的离屏/`P1` 请求，直接触发后端 SQLite 取消。
- **无屏障工作窃取**：每个 worker 槽独立领任务（无 `Promise.all` 批次屏障），单个重型 run 不会阻塞同页其他快速卡片。
- **Per-run 版本增量刷新与有界缓存**：
  - 按 `runRevisions` 仅重拉版本号递增的活跃 run，不清空或闪烁其他静态 run 的曲线。
  - 内存 LRU 上限：最多缓存 3 个项目（`MAX_PROJECT_METRIC_CACHES=3`）、单项目最多 320 个 `(scope, metricKey)` 条目（`MAX_CACHED_SCOPE_KEYS_PER_PROJECT=320`）；切项目快照缓存上限 6 个项目（`MAX_CACHED_PROJECTS=6`）；Rollout 详情 LRU 上限 40 条（`MAX_CACHED_EPISODE_DETAILS=40`）。
- **实时同步与退避**：WS 收到 `metrics.changed` 时立即更新已选 run 的目标版本，同时节流合并 runs/catalog 刷新；查询失败时按指数退避重试，避免断连或高负载时打爆后端。

---

## 5. 前端信息架构与核心交互模型

### 5.1 导航与 URL 路由（`liveRoute.ts` & `TopBar.tsx`）

顶栏分两段：
1. **固定项目标签**：`Overview`（`#/p/{p}/overview`）· `Ideas`（`#/p/{p}/idea`，含 Thought Blocks 与全局/项目 Notes）· `Workspace`（`#/p/{p}/workspace/{metrics|rollouts|artifacts}`）。
2. **动态标签页**：支持单 Run 详情页（`#/p/{p}/run/{r}`）与通用视图标签（`#/p/{p}/view/{kind}?...`）：`panel`、`table`、`trace`、`sample`、`compare-runs`、`compare-samples`、`compare-traces`。通过共享 `OpenInTabButton` 打开，URL 自包含身份，刷新浏览器可恢复；`panel` 与 `table` 标签在活跃 Workspace 上下文中渲染，实时跟随 Run 选择与布局。

### 5.2 统一 4 层 Working Set 模型（`WorkspaceView` & `RunExplorerSidebar`）

Metrics 与 Rollouts 共享同一份左侧 `RunExplorerSidebar` 与 4 层筛选语义：
1. **Layer 1 · Working Set / Group Scope**：全局全量 Run，或手动聚焦/选定 Run Group 收窄的工作集。
2. **Layer 2 · Explorer Filter / Search / Multi-level Group & Sort**：支持搜索/正则、多条件规则过滤（含 `config.*` / `summary.*` / `group.*`）、多级分组（如按 `groups`、`status`、`config.*`）与多级排序、隐藏空 Run / 隐藏手动关闭 Run。
3. **Layer 3 · Eye Visibility（绘图显隐）**：行 hover 眼睛图标控制是否绘制在图表与 Rollout 中，支持 `Focus`（Solo 聚焦/恢复）与分组全开/全关。
4. **Layer 4 · Checkbox Picking（批量操作选集）**：勾选若干 Run 执行批量分配/移出组、两 Run 对比、创建 Working Set 等操作，不与绘图显隐互相覆盖。

### 5.3 调色板、面板 CRUD 与按需 Rollouts

- **SwanLab 16 色哑光调色板（`web/src/lib/colors.ts`）**：采用 SwanLab 16 色哑光分类色板（前 10 色为冷暖交替的高区分主色）及配套暗色提升变体；对当前可见/活跃 Run 优先分配无冲突槽位，最多 16 条同时绘制的曲线保证颜色互异，并支持用户自定义颜色覆盖（随布局持久化）。
- **面板 CRUD 与 `PanelEditorDialog`**：支持分区与面板拖拽排序、自定义多 Y 指标芯片、自定义 X 轴对齐、分组聚合、平滑方法、图表样式与图例控制；弹窗预览直接复用前端已缓存的序列与绘制色，即时渲染；隐藏面板带撤销 Toast 与 `N hidden` 恢复浮层；布局保存采用自适应防抖（1000ms/1500ms）与 revision CAS。
- **按需 Rollouts UI（`RolloutsView` & `DataTablePanel`）**：统一顶栏切换 `Traces` / `Samples`，聚合小表（`category="summary"`）直接作为面板卡片内嵌到对应 Metrics 分区；`Samples` 多表纵向折叠并按展开态懒加载；点击曲线任意 step 可携带 `step = N` 规则直接跳转 Rollouts。

---

## 6. Agent 集成与知识沉淀边界

2026-12-08 架构重构（`9c057d5`）移除了早期进程内嵌入的 ACP agent、研究页/冻结上下文/History/指标卡/笔记提案审批子系统，确立了更清晰的协作边界：

- **外部 Coding Agent 为一等公民**：用户直接使用日常的 coding agent CLI（如 Codex、Claude Code、Antigravity 等），通过仓库内 [`.agents/skills/visml/SKILL.md`](../../.agents/skills/visml/SKILL.md)（同步打包在 `visml/skill/SKILL.md`）发现并调用 `vis` CLI。
- **直接读写 Markdown 知识库**：Notes 与 Ideas 以带 YAML frontmatter 的纯 Markdown 文件保存在 `<data_dir>/notes/`，支持直接读写、重命名与删除，每次写操作自动执行 Git commit（保留完整历史，并支持可选 `--expected-hash` CAS）。
- **极简思维卡片 + Agent 丰富关联**：UI 中的 Thought Cards 保持极简，外部 agent 可通过 `vis idea create/update` 关联 `runs`、`groups`、`related_cards`、`related_notes` 并更新状态（`idea | doing | done | dropped`）与结论。

---

## 7. 已知工程边界与演进关注点

以下边界基于当前实现与测试事实明确记录，便于后续迭代优先处理：

1. **A0–A5 完整解耦架构边界（Axiomatic Design 架构重整）**：
   - **依赖图严格无环（A5）**：`visml/` 包内与 `trackio/` ↔ `visml/` 跨包均实现 **0 个多节点强连通分量**（项目命名与路径规则下沉至无存储依赖的 `trackio/project_rules.py`，所有运行期派生投影表统一静态声明于 `visml/projections.py`，冷进程删除与恢复实例轮换无需预加载业务模块）。
   - **提交边界与三态进度分离（A0）**：`SQLiteStorage._insert_metric_rows` 提供调用方事务内复用的原生行写入原语（供 `bulk_log`、`fragments`、`imports`、`import_jobs` 共享）；`visml/committed_summary.py` 严格按实际插入行同事务归并自动摘要并与 `TrackedSummary` 显式用户摘要分离，空转普通 run 跳过无效写事务。
   - **代际投影与有界追赶（A1 + A2）**：`vis_series_proj_v2_*` 按代际/DB 实例/run 代次隔离，彻底杜绝历史旧缓存污染；可信纯追加按 2,000 行分块追赶消除 2,001 行全量重扫拐点；整次查询共享 `PublishBudget`（默认 250ms）避免多 run 写锁等待线性叠加；前端 `mergeMonotonicMetricSeries` 缺失服务端水位时拒绝伪造目标版本。
   - **只读摘要与跨项目双检（A3）**：`tables.read_table_summary` 提供 `current / stale / unknown` 三态纯只读摘要（绝不将未知伪装成 0），`overview` 支持 `allow_partial` / `?partial=true`；`subscriptions` 在 `ideas.snapshot` 前后双检本地与跨项目签名避免并发窗口污染缓存，并通过 WS 透出 `degraded` 分区。
   - **布局冲突冻结与轻量提交回执（A4）**：`GET/PUT /layouts/{name}?include_catalog=false` 支持不依赖目录的纯布局读写；`RunsView` 遇到同字段 409 冲突时保留原始共同基准并冻结自动保存、切页刷新与自动重试，直到用户显式选择 Reload Remote 或 Keep Local，且与 `WorkspaceView` 侧栏共享按项目串行化的写队列与回执丢失恢复。
2. **冷启动宽表扫描**：紧凑序列投影覆盖默认 `max_points <= 512` 路径；冷库首次提取仍需扫描该 run 原始行，可信基线建立后的纯追加已改为分块增量追赶。
3. **本机单用户安全边界**：已移除本机 `service.token`，仅依赖 loopback 绑定与 `Host`/`Origin` 校验。严禁直接暴露到不可信网络；远程使用须通过 SSH 隧道或在受保护反向代理前加鉴权层。
4. **前端组件体量与持续演进**：`web/src/features/runs/RunsView.tsx` 仍承载较多 UI 装配逻辑，后续可按意图/草稿/渲染进一步拆分细粒度子模块。
5. **非目标与长期留白**：仍不做超参搜索、多租户云托管、第三方训练框架专用适配层，也不以离线单测冒充高并发多 writer 长时间 soak 或真实 GPU 训练验收。
