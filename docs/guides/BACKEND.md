# Vis-ML 后端

实现状态、W&B 差距和实测记录见[状态文档](../status/BACKEND_STATUS.md)；需求见[PRD](../product/PRD.md)，架构提案见[设计文档](../design/BACKEND_ARCHITECTURE.md)。全部材料见[文档索引](../README.md)。`web/` 的 Runs / Overview、指标研究页与 History 已接真实 API/WS，运行方式见[前端指南](WEB.md)；Idea / Episode 等尚未接线；下文命令与数据路径相对仓库根目录。

## 安装与启动

Python **3.11+**，开发/CI 使用 `.python-version` 的 3.13。依赖已锁在 `uv.lock`。开发规范与 worktree 流程见[AGENTS](../../AGENTS.md)、[开发指南](../development/DEVELOPMENT.md)。

```sh
make install       # Python + web 锁定依赖，本仓库 hooks
make dev           # 隔离的 .local/data，不默认读取真实数据库
make check
make test
```

仅需后端可用 `make install-backend`。以下是明确使用真实数据的运维 CLI，而非另一套开发入口：

```sh
.venv/bin/vis doctor
.venv/bin/vis serve                       # 默认 ~/.vis-ml，127.0.0.1:7861
```

开发入口从 PATH 或 `~/.local/bin/uv` 查找 uv；不存在时须先准备工具。`spaces` 仅用于保留上游 Parquet 回归测试，不是要求部署到 Space。真实 W&B 导出另装 `--extra vis-import`；本机已有 `/home/ximo/local_wandb/.venv` 可做只读导出。

- 默认数据根目录 `~/.vis-ml/`，不是系统缓存。可设置 `TRACKIO_DIR`，或 `vis --data-dir /path ...`；须在 import SDK **之前**设置。
- CLI 默认请求 `http://127.0.0.1:7861`；设置 `VISML_URL` 可改端口。
- 写请求需要 Bearer token。服务自动生成 `数据目录/service.token`（0600）；CLI 自动读取，不要把它提交到仓库或发给模型。
- HTTP 只读访问也检查 Host/Origin，WebSocket 首条消息需要 token。CLI 启动器拒绝绑定公网，远程浏览请走 SSH 隧道。
- `vis serve` 是同一个 Trackio ASGI 进程，不另起 Node 业务服务。`trackio show` 仍是上游查看器，不能代替这个入口；SDK 打印的上游查看器提示尚保留。
- 前端运行与真实 agent 闭环见前端指南；后端健康检查为 `/api/vis/v1/health`，请求模型为 `/api/vis/v1/schema`。

## 训练记录：服务不需要在线

```python
import trackio as wandb

with wandb.init(
    project="my-project", id="experiment-001", name="baseline", group="seeds",
    config={"lr": 1e-5, "seed": 42},
    settings=wandb.Settings(disable_git=False),
) as run:
    wandb.define_metric("*", step_metric="step")
    wandb.define_metric("loss", step_metric="step", summary="min")
    for step in range(100):
        wandb.log({"loss": 1 / (step + 1), "step": step})
    run.summary["checked"] = True
```

支持稳定 ID、按 ID resume、config 字典/属性更新、summary 与基础 reducer、`commit=False` 聚合、上下文管理器、`finish(exit_code=...)`、disabled 模式。`online`/`offline` 默认都写本地，并不表示连接 W&B。

**不是完整 W&B SDK 替代品**：已支持有限的本机 SQLite shared mode，但 W&B 云 shared mode、workspace 和完整 `wandb.sdk.*` 未实现。使用 `run = init(...)` 获取运行对象。Vis-ML 提供原生记录与研究能力，不接入或适配特定训练框架。

自动捕获命令、commit、dirty 和有限大小的 diff；无 git 或捕获失败会明确标记 unknown/partial。未跟踪文件不自动拷贝。`Settings(disable_git=True)` 禁用 git 采集。采集不是秘密扫描器，命令、配置和 diff 可能含敏感信息；不要记录密钥。

`log()` 是后台队列，不等于返回时已经持久化。`run.flush()` 返回是否成功，`write_failures` 和 `last_persisted_step` 可检查记录健康；SQLite 写失败尝试上游 JSONL recovery inbox，服务启动后导入。磁盘满、断电或 SIGKILL 仍可能丢失未持久化数据。

### 捕获进程日志和退出码

