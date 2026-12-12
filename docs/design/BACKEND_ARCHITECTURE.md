# Vis-ML 后端架构提案

日期：2026-11-24。状态：**历史架构提案**（原方案中的嵌入式 ACP、研究页与本机 `service.token` 已于 2026-12-08 重构移除，保留为设计历史记录）。**当前系统架构与知识库以 [ARCHITECTURE](ARCHITECTURE.md) 为准**，实际代码、测试与缺口以[状态文档](../status/BACKEND_STATUS.md)为准，分类导航见[索引](../README.md)。

依据：完整阅读[PRD](../product/PRD.md)、[设计纪要](DESIGN.md)，检查 demo 的 store、agent、types、数据、上下文、地址、报告、图表、Runs、MetricPage、Idea、Overview 等主要实现；补查 Trackio 和 ACP 官方代码/文档。提案初稿时未启动 Trackio 或真实 ACP agent；后续已完成后端、真实 ACP 回合与本机 shared 能力验证，见 `BACKEND_STATUS.md`。下文保留设计阶段记录，不能把未标记完成的设计视为实测结果。

## 1. 结论与边界

采用 **Trackio fork + 模块化 Python 单体 + 每项目 SQLite + 普通文件 + 服务端 ACP 进程管理**。

- 保留已定：不另起业务服务，不用旁路数据库，不自研另一套实验跟踪系统；包名继续 trackio。
- 保留已定：React 前端；ACP 接 CLI；notes 是 markdown；解读沙箱交给 CLI；Registry 只登记本地引用。
- 新增建议：Vis-ML 业务接口使用 `/api/vis/v1/`；内部按领域拆模块，前端不直接依赖上游 SQL/schema。
- 新增建议：先完成 M1–M3 的后端闭环，而不是一次实现所有 P1/P2。Episode/token 在接口和目录上留位置，M4 实现。
- 不引入 Redis、Celery、PostgreSQL、向量数据库、独立 Node agent 服务或 Kubernetes。
- 第一版一个 uvicorn worker，启动时独占数据目录中的服务锁。不是以多 worker 方式“提高并发”。

产品主线不是聊天，而是：

```text
实验事实 → 可解释指标 → 带证据的判断 → 想法/结论 → 下一轮实验
```

## 2. 当前代码的真实状态

| 文件 | 当前作用 | 接后端后的职责 |
|---|---|---|
| web/src/data/sample.ts | 固定项目、run、组、指标，确定性生成曲线 | 仅保留为显式 demo fixture；真实模式改用 API |
| web/src/store.ts | 所有业务对象在内存，刷新重置 | UI 状态、服务端对象缓存、订阅事件投影 |
| web/src/agent.ts | 关键词路由、定时器、模拟授权和流式回复 | 发送/取消回合、提交授权；不执行 agent 逻辑 |
| web/src/lib/context.ts | 客户端拼装示意上下文，快照只存 labels | 上下文标签的交互；实际编译和快照由后端负责 |
| web/src/lib/reports.ts | 浏览器生成结论和依据 | 保留展示格式；真实结论来自结构化、经校验的产物 |
| web/src/lib/address.ts | 项目写死、部分正则解析 | 生成规范地址；后端统一解析和解析失败语义 |
| web/src/lib/notes.ts | 简化 frontmatter 解析 | 展示服务端解析结果；不要把简化解析器当正式 YAML 实现 |
| web/src/types.ts | Page 混合持久对象、进程状态、事件和草稿 | 拆成 API DTO、UI 状态、流式事件 |

检查时当前目录没有 `.git`，也没有 Python 后端项目。开始 fork 集成之前先建立版本管理和基线；不要覆盖 web/ 和文档，也不要直接在当前目录执行破坏性 checkout。

## 3. 部署与进程拓扑

```text
训练机器 / 服务所在机器（第一版同一台）

训练脚本 import trackio as wandb
  └─ 后台记录线程 → 本地持久写入 → 项目 SQLite / run 文件
                                ↑
可选 vis run 包装器 ─ 命令、退出码、stdout/stderr、git 信息
                                │
                  一个 Trackio/Vis-ML 服务进程
                  ┌─────────────────────────────────┐
浏览器 ─ HTTP ───→│ API → Application services       │
浏览器 ← WS ─────│ 事件订阅 / 断线补齐               │
vis CLI ─ HTTP ──→│ 地址解析 / 查询 / 校验 / 写入     │
                  │                                 │
                  │ 后台任务：                      │
                  │ - 发现 SDK 已提交数据和失效缓存  │
                  │ - notes 扫描和索引               │
                  │ - agent 进程与权限超时管理        │
                  └───────────┬─────────────────────┘
                              │ stdio JSON-RPC
                         ACP agent 子进程
                         cwd = 实验代码仓库
```

