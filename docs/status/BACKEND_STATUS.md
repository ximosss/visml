# 实现与验收状态

更新：2026-12-12。以实际代码和测试为准，不代表[PRD](../product/PRD.md)的全部条目已按早期草案形式实现。

[文档索引](../README.md) · [系统架构与知识库](../design/ARCHITECTURE.md) · [后端指南](../guides/BACKEND.md) · [前端指南](../guides/WEB.md) · [开发入口](../development/DEVELOPMENT.md)。本文件含当前实现范围（第 1 节）、当前待办（第 6 节）和各轮验收历史（第 7–15 节保留历史记录，不覆盖过往事实）。

## 结论

**最新一轮架构重构、完整 Notebook 工作区落地与大规模性能优化见第 15 节；此前阶段历史记录见第 11–14 节。**

当前主线（基于 `29c8ede`）已完成从早期嵌入式 ACP/研究页原型到 **本地优先实验工作区 + 外部 Agent CLI 协作** 的演进：

- **外部 Coding Agent 边界清晰化（`9c057d5`）**：移除进程内嵌入式 ACP agent、研究页/冻结上下文/History/指标卡/笔记提案审批子系统与本机 `service.token` Bearer 鉴权（保留 loopback 绑定与 `Host`/`Origin` 校验）；统一通过 `vis` CLI（HTTP + `--offline`）与 [Vis-ML Skill](../../.agents/skills/visml/SKILL.md) 供外部 coding agent 直接调查实验并读写 Markdown 笔记/Idea（自动 Git 提交）。
- **完整 Notebook 工作区前端（`web/`）**：`Overview`、`Ideas`（多看板 Thought Blocks + 全局/项目 Notes 分栏阅读/实时编辑）、`Workspace`（`Metrics` / `Rollouts [Traces & Samples]` / `Artifacts`）以及 `#/p/{p}/view/{kind}` 动态多标签全部直连真实 `/api/vis/v1` HTTP/WS，并引入统一 4 层 Working Set、SwanLab 16 色调色板与分栏预览面板编辑器；旧 demo 源码已移除。
- **大规模性能与稳定性架构**：后端新增 `read_guard` 读写隔离与客户端断连取消、per-run 增量目录/聚合/mutation-safe 紧凑序列缓存、`vis_table_rows` 表格行级索引、只读 Episode 查询与 SSH 隧道心跳/重试；前端新增抢占式按需 `MetricScheduler`（`P0`/`P1`、有界 LRU、退避重试与按 run 增量刷新）。
- **最新离线门禁实测**（2026-12-12，Python 3.13.12 + Node 22.23.5）：`make ci` 全部通过——**906 Python tests passed（7 warnings）、50 Node tests passed**，Ruff、mypy（34 个源文件）、ESLint、TypeScript、本地文档链接与 Vite 生产构建均通过。

**个人实验的核心记录、查询、多模态表格/Rollout、Notebook 工作区与外部 Agent 读写已经可用；不能宣称完整替代 W&B 或已完成大规模高并发生产压测。** 本机多进程记录是 Vis-ML 的原生能力；仍不接入特定训练框架代替原生功能。

## 1. 当前实现范围

| 领域 | 已实现 | 仍有边界 |
|---|---|---|
| SDK | `init/log/finish`、resume/config/summary/reducer、disabled/退出码；本机 shared scalar/Table/媒体/Trace；显式 `log_episode`、`log_episodes` 与有界 `EpisodeWriter` | 兼容子集；shared 不支持远端、显式 SDK step 或重新开放已关闭 ID；Episode 仅支持本地 SQLite，后台写入器须在 run.finish 前排空 |
| 本地记录 | 复用 Trackio 后台写入与 `BEGIN IMMEDIATE` 事务，服务离线可记录；flush/失败计数/持久步数；SQLite 失败尝试 JSONL inbox | SIGKILL、断电、磁盘满不是零丢失保证；元数据扩展主要支持本地 SQLite |
| 来源 | 命令、commit、dirty、有限 diff、log 调用位置、追加式 resume 来源记录、shared producer 来源 | 未跟踪文件/子模块不是完整快照；混合代码来源的 run 不假装定义一致 |
| 查询与增量缓存 | config/summary 排序过滤分组、per-run 增量目录与 `vis_run_agg_meta`、原始分页、精确统计、EMA、保极值降采样、源定义横轴、producer 筛选、mutation-safe 紧凑序列缓存、`read_guard` 并发隔离（metric=4 / heavy=2）与断连取消 | 跨版本并发写回缓存存在竞态风险需优先加固；`max_points > 512` / range / raw / smooth / producer 绕开紧凑缓存；单 run 首次冷扫描与大积压回退成本仍明显 |
| 表格、媒体与 Rollouts | `trackio.Table` 与独立媒体归一化为 `MediaRef`、独立的增量行级索引、Trackio Trace 适配与追加快照分页、`tables/catalog` 与 `tables/query` 通用过滤/排序、只读 `episodes/query`（多模态 `ContentPart[]`、`reward_components`、`scores`、文本 `tokens`、数值 `streams`）、安全媒体读取 | 暂不为尚无通用标准的 UMM 引入张量/交错 token 协议；媒体受 64 MB 与扩展名白名单限制 |
| run 组/对比/布局 | 多对多成员、批量增删、目标方向、replicate_key、SDK 自动入组；原始点种子聚合、样本标准差与 run config/代码/指标对比；Runs 布局与自定义面板/分组/隐藏/颜色覆盖 CAS 持久化 | 聚合要求可信同口径、不同种子及一致非种子配置；仅精确公共 x，不插值，不证明显著性；参数敏感度未做 |
| 实时同步 | 数据库单调时钟/per-run revision、`workspace.changed` 内容摘要、WS 15 秒 `ping` 心跳、SSH 隧道与远程客户端细分超时/瞬态重试、前端退避与按 run 增量刷新 | WS 仅为通知机制；每个连接独立轮询尚未合并为项目级单轮询；大规模高并发实时压测未完成 |
| 笔记、Idea 与 Agent 边界 | `<data_dir>/notes/` 纯 Markdown 直接读写/重命名/删除（自动 Git 提交、可选 CAS）；多看板 Thought Blocks（Board/List/Lineage）、孤立 run 谱系与 `related_cards`/`related_notes` 关联；外部 Agent 通过 `vis` CLI（HTTP/`--offline`）与同步的 `SKILL.md` 协作 | 已移除进程内 ACP、嵌入式研究页、指标卡提案与审批流；搜索读取时构建，无常驻 watcher |
| Notebook 前端 | 完整 `web/`：FrontPage/Overview、Ideas/全局 Notes（分栏阅读/实时编辑）、Workspace（Metrics / Rollouts [Traces & Samples] / Artifacts）、4 层 Working Set、SwanLab 16 色调色板、`PanelEditorDialog` 缓存预览、抢占式按需 `MetricScheduler`、动态 `#/p/{p}/view/{kind}` 多标签、i18n 与明暗主题 | 生产部署仍需同源反向代理 `/api/vis/v1`；Vite 存在大包提示；浏览器端到端验收单列，不混入默认 CI |
| 地址与生命周期 | `vis://`（run/group/metric/config/table/episode/note/idea/code，含移动多跳重定向）；改名/删除扩展清理全部缓存与索引表；离线跨项目 run 移动（pre/post images + journal + roll-forward + 准入锁） | 移动仅本机规范 ID，需停服务/全部 writer 并清空 inbox；有依赖项目禁止直接删除 |
| Artifact/Registry | 保留上游本地引用/版本/别名/血缘；Vis API 与 Workspace Artifacts 视图只读展示 | 未做模型×数据集矩阵、磁盘清理或 W&B artifact 文件迁移 |
| 部署/运维 | 单 worker/`service.lock`/loopback/`Host`+`Origin` 校验（无本机 `service.token`）；诊断、离线全目录备份/原子恢复、单项目包、流式 JSONL 导入任务与本地资源 manifest 导入 | 仅面向可信本机个人使用，不开放公网；远程访问须走 SSH 隧道或受保护反向代理；非在线跨文件快照 |