```sh
.venv/bin/vis run --project my-project --id experiment-002 -- python train.py
```

包装器通过环境变量让子进程 SDK 接入同一 run，保存 stdout/stderr，并记录退出码。脚本内部 `init(project=...)` 的项目需相同。已有 ID 不会被包装器覆盖。

## 原生多进程记录（本机 shared mode）

同一个 run 可由多个本机 producer 写入，不需要平台服务在线：

```python
run = wandb.init(
    project="my-project", id="one-job", resume="allow",
    settings=wandb.Settings(mode="shared", x_label="orchestrator",
                           x_primary=True, x_update_finish_state=False),
)
wandb.define_metric("*", step_metric="step")
wandb.log({"train/reward": 0.7, "step": 100})
```

其他进程使用相同 project/id、不同 `x_label`、`x_primary=False`；指定一个 finisher 的 `x_update_finish_state=True`。secondary 可先启动，最多等待 init_timeout（默认 60 秒）让 primary 创建 run。primary 与 finisher 可以不是同一进程。

- primary 拥有 canonical config/name，其他 producer 的配置另存，避免互相覆盖。
- SDK 的 `run.summary` 是本 producer 的本地状态；全局 summary 从服务/CLI 查询。按变动键与新观测合并，min/max/mean 跨 producer 汇总；shared summary 删除不支持，会告警并保留全局值。每次提交日志前读取 run 级指标定义，其他 producer 后声明的 reducer/横轴也会生效（建议在开始记录前声明）；读取失败会告警并暂用本地定义，不阻断训练。
- SQLite 事务与上游进程锁分配唯一记录 step；训练轴仍通过 payload + define_metric 声明。shared 不接受显式 `log(step=...)`；支持原生媒体、嵌套 Table/Trace，文件使用 UUID，记录/Trace 以 log_id 关联 producer。rich payload 不参与 scalar summary/reducer。
- 每个点带 producer_id；`vis show run地址` 可查角色与各次尝试，`vis metrics ... --producers ID` 可筛选。
- finisher 请求结束后，等所有已注册 producer 停止才设置全局终态。缺 finisher 时显示 stale，不冒充成功。
- 同标签崩溃进程可在 finish 请求前被替换，保留 interrupted 尝试；按各标签最后一次尝试决定终态。已关闭 shared ID 不重新开放，新任务需新 ID。普通模式也不能接管 shared ID；模式冲突会明确报错，而不是降级成未注册的写入者。
- 只支持同机 POSIX + SQLite；不支持网络文件系统共享 WAL、远端 writer 或透明跨机器采集。

## 查询

```sh
.venv/bin/vis projects
.venv/bin/vis runs my-project --sort-by summary.loss --limit 3
.venv/bin/vis metrics my-project --runs experiment-001 --keys loss --axis defined
.venv/bin/vis show 'vis://my-project/run/experiment-001/metric/loss@10..30' --json
# 服务离线时，明确指定只读本地查询：
.venv/bin/vis show 'vis://my-project/run/experiment-001' --offline --json
```

- `step` 是记录时的 step，`record_id` 是数据库记录身份；时间戳、声明的 `step_metric`、绘图横坐标是另外的字段。**不要混用**。
- 地址内的 `@` 要编码，例如 `avg%401`。地址选区按存储的 logging step 解析，不隐式切换成自定义横轴；自定义轴选区存在页面/query 快照里。
- `--axis defined` 按 `define_metric(step_metric=...)` 选轴；原始 bird 导入保留 `prime_step` 等轴定义。
- 接口返回 revision、精确原始统计、是否降采样及算法；平滑先作用于完整前缀，再切片/降采样。不能拿稀疏绘图点计算显著性。
- 单次响应最多 200,000 个点；原始数据需用 `--raw --after ...` 分页。NaN/Inf 有明确标记，不输出非法 JSON 数字。
- SDK 写入触发数据库 revision，WS 每秒检查并通知重新查询；对话按持久 seq 补齐。WS 不是唯一数据源。

## 页面、上下文与 agent

```sh
.venv/bin/vis page my-project --metric loss --runs experiment-001
.venv/bin/vis context my-project --page PAGE_ID --message '判断趋势' --agent codex
# 检查输出中的 payload.prompt，再用同一个 snapshot 发回合：
.venv/bin/vis turn start my-project THREAD_ID --snapshot CONTEXT_ID --request-key unique-key
.venv/bin/vis turn events my-project THREAD_ID --after 0
```