运行第一版的假设必须写清：训练机器本地有完整数据，服务读取同一份本地磁盘。浏览器可通过 SSH 隧道访问。

训练在 GPU 服务器而 UI 服务在 Mac 上时，不共享可写 SQLite，也不通过 NFS 让多机器打开 WAL 库。最简单的是把服务放在 GPU 服务器上。后续真的需要多机汇聚，再加本地 spool + 可恢复上传；它是采集传输，不是集群调度，但不混入第一版。

“本地优先”指实验、笔记和历史不依赖云平台；选用云端模型的 agent 仍需模型服务，不能承诺 agent 离线可用。

## 4. 代码分层与模块

```text
trackio/                         # fork 上游，少量集成修改
visml/
  bootstrap.py                   # app 生命周期、配置、依赖组装、服务锁
  config.py                      # 数据根目录、监听地址、agent 配置
  contracts/                     # DTO、校验模型、错误码、事件 schema
  api/                           # HTTP 和 WS：只做传输/校验
  services/
    projects.py                  # Overview、项目发现/创建
    runs.py                      # 详情、表格、生命周期
    metrics.py                   # 原始序列、摘要、下采样、revision
    groups.py                    # 多对多 run 组
    addresses.py                 # parse / resolve / query
    pages.py                     # 页面身份、去重、关闭、恢复
    context.py                   # ContextDraft 编译、冻结、差异
    cards.py                     # 指标卡版本、校验、适用性
    analyses.py                  # 趋势产物、证据校验、过期
    threads.py                   # 回合和事件持久化
    notes.py                     # 文件读取、CAS 写入、变更提案
    imports.py                   # bird/wandb 导入任务
  storage/
    trackio_adapter.py           # 唯一封装上游存储细节的地方
    migrations.py                # vis_ 表迁移
    repositories/                # Vis-ML SQL 持久化
    files.py                     # 安全路径、原子替换、文件清单
  capture/                       # git/命令/log 调用位置/日志
  acp/
    manager.py                   # session/turn 生命周期
    transport.py                 # ACP Python SDK、stdio
    adapters.py                  # 命令、版本、能力和只读配置
    permissions.py               # 授权、超时、一次性结果
    normalize.py                 # ACP → Vis-ML 持久事件
  jobs/                          # 进程内任务 + 必要的持久 job 状态
  cli.py                         # vis；业务操作调用同一 services/API
  skill/SKILL.md
  observability/                 # M4 episode/token，不在 M1 提前实现
web/
tests/visml/
UPSTREAM.md                      # 基线 tag/commit、改动点、合并方法
```

依赖方向：`API/CLI → services → repositories/TrackioAdapter/files`。ACP 适配器向 ThreadService 提交事件，不直接更新前端状态。一个模块不能绕过另一个领域服务去随意修改其表。

建议使用类型化校验模型及 JSON Schema，并生成 TS DTO；不要长期手写两套不一致的 Python/TS 业务类型。

## 5. 存储所有权

```text
~/.vis-ml/
  <trackio-project-key>.db        # Trackio 表 + 本项目 vis_ 扩展
  vis-workspace.db               # 保留项目：项目目录、索引、全局配置
  runs/<project-id>/<run-id>/
    provenance.json
    git.diff
    stdout.log
    stderr.log
  media/                         # 上游管理
  artifacts/                     # 遵循锁定版本的上游布局，不假设内部细节
  sequences/<project-id>/<run-id>/ # M4 token 二进制
  notes/                         # 普通 markdown git 仓库
    projects/<project-id>/
  backups/
```

这是逻辑布局，上游实际媒体/产物路径以锁定版本为准。使用 TRACKIO_DIR 指定持久目录。路径只由后端构造，不接受前端传入任意 db 文件名。

| 对象 | 唯一事实来源 | 能否重建 |
|---|---|---|
| run/config/metrics/trace/artifact | 项目库上游表及其文件 | 不能随意丢弃 |
| 代码来源、组、页面、对话、指标卡、分析 | 项目库 vis_ 表及引用文件 | 不能随意丢弃 |
| notes/想法卡片 | markdown 文件 | 文件不能丢，索引可重建 |
| notes 搜索索引、指标目录/摘要缓存 | vis_ 派生表 | 可以从事实数据重建 |
| agent 进程 | 运行时 | 可销毁；记录不能依赖它 |
| 浏览器缓存 | UI 投影 | 可全部清空 |

workspace 库是 DESIGN 已定的保留项目，不是额外的旁路业务库。项目名称与稳定 project_id 分开；保留 project_id → Trackio key 映射。项目改名不改地址。跨项目引用通过应用服务校验，不伪装成跨 SQLite 外键。

## 6. 数据模型：在现有草案上补足的部分