## 2. 本机 W&B 实测：不是 demo 数据

用户澄清的“远端”就是当前机器。本次通过本机既有 W&B 客户端及 `.netrc` 鉴权，只读访问 `127.0.0.1:45873`。没有修改 W&B 数据、重启容器、打包数据卷或把凭证写进仓库。

发现 5 个项目；选择 `ximo-lee/bird-text2sql-rl` 的两个代表性 run，保存在 `~/.vis-ml/`，不是仓库样例目录：

| 源 run ID | 名称 | 历史记录数 | history 键数 |
|---|---|---:|---:|
| `0858bb6b0573a77a` | `bird-revisql-qwen3-4b-promptfmt-v3-smoke2-20260913` | 31 | 1,574 |
| `a23601626ef37792` | `bird-revisql-qwen3-4b-promptfmt-v4-pilot40-20260913` | 33,569 | 2,107 |

逐行比较导入的完整历史（不是绘图采样）、配置、summary、tags、名称、指标定义，两个 run 均通过；重复导入跳过，不重复写点。修改后导入和非导入 ID 冲突保护另有测试。

实际发现并处理的差异：

1. `_step` 是源 W&B 记录序号，不是训练步。原指标有 `prime_step`、生产者 step、elapsed time 等轴定义，已单独保留并支持 `x_axis=defined`。
2. 真实键与 demo 不同。例如 `train/agg/effective/agent/reward/mean`，不是 demo 的 `train/reward/effective/mean`。
3. 实测 reward 有负值，**不能直接复用 demo 的“奖励仅 0/1”指标卡**。具体计算仍需依据真实代码/版本生成并审核。
4. 这批源 run 没有可验证的历史 commit；保留 unknown，未用当前仓库 HEAD 补造。
5. 一个完整 run 的 JSON 导出接近 1 GB，两份导出及 SQLite 合计约 1.9 GB。导入器已能处理该样本，但仍是整 run 内存加载，不是流式大规模迁移器。

实际查询案例：`eval/revisql-bird-platinum-validation/effective/agent/avg@1`，按声明横轴选 300–450，共 8 个原始点，均值 `0.7529987373737373`。这些是链路验收数据，不是“方案更好”的实验结论。

## 3. 真实 ACP 与证据链

已用本机已登录 Codex 完成真实回合：读取上述冻结选区，流式回复了点数、均值、首末值与代码版本限制。不是脚本回复。

- 适配器 `@agentclientprotocol/codex-acp 2.7.0`，按一周前日期安装并锁定；已验证系统 Codex 0.153.4 和适配器自带 0.166.0。
- Python ACP SDK `0.12.1`，协商协议 1。
- 实测发现并修复：并发通知回调的线程池落盘可能打乱文本块；现用 FIFO 锁序列化，并用连续 30 块协议测试回归。
- 完整 Vis-ML 发送文本由编译阶段冻结；测试协议端计算实际收到文本的 hash，与预览 hash 相等。
- 超时拒绝、一次性批准、迟到批准、取消、重启 interrupted、权限范围均有自动化测试。权限/取消的所有异常分支并未逐个在真实云端 agent 上实测。
- 已由服务校验上述均值并创建一份集成分析，以及一个**尚未应用**的笔记提案；未改写人类笔记。
- 本轮再次启动真实 loopback HTTP 服务查询上述历史数据：declared-axis 300–450 区间仍为 8 点，均值 0.7529987373737373；默认无 agent profile，验证后服务已关闭。

本机已有 `agent-profiles.local.json`（git 忽略，无密钥），可运行：

```sh
.venv/bin/vis serve --agent-profiles agent-profiles.local.json
```

默认 `vis serve` 不启用 agent。实际临时验证进程已回收。

## 4. 与 W&B 接近到了什么程度

### 已有实证的核心能力

- 本地 scalar/config/summary 记录，单进程 run 恢复与终态。
- 多进程记录不同 run，以及按明确角色约定记录同一个本机 shared run，均与服务离线解耦。
- local/self-hosted SDK 不为获取用户名访问 HF；来源采集失败不阻断记录（包括 `-Werror`）。frontmatter 日期可 JSON 序列化，循环/过量 aliases 拒绝，空 groups 不会令笔记列表崩溃。
- 查询/筛选/排序/比较所需的后端数据，不依赖 W&B dashboard。
- 时间、声明 step 轴、原始数据与采样视图分离。
- 复用并回归验证的 Artifact、Registry、Trace、console 基础。
- Vis-ML 自己的研究工作区、真实 agent、冻结证据和笔记提案，这部分不是 W&B SDK 的兼容项。

### 原生多进程能力与边界

多 producer、角色分离、来源记录、指标聚合和恢复直接由本项目 SDK/存储实现，不通过特定训练框架的监控器或私有 API。验收使用自身 SDK、领域服务与真实本机子进程，不以第三方框架源码契约代替产品功能验收。

本机 shared 实测用 3 个真实子进程写同一个 run，90 条记录的存储 step 唯一，summary 均值/min/max 正确，primary config 未被 secondary 覆盖，finisher 提前结束也不会提前标全局完成；点保留 producer_id，支持按 producer 取数。崩溃、替换、重复 primary、缺 finisher、恢复 inbox 来源保持另有测试。另验证同一 producer 并发 metadata flush 不重复累计、相同值再次 log 仍更新 last summary、已完成时间戳不随 reconcile 漂移。

