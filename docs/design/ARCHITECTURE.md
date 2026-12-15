# Vis-ML 系统架构与工程知识库

更新：2026-12-15 · 对应基线：`main`（`trackio@0.45.1` fork + Vis-ML 领域层 + Notebook 工作区）。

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
| `trackio/` | 上游 fork：SDK（`init/log/finish`）、SQLite 事实表（`metrics` / `configs` / `traces` / `artifacts`）、JSONL recovery inbox、HTTP remote client、Starlette app factory 与薄扩展 SPI（`trackio/_spi.py`） | 保留 `trackio` 包名与上游 `PRAGMA user_version`；**零静态 `import visml`**，通过 `trackio/_spi.py` 单向暴露钩子，改动集中记录在[UPSTREAM](../development/UPSTREAM.md) |
| `visml/` | 领域服务、版本化 HTTP/WS API（`/api/vis/v1`）、`vis` CLI、增量缓存与行级索引、只读取消守卫、离线迁移/备份/项目包/run 移动 | 所有新增产品能力在此建设；不引入特定训练框架适配层；不再内置 ACP/agent 进程管理 |
| `web/` | Notebook 工作区单页应用 | 纯前端消费 `/api/vis/v1`；不保留旧 demo store 或脚本 agent；不向 `localStorage`/`sessionStorage` 写入敏感凭证 |

---

## 2. 后端模块地图（`visml/`）