### 6.1 项目库的表

| 表 | 关键字段与用途 |
|---|---|
| vis_migrations | version、checksum、applied_at；不占用上游 PRAGMA user_version |
| vis_run_provenance | run_id、command、cwd、host、pid、commit、dirty、diff_path/hash、capture_status |
| vis_metric_origins | run_id、metric_key、file、line、source_kind；记录日志调用起点，不当成计算定义 |
| vis_groups / vis_group_runs | 组与 run 多对多；objective、goal、replicate_key、meta |
| vis_series_state | run_id、metric_key、revision、point_count、last_step、latest_value、updated_at；派生状态 |
| vis_pages / vis_page_runs | 页面、规范化的 run 集合、view、status、position、revision、thread_id |
| vis_threads | 对话标题、摘要、创建时间 |
| vis_agent_sessions | thread_id、adapter/version、protocol_version、capabilities、external_session_id、恢复方式 |
| vis_turns | id、thread_id、client_request_id、snapshot_id、status、error、开始/结束时间 |
| vis_thread_events | thread_id、seq、turn_id、type、payload、schema_version、timestamp |
| vis_context_snapshots | 不可变内容块、引用解析结果、数据水位、内容哈希、adapter rendering 版本 |
| vis_permissions | turn_id、request_id、options、status、expires_at、decision；拒绝重复/过期批准 |
| vis_metric_cards | metric_key、source_identity、sections、author、created_at；不可变版本 |
| vis_card_citations | card_id、repo_identity、commit、file、blob_hash、行范围、verification_status |
| vis_analyses | page_id、snapshot_id、结构化四段、status、author、created_at |
| vis_evidence | analysis_id、address、resolved_target、query、data_revision、observed/computed value、计算说明 |
| vis_jobs | 导入等需恢复任务的状态、检查点、错误、幂等键 |

趋势判断建议独立为 analyses/evidence，不把全部结构塞进通用 scores.body；scores 保留未来评论和评分职责。这是对 DESIGN 的修订建议，不是已经确认的需求。

vis_page_runs 建模成员；另存 `identity_hash = hash(metric_key, sorted(unique(run_ids)))`。使用 open 状态的部分唯一索引防止两个浏览器并发重复开页。closed 历史可以有多个；恢复与现有 open 页冲突时返回明确冲突，让前端切换/选择，不静默生成新页。

上游 run 是否有可直接引用的唯一主表以基线代码为准；不要未核实就建指向不存在表的 FK。vis_ 内部能建 FK 的开启 foreign_keys；与上游 run 的完整性由适配器和生命周期测试保证。

### 6.2 workspace 库

- vis_projects：稳定 ID、显示名、Trackio key、简介、repo 路径、主要指标/目标/基线、最近打开时间。
- vis_note_index：note_id、path、content_hash、project_id、frontmatter、解析错误。
- vis_note_links：来源笔记、目标地址、引用类型、有效性；支持跨项目反向查询。
- vis_note_changes：改动来源、base_hash、新内容/补丁、状态、git commit；待审核的 agent 提案。
- vis_agent_profiles：管理员配置的 argv、允许的 cwd、超时、并发限制、只读策略；不存 API 密钥明文到业务表。

Idea 的状态、父卡片、关联组、结论仍以 frontmatter 为准。数据库不另维护一份权威状态。卡片使用 frontmatter 中的稳定 id，不用会变化的文件路径做永久身份。

## 7. 训练记录链路：优先验证的第一件事

### 7.1 默认方案

第一版先复用锁定 Trackio 版本的本地后台写入，不另加常驻采集服务。训练 SDK 直接写本地库；平台服务不在记录的关键路径上。

上游可见文档还存在 JSONL inbox 模式；是否使用、具体恢复语义，要以最终基线代码和故障测试为准。若 SQLite 锁竞争或故障隔离实测不达标，再选这个已有机制或补 spool，不盲目再实现一套 WAL。

核心写入顺序：

1. init 确定稳定 run_id，建立配置与来源信息。
2. log 进入后台队列；批量写入本地存储，不发给 Vis-ML HTTP 服务。
3. 本次新增的来源记录与指标写入应共享事务或可幂等补齐。
4. finish 做有限等待的 flush，写终态；不能无限阻塞训练退出。
5. 服务启动后扫描既有项目；不需要训练再执行一次才能发现数据。

### 7.2 必须明确的保证边界