shared 的规范是：primary 拥有 canonical 配置/名称；其他 producer 保存自己的配置；标签唯一；summary 合并而不是全量覆盖；定义冲突拒绝。显式 `log(step=...)` 与跨机器 transport 仍不支持；本轮已补 Table/媒体/Trace，见第 11 节。终态按每个标签最后一次尝试判断，旧 interrupted 记录保留。已关闭 shared ID 不作为新任务重新打开。

未修改外部实验仓库或其虚拟环境，也没有运行完整 GPU 训练；外部框架的依赖、启动器和 workspace 不属于本项目的接入工作。

另外：通用 trackio 没有模块级 `wandb.run`；完整 `Api()`/Mongo 风格查询、W&B sweep/云同步、报告/工作区和全部媒体语义不在兼容承诺中。超参搜索、多人账号、云托管本来就不是产品目标。

## 5. 验证与可复现

2026-11-25 移除专用适配器后，在冻结依赖环境（Python 3.13.7）重新执行：

- 当前扩展回归 96 项，不包含已删除的适配器/monitor 源码测试；保留原生 shared restart 测试并新增原生命令参数回归。
- 与选定上游记录、存储、Trace、Artifact、Registry、console、鉴权、路径安全和 fragments 测试合并：**370 passed**（上游 274 + 扩展 96，49.76 秒）。数字恰与旧验收相同，但测试组成已变，以上为实际重跑结果，不沿用旧报告。这不是上游全测试库。
- `ruff check visml tests/visml` 通过，`git diff --check` 通过。
- 已重新构建 wheel，检查不含专用 integrations/bootstrap、SDK 环境钩子或 CLI 入口；原生 shared 模块保留。CLI 原生命令参数解析及已删除命令拒绝检查通过。发行版本为 `trackio 0.45.1+visml.0.1.0`，上游基线仍为发布标签 0.45.1。

测试覆盖源失败的 inbox 恢复、同一步历史修改触发过期、删除再导入不能复用旧 revision、resume 代码来源追加保存、刷选按自定义轴取数、预览/实际发送一致、外部编辑 CAS、符号链接逃逸、并发开页与事件编号等。

不等价于：断电测试、长时间 soak、浏览器前端验收、多机网络故障测试，或所有 agent 的权限安全审计。

### 2026-11-25 审查修复（分支 `fix/shared-state-and-evidence-staleness`）

- 普通 SDK 模式不能接管运行中或已关闭的 shared ID；初始化改名前检查，注册事务内再次检查，模式冲突不被非致命告警包装器吞掉。
- shared 提交日志前刷新 run 级定义，单个 producer 声明时保留完整定义集合；metadata flush 使用与 summary/stats 同锁捕获的定义快照。
- 指标查询冻结有效横轴定义，分析检查定义变更；旧的 defined-axis 快照没有该信息时保守标为过期。查询缓存版本已提升，避免复用缺字段的旧响应。
- 新增 `tests/visml/test_review_regressions.py`，共 6 个回归用例（含运行中/已结束两种 ownership 情况）。Ruff、语法编译和 `git diff --check` 通过；用临时 SQLite、实际领域服务和提取的实际 `Run.log` 方法完成依赖替身验证。
- **该次审查当时未执行完整 pytest**：当时 Python 3.13 目标缺失，只做了依赖替身验证。之后本次清理确认 Python 3.13.7 环境可用，并已重跑上述合并回归；不能将当时的替身验证与本次 pytest 混为一谈。

### 2026-11-25 方向纠正

- 用户明确只需要参考功能，不需要接入 prime-rl。专用 CLI、内存 import 转换、W&B facade、sitecustomize bootstrap 与来源环境钩子全部删除；不再以该框架兼容性作为产品验收标准。
- 删除对应测试，通用的崩溃 primary 替换测试迁至 `tests/visml/test_shared_restart.py`；原生 shared、指标/来源与研究能力保留。外部实验仓库、虚拟环境和 W&B 源数据均未修改。
- 当前代码和重新构建的 wheel 均不含这层接入逻辑；后续按产品需求建设原生能力。

## 6. 当前剩余事项

当前主线已通过正式离线门禁（见第 15 节）。下列技术边界与待办明确保留，不用单机离线测试冒充高并发生产压测或全部未来能力：

1. **跨版本并发缓存一致性（P0 优先）**：`tracking.py` 紧凑序列缓存的增量/全量写回在跨版本并发乱序时需在写事务内核对基准版本、轴定义与 mutation 序号，防止旧版本覆写新缓存或混入不一致统计；前端 `useWorkspaceMetrics.ts` 需按服务端实际水位单调提交、拒绝过期响应。
2. **大项目冷读与积压路径优化**：改善单 run 首次宽表提取、大积压（超过 2,000 行）回退重建以及进程 LRU 内存占用（按最新覆盖与字节预算约束）；评估合并多 WS 连接为项目级单轮询，以及 `runs/query` 按变更增量刷新。
3. **核心模块拆分与可维护性**：`visml/tracking.py` 与 `web/src/features/runs/RunsView.tsx` 体量偏大，后续拆分为更独立的缓存发布/查询/工作区状态模块并补齐确定性对照回归。
4. **真实高并发与长时验收**：真实浏览器在大项目（百级 run、多活跃 writer、多标签页）下的实时追赶延迟（P50/P95/P99）、长期 soak、GPU 训练、断电/磁盘满与非合作 writer 故障验证。
5. **W&B 资源迁移与后续 P2**：W&B 媒体/日志/产物自动下载与上游 Registry 整体迁移未做（当前资源导入要求显式本地 manifest，产物仅登记引用）；P2 包括参数敏感度、模型×数据集矩阵、磁盘/历史 journal 自动 GC、远端 transport 等。仍不增加特定训练框架适配层。

## 7. 开发基础设施（2026-11-26）

- 规范集中到 `AGENTS.md`，Claude/贡献/测试/发布文档不再保留冲突入口；`DEVELOPMENT.md` 说明完整工作流。
- 根 `Makefile` 固定 install/dev/check/test/ci；每任务分支一个独立 worktree，提供安全创建/绑定检查/fast-forward 集成/拒绝脏或未合并删除。main 保留主目录。
- 独立 editable 虚拟环境与 web 依赖；开发数据/端口隔离，拒绝共享 .venv 链接和指向其他 checkout 的安装元数据。
- Ruff、mypy 渐进式检查、ESLint、TS7 checker、Node 纯函数单测及 Vite build 已接入同一命令；类型检查发现的 run artifact 接口参数错误已修复并补回归。
- 本地 pre-commit 验证任务目录、staged 敏感文件及静态检查；pre-push 只接受当前干净 HEAD，运行 CI 后复核快照；不会自动 commit/push。
- 版本单一来源、安装元数据与锁检查、本地 fork 后缀 bump/失败回滚；动态 editable 锁无 version 字段时也支持，UV cache-keys 包含版本文件。
- 新 CI 对 main push/PR 分后端/web jobs，调用相同 make 入口；15 个上游发布/云/特权 workflows 原样归档禁用。