| 模块 | 核心职责 |
|---|---|
| `admission.py` | 零领域依赖的 Layer-0 基础设施：移动准入锁（`admission`）、只读重定向查询、已删除移动身份保留校验、进程存活检测与公共错误类型（`Conflict` / `BackupError` / `RunMoveError`） |
| `projections.py` | 零领域依赖的 Layer-0 Run 表生命周期唯一清单（`RunTableSpec` / `RUN_TABLE_SPECS`）：统一声明所有含 `run_id` 表的删除清理策略与跨项目移动策略，由 `storage` 清理与 `run_moves` 共同消费，并受全量 schema 完备性测试守卫 |
| `fs_ops.py` | Layer-1 离线存储与文件系统原子运维原语（`open_sqlite`、`check_sqlite_integrity`、`assert_no_active_writers`、`fingerprint_tree`、`hash_file`、`fsync_directory`、`publish_directory`），供 `backup`、`project_bundle`、`run_moves` 平级复用 |
| `uri.py` & `definitions.py` & `import_codec.py` | 纯无状态语法与编解码层：`vis://` 地址解析/格式化（不反向依赖对象解析器）、指标定义匹配与配置落盘（解耦 `sdk`/`shared`/`tracking`/`comparison`）、导出与 JSONL 校验编解码（解耦 `imports`/`import_jobs`） |
| `facts.py` | 公共事实与版本读端口（T02 Facts）：`db_identity`、`project_info`、`run_data_revisions`、历史 `UPDATE`/`DELETE` 变更追踪器（`vis_metrics_mutations`）、表格/媒体专用变更追踪器（`vis_table_revisions`）与共享查询内存缓存 |
| `storage.py` | `vis_migrations`（v1–v7，校验 v1 checksum，自包含 DDL 不反向导入领域模块）、项目 DB 上下文管理（SQLite PRAGMA 调优、只读连接隔离、`section="cache"` 派生写隔离与短 busy timeout）、`register_commit_hook` / `register_run_cleanup` 注册机制与安全的 `delete_run_extensions` / `delete_run_files`（`O_NOFOLLOW`） |
| `metric_projection.py` | T06 曲线计算。使用调用方固定的事实快照，按键复用可信前缀，合并同一次追加扫描并限制采样点数。 |
| `sidecar.py` | 零依赖 Layer-0 侧车基座：统一 `.visml-cache/` 防符号链接目录/路径解析、64 分片锁与异常自动关闭的只读/WAL 侧车 SQLite 连接配置，被 `query_cache`、`series_cache`、`rollout_index`、`tables`（媒体预览缓存）与 `backup` 统一复用 |
| `trackio_bridge.py` | 入度为 0 的组合根适配器：向 `trackio._spi` 注册 Vis-ML 存储、列式物化、准入、生命周期与 SDK 扩展钩子，使 `trackio -> visml` 静态依赖边为 0 |
| `series_cache.py` | T06 本机缓存。只接收来源标识与不可变的检查点，基于 `sidecar.py` 负责有界内存、独立 SQLite 文件和异步发布，不持有项目连接。 |
| `query_cache.py` | 读路径派生缓存侧车（`.visml-cache/query-v1-<hash>.sqlite`）。基于 `sidecar.py` 隔离目录索引、run 聚合、非标查询缓存与读侧自动摘要检查点，使全部读路径对项目 `.db` 严格只读、与训练零写锁竞争。 |
| `columnar.py` | 写入期按 key 目录（`vis_run_metric_keys`）与紧凑二进制列式分块（`vis_metric_chunks`），在 `SQLiteStorage._insert_metric_rows` 事务内通过 `SAVEPOINT` 原子追加。使冷启动目录、曲线及 `smooth`/`range` 查询无需解析完整历史 JSON，并按 `mutation_seq` 与水位在历史改写或原始 SQL 写入时自动回退。 |
| `app.py` | Starlette ASGI 组装、`Security`（Host/Origin 校验）、单 worker `service.lock`、`poll_inbox`（带文件签名跳过空闲项目）、`/api/vis/v1/*` HTTP 路由、`/api/vis/v1/events` WebSocket（项目级单例 `_ProjectEventHub` Pub-Sub 扇出 Broker，多连接共享单路 `metrics_producer` / `workspace_producer`，生产者异常立即摘除通道避免僵尸绑定，零泄漏引用计数回收与 15s `ping` 心跳）与 `orjson` 响应序列化 |
| `contracts.py` | 全部请求体 Pydantic 契约（`extra="forbid"`）与跨前后端单一真值常量（`MAX_METRIC_QUERY_*`、`WORKSPACE_SECTION_KEYS`），由 HTTP 路由、`tracking`、`subscriptions` 与前端 `panelBank.ts` / `coreTypes.ts` 共同守卫对齐 |
| `read_guard.py` | 重读/指标读的并发信号量（`metric_read_slots=4`、`heavy_read_slots=2`）与客户端断连监听；通过 SQLite `set_progress_handler` 在断连时及时中断长查询并返回 `499` |
| `tracking.py` | 项目与 Run CRUD/查询/排序/分组、指标目录、曲线真值查询协调（T04/T05），将紧凑曲线提取委托给 `metric_projection.py` |
| `tables.py` | `trackio.Table` 与独立 `Image/Audio/Video` 归一化为统一 `MediaRef` 与表格行；维护 `vis_table_rows` / `vis_table_key_columns` / `vis_run_table_*` 增量索引，仅通过 `facts.py` 与 `vis_table_revisions` 追踪表/媒体变化（不依赖 `tracking` 内部实现，纯标量追加不重扫表格），并提供轻量 `table_summary` 摘要端口 |
| `episodes.py` | 原生多模态 Rollout 轨迹（`vis_episodes`）写入、只读分页/过滤/动态排序、详情读取与轻量 `episode_count` 摘要端口 |
| `comparison.py` | 两 Run 对比（指标差、配置 diff、可选历史 Git 代码 diff）与 Replicate 组按精确公共 x 对齐的原始点聚合（n/mean/sample std/min/max），仅复用 `definitions.py` 纯规则，绝不消费降采样图表缓存 |
| `layouts.py` | 正交工作区布局持久化（`vis_layouts`）：拆分为 `runs`（面板/分区/分析图）与 `explorer`（跨 Metrics/Rollouts/Overview 共享的 `pinned_runs` / `run_colors` / `group_by`，0 `catalog` 依赖，独立 CAS 版本，首次读取无损继承并在首次覆写旧 `runs` 时同事务惰性迁移落盘）；`RunsView` 搜索过滤保持纯临时态不触发布局写盘 |
| `overview.py` | 一站式项目摘要，组合 `tables.table_summary`、`episodes.episode_count`、`ideas.card_summaries` 与 `notes.list_notes` |
| `notes.py` & `ideas.py` | `<data_dir>/notes/` 下的纯文件系统 + Git Markdown 笔记与 Idea 卡片直接读写、重命名、删除、全文搜索、文件树、谱系与孤立 run 分析；`notes.py` 彻底零 SQLite / 零 `trackio` / 零 `ideas` 依赖（旧 `vis_note_changes` 提案状态机已移除）；每次写入自动提交到本地 Git，支持可选 `expected_hash` CAS |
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