页面、History、完整 prompt、证据输入、对话事件和工具/权限事件都存在项目 SQLite。关闭页通过 PATCH status=closed，恢复通过 PATCH status=open（附 expected_revision）或 pages/open choice=restore。删除历史入口为 DELETE，仅隐藏该入口并保留旧笔记需要的证据/线程。

预览保存**本平台实际发送的完整文本**及 hash；发送不重拼上下文。第三方 CLI 内部系统指令不在预览范围内。改变页面/项目信息后要重新编译；数据继续增长时仍可分析旧的冻结快照。数据、目标或引用变化会使分析过期，旧输入不会被覆盖。使用 `defined` 轴时也冻结其有效 `step_metric`；该定义变化会标记分析过期。旧快照未保存轴定义的，保守标为过期并要求重新编译。

### 可选：启用真实 Codex ACP

```sh
cd tools/codex-acp
npm ci
cd ../..
# 复制 agent-profiles.example.json，填写绝对路径与允许的仓库根目录
.venv/bin/vis serve --agent-profiles /path/to/agent-profiles.local.json
```

本机已安装并验证 `@agentclientprotocol/codex-acp 2.7.0`（含 Codex 0.166.0）；Python ACP SDK 由 uv.lock 固定。复用本机已有 CLI 登录，不把 key 写入配置文件。

- 不提问不启动进程；最多 2 个活跃进程。
- 每回合懒启动并回收进程，不保留空闲池。没有匹配历史 session 时使用带冻结摘录的新会话；存在同 profile/cwd/来源的 completed session、且 agent 支持 load_session 时，可原生恢复。摘录明确不是模型总结。
- 必须广告并设置管理员明确配置的 `readonly_mode`（默认 read-only）；不支持则拒绝发送。不会自动把 default/plan 等名字认定为安全模式。沙箱边界仍由 CLI 负责，ACP 授权弹窗不是完整沙箱。
- 权限请求默认 60 秒超时拒绝，一次性处理；停止会取消协议并在超时后终止独占进程组。
- 刷新/断线不停止回合；服务重启把未完成回合标 interrupted，记录保留。只有匹配的 completed session 可作为后续原生恢复候选，不假装中断进程续跑。
- agent 获得回合级 scoped token：可查数据、提议指标卡/分析/笔记；不能审批自身权限、应用笔记、删 run 或改项目。
- 内置 skill 为 `visml/skill/SKILL.md`，其内容也进入冻结预览。读取数据和提交产物走同一套 API。

### 多 profile、原生恢复与费用

`vis agents` / `GET /api/vis/v1/agents` 返回不含 argv/env 秘密的可用性和已观察能力。`executable_found` 不等于已经登录或完成真实回合。可在本地管理员 profile 中配置 `label/enabled/readonly_mode/env/inherit_env`；推荐 `inherit_env` 只列必要的认证变量名，不把值写进 JSON。服务自己的 token/URL/data-dir 等保留变量不可覆盖。profile、cwd 或账号配置来源变化会使旧原生 receipt 失效。

v2 预览只有一个精确 prompt；v3 增加 `continuation_plan.native` 与 `continuation_plan.fallback`，两者各有完整文本/hash。native 不重复历史摘录，并明确 CLI 原生记忆不可见；load 失败或能力不支持时发送已冻结 fallback。前端预览必须展示这个计划，不能只展示 native 然后把 fallback 说成同一份内容。`session.continuation` / `session.started` 记录实际策略与 hash；load 的历史回放不会再次写成新回复。usage/cost 只显示 agent 实际提供的数据。

多 profile 协议与恢复已通过 stdio 回归；其余目标 CLI 的安装、登录和真实云端回合仍需人工验收，不由一个 argv 示例冒充接通。

## 指标卡、分析和笔记

指标卡必须提交结构化内容、commit 和文件/行引用；服务读取该 commit 的文件，检查行号并保存 blob hash。不存在的出处被拒绝。文件未变只表示引用未变，不等于证明所有语义未变。

分析必须引用冻结快照里的点或精确统计。伪造数字会被拒绝；通过的依据带图表 marks、query 与数据 revision。**数值通过校验不等于自然语言因果结论正确**，普通聊天也不会自动变成验证产物。