本轮实际执行：独立任务目录 `make install`、`make ci` 全通过；Python **433 passed**（274 上游 + 97 Vis-ML + 62 基础设施，13 warnings），前端 **9 tests passed**；Ruff/mypy/ESLint/TypeScript 与生产构建通过。Node 22.23.5 与本机 Node 24 均验证前端检查/测试/构建。后端和 web 开发入口均有真实 HTTP 启停 smoke，未触碰真实数据。另用临时 Git 项目与真实 uv 验证 fork version bump 不改变 fixture main。

边界：仍有 Vite 大包提示；未声称全上游类型化、全浏览器/GPU/云端测试。当前没有项目 origin，GitHub CI 与远端 main required checks 尚不能在本地宣称已生效；配置自己的 origin 后需首次 PR 验证和仓库保护设置，见 `DEVELOPMENT.md`。这些是基础设施验收，不代表产品功能缺口已补完。

## 8. 基础设施审查修复

针对 `a8a4bb5` 的四项审查问题已修复：

1. 默认 pytest 子进程不再继承 TRACKIO_*/VISML_*/WANDB_* 的地址、鉴权、模式或其他配置；清理 Space/HF 凭证与代理后再注入测试目录与离线配置。真实 SDK 子进程对继承的 loopback canary 服务零请求。
2. worktree 删除、集成和失败 checkout 清理前只读检查 index 标志，拒绝 assume-unchanged/skip-worktree 及组合，即使没有可见修改；不自动清除标志，隐藏修改文件被保留。
3. staged 凭证扫描纳入类型变化 T，验证符号链接转普通文件的 index blob，工作树擦除凭证不影响拒绝；不读取链接目标。
4. 锁版本 fixture 统一使用 installed=False，单独 mock 安装元数据做正/负测试；fixture 0.1.0/0.1.1 均覆盖，并在模拟宿主安装 0.1.1 下复跑 6 项通过。

本次环境可用 Python 3.13.7、Node 24 与 `~/.local/bin/uv`；已实际重跑 `make ci`，**477 Python tests passed**（13 warnings），**9 Node tests passed**，格式/Ruff/mypy/ESLint/TypeScript 与构建通过。不是沿用上一轮 433 的结果。远端 CI/分支保护仍未声称启用；真实 W&B 与外部实验数据未修改。

## 9. 仓库与文档归类

- 自有需求、设计、实现状态、开发/发布/上游集成记录与后端指南已分别放入 `docs/product/`、`design/`、`status/`、`development/`、`guides/`；会话素材放在 `docs/assets/`。本文仍是实现状态和待办的唯一文档，不在根目录留重复版本。
- 根 README 改为 Vis-ML 简明入口，全部分类见[文档索引](../README.md)。标准 agent/贡献/安全入口与根许可保留。
- Trackio 核心、包内前端/模板、版本文件、打包配置、上游选定测试及 `docs/source/` 保留原路径；没有把实际运行依赖当成旧备份删掉。
- 上游 changelog、安全政策归入 `docs/upstream/`；根安全入口明确 fork 边界，不冒用上游受理承诺。Changesets/pnpm/旧打包脚本整组退役至 `archive/upstream/release-tooling/`，旧计划稿归档。详情见[上游材料清单](../upstream/README.md)。
- 可选 examples/contrib/autonomous-experiments 本轮不执行、不删除；不是当前默认产品能力，后续裁剪需独立处理路径依赖。
- 新增离线本地链接检查，接入 make check/CI 与纯文档提交门禁；不宣称检查上游特殊构建语法或所有锚点。增加目录布局和文档测试。

本轮实际 `make ci`：**509 Python tests passed**（13 warnings）、**9 Node tests passed**，Ruff/mypy/ESLint/TypeScript、本地文档链接与构建通过。另成功构建 backend wheel + sdist，检查原生包/版本源/根 README/许可仍在，并从生成的 sdist 重建 wheel。构建显式跳过上游 frontend，不把此结果称作完整 dashboard/UI 验收。

## 10. 初始沙箱阶段记录（2026-11-26；已由第 11 节收口）

2026-11-26，在独立 worktree 的 `feat/backend-completion` 开发；main 未改动，不新增特定训练框架适配，也未访问真实 W&B/实验数据。

### 已写入的实现与回归用例

- **Idea 研究闭环**：`visml/ideas.py` 解析真实组/run 地址，去重汇总状态与进度；只有明确目标才给百分比。提供跨项目来源、失效引用、卡片属性 CAS、防父关系环、谱系/孤立 run、文件树、全文搜索和待审提案列表。维护属性提案只允许 status/conclusion/groups/runs/parent/target_steps，保留人写的身份、标题、假设和正文；应用时重验引用和图关系。
- **维护会话与上下文**：`maintenance.py` 保存项目/Idea 会话，不伪造指标页；复用真实 ACP 回合、事件、权限、取消与冻结 prompt。`context_index.py` 提供 `@` 搜索、历史代码地址、指标笔记反向引用与关联 Idea。`subscriptions.py` 提供可重建的内容 revision，WS 增加 workspace.changed，包含外部 Markdown 和待审提案变化。没有引入常驻 watcher 或声称跨文件原子快照。
- **指标卡**：严格校验四段/引用；逐 run 依据历史引用文件 hash 选适用卡，未知/dirty/混合来源不假装可验证；历史片段可读。分析保存选卡回执、默认笔记/Idea hash 与 run 范围，返回新增记录/存储 step 差值，仍不证明因果或统计显著性。
- **笔记撤销与恢复**：审核应用串行检查 proposal 状态，精确 after-image 支持文件已写但状态未提交的重试。新建笔记的撤销产生待审删除提案，删除 CAS/不跟随链接，保留私有回执；删除后恢复也是待审提案，不直接删除或 git reset。异常竞争可能留下需人工检查的归档，暂未自动清理。
- **流式导入**：`import_jobs.py` 支持 JSONL 元数据＋逐行 scalar、事务级 checkpoint、幂等恢复、输入 hash、限制、取消、失败报告与源/ID 保护。`imports.py` 导出逐条写；旧 JSON 可两遍有界内存转换。CLI 显式登记路径，HTTP 仅列表/详情/取消。保留旧整 run API；媒体、产物、console 和结构化历史迁移未实现。
- **离线备份**：`backup.py` 对整个 data-dir 做 SQLite backup/integrity、服务/活跃 SDK 检查、源树稳定性验证、manifest/hash、敏感文件排除与安全恢复。原子不覆盖并同步发布目录；不是单项目导出、不是在线快照，恢复原子发布支持 Linux `renameat2(RENAME_NOREPLACE)` 与 macOS `renamex_np(RENAME_EXCL)`。已记录到 config/笔记/日志的秘密不会被自动内容脱敏。
- **Episode/token 后端**：`episodes.py` 提供不可变原生记录、采样身份幂等、筛选/排序/分页、消息/工具结果、奖励分量、文本 token 任意数值流与同题跨 run/step 比较；`visml.log_episode` 是显式同步本地 API，默认失败不抛出以免打断训练。新增迁移 6；删除 run 清理 episode 和导入任务。**未做浏览器查看器**，不是完整 M4 验收。
- **补充完整性修复**：删除扩展兼容未迁移旧库，失败时回滚事实表；日志目录清理使用不跟随链接的目录 FD，避免删到另一个 run。未完成导入不能被 SDK 接管；legacy 与 job 双向保护 source/run ID。项目最近打开单独持久化，不污染分析项目元数据。