项目库按需建立以下表。删除 run 时由 `delete_run_extensions()` 统一清理。迁移或恢复时，用户编辑和实例标识需要单独处理。

| 表名 | 所属模块 | 作用与失效策略 |
|---|---|---|
| `vis_revision_clock` / `vis_data_revisions` | `storage.py` (v4) | 触发器维护项目单调时钟与 per-run 数据版本号，避免删除重建同 ID 命中旧缓存 |
| `vis_metrics_mutations` | `projections.py`、`facts.py` | 记录历史改写、删除和显式 ID 回填。追加路径只补齐已验证游标之后的数据。 |
| `vis_run_columnar_meta` / `vis_run_metric_keys` / `vis_metric_chunks` | `columnar.py` | 写入期按 key 统计与二进制列式标量分块（含分块级精确 min/max/sum/count 与 step 范围），冷启动按需只读目标 key，零历史 JSON 解析；历史改写使 `mutation_seq` 失配并自动回退，删除 run 统一清理。 |
| `vis_run_agg_meta` / `vis_run_catalog_*` | `query_cache.py` / `tracking.py` | 已迁移至独立侧车 `.visml-cache/query-v1-<hash>.sqlite`（带库实例、run 代次与 `mutation_seq` 校验）；训练库中的旧同名表仅保留删除 run 时的清理兼容。 |
| `vis_series_proj_v2_runs` / `vis_series_proj_v2_points` | `projections.py` | 旧版项目表。删除 run 时仍清理，v3 不读写旧缓存。 |
| `vis_run_table_meta` / `vis_table_rows` / `vis_table_key_columns` / `sample_steps` | `tables.py` | 存在独立的 Samples 索引文件中。按 run 同步行、列、步数和目录。训练库中的旧缓存仅保留清理兼容性。 |
| `vis_committed_summaries` | `committed_summary.py` | 项目库仅由写路径（SDK/移动）维护权威手工覆盖、删除标记和写侧检查点；读路径推算的自动摘要检查点落在 `.visml-cache/query-v1-<hash>.sqlite`，不抢占项目库写锁。 |
| `vis_db_instance` / `vis_run_instances` | `storage.py` & `projections.py` | 项目数据库实例标识（恢复备份时强制轮换）与 per-run 重建代次，由静态声明清单 `projections.py` 驱动冷启动统一清理 |
| `vis_episodes` | `episodes.py` (v6) | 原生轨迹主表；查询路径采用 `readonly=True` 与服务端过滤/排序/分页，不在只读请求路径做写迁移 |

### 3.3 本机功能独立性与回归验证

原功能需求编号保持不变。下表按实际干预列出需要维持的边界。条件成立时才使用增量结果。

| 功能 | 改变的设计参数 | 保证与恢复方式 |
|---|---|---|
| F02 事实提交 | T04 自动摘要 | `_insert_metric_rows` 只在调用方事务内写原生行和关联信息。通过 `(run_id,id)` 索引定位新增区间。统计计算失败不回滚已确认的事实。 |
| F02 可靠回放 | T21 数据生命周期 | 本地 SQLite 会话注册时记录库实例和 run 代次。指标、系统指标和告警在写事务内核对身份。身份不符的片段按组隔离，匹配的组继续恢复。 |
| F04 实验摘要 | T01 恢复、T02 记录变更、T21 移动 | 每个 run 单独迁移。游标与累计状态同时更新，定义或历史变更代次不匹配时重建。移动只继承手工值及删除标记，自动值按目标 ID 重新计算。 |
| F05 指标与 F07 比较 | T06 图表缓存 | 曲线在固定快照内计算。目录与比较在各自读快照内补齐已提交尾部。精确比较不读取降采样曲线。 |
| F06 刷新成本与 F16 显示 | T06 投影、T16 调度 | 页面请求先交付不可变的内存结果。磁盘写入在独立文件内按键比较版本，旧版本不能覆盖新版本。缓存丢失只影响重算成本。 |
| F13 布局 | T14 工作区操作 | 确认回执成为新基准，合并结果同步到编辑控件，再叠加保存期间的变更。侧栏仅提交当前操作涉及的 run 或分组。 |