- **服务未启动/崩溃**：不能影响训练；正常 finish 后数据完整可读，这是 P0。
- **训练被 SIGKILL/断电**：内存队列内的数据可能丢失，不能把“非阻塞”说成“每次 log 返回就持久”。暴露 flush 和持久水位；若要更强保证，另行确定可接受的同步/丢失窗口。
- **磁盘满/本地存储损坏**：非致命告警，计数并报告，不能同时保证训练永不阻塞和数据绝不丢。不得静默标记记录成功。
- **git 慢或失败**：有超时；来源记录标记 unknown/partial，不导致训练失败。
- **异常终态**：finish 可记失败，vis run 可捕获退出码；SIGKILL 后无终态的 run 标为 interrupted/unknown。仅心跳过期只能说 stale，不能推断 failed。
- **DDP**：仍约定各角色只由 rank 0 记录，避免每个 rank 重复记录。后续已实现同机不同角色的 shared run（primary/finisher 分离），并发 CPU 测试通过；完整 GPU 入口仍待验收，见[后端指南](../guides/BACKEND.md)。

SDK 自动捕获 command、commit、dirty、diff。完整 stdout/stderr 和可靠退出码推荐 `vis run -- python train.py`；直接 import 的日志捕获覆盖范围需要独立验收，不能承诺捕获第三方原生进程的所有输出。

B1 的“只改 import”应变成真实 bird 脚本的兼容测试清单，包括 init/config/log(step, commit)/finish/resume 等实际使用接口；不承诺 wandb 的全部 API 完全兼容。

## 8. 查询、实时与数据版本

### 8.1 查询契约

曲线 API 输入 project、run_ids、metric_keys、x_axis、range、max_points、resolution。

返回每条序列的 points、原始点数、范围、series_revision、read_watermark、是否降采样、算法。默认有响应上限，原始数据通过分页/cursor 获取，不开放无限大的 --full 响应。

- 图形下采样与统计计算分开。min/max/均值不从下采样点算。
- EMA 平滑必须在原始序列上按确定规则计算后再降采样；不能对稀疏点平滑却声称与全量曲线等价。缩放查询需读足前序状态或明确局部窗口语义。
- 指标目录从真实数据派生；每个指标未必每步都有；NaN/Inf 显式标记，API 不返回非法 JSON 数字。
- step、timestamp、记录顺序分别保存，不能默认 step 唯一或永远递增；resume、补写及重记同一步采用锁定上游语义并在查询中声明。
- run 表格支持 config/summary 列、类型化过滤和排序、分页；不从当前几条图线推导排行榜。

### 8.2 revision 不能只是 last_step

新增点、修正历史点、导入补写都应改变 revision；max_step 不变也可能过期。

每次数据提交使相关序列 revision 前进，或以基线稳定的记录提交游标构造水位。缓存键包含 revision。相同 step 的修改必须被检测到；实现时若基线没有持久 revision，需要补事务内更新或变更记录，不能仅看 DB 文件 mtime。

分析指纹至少包括：run/metric/revision、实际读取范围、组成员集合、定义卡版本、目标和基线版本。数据改变和目标改变分别标出过期原因，不自动重算。

### 8.3 实时

训练进程和服务是不同进程，单靠服务内 EventBus 看不到 SDK 的写入。

- 查询服务以短轮询检查持久 revision/提交水位，建议 1 秒起步；批量合并变化通知。
- WS 发 `metrics.changed` 及 revision，浏览器按当前窗口重新取有界数据，不为每个点广播整个项目。
- 对话事件则每批先提交 SQLite，再发布 `thread.event`。
- WS 只是通知通道，不是唯一记录。断线按 thread seq 补齐；指标连接恢复后重拉快照。
- 慢订阅者设有界队列，溢出要求 resync；不允许拖慢记录或 agent。
- 普通刷新/断开不会停止回合；显式关闭指标页才按设计发取消。

## 9. 地址、证据与可复现

统一 AddressService 提供 parse、canonicalize、resolve、query、validate；CLI、网页和校验器复用。

沿用 DESIGN 形式，但必须补编码规则：指标已经有 `eval/bird-validation/avg@1`，因此 `@` 不是天然安全的选区分隔符。指标内 `@` 编成 `%40`、`#`/`?`/`%` 也编码，保留指标名的 `/`；先识别结构和选区，再解码指标名。不能先 decodeURI 再靠正则猜选区。

对象地址保持逻辑稳定；**证据记录另存不可变读快照信息**：

```text
address + resolved_run_ids + selector + revision/watermark
        + exact query + value/unit + statistic + source identity
```

`@final`、组成员、artifact alias 都是动态的。存结论时必须解析成具体 step/run 集合/version，不然一个月后链接指向的可能不是当时的数据。

高水位只在历史记录不可变时足以复现。若允许覆盖旧指标，要保存被分析的数值切片或可恢复的版本；只存 revision 标签只能检测过期，不能恢复旧图。M2 默认冻结分析实际使用的数值片段/有界输入文件及哈希，页面可区分“当时依据”和“最新曲线”。