API、CLI 与 skill 已同步；用法见[后端指南](../guides/BACKEND.md)。新增测试涵盖领域服务、HTTP 契约、真实 stdio 协议测试的维护会话、SDK 记录、并发/中断/路径安全和旧 schema 迁移；**这些 pytest 本轮尚未运行**。

### 本轮实际验证与阻碍

- 当前可执行 Python 是 3.10.12；既有 3.13.7 虚拟环境链接目标不可用。uv 缺失，系统 Node 20 不满足项目版本要求。`make install` 和 `make ci` 均在缺 uv 处失败。
- 已尝试用户级官方工具下载：既有 loopback 代理拒绝连接，移除代理后外网 DNS 失败。没有改系统、降低 Python/Node 门禁、刷新锁文件或共享其他 worktree 的 editable 环境。
- 独立 Ruff 可执行文件完成格式与 lint；Python AST、本地文档链接、CLI 参数解析及 `git diff --check` 可执行并检查。另在临时 SQLite/真实 Git/文件目录下运行领域冒烟，部分使用 Trackio 路径/schema 替身；**这些只是局部诊断，不等于正式 SDK、HTTP、pytest、mypy 或 make ci 通过**。
- 因统一 CI 未通过，按规范未 commit、未集成 main、未 push；也未沿用此前 509/9 的结果宣称新增功能已验收。

### 当时待办（当前以第 6 节为准）

1. 恢复冻结依赖的 Python/Node/uv 环境，运行 `make install`、`make ci`，修复正式测试/类型检查发现的问题，逐批审查提交后再 fast-forward 集成。
2. shared media/Table/Trace 继续明确拒绝：不能仅去掉 SDK 检查；还需验证文件并发、生产者关联、API summary 不受媒体污染及恢复路径。本轮未启用未验证方案。
3. 真实代码指标卡生成、维护提案和新导入/恢复功能的人工端到端验收；长期取消/崩溃压力、运维诊断和完整媒体/日志/产物迁移仍未完成。
4. 单项目筛选导出、其余 agent CLI、原生 session 恢复等剩余 P1/P2 不因新增模块自动变成已实现。前端与 Episode/token 查看器仍另行接线与验收。

## 11. 正式后端收口（2026-11-27）

环境恢复后，在独立 `feat/backend-completion` worktree 执行冻结依赖的 `make install`，并修复正式检查发现的类型收窄、manifest 类型校验、WS 多事件分发等问题。核心实现已提交为 `5fdb0f5`；不涉及真实 W&B/外部实验数据、GPU 或前端改造。

### 本轮补齐

- 第 10 节中的 Idea、维护会话、逐 run 指标卡、流式任务、Episode/token、备份均跑了实际测试，不再只依赖替身诊断。新增迁移 6/7，旧 schema 回归保留。
- 本机 shared 原生媒体、嵌套 Table/Trace 复用 UUID 文件和 `log_id`/producer 关联；三进程验证文件不冲突、Trace 父子可读、inbox 恢复且 scalar summary/reducer 不被媒体污染。
- run 配置/历史代码/指标差异及种子组原始点聚合；布局 CAS；图上评论 CRUD/CAS 与冻结默认上下文；显式笔记数值核验；代码/指标/Episode 导航链与历史对话提取式摘要引用。
- 回答/分析保存为笔记时，数值必须有冻结读回执或明确 binding；包含精确 count/百分比/step 区间。歧义、舍入或派生算术不臆测，默认返回未完成报告而不保存；显式放行会把警告和完整核验回执写入待审提案。没有把自由聊天包装成经过验证的因果结论。
- 超预算上下文都有可解析的冻结 block 地址；原生 ACP v3 预览冻结 native/fallback 两份文本及 hash，按真实 load 结果选择，不重拼提示、不把回放当新回复。配置变化会使旧 session receipt 失效。原生恢复、失败降级、切 profile、权限、usage 和有界队列/关闭 stress 通过真实 stdio 协议测试。
- 单项目包与全目录备份分开：保留项目数据库/笔记提案/历史/媒体/捕获日志/资源 CAS，报告外部引用，不携带其他项目数据库或服务凭证；支持新独立目录恢复。移动后保留的源路径媒体也按真实引用纳入目标项目包。
- 本地资源 manifest 导入：日志/媒体 bytes 校验、内容寻址、来源、精确 record/log 绑定与产物引用元数据；HTTP 只按 opaque ID 下载且禁 MIME sniffing，不接受任意服务器路径。
- **离线 run 移动**：源/目标克隆、持久 pre/post images、prepared/committing journal、逐文件发布与 fsync、启动自动恢复；连接生命周期准入阻止半移动读写。规范 run ID 保持不变；冲突、活跃 writer/import/agent、未恢复 inbox 均拒绝。研究页/冻结证据及原始文件保留并明确报告；Artifact producer 以不可变映射保存。
- 旧 run/config/metric/Episode 地址可多跳解析，循环受限。SDK/两种导入/原始恢复写入均不能复用旧身份；删除移动终点后保留身份预约，防止旧地址指向新实验。项目删除、备份、导出和诊断也纳入准入；有历史别名/媒体/产物依赖的项目禁止直接删除。

### 确切验收结果

- 实际 `make ci`：**973 Python tests passed，15 warnings；9 Node tests passed**。Ruff 格式/lint、mypy（40 个源文件）、ESLint、TypeScript、文档本地链接和 web production build 均通过；Vite 大包提示仍在。
- 测试覆盖真实 SDK、本机多进程、SQLite、文件、真实 stdio；移动在每个发布边界终止实际子进程并恢复，含二次恢复被中断、malformed journal、读写准入、导入/删除/地址/项目包联动。HTTP 契约使用 TestClient，不假称浏览器验收。
- 离线构建 wheel + sdist，并由 sdist 构建 wheel；检查 37 个必需后端文件/skill 均入包，未带本地凭证或数据。没有新增依赖或无约束更新锁。
- 没有重跑真实云端 agent（用户断网），没有外部训练/GPU验收或远端 CI/分支保护生效承诺。默认测试仍不需要这些环境。