#### 局部设计矩阵

沿用原功能编号，把 T06 拆成计算与发布两列，便于单独干预。下表固定输入数据和用户手势，考察功能的正确性和关键路径。**X** 是直接控制，**↓** 是必要的单向输入，**△** 是条件性成本，空白表示当前实现没有该直接依赖。各行可按表中顺序验证。这里没有把共享 CPU、文件系统或事件循环假设成彼此隔离。

| 功能 | 事实提交与身份 | 曲线计算 | 曲线落盘 | 可见范围和版本调度 | 绘图 | 布局事务 | 编辑控件 |
|---|---|---|---|---|---|---|---|
| F02 写入与回放 | X | | | | | | |
| F05 曲线值与统计 | ↓ | X | | | | | |
| F06 增量读取成本 | ↓ | ↓ | △ | | | | |
| F16 确定当前应查哪些点 | ↓ | | | X | | | |
| F16 已提交点显示延迟 | ↓ | ↓ | △ | ↓ | X | | |
| F13 已提交草稿的版本与合并 | | | | | | X | |
| F13 编辑中草稿与冲突提示 | | | | | | ↓ | X |

矩阵区分语义依赖和资源竞争。固定可见范围后，调度无需等待曲线算完才能更新目标版本。绘制仍需曲线结果。固定提交的草稿后，版本协商无需 React 状态。成功回执或冲突才更新编辑器。布局影响可见范围是用户要求的交互，未把它算作回路。

#### 快照、落盘与失效

- `facts.series_sources` 在同一读事务批量查所选 run 的库实例、重建代次与变更序号。曲线查询只查这些 run 的版本与可信索引，不反序列化整个项目的目录和摘要。目录在可证明只追加时直接扫描游标之后的行。
- 短历史冷建时记录完整键清单，能证明原本不存在的键可从空前缀追赶。达到 10,000 行的冷查询只提取请求的键。翻页与重新组合键可复用交集。不同游标从最早需要的位置合扫一次，每键只接纳自身游标之后的数据，每批最多 2,000 行。自定义轴读取同一行的轴字段。稀疏键保留原始统计，绘图仍为有损采样。
- `<数据目录>/.visml-cache/series-v3.sqlite` 只存可重建曲线，整目录备份排除该缓存目录。作用域包括来源路径和 inode、实例、run、代次、历史变更序号、轴、定义和投影格式。相同作用域内检查点按指标键和版本更新。旧快照拒绝未来版本，历史改写或恢复后旧条目不可复用。失效条目随容量淘汰，删除 run 不保证立即擦除缓存字节。
- 内存上限为 8,192 条或 64 MiB 序列化载荷。单写线程最多排队 16 个作用域，只保留待写键，淘汰后允许跳过。SQLite 主文件上限 65,536 页，默认 4 KiB 页时约 256 MiB，另计 WAL。缓存缺失、锁忙、只读或损坏时回到内存或事实计算。同步调用的写锁等待单次最多 25 ms，共享 250 ms 预算，首次遇忙后停止该请求的其余落盘。训练写入不获取该文件写锁；目录、run 聚合、查询缓存与读侧摘要检查点同样隔离在 `.visml-cache/query-v1-<hash>.sqlite`，表格/轨迹索引隔离在 `.visml-cache/{samples,traces}-v1-<hash>.sqlite`。
- `layoutCommit.ts` 统一同项目布局队列、回执核验与一次冲突重试。`useRunsLayout.ts` 管理草稿版本、防抖、取消和冲突冻结。相同字段冲突保留两份内容，等待用户选择。没有新编辑时，写失败后等待重试，避免循环保存。

回归依据见 [本地恢复与性能测试](../../tests/visml/test_local_recovery.py)、[独立性测试](../../tests/visml/test_architecture_decoupling.py) 和 [布局测试](../../web/tests/notebook-layout.test.cjs)。B5 需要另外在已打开的浏览器图表上测量从 `run.log()` 到目标点绘制的延迟。

---