证据校验保证对象、数据和数字对应，不保证自然语言因果推断正确。demo 的“超过统计误差”不能原样搬成通用判定：时间自相关和 seed 方差未处理时，不自动声称统计显著。

## 10. Agent：线程、回合、进程分开

三个对象不可混为一体：

- Thread：持久研究对话，是 Vis-ML 自己的对象。
- Turn：一次提问及其上下文、工具和结果。
- AgentSession：可回收的外部 ACP 会话；不拥有对话事实。

建议状态机：

```text
queued → starting → running ↔ waiting_permission
                         ├→ completed
                         ├→ cancelling → cancelled
                         ├→ failed
                         └→ interrupted（服务异常终止后的恢复标记）
```

- 发第一条消息才启动；建议最大 2 个活跃 agent、空闲 10 分钟回收，做成设置项。
- 同一 thread 同时一个活跃 turn。第一版忙时 API 返回 409，不额外实现隐式消息队列；这是对 DESIGN 排队建议的简化。
- 会话进程可复用，但版本和能力必须记录。首次适配锁定一个真实 CLI，其他先不实现。
- 明确协商 ACP 版本；不要把 v2 preview 的方法当成所有 CLI 都支持。
- cancellation 先改变状态、拒绝待定授权，再发协议取消；接受合法的末尾事件；超时再终止本次独占进程树。
- 不向正在结束的 turn 接受迟到的批准；授权带 turn_id、request_id、expires_at，采用一次性状态转换。
- 浏览器离线但无待授权操作时可继续；待授权默认 60 秒过期拒绝。
- 初始化能力决定 embedded context、恢复、工具展示等支持；不能只靠 agent 显示名判断。
- 服务启动检查未完成 turn，标记 interrupted，处理遗留进程，拒绝旧授权。记录保留，但不声称进程能跨服务重启无缝续跑。
- 历史恢复先尝试适配器实际支持的能力，不支持就新建会话带摘要，明确显示恢复方式。

内部事件示例：user.message、assistant.delta、tool.started/updated/finished、permission.requested/resolved、session.started、turn.completed/cancelled/failed/interrupted。

事件带 thread_id、seq、turn_id、entity_id、schema_version。每线程 seq 在事务中分配；增量按块小批提交后再推送。工具输入输出另设大小上限，大输出存文件并引用。前端按 seq 去重，工具按 entity_id 更新。

“解读只读”由适配器配置 CLI 原生只读模式；不支持可靠只读策略的适配器不用于无人值守解读。ACP 权限对话并不是全局沙箱，不能保证截住 CLI 所有执行。平台仍要限制自身 API：给解读 agent 的 vis token 只读数据，可提交 card/analysis/note proposal，不可删除 run 或直接覆盖笔记。

## 11. 上下文：先编译冻结，再发送

当前 demo 只存 labels 不足以满足 C4/C5。

流程：

1. 浏览器提交 ContextDraft：page_id、view、selection、显式引用、移除项、用户消息、agent profile。
2. 服务解析引用，在确定的读取水位收集指标、卡片、目标、notes 等输入。
3. `compile(inputs, capabilities, budgets)` 纯函数生成内容块；解析/读取不塞进纯函数。
4. 保存不可变 snapshot，返回 snapshot_id/hash、完整内容块、失效引用、缩减说明。
5. 预览展示这份 snapshot。
6. 发送使用同一个 snapshot_id，不临发送时重读一遍“最新上下文”。用户改 view/text/agent 后重新编译。
7. turn 记录 snapshot_id；对上次 snapshot 的差异使用结构化字段，不比较标签文字。

对话已有内容和 agent 内部系统提示/压缩状态不一定可见；C4 的“全部”应明确为 Vis-ML 本次提交的完整消息和上下文，不能声称预览了第三方 agent 的全部内部 prompt。

设置每类和总预算。无 tokenizer 时给保守字节/字符估算而不是伪装精确 token 数。超限保留摘要、地址及读取命令，不无提示截断。失效引用明确阻止发送或由用户确认移除，不静默丢弃。

## 12. 指标卡和趋势：结构化产物，不解析聊天

### 指标卡

`vis card propose --file card.json` → schema 校验 → 来源校验 → 保存新版本 → 页订阅更新。

检查：四段完整；路径在允许仓库内；commit 可读取；行范围有效；引用地址存在；保留引用文件 blob hash。