本后端轮仍不是完整 W&B 全 API、在线跨文件事务或云服务；后续前端增量见第 12 节，当前保留事项见第 6 节。

## 12. Runs / Overview 真实 API/WS 与浏览器验收（2026-11-27）

在独立 `feat/web-real-runs` worktree 实现；运行和可选复核脚本见[前端指南](../guides/WEB.md)。不增加框架适配或依赖，不改 W&B/外部 bird 实验环境。

### 接线范围

- 默认入口 `LiveApp` 不加载样例 store、脚本 agent 或模拟增长定时器。项目列表、Overview 元数据/状态/来源/组成员计数、真实 run 列表与详情均来自后端；未知代码版本不补造。
- API 客户端按真实 POST `/runs/query` 契约分页获取 run；指标目录搜索真实键，按选中 run/metric 查询。默认声明轴、无平滑，每 run 至多 500 展示点，区分原始数、采样与完整选区统计；可选 step/record/timestamp 与包含端点区间。
- Vite 同源 HTTP/WS 代理跟随 worktree 默认端口，可显式覆盖后端地址。token 只保留内存，WS 首消息鉴权、不进入 URL；鉴权失败明确显示。失效通知合并重拉，查询取消/过期响应保护，断线退避重连与手动重试。
- 浏览器重启验收发现闲置 WS 只写不读会漏掉断开，令 uvicorn 退出卡在后台任务、持有 service.lock；现用独立接收任务监听断开，统一取消并 join 轮询/接收任务。新增真实 uvicorn 子进程和 socket 关闭/取消/发送失败/意外异常回归，不以强制退出超时掩盖泄漏。

### 本次真实 W&B 读取

使用既有 `/home/ximo/local_wandb/.venv` 的 `wandb.Api` 与已有 `.netrc`，只读访问 `http://127.0.0.1:45873`。没有 login/init、源端写入、容器重启或外部环境安装。

- 重新读取 `ximo-lee/bird-text2sql-rl` 的 `0858bb6b0573a77a`、`a23601626ef37792`；名称、config、summary、tags、finished 状态及最后历史 step 30 / 33568，均与已有导入后通过 HTTP 返回的数据精确一致。
- 对 pilot40 的 `eval/revisql-bird-platinum-validation/effective/agent/avg@1`，重新 `scan_history` 读取该键及 `prime_step`，全部 **70 个 (x,y) 点逐点等于 API 的 defined-axis 响应**。
- 另核对真实奖励 `train/agg/effective/agent/reward/mean`：smoke2 有 2 点，pilot40 有 1,336 个唯一源记录，含负值。过滤键的 W&B `scan_history` 实测重复返回 `_step=9000` 一次；按 `_step` 核对该重复完全相同、去重后与 API 原始点集合一致，均值在浮点累加容差内一致，不将重复传输计为新记录。
- 本次没有重扫近 1 GB 的全部历史键；全量历史导入比较是第 2 节的历史验收。本次不将 70 点复核冒充所有历史重新导出。

### 浏览器与实时实测

由真实 `~/.vis-ml/bird-text2sql-rl.db` 做 SQLite backup 到任务目录 `.local/browser-data`，启动自己的 loopback 后端及 Vite 代理；未修改原 `~/.vis-ml` 或 W&B。Playwright 使用本机已有 Chromium，无新增项目依赖。

- 浏览器验证两个真实 ID、**31 / 33,569 行**、Overview **33,600 行**、pilot40 详情/配置/summary、70 点曲线与 `prime_step` 轴；错误 token 有明确失败状态，正确 token 能恢复。
- 浏览器比较真实奖励曲线：smoke2 展示 2/2 点，pilot40 展示 500/1,336 点并标记 minmax；负值最小值及完整原始均值与源端去重结果一致，不套用 demo 的 0/1 假设。
- 浏览器设置 declared-axis **300–450**，显示 **8 点**，精确统计均值 **0.7529987373737373**（常规表格显示 0.752999）；截图与结果保存在忽略的 `.local/`，不提交实验数据。
- 只在隔离副本创建独立原生 SDK run；浏览器不点刷新即从 2 个变为 3 个 run。选中测试指标后 resume 追加一点，曲线自动从 3 点变为 4 点；没有给导入 run ID 写假点。
- 实际停止自己的 Vis-ML 测试服务，浏览器进入 reconnecting；正常退出释放锁后重启服务，自动恢复 live 并重拉；Overview 与浏览器返回导航通过。验证 token 不落 localStorage/sessionStorage，无浏览器页面异常。
- `web/tests/bird.browser.cjs` 已在该隔离副本实际执行通过；它是显式真实数据验收，不混进默认离线 CI。W&B 导入不是常驻同步，源实验的后续更新仍需显式导入。

### 正式门禁与保留边界

本轮实际 `make ci`：**982 Python tests passed，15 warnings；21 Node tests passed**。格式/Ruff/mypy、ESLint/TypeScript、文档链接与生产构建通过；Vite 大包提示仍在。新增离线客户端回归覆盖真实 POST 分页契约、路径编码、Bearer、错误/取消、WS 鉴权、退避重连和清理；新增开发端口代理一致性回归。浏览器验收按上述独立实际执行，不将 mock 测试称作 UI 端到端。

第 12 轮结束时仍未接真实 agent/指标研究页、History/Idea、Episode/token 查看器；后续指标研究与 History 见第 13 节。Overview 只读，不宣称完整 M1/全部 PRD 交互均已验收。默认 CI 不需要 W&B/浏览器/云凭证，浏览器实测不代替长期高频写入 soak 或全部浏览器覆盖。

## 13. 指标研究、真实 agent、待审笔记与 History（2026-11-28 UTC）

在独立 `feat/live-research-page` worktree 实现，运行方式与显式可选验收脚本见[前端指南](../guides/WEB.md)。沿用冻结依赖，无新增包；W&B 与外部 bird 实验仓库只读。

### 接线与安全边界