笔记是普通 Markdown，默认在 `~/.vis-ml/notes/`，读取时扫描文件，因此外部编辑会在下次读取时出现。frontmatter 日期返回 ISO 字符串；循环/过量 YAML aliases 会报解析错误，同时保留原文。CAS 防止静默覆盖；agent 只能提案或修改明确的 agent 管理区，人审核 diff 后才能应用。撤销也是需要再次审核的逆向提案，不做 git reset。

指标卡按每个 run 的历史引用文件内容选择，不把最新卡片无条件用于所有 run。可选 `chain` 保存有向无环导航图：节点为 code（citation_index）、metric（metric_key）、episodes，边为 from/to；`vis card chain PROJECT --id CARD --run RUN --step STEP` 在当前 run/存储 step 解析，不把导航边当因果证明。未知 commit、dirty 或混合来源明确返回 unverifiable；引用文件未变不代表所有传递依赖语义未变。`POST /projects/PROJECT/cards/selection` 返回逐 run 选择结果；`GET /projects/PROJECT/cards/CARD/citations/0` 读取首个已验证历史片段。

默认上下文只加入实际引用当前指标的笔记，以及关联当前 run 的 Idea。分析过期响应的 `data_changes` 给出旧/新记录范围与新增记录、存储 step 差值；后者不等同于 optimizer step。

```sh
.venv/bin/vis card propose my-project --file card.json
.venv/bin/vis analysis propose my-project --file analysis.json
.venv/bin/vis note propose --path projects/my-project/notes/result.md --file result.md
.venv/bin/vis note apply --id CHANGE_ID          # 人审核后执行
```

文件格式见 skill 与 API schema。原始模型/数据集引用、版本、别名和血缘沿用 Trackio Artifact/Registry；Vis-ML API 提供读取，不托管外部 checkpoint 副本。

### 回答存笔记、数值核验和评论

```sh
vis save-answer PROJECT THREAD_ID TURN_ID --file save-options.json
vis analysis save PROJECT --id ANALYSIS_ID --file save-options.json
vis verify-note PROJECT projects/PROJECT/notes/result.md
vis comment create PROJECT --page PAGE_ID \
  --target 'vis://PROJECT/run/RUN/metric/loss@10..20' --body '检查这一段'
```

保存选项包含 `path`，可带 `preview/bindings/require_complete/allow_unverified`；回答还可显式允许 partial。binding 用 `ordinal` 或原文字符 `span: [start,end]`，再给 `run_id/metric_key/statistic/record_id/receipt_address` 等选择器消歧。数值只对冻结读回执核验，不能匹配的默认不创建提案。只有同时 `require_complete=false`、`allow_unverified=true` 才放行未核验数字，并把警告与回执一起保存。百分比可精确换算；不猜舍入、差值或无明确指标语义的数字。

`verify-note` 核对当前存储值，不改文件；对区间必须明确统计量，Markdown 链接 title 可写 `statistic='mean'`。冻结回执与当前数据可能不同，不能用当前值覆盖历史结论。评论创建/更新/删除及布局保存均有 revision/CAS，相关评论进入下一次冻结上下文。

## 从本机 W&B 只读导出、导入

```sh
# 用已有 W&B 客户端/凭证；不调用 init、login 或写接口
/home/ximo/local_wandb/.venv/bin/python -m visml.cli export-wandb \
  ximo-lee/bird-text2sql-rl/RUN_ID --output /private/export.json
.venv/bin/vis import bird-text2sql-rl --file /private/export.json --dry-run
.venv/bin/vis import bird-text2sql-rl --file /private/export.json
.venv/bin/vis import bird-text2sql-rl --file /private/export.json --verify
```

导出使用 scan_history，不使用采样的 history()；保留原 `_step`、时间、配置、summary、状态和 metric 定义。导入单事务、来源指纹幂等、逐行核对；同 ID 的非导入 run 不会被覆盖。不会修改 W&B 源数据。

`vis import` 保留原有整 run 内存/单事务兼容路径。大文件使用以下流式 JSONL 路径：导出逐条写，导入每批数据与 checkpoint 在同一事务提交，可从进程中断后的最后提交位置续传。文件必须保持不变；每次执行都会校验完整输入 hash。任务部分完成时 run 标记为不完整，失败/取消不会冒充成功，也不会删除此前已提交数据。

```sh
vis export-wandb ENTITY/PROJECT/RUN --output /private/run.jsonl --jsonl
# 旧 JSON 也可两遍、有界内存转换；输入输出均须显式指定
vis convert-export --file /private/export.json --output /private/run.jsonl
vis import-job create my-project --file /private/run.jsonl
vis import-job run my-project --id IMPORT_ID --batch-size 1000
vis import-job show my-project --id IMPORT_ID
vis import-job cancel my-project --id IMPORT_ID
```