- 同名指标可以在不同 run 中有不同定义；页面返回每个 run 的适用性，不能只有一个全项目 cards[metricKey]。
- 引用文件 hash 全相同：显示“引用文件未变，可复用”；这不等于证明完整语义未变，未引用的依赖或配置仍可能改变。
- commit 相同而 dirty diff 不同，也不能判定定义相同。source identity 包括 repo、commit、diff hash、相关文件内容标识。
- 只有 commit+diff 时，未跟踪文件、子模块、已丢失 git 对象可能无法恢复。第一版明确标 partial/unverifiable，不用当前 HEAD 冒充历史代码。
- 对新增且未纳入 git 的引用文件，可显式保存被引用的小文本快照并标来源；不静默全量拷贝仓库或大文件。
- 指标卡校验只保证出处存在，不能保证 agent 对代码解释正确。

### 趋势产物

`vis analysis propose --file analysis.json`，包含 conclusion、evidence、uncertainty、next、data_snapshot_id。

每条证据包含结构化目标、区间/点、引用数字/统计方式。平台验证数字和范围，生成前端 marks。若分析过程中通过 vis 查询了预览以外的数据，查询结果也生成不可变 read receipt，分析引用实际用到的 receipts；不能只绑定最初的 200 点摘要。

不强求 agent 每次聊天都生成分析；只有提交并验证成功的产物进入左侧趋势判断。自由回答没有结构化依据时明确视为未验证文本，不自动为里面每个数字伪造链接。

## 13. Idea 与笔记安全写入

- 文件唯一权威；标准 YAML frontmatter 解析，保留人类格式/内容，非法文件显示错误，不能索引失败就自动改写。
- 文件 watcher + 启动扫描 + 周期 hash 对账。外部编辑器修改最终也能同步；不要依赖 watcher 永不漏事件。
- 人类写入：`PUT note` 带 expected_hash；服务端 CAS 检查，冲突返回 409，不最后写入者覆盖。
- 写文件采用同目录临时文件、flush、原子替换；索引随后幂等刷新，重启可重建。不能假设文件系统、SQLite、git 一起原子提交。
- agent 只能提交补丁/新草稿。人看 diff 后应用；默认只写新笔记或约定的 agent 管理区，不允许自动覆盖人写的正文。
- 保存 base_hash；审核时文件变化则重新合并/重新审核。撤销也是逆向提案，不能用 git reset 覆盖后来的人类编辑。
- 普通 agent 文件工具不赋予正式 notes 根目录任意写权限；需要改笔记走 vis proposal。恶意/越权 CLI 的文件系统边界仍依赖已定的 CLI 权限策略。
- Idea 进度从关联组/run 自动计算，不让 agent 持久写百分比。没有 max_steps 时显示未知进度，只给状态和当前步。
- “存为笔记”从分析的结构化 evidence 生成链接；未验证自由文本中的数字不自动声称有依据。

M3 先做卡片按钮式“总结此想法”和改动提案；不在 run 结束时默认启动 agent。

## 14. HTTP、WS 与 CLI 契约

建议新路由（不是现有 API）：

```text
GET/POST   /api/vis/v1/projects
GET/PATCH  /api/vis/v1/projects/{p}
POST       /api/vis/v1/projects/{p}/runs/query
GET        /api/vis/v1/projects/{p}/runs/{r}
GET        /api/vis/v1/projects/{p}/runs/{r}/logs
POST       /api/vis/v1/projects/{p}/metrics/query
GET        /api/vis/v1/projects/{p}/metrics/catalog
POST/PATCH /api/vis/v1/projects/{p}/groups[/{g}]
PUT/DELETE /api/vis/v1/projects/{p}/groups/{g}/runs/{r}
POST       /api/vis/v1/resolve
GET        /api/vis/v1/search
POST       /api/vis/v1/projects/{p}/pages/open
PATCH      /api/vis/v1/projects/{p}/pages/{id}
POST       /api/vis/v1/projects/{p}/pages/{id}/close|restore
POST       /api/vis/v1/projects/{p}/contexts/compile
POST       /api/vis/v1/projects/{p}/threads/{t}/turns
POST       /api/vis/v1/projects/{p}/turns/{id}/cancel
GET        /api/vis/v1/projects/{p}/threads/{t}/events?after=42
POST       /api/vis/v1/projects/{p}/permissions/{id}/decision
POST       /api/vis/v1/projects/{p}/cards/proposals
POST       /api/vis/v1/projects/{p}/analyses/proposals
GET/PUT    /api/vis/v1/notes/{id}
POST       /api/vis/v1/note-changes[/{id}/apply|revert]
POST       /api/vis/v1/projects/{p}/imports
GET        /api/vis/v1/projects/{p}/jobs/{id}
WS         /api/vis/v1/events
```

所有新接口需要请求/响应 schema、资源上限、错误码。error 至少含 code/message/details/request_id。创建回合、导入、提案支持 idempotency key；页面和笔记变更支持 revision/expected_hash。

CLI：

```text
vis serve
vis doctor
vis run -- python train.py
vis show 'vis://…' --json
vis query metrics --runs … --metric … --range … --json
vis group create|add|remove
vis card show|propose
vis analysis propose
vis note list|show|propose|apply|revert
vis import wandb --source … --project …
```