#### Rollouts 的局部设计矩阵

沿用上表符号。以已提交数据为输入，分别验证写入、两条读取路径、实时调度和详情交互。

| 功能 | 批次事务和身份 | 轨迹摘要 | 样本行索引 | 版本通知与可见性 | 分页与排序 | 详情渲染 |
|---|---|---|---|---|---|---|
| 生产者确认、冲突和重试 | X | | | | | |
| Trackio 与 Vis-ML 轨迹合并 | ↓ | X | | | | |
| 表格、媒体、目录与摘要一致 | ↓ | | X | | | |
| 选择待刷新的视图 | ↓ | | | X | | |
| 固定页面、查询与持续追踪 | | ↓ | ↓ | ↓ | X | |
| 展开对话、工具、token 与样本 | ↓ | △ | △ | | ↓ | X |

- 写入事务只维护事实、身份与变更计数。训练进程不打开 rollout 索引。两个索引独立维护，查询在索引发布后释放源库读事务，再进行页面筛选和排序。
- `vis_trace_clock` 驱动轨迹摘要，`vis_table_revisions` 驱动样本目录。工作区按两类版本分别刷新。标量追加不会唤醒已打开的 rollout 页面。经筛选的可见 run 集合发生变化时会重新查询。
- `useRolloutPage` 对同一视图保留在途结果，期间到达的多次更新只补查一次。切换查询条件、离开视口或卸载会取消旧请求。快照限制追加水位，历史改写使旧水位失效。
- 两条路径仍共享 CPU、磁盘、SQLite 写锁和重查询并发预算。首次全量构建、正文检索和深分页有额外成本。具体接口和边界见[Rollouts 规范](TABLES_AND_MULTIMODAL_ROLLOUTS.md)。

## 4. 并发、实时同步与前端调度模型

### 4.1 后端隔离与远程隧道弹性

- **并发隔离**：`visml/app.py` 保持单 worker（`service.lock`），将 `POST /metrics/query` 隔离在 `metric_read_slots`（并发 4），将 `overview` / `compare` / `aggregate` / `tables/*` / `episodes/query` 隔离在 `heavy_read_slots`（并发 2），防止重查询饿死轻量导航或图表请求。
- **协作式取消**：客户端取消 HTTP 请求（如快速切页、翻页、切换项目）时，`read_guard` 监听 `http.disconnect` 并置位 `threading.Event`，SQLite progress handler 中断正在扫描的查询并返回 `499`。
- **SSH 隧道与远程客户端弹性**：
  - WebSocket `/api/vis/v1/events` 每 15 秒发送 `{"type": "ping", "project": project}` 心跳，及时探测半开或断开的 SSH 隧道；空闲项目通过 DB+WAL 文件签名跳过重复 SQLite 打开。
  - `trackio/remote_client.py` 细分 connect/read/write/pool 超时（10s/30s/30s/10s），将 HTTP `408`/`429`/`>=500` 与 `TimeoutError` 纳入瞬态重试。

### 4.2 前端抢占式按需调度（`MetricScheduler` & `useWorkspaceMetrics`）

- **视口计划**　`sectionPages.ts` 统一图卡、渲染与预取的分页。P0 可见图卡和弹窗并发 3，P1 相邻页并发 1，延迟 120 ms。进行中的请求按作用域、指标和 run 重定优先级，预取转为可见时直接复用。无关请求或挤占 P0 的预取可以取消。
- **本机刷新**　`MetricWatch` 只检查项目库与 WAL。首次观察及版本变化后 5 秒内每 250 ms 检查，空闲恢复每秒一次。文件未变就跳过 SQLite。工作区的笔记、分组等刷新独立进行。
- **曲线与绘制**　`lineChart.ts` 处理横轴对齐、平滑、组统计与柱状图转换。相同点数组与变换参数可复用结果。`useWorkspaceMetrics` 立即更新调度缓存，同一帧合并显示。图表以点数组和展示属性决定是否更新，容器尺寸由 `ResizeObserver` 维护。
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