- Runs 的 **Open research page** 将真实 run 集合、指标、横轴和区间保存成持久页。复用 open 页，closed 冲突明确选择恢复旧线程或创建独立线程；复用/恢复后单独 CAS 更新所选视图。
- 研究页区分当前曲线与冻结证据，支持服务器全序列 EMA、真实轴/选区、CAS 保存与外部 revision 冲突。刷选保留小数和负值，不将声明轴误作存储 step。数值输入是稳定草稿，必须 Set bounds 后才能保存/编译，避免边输入边覆写或悄悄发送旧区间。
- 后端 profile 列表、精确冻结 prompt 预览与 hash、v3 native/fallback 两分支均有真实 UI。发送只交 snapshot ID 和稳定 request key，不重拼文本；编辑使预览失效，网络返回不确定时只能重试原发送。
- HTTP 事件分页与 WS thread seq 补齐/去重，显示真实文本、工具、权限、实际 usage 和终态；权限一次性/超时提示，显式取消。页面切换、刷新、重连不把旧事件当新回答，迟到通知不能把终态改回运行中。WS 通知合并后更新当前曲线，不改写冻结快照。
- 已完成回答先做严格数值预览；未完成/歧义不冒充保存。用户填写明确 bindings 后，服务核对冻结 count/mean/点等；成功仅创建 proposed 笔记，展示 ID、diff 和 before/after，不自动审批/应用或放行未核验内容。解析器只核对识别到的数值，不解释中文数词，也不证明散文或因果结论。
- History 列出具体页 ID/时间/revision，确认关闭、恢复原页/线程。等价新页已打开时明确冲突并可跳转，不替换旧线程；后台刷新不会抹掉人正在确认的动作。删除和提案审批/再次查询仍走 API/CLI，未制作浏览器审批/删除页。
- 同时修复后端并发边界：关闭先提交 CAS，再取消已准入回合；过期 close 不产生取消副作用。turn admission 在 SQLite 写事务内再次检查页/session 状态与 revision，防止关闭和排队竞态；不跨 await cancellation 持有写锁。
- 首次完整 CI 暴露已有的启动重定向读取偶发 storage_busy：在线 alias 查询误用离线 backup 的 timeout=0，只读 schema 查询遇到瞬时锁就失败。已改用与普通在线连接相同的 SQLite 忙处理，仍 mode=ro，不改变离线备份 fail-fast 策略；新增持有真实 SQLite 锁的确定性回归，不放宽接口断言、不靠应用层重试刷绿。
- 另将旧 WS/TestClient 关闭时 AnyIO 取消与子任务 join 的竞态确定性复现：只对取消/回收子任务的 cleanup 做 shield，避免裸 CancelledError 逃逸；连接仍在线时的显式取消继续传播，不全局吞掉取消异常。

### 本次人工浏览器与真实数据验收

用 SQLite backup 从 `~/.vis-ml/bird-text2sql-rl.db` 创建 `.local/research-data` 独立副本，所有页面/回合/提案/原生测试写入均在副本；没有修改原数据、W&B 容器或外部训练环境。本轮未重新导出 W&B 全历史，源端核对沿用第 12 节；这里验证的是浏览器研究链路。

- Chromium：pilot40 的 defined/prime_step **300–450** 选区为 **8 点，原始均值 0.7529987373737373**。从 Runs 打开研究页，检查所选视图与精确冻结统计。
- 使用已有只读 `codex` profile 和已有登录完成真实 ACP 回合：首次 v2、随后 v3 两分支预览；持久事件中的实际 prompt hash 均匹配已预览分支。观察到真实 native_session 恢复及 fallback，而不是把历史回放当新回复。
- 模型首轮曾输出中文数词；这不当作已完成阿拉伯数字核验。明确要求阿拉伯数字后，真实回答给出 8 与完整均值，数值预览先返回歧义，再填写 ordinal/count/mean/main 绑定，通过后创建 **尚未应用** 的笔记提案。
- 刷新重新鉴权，关闭 → History → 恢复，保留相同 page/thread/turn，无重复文本重放和浏览器页面异常，token 不落 localStorage/sessionStorage。
- 单独用**明确标注的 stdio 协议测试端，不是模型**，在浏览器点击返回的 deny 选项，验证一次性权限 resolved/completed；对慢协议端取消，验证进程回收与持久 cancelled。没有为制造权限请求而尝试写外部代码。
- 外部 PATCH 视图后浏览器阻止旧预览发送；另拦截发送前 GET 制造并发 revision 变化，验证没有发起 turn POST，也不会误当成不确定发送而锁死编辑/重新加载。小数/负数区间 CAS 保存不取整；修改问题或未应用/不完整区间使预览失效。关闭匹配旧页后选择新建，History 恢复旧页正确报告等价 open 页冲突；关闭新页后可恢复指定原线程。
- 独立原生 SDK 测试 run：当前研究曲线通过 WS 从 3 点更新为 4 点，同时已预览证据仍保持原 snapshot 的 3 点，未给导入 run ID 写假点。
- `web/tests/research.browser.cjs` 已在隔离副本、真实 codex profile 实际执行通过（包括最终 v2 预览/实际 hash/绑定提案/刷新恢复）；可选脚本明确要求开启真实回合，不进入默认 CI。截图/本地配置/数据均留在忽略的 `.local/`，不提交。

### 正式门禁与保留事项

最终实际 `make ci`：**1000 Python tests passed，15 warnings；36 Node tests passed**。格式/Ruff/mypy、ESLint/TypeScript、文档本地链接和生产构建通过；Vite 大包提示仍在。默认回归新增页/上下文/回合/提案 API 契约、HTTP/WS cursor、事件去重与终态、稳定 request key/预检失败分类、选区草稿与路由，以及后端准入/CAS/只读重定向锁/WS teardown。真实云端回合与浏览器实测按上述单列，不以 mock 测试冒充。

这是一条真实浏览器闭环，不等于完整 M2/M3 或所有目标 CLI 已验收。指标卡编辑/链路/评论、Idea、笔记提案列表与人工审批 UI、Episode/token 查看器仍需接线；大规模并发、长期高频写入、所有浏览器及公网部署没有在本轮承诺。默认 CI 仍不依赖云端 agent、登录或真实 W&B 数据。

## 14. 干净 GitHub CI 的 Node 类型环境（2026-11-29 UTC）

用户配置 GitHub CLI 后，实际读取 VisML CI run `46224047715`（提交 `8cfc72e9`）失败日志：Backend 通过，Web 在 `make check-web` 的 TypeScript 检查报 `vite.config.ts(12,17): TS2591 Cannot find name 'process'`。Actions 的 Node 20 弃用提示是独立 warning，不是这次失败原因；未通过关闭检查或切换 Node 大版本绕过。