默认 CLI 走同一服务 API；服务不在线时允许显式 offline 只读查询本地实验数据，业务写操作明确失败而不是偷偷走另一套路径。训练 SDK 是唯一必须服务离线也能持续写入的主要入口。

## 15. 上游集成策略

先建立 fork 基线，再写最薄集成层，不把某次文档中的 0.45.1 或 main 当作永久事实。

1. 锁定经过 spike 的发布 tag 和 commit，在 UPSTREAM.md 记录；不在实现期追 main。
2. 确认 create_trackio_starlette_app 的额外路由及 lifespan 集成方式，自定义 React 静态目录继续走已有能力。
3. 集中扩展：建库/迁移、Run 来源采集、指标持久 revision、run 删除/移动生命周期、路由和 app 生命周期。
4. 所有新增表前缀 vis_，自己的迁移表；不修改上游 user_version 的编号规则。
5. 不删除上游前端，不把业务实现散落进 sqlite_storage.py。
6. 虽然 UI 的删除/移动属 P1，上游既有命令可能已经暴露它们；必须当场集成清理/引用失效，或显式禁用危险操作，不能等 P1 再处理孤儿数据。
7. 跨项目 move 非单事务，M1 可以明确拒绝；P1 再用持久 job、manifest 和幂等步骤实现。
8. 历史证据/对话遇到被删除的 run，应保留并标记失效/墓碑，而不是级联删掉人的分析；B8 的“无指向记录”应澄清为无孤儿业务子表，不应强删历史文本。

## 16. 安全、备份与运维

- 默认 127.0.0.1；推荐 SSH 隧道。非 loopback 绑定且未配置认证时，拒绝启用 agent/写操作。
- 即使本机也校验 Host/Origin 和 WS Origin，写接口做请求来源保护；防止恶意网页访问本地 agent 服务。
- agent argv 仅从管理员配置读取，子进程不使用 shell=True；浏览器不能传任意可执行文件和 cwd。
- 文件读取限制在配置的仓库/notes/数据根内；规范化路径并检查符号链接逃逸。
- 渲染 markdown/工具输出视为不可信；前端安全处理 HTML，不能让实验文本变成脚本。
- 不把环境变量、密钥、含凭证的命令/diff 自动发送给模型；来源采集提供排除/脱敏及提示，不承诺识别所有秘密。
- SQLite 短事务、busy_timeout、有界重试；同步 SQL/重文件操作不阻塞 asyncio 主循环。
- 数据备份使用一致性备份方式，不直接只复制正在写的 .db 忽略 WAL；库、文件、notes、manifest 联合备份。跨资源一致性通过暂停写入或检查点协议取得，不是假设天然事务。
- vis doctor 输出磁盘可写、运行时 SQLite 版本、迁移状态、项目完整性、CLI 版本/登录/只读配置、失效路径、最后持久记录时间；不泄漏凭证。
- 基础可观测项：写入失败计数、最后持久水位、查询耗时、agent 进程数、回合错误、权限超时、WS resync 次数。

## 17. bird-text2sql 导入

先检查实际来源：本地 Trackio、wandb 在线历史、离线文件、训练输出目录还是自定义 JSON。当前项目里没有真实 bird 数据，不能假定现有样例能直接变成导入器。

导入要有 dry-run、来源 run 映射、幂等键、断点、逐 run 核对报告。保留原 step/timestamp/config/name，防止重新生成时间线；缺 git 信息显式 unknown，不用当前项目 HEAD 补造。

若源数据只保留了采样历史，则标明不完整，不能声称与完整 wandb 历史一致。验收至少比较 run 数、配置、每指标点数、首末 step、缺失值、抽样点、summary 和失败状态。

## 18. 后端实施顺序与硬验收

### S0：基线和风险 spike

交付：安全建立 fork、锁定上游、能启动同一 ASGI app + React、自定义 /health、测试框架；真实 bird 数据源调查。

必须验证：服务关闭时 SDK 正常 finish、并发训练写入/服务查询、上游删除/改名真实 run_id 行为、迁移与 route/lifespan 扩展点。ACP 另写最小一次提问/取消/授权探针，只验证，不先做聊天业务。

### S1：真数据 Runs（PRD M1）

实现：项目/来源/组、指标查询/目录/summary、run 详情/日志、revision/实时、导入。

硬验收：

- 原生 SDK 按约定兼容范围完成记录；不将特定训练框架接入或 import 转换作为产品目标。
- 关闭服务完成训练，启动服务后点数和配置完整。
- 新数据在已打开页面 5 秒内可见；多个 run/进程查询不丢记录。
- run 改名不改变地址；删除不产生残留业务子表。
- 未提交 diff 和无 git 的来源信息均如实展示。