HTTP 仅提供 `/projects/PROJECT/imports` 的列表、详情和取消，不接受服务器任意文件路径，也不隐式启动导入。旧 definitions sidecar 只能由 Python `load_export(..., definitions_path=...)` 显式提供，不自动读取相邻文件。源端曾经采样/丢失的数据无法恢复；媒体、结构化历史、产物文件和 console 日志不随此 scalar 导入器迁移。

## Idea、维护会话与变更订阅

```sh
vis idea list my-project
vis idea create my-project --file idea.json
vis idea lineage my-project           # 包括未关联 Idea 的 run
vis idea tree my-project
vis idea search my-project --query loss
vis idea changes my-project           # 待审核及历史提案
vis maintenance create my-project --title '本轮实验复盘'
vis maintenance compile my-project --id SESSION_ID --message '整理进度并提出笔记修改' --agent codex
# 后续仍使用预览返回的 thread_id / snapshot_id 发 turn，不伪装成指标页
vis search my-project loss --kind metric --kind note --kind idea
vis state my-project
```

Idea 创建 JSON 支持 `title/hypothesis/groups/runs/parent/target_steps`；组和 run 使用完整 `vis://` 地址。进度按真实 run 去重聚合；没有明确目标不伪造百分比。属性修改用 `vis idea update` 提交 `path/expected_hash/patch`；agent 用 `vis idea propose` 提交 `path/base_hash/patch`，只可提议白名单属性，不能改人写的标题、假设、正文或卡片身份。

`POST /projects/PROJECT/open` 显式记录最近打开；只读轮询不会重排首页或改分析依据。WS 除原有 `metrics.changed`/thread events 外发送 `workspace.changed`，包含内容 revision 与分区 token；外部 Markdown 修改、元数据、Idea 和提案变化可触发重拉。该 revision 是内容 hash，不是递增序号；多文件读取不是原子快照。

新增 `vis://PROJECT/idea/PATH`、`vis://PROJECT/code/COMMIT/FILE`、`vis://PROJECT/run/RUN/episode/ID`、`vis://PROJECT/thread/THREAD_ID` 与 `vis://PROJECT/context/CONTEXT_ID/block/INDEX` 地址。代码必须显式引用历史 commit，不偷偷回退到工作树；历史对话只提供有界且明确标注的提取式摘要。超预算 block 地址指向当时冻结内容，不是后来变化的文件。

### Runs 对比、聚合与布局

```sh
vis compare PROJECT RUN_A RUN_B --keys train/loss,eval/score --include-code
vis aggregate PROJECT GROUP_ID --keys train/loss --axis defined
vis layout show PROJECT
vis layout save PROJECT --file layout.json --expected-revision 0
```

对比返回右减左的差值、配置 diff 与可验证的历史代码差异；未知/不同定义不强算可比差值。聚合要求明确 replicate_key、不同种子、其余配置一致、可信同口径，只按精确公共 x 对齐，不补缺、不插值、不把 shared producer 当种子。返回 n/mean/样本标准差/min/max，不是置信区间或显著性检验。布局 `panels` 支持稳定 id、多个 metric_keys、顺序、pinned、横轴、平滑和 log_y，另有全局平滑/折叠/正则；未配置新指标和消失指标分别报告。

## 原生 Episode / 文本 token 后端

```python
from visml import log_episode

log_episode(run=run, step=100, sample_id="question-42", sampling_group="batch-1",
            reward=0.5, status="normal", tokens=["SELECT", " 1"],
            streams={"advantage": [0.2, -0.1], "loss_weight": [1, 1]})
```

这是显式、同步、有界的本地 SQLite API，不改变 scalar `log()` 的后台队列。默认失败告警并增加 `write_failures`；需要持久化确认可传 `strict=True` 传播异常。disabled 不写数据；暂不支持远端和 JSONL SDK transport。记录不可变、同采样身份精确重试幂等；不同内容冲突。支持消息、工具调用/结果、奖励分量、状态、轮数、token 数及任意同长度有限数值流，不推断训练成功。

```sh
vis episode put my-project --run RUN --file episode.json
vis episode list my-project --run RUN
vis episode compare my-project --sample question-42 --runs RUN_A,RUN_B
vis episode show my-project --id EPISODE_ID
```