- **根因**：Vite 配置使用 Node `process.env`，但 web 没有声明 `@types/node`。本机仓库父级意外存在该类型包，经 Vite 的声明引用参与解析，导致任务 worktree 里 Node 22 / 24 检查都曾通过，干净 runner 则失败。此前本地通过不能代表干净远端通过。
- **确定性复现**：用 `git archive 8cfc72e9` 创建不位于仓库目录下的干净副本，按 CI 的 Node **22.23.5**、npm **10.9.9**、`CI=true` 执行相同 `make install-web check-web`，准确复现同一 TS2591；没有移动/删改父目录真实依赖来凑环境。
- **修复**：按至少一周前的截止日期定向新增并精确锁定开发依赖 `@types/node 22.20.5` 及其 `undici-types 6.21.0`；其余包版本/完整性与原有 libc 平台元数据不变。浏览器配置仅包括 src；新增 Node 配置检查 vite.config.ts，显式 types=node、typeRoots 限于本 worktree，避免父级安装再次掩盖缺包。check/build 仍通过原 make 入口，同时检查两份配置，未排除 Vite 配置刷绿。
- **回归**：新增两项离线基础设施断言，覆盖直接依赖/锁一致性、浏览器/Node 类型边界和双配置检查入口。另用缺失本地 typeRoots 的诊断确认，即使父目录仍有 Node 类型也必须报错。
- **隔离验收**：同一干净副本覆入修复后，冻结重装、检查、36 个 Node 测试和生产构建均通过；主 JS/CSS 产物与修复前本地构建 hash 一致，这是类型/依赖修复，不修改产品业务逻辑。

本轮在 Node 22.23.5 下实际 `make ci`：**1002 Python tests passed，15 warnings；36 Node tests passed**，格式/lint/类型/文档链接和构建通过。另在 Node 24.14.1 下重跑前端检查、36 测试和构建通过。远端旧 run 仍是失败记录；只有推送修复后的新 run 才能确认 GitHub CI 已转绿，不以本地验收替代远端状态。

## 15. 架构重构、Notebook 工作区与大规模性能优化（2026-12-02 – 2026-12-12）

本阶段在 `main` 上连续落地 30+ 个功能与性能提交（截至 `29c8ede`），完成产品形态与工程底座的全面升级，并在 2026-12-12 同步更新全部项目文档、知识库（`docs/design/ARCHITECTURE.md`）与双份 Agent Skill：

### 核心演进

1. **CLI/Agent 边界重构与本机去 Token 化（`9c057d5`）**：
   - 移除后端内置 ACP agent、研究页/冻结上下文/History/指标卡/笔记提案审批子系统与前端旧 demo 源码；改为外部 coding agent 通过 `vis` CLI（`overview` / `search` / `catalog` / `run-info` / `metrics` / `compare` / `aggregate` / `table` / `episode` / `console` / `artifact` / `note` / `idea` / `show`，均支持 `--offline`）与同步维护的 `SKILL.md` 直接查询并读写 Markdown 知识库（自动 Git 提交）。
   - 移除本机 `service.token` Bearer 鉴权（含 WS 首包 token），保持 loopback 绑定与 HTTP/WS `Host`+`Origin` 校验。
   - 修复 SQLite 多进程写事务死锁（`BEGIN IMMEDIATE`）与布局自适应防抖自动保存。
2. **Notebook 研究工作区全面落地（`24957dd` → `2fb2761` → `7d68c05` → `d8e2de7` → `ca9c108`）**：
   - 构建完整的 `Overview`、`Ideas`（多看板 Thought Blocks + 全局/项目 Notes 分栏阅读与实时编辑 + 笔记重命名 + 极简卡片 Agent 关联）与 `Workspace`（`Metrics` / `Rollouts [Traces & Samples]` / `Artifacts`）。
   - 支持通用动态多标签（`#/p/{p}/view/{panel|table|trace|sample|compare-runs|compare-samples|compare-traces}`）与共享 `OpenInTabButton`。
   - 统一 `Metrics` 与 `Rollouts` 左侧 **4 层 Working Set 模型**（Working Set 范围 / W&B 风格多级过滤分组排序 / Eye 绘图显隐与 Solo Focus / Checkbox 批量操作），采用 **SwanLab 16 色哑光调色板**（含暗色配套与可见集合防撞色），完成 Runs 分区与面板 CRUD 及缓存驱动的即时 `PanelEditorDialog` 预览。
3. **表格、多模态 Rollouts 与索引化查询（`bc6bb79` → `27355a2` → `6f06325`）**：
   - 落地统一 `MediaRef`、`trackio.Table` / 独立媒体归一化、VLM 多模态 `vis_episodes`、`scores` 扩展与 Prime-RL 风格 100% 原始折叠式 Trace Viewer、双模式行级 Compare。
   - 新增 `vis_table_rows` / `vis_table_key_columns` / `vis_run_table_*` 增量行级索引表、只读 `episodes/query` 与前端按需 Rollouts UI（详情有界 LRU = 40）。
4. **大规模查询性能、取消隔离与实时弹性（`bdf87fc` → `c081ac6` → `a9e1d52` → `f3d0b7f` → `29c8ede`）**：
   - 后端引入 SQLite 连接 PRAGMA 调优、`read_guard` 读写信号量隔离（`metric_read=4` / `heavy_read=2`）与客户端断连取消 SQLite、`vis_run_agg_meta` / `vis_run_catalog_*` / `vis_series_cache*` 增量缓存、`vis_metrics_mutations` 历史修改/删除追踪触发器、WS 15 秒 `ping` 心跳、SSH 隧道细分超时与 `408`/`429`/`TimeoutError` 重试，以及严格请求体规模上限。
   - 前端引入抢占式按需 `MetricScheduler`（`P0`/`P1` 工作窃取、断连取消、有界项目/序列 LRU、指数退避重试与按 run 增量刷新），修复 `O(R*K^2)` 列扫描并缓存最近 6 个项目切换快照。

### 2026-12-12 离线门禁实测

在独立任务 worktree（Python 3.13.12 + Node 22.23.5）执行完整 `make ci`：

- **Python 门禁**：`uv.lock` 校验、Ruff format/check（81 files）、mypy（34 source files）、fork 版本 `0.45.1+visml.0.1.0` 与本地文档链接检查全部通过；`make test` **906 passed, 7 warnings**（相比第 14 节 1002 项的变化源于 `9c057d5` 移除旧 ACP/研究页/审批流测试，同时新增 CLI、笔记重命名/搜索、全地址解析、表格/多模态、性能/缓存/索引/取消与 Skill 同步回归）。
- **Web 门禁**：ESLint（0 warnings）、TypeScript 双配置（浏览器 `src/` + Node `vite.config.ts`）通过；`make test-web` **50 passed, 0 failed**（已移除废弃的 `demo.test.cjs` / `research.browser.cjs` 及无引用的旧 demo 源码，重写 `bird.browser.cjs`，补全全量 `Api` 路由、二进制媒体/资源、`chartSync` 与 VLM 原始轨迹单测）；Vite 生产构建通过（仍保留大 chunk 提示）。
- 已知技术债与下一步优先级已同步记录在本文第 6 节与[系统架构与知识库](../design/ARCHITECTURE.md)。