### S2：可追溯的指标页（PRD M2）

实现：统一地址、页面/History、快照编译、一个 ACP 适配器、线程事件、权限、指标卡、analysis/evidence、vis CLI/skill。

硬验收：

- 实际回答不是脚本；刷选后实际发送相应选区和确定快照。
- 预览和发送内容块的 hash 一致；内容/选区变化不会复用错误快照。
- 刷新浏览器中途继续；断网重连事件无缺漏/重复。
- 服务重启保留记录，未完成回合标 interrupted，不假装 completed。
- 无人授权超时拒绝；迟到批准不能作用于新回合。
- 编造文件/行号/指标数值的产物被拒绝，agent 能看到错误修正。
- 同一步补写旧数据会触发过期；原分析输入仍可查。
- 地址测试覆盖 avg@1、斜线、百分号、Unicode、point/range/final。

### S3：想法闭环（PRD M3）

实现：notes/git、frontmatter/卡片、跨项目索引、进度聚合、存分析为笔记、agent 提案/diff/应用/撤销。

硬验收：外部编辑同步；并发编辑不覆盖；agent 不自动改人类区；删除目标后失效引用明确；完成一次真实“想法→实验→分析→结论”。

### S4：LLM 可观测性（PRD M4）

再实现 episode 索引、共享 Trace 查看器、sequence/segment、二进制 token 流、事后补写。复用地址/证据/查询权限，不重写 agent 层。元数据落库前确保二进制已提交，断电恢复清理未引用尾部。

## 19. 已确认的实施输入

用户补充确认：

1. 实际使用通常是远端训练、本机服务；第一版暂按训练和服务都在本地实现。这是阶段性简化，不是改变最终部署目标。采集层不得依赖服务在线；未来远端传输通过独立适配层接入，第一版不实现共享远程 SQLite。
2. ACP 适配顺序：**Codex CLI → Claude Code → OpenCode**。先验证 Codex 的真实可用版本和适配能力，再扩展其他 CLI。
3. 用户随后澄清：此前被记为 SSH 主机 `ximo_home` 的远端，**就是当前开发所在主机**。W&B Docker 与 bird 实验仓库都在本机，本轮直接访问本机只读 API，不再经过 SSH。允许选择性读取、导出代表性 run，不先全量迁移。

数据调查先只读确认部署、访问入口、项目与 run 摘要，再选择小样本。禁止修改 W&B 原始数据、重启容器、直接打包整个数据卷或把 API key 写入项目。具体项目、run、导出完整度在调查后记录。

此前从另一台客户端发起的首次只读调查结果（保留历史记录；这里的“服务器/远端”现在就是本机）：

- 本机 SSH 配置的实际别名是 `ximo_home_1`；`ximo_home` 本身无法解析。已通过前者连接。后续使用 `ClearAllForwardings=yes`，不重复创建配置中的端口转发。
- 运行中容器包括 `wandb-local` 和 `wandb-local-ingress`；镜像显示为 `wandb/local:latest`，尚未核实具体镜像版本。
- 服务器 W&B 入口为 `http://127.0.0.1:45873`，HTTP 检查返回 200；这不等于项目数据 API 已鉴权通过。
- 部署目录为 `/home/ximo/local_wandb`，有 `compose.yaml`、脚本和独立 `.venv`；系统 python3 未安装 wandb。
- 实验仓库在 `/home/ximo/Workspace/bird-text2sql-rl`，另有 `/home/ximo/archives/bird-text2sql-rl`。
- 尚未列出 W&B 项目/run、读取凭证或导出历史数据；未修改远端文件和容器。下一步优先使用部署已有客户端环境，经官方只读 API 枚举摘要，再小批量导出。

其余例如端口、空闲时间、默认并发都可配置，不需要为了这些阻塞 S0/S1。

## 20. 外部核对依据与限制

本次核对的是官方可见文档/代码，不是集成实测，也不声称 main 等于适合 fork 的发布版本：

- Trackio：trackio/asgi_app.py 的 app factory/extra_routes；trackio/run.py 的后台记录；docs/source/storage_schema.md 的每项目 SQLite/迁移；docs/source/environment_variables.md 的目录和可选本地存储模式。不同网页快照可能有差异，锁定基线后重新核实。
- ACP 官方 Initialization：协议协商、能力；Prompt Turn：取消；Tool Calls：权限。核对时官方导航把 v1 标为 Latest、v2 标为 Preview，因此以实际协商能力为准，不预设所有 agent 支持恢复方法。
- SQLite 官方 Write-Ahead Logging：同机约束、并发和 WAL 文件；不支持通过网络文件系统让多机器使用同一个 WAL 数据库。