查询分页默认仅返回摘要，详情包含对话/tokens/streams。HTTP 位于 `/projects/PROJECT/episodes/query` 与 `/projects/PROJECT/runs/RUN/episodes`。这是 L1–L4 的后端数据能力，**不是已经完成浏览器查看器**。

## 离线备份与恢复

```sh
# 先停止服务和所有 writer；输入数据目录须显式确认
vis --data-dir /private/vis-data backup --output /private/backups/vis.tar
vis restore --file /private/backups/vis.tar --destination /private/restored-data
```

包覆盖整个数据目录的 SQLite、笔记和普通文件，不是单项目筛选导出。备份要求离线，会检查服务锁、已知活跃 SDK 状态和文件稳定性，SQLite 使用 backup/integrity 检查。排除 service token、常见凭证/agent 本地配置和锁；这不是内容级秘密扫描器，已记录在 run config/笔记/日志中的密钥仍可能在包里，须当敏感数据保存。恢复校验 manifest/hash、归档路径与资源上限，只向不存在的新目录原子发布，不覆盖旧数据、不自动生成新凭证。当前恢复原子发布支持 Linux `renameat2(RENAME_NOREPLACE)` 与 macOS `renamex_np(RENAME_EXCL)`。

不承诺在线跨文件一致性、未遵守停写约定的外部程序、跨机器 transport 或完整媒体迁移。不要复制正在写入的单个 `.db` 代替备份。

## 单项目包、资源迁移与离线 run 移动

```sh
vis --data-dir /private/data export-project PROJECT --output /private/project.tar
vis import-project --file /private/project.tar --destination /private/new-root
vis import-resources PROJECT RUN --file /private/assets/manifest.json
vis resources PROJECT RUN
vis --data-dir /private/data move-run SOURCE RUN_ID TARGET --offline
vis --data-dir /private/data recover-moves
vis doctor --check-storage
```

项目包保留项目 ID/地址、SQLite、项目笔记提案、历史、原生媒体、捕获日志和资源 CAS；导入只接受新的独立数据目录，不合并/覆盖已有根目录。跨项目引用、未包含的共享笔记和外部 Artifact 明确列出；冻结历史本身可能已引用其他项目原始数据，分享前仍需审查。恢复后重新配置 repo/agent。迁移后的源路径媒体按实际结构化引用纳入包，不把其他项目整个目录打包。

资源 manifest 为 `visml.resources.v1`，包含 id/run_id/source/resources；文件条目要求相对 path、SHA-256、size、type、step/key，artifact 条目只登记 local_ref/source_uri/版本/别名/input-output。具体严格格式见 `visml/resources.py`。支持 console 与签名可识别的 image/audio/video，资源与历史只按明确 record_id/log_id 绑定，不猜 step、不改原生历史。不会自动下载 W&B 文件、不读取外部权重内容，也不冒称上游 Registry 已迁移。HTTP 仅按资源 ID 提供列表和受管 bytes。

移动仅支持同一个本机 SQLite data-root、规范稳定 run ID、预先初始化的目标项目。必须停服务与所有 SDK/import/agent，先恢复 inbox；同名/同 ID/组冲突拒绝。它不是两份 WAL 的天然原子事务：先保存 pre/post images 和 journal，再逐文件发布/fsync。中断后 read/write/export/delete/backup 全部拒绝半成品，`recover-moves` roll-forward，服务启动也会在接请求前恢复。

原 run/metric/config/Episode 地址可多跳跟随，SDK 不能沿别名写入；终点删除后 ID 仍保留，旧地址不会指向新实验。源研究页、冻结证据、媒体/Artifact 和日志副本保留，活动页关闭并在 report 说明；不会改人类笔记文字或冻结 hash。有依赖的源/目标项目不能直接删除。完成 journal 保留 pre/post images 供审查，尚无自动 GC；这不是在线迁移或对非合作外部 writer 的保证。

## 检查

```sh
make check
make test
make ci
```

本轮本地后端已通过冻结依赖环境的统一门禁：973 项 Python 测试、9 项 Node 测试以及静态检查/构建；仍不等于浏览器/GPU/所有外部 CLI 验收。扩展点和上游基线见[UPSTREAM](../development/UPSTREAM.md)，确切范围与保留边界见[状态文档](../status/BACKEND_STATUS.md)。