1. **A0–A5 与基础组件演进边界（数据抽象 + 过程抽象）**
   - **依赖图严格无环、逻辑分层单向且零跨模块私有依赖**：`visml/` 包内 0 个多节点强连通分量且 0 处跨模块 `_private` 成员访问；`trackio/` 对 `visml/` 静态依赖边与直接 `vis_*` 表结构引用均严格为 **0**（通过 `trackio/_spi.py` + 零入度组合根 `visml/trackio_bridge.py` 单向倒置）；`visml/notes.py` 零 SQLite / 零 `trackio` 依赖；`.visml-cache/` 侧车统一复用 `visml/sidecar.py`，离线快照/目录发布原语统一复用 `visml/fs_ops.py`；前端 `web/src/`（含 `import type`）既保证文件级 DAG，也由 `web/tests/architecture-layers.test.cjs` 强制 `shell → features → components/notebook → components/ui → lib` 单向逻辑分层。
   - **前端统一版本化资源与活动生命周期**：
     - **`web/src/lib/viewActivity.ts` + `useActivity.tsx`**：统一的层次化视图活动作用域（`active | suspended | disposed`），整合浏览器标签页可见性（`createDocumentActivityScope`）与路由/保活边界（`ActivityScopeProvider`），通过 `useOnDeactivate` 自动清理局部瞬态浮层；`useProjectResource`、`useWorkspaceMetrics`、`useRolloutPage` 统一响应其暂停与恢复。
     - **`web/src/lib/resourceStore.ts` + `useResourceStore.tsx`**：版本驱动的项目资源存储（`ProjectResourceStore`），直接消费后端 WS `sections` 与 `metrics.changed` 权威版本向量，以 `observedVersion !== loadedVersion` 作为唯一过期判据；彻底移除手工 `dirtyFlagsRef` 与无版本快照缓存，并在 `web/tests/resource-lifecycle.test.cjs` 以纯 TS 状态机覆盖行为独立性测试矩阵（挂起期间更新不丢、暂停/恢复 `autoRefresh`、WS 重连追平、切项目 LRU 版本校验、布局保存零误触发、单资源故障隔离）。
   - **契约常量与 Run 表清单单一真值**：`visml/contracts.py` 统一维护查询规模预算与 `WORKSPACE_SECTION_KEYS` 并通过测试与前端常量锁死对齐；`visml/projections.py` 的 `RUN_TABLE_SPECS` 统一驱动删除级联与 `run_moves` 迁移，任何迁移新增含 `run_id` 列的表若未登记会直接触发 CI 失败。
   - **正交布局与单 Broker 广播**：`vis_layouts('explorer')` 与 `vis_layouts('runs')` 独立 CAS 与前端队列（`explorerPrefsStore` vs `runsLayoutStore`），消除侧栏与面板编辑的逻辑锁争抢；WS `/events` 收口为每项目单例 `_ProjectEventHub` 扇出，异常通道即时驱逐，消除多标签 $O(N_{\text{ws}})$ 重复轮询。
   - **提交与摘要（A0）**　普通写入、恢复和两条导入路径共享 Trackio 行操作。原生事务确认实际新增行（同批重复 `log_id` 走事实行读取以保证列式投影与主表严格一致），SDK 状态保存另行维护摘要检查点。
   - **投影与追赶（A1、A2）**　按键分块追赶，页面写回仅访问可丢弃的本机缓存。旧版本（v1 列式投影、`query-v1` 与 `series-v3` 曲线缓存自动由 v2 / `series-v4` 失效）、历史变更（遵循追加 / `UPDATE` / `DELETE` 写协议）和库实例轮换分别验证；目录侧车对正向命中走 $O(1)$ 点查，对负向剪枝按侧车变更令牌记忆化校验 `(key_count, keys_digest)`，未经验证的负结果绝不跳过事实读取。
   - **只读摘要与跨项目双检（A3）**：`tables.read_table_summary` 提供 `current / stale / unknown` 三态纯只读摘要（绝不将未知伪装成 0），`overview` 支持 `allow_partial` / `?partial=true`；`subscriptions` 在 `ideas.snapshot` 前后双检本地与跨项目事实摘要（外部非事实写入如布局保存不触发重算），并通过 WS 透出 `degraded` 分区；`samples` 摘要同时编码 run 代次（`vis_run_instances`）以区分同 ID 删除重建。
   - **布局与草稿（A4）**　布局提交与目录分析独立。同一域内（`explorer` 队列内或 `runs` 队列内）的保存串行执行，域间各自独立 CAS（底层 SQLite 仍为单写者事务串行化）；旧版大布局迁移与 `explorer` 同享 1 MB 上限且校验失败直接中止事务保留旧行；筛选仅生成可见子集，不截断持久化 `section_order`。冲突按字段合并，未解决的同字段冲突暂停 Runs 自动保存。
