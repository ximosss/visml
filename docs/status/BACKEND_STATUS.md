# 后端实现与验收状态

更新：2026-11-26。以实际代码和测试为准，不代表[PRD](../product/PRD.md)的 P0 已全部完成。

[文档索引](../README.md) · [后端使用](../guides/BACKEND.md) · [开发入口](../development/DEVELOPMENT.md)。本文件含当前待办（第 6 节）和各轮验收历史；早期记录中的根目录文件名已迁入分类目录。

## 结论

已从纯前端 demo 进入 **Trackio fork 上的可运行后端**：真数据记录/查询、只读 W&B 导入、持久化研究工作区、真实 Codex ACP、结构化证据与笔记提案均有实现。

**个人实验的核心记录与查询已经可用；不能宣称完整替代 W&B。** 本机多进程记录是 Vis-ML 的原生能力。用户已明确：要所需功能，不要接入 prime-rl；此前新增的专用入口、import 转换、facade、bootstrap 及对应测试已移除，不再把特定框架接入当作实现目标或验收标准。

`web/` 本轮未改，仍使用原来的样例状态/脚本 agent，不会自动显示本后端的数据。

## 1. 实现范围

| 领域 | 已实现 | 仍有边界 |
|---|---|---|
| SDK | `init/log/finish`，稳定 ID、resume、config 更新、summary/reducer、`commit=False`、disabled、退出码；有限本机 shared mode | 兼容子集，不是 wandb 全 API；shared 不支持远端、媒体/Trace、显式 SDK step 或重新开放已关闭 ID |
| 本地记录 | 复用 Trackio 后台写入，服务离线可记录；flush/失败计数/持久步数；SQLite 失败尝试 JSONL inbox | SIGKILL、断电、磁盘满不是零丢失保证；元数据扩展主要支持本地 SQLite |
| 来源 | 命令、commit、dirty、有限 diff、log 调用位置、追加式 resume 来源记录、shared producer 来源 | 未跟踪文件/子模块不是完整快照；混合代码来源的 run 不假装定义一致 |
| 查询 | config/summary 排序过滤分组、指标目录、原始分页、精确统计、EMA、保极值降采样、源定义横轴、producer 筛选 | 冷查询仍需扫描源 JSON；不是全量指标列式索引 |
| run 组 | 多对多成员、目标方向、replicate_key、元数据，SDK group 自动入组 | 暂无种子聚合波动带/参数敏感度计算 |
| 实时 | 数据库触发器 revision、项目单调时钟、每秒 WS 失效通知；线程 seq 补齐 | 通知型订阅，客户端需重拉数据；未做大规模压力测试 |
| 生命周期 | 改名稳定 ID、删除扩展数据/日志及导入映射、保留历史证据 | 活跃 producer 应先停止再删除；跨项目移动 Vis run 明确拒绝；文件清理失败会告警 |
| 地址 | 编码/解析/求值：run、metric、group、config、note、page、context；点/区间/final/min/max | 不是 DESIGN 中所有未来对象类型；自定义绘图轴不隐式改变地址 step 语义 |
| 页面/History | 持久化、run 集合去重、并发唯一性、CAS、关闭/恢复、历史入口删除 | 删除入口保留旧笔记需要的证据；未做拖拽排序 UI |
| 上下文 | 自动来源、引用解析、预算、冻结数据/prompt/hash、历史摘录、变化提示、精确预览后发送 | CLI 内部系统提示不可见；历史是有界摘录，不是假称模型总结或原生 resume |
| Agent | 官方 Python ACP SDK + 真 Codex 适配器；能力记录、read-only 模式、工具/文本/usage/权限事件 | 每回合新会话；Claude/OpenCode/其他 CLI 未接；未做长期空闲池与原生 session 恢复 |
| 权限/取消 | 60 秒超时、一次性决定、迟到拒绝、协议取消与进程组回收；回合级 scoped token | 最终文件/命令沙箱仍依赖 CLI，本平台不是额外 OS 沙箱 |
| 指标卡 | 四段校验、历史文件/行检查、blob hash/片段、每 run 的适用性检查 | 出处存在不等于解释正确；旧 run 没有 commit 时不能伪造历史定义 |
| 分析 | 数字对冻结点/统计校验、query/marks/revision、过期检查、旧输入保存 | 自由聊天不是验证产物；额外临时查询不自动变成 read receipt；不证明因果/显著性 |
| 笔记/想法 | 普通 Markdown、YAML、外部修改下次读取可见、卡片创建/状态、CAS、git、提案/diff/应用/逆向提案 | 无 watcher 推送/完整索引；自动进度汇总、谱系、孤立 run 与完整 Idea 工作流未完成 |
| Artifact/Registry | 保留上游本地引用/版本/别名/血缘；Vis API 读列表 | 未做模型×数据集矩阵、磁盘清理或 W&B artifact 文件迁移 |
| 部署 | 一个 ASGI/uvicorn worker、目录锁、loopback、Host/Origin、Bearer、请求大小限制 | 暂不开放公网；远端采集/恢复上传、一致性跨文件备份与导出包未实现 |
| LLM 可观测性 | 保留上游 Trace | **Episode/逐 token 流与查看器未实现**，仍属 M4 |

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

shared 的规范是：primary 拥有 canonical 配置/名称；其他 producer 保存自己的配置；标签唯一；summary 合并而不是全量覆盖；定义冲突拒绝；显式 `log(step=...)`、shared media/Trace、跨机器 transport 暂不支持。终态按每个标签最后一次尝试判断，旧 interrupted 记录保留。已关闭 shared ID 不作为新任务重新打开。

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

## 6. 下一步的真实 P0 缺口

1. 按产品需求完善原生 SDK 与研究流程的边界（如 shared media/Trace），不再新增特定训练框架的接入层或将其作为验收目标。
2. 导入器改为流式/可恢复任务，补日志与媒体/产物迁移，而非无限扩大当前整文件路径。
3. 完成真实代码来源下的指标卡生成与校验闭环；未知历史代码的 run 继续明确提示未知。
4. 完善 Idea 派生进度、变更订阅、索引与 agent 维护入口。
5. 一致性备份/恢复、长期取消/崩溃压力测试、敏感配置排除与运维诊断。
6. 最后再把前端 store/agent 脚本替换成 API/WS 投影，而不是把 demo 对象原样落库。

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