2. **冷启动宽表扫描**：紧凑序列投影覆盖默认 `max_points <= 512` 路径；冷库首次提取仍需扫描该 run 原始行，可信基线建立后的纯追加已改为分块增量追赶。
3. **本机单用户安全边界**：已移除本机 `service.token`，仅依赖 loopback 绑定与 `Host`/`Origin` 校验。严禁直接暴露到不可信网络；远程使用须通过 SSH 隧道或在受保护反向代理前加鉴权层。
4. **前端组件体量与持续演进**　`RunsView.tsx` 仍承担编辑控件与页面装配。只有在新增交互能明确独立验证时再提取组件，避免跨组件传递大批状态设置函数。
5. **非目标与长期留白**：仍不做超参搜索、多租户云托管、第三方训练框架专用适配层，也不以离线单测冒充高并发多 writer 长时间 soak 或真实 GPU 训练验收。

---

## 8. 扩展指南（Extension Recipes）

面向后续开发者与开源贡献者，新增常见功能只需遵循以下 5 条最小改动路径，无需理解全局同步或运维内部实现：

1. **新增一个项目级异步数据源（前端）**：在 `web/src/lib/resourceStore.ts` 的 `ProjectResourceMap` 注册资源键与对应的 WS 版本映射，在 `web/src/lib/useResourceStore.tsx` 补上 fetcher，页面直接调用 `useProjectResource(projectId, key)` 即可自动获得版本校验、在途合流（防请求饥饿）、切项目 LRU、WS 实时同步、`autoRefresh` 暂停/恢复与不可见中止。验证：`make test-web`（`web/tests/resource-lifecycle.test.cjs`）。
2. **新增一个 Workspace 子页或保活视图（前端）**：在路由边界按需包一层 `<ActivityScopeProvider active={...}>`（构造无副作用，`connect()` 支持 StrictMode 重复挂载），局部 Popover/浮层用 `useOnDeactivate(() => setOpen(false))` 兜底；子页内所有 `useProjectResource` / `useRolloutPage` / `useWorkspaceMetrics` 会自动继承挂起与恢复语义。验证：`make check-web && make test-web`。
3. **新增一种自定义图表/面板类型（前端）**：在 `web/src/lib/panelBank.ts` 编写纯数据变换与参数类型，在 `web/src/components/notebook/PanelCharts.tsx` 实现 ECharts 视图（依赖容器非零尺寸保护），并在 `PanelEditorDialog.tsx` 接入配置项（严禁在 `components/notebook/` 反向引入 `features/`）。验证：`make check-web && make test-web`（`web/tests/architecture-layers.test.cjs`、`web/tests/panel-bank.test.cjs`）。
4. **新增一张 Run 关联数据表（后端）**：在 `visml/storage.py` 新增迁移 DDL，并在 `visml/projections.py` 的 `RUN_TABLE_SPECS` 登记一条 `RunTableSpec`（指定 `kind`、`on_delete`、`on_move`）；`delete_run_extensions` 与 `run_moves` 会自动消费该声明（`on_move="reject"` 自动拒绝移动，未实现处理器的 `on_move="custom"` 会显式拒绝移动），漏登记会被 `test_all_run_id_tables_declared_in_projections_manifest` 拦截。验证：`make test-backend`（`tests/visml/test_architecture_decoupling.py`、`tests/visml/test_run_moves.py`）。
5. **新增离线维护或缓存工具（后端）**：派生缓存侧车统一调用 `visml/sidecar.py`，离线文件系统校验/哈希/SQLite 快照/原子发布统一调用 `visml/fs_ops.py` 公开接口，查询内存缓存统一通过 `visml/facts.py` 读写清理函数访问；禁止跨模块访问其他业务模块的 `_private` 成员。验证：`make check-backend && make test-backend`。
