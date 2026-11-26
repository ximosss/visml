# Vis-ML 后端

实现状态、W&B 差距和实测记录见[状态文档](../status/BACKEND_STATUS.md)；需求见[PRD](../product/PRD.md)，架构提案见[设计文档](../design/BACKEND_ARCHITECTURE.md)。全部材料见[文档索引](../README.md)。`web/` 仍为未接线样例；下文命令与数据路径相对仓库根目录。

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

`uv` 在当前机器位于 `~/.local/bin/uv`。`spaces` 仅用于保留上游 Parquet 回归测试，不是要求部署到 Space。真实 W&B 导出另装 `--extra vis-import`；本机已有 `/home/ximo/local_wandb/.venv` 可做只读导出。

- 默认数据根目录 `~/.vis-ml/`，不是系统缓存。可设置 `TRACKIO_DIR`，或 `vis --data-dir /path ...`；须在 import SDK **之前**设置。
- CLI 默认请求 `http://127.0.0.1:7861`；设置 `VISML_URL` 可改端口。
- 写请求需要 Bearer token。服务自动生成 `数据目录/service.token`（0600）；CLI 自动读取，不要把它提交到仓库或发给模型。
- HTTP 只读访问也检查 Host/Origin，WebSocket 首条消息需要 token。CLI 启动器拒绝绑定公网，远程浏览请走 SSH 隧道。
- `vis serve` 是同一个 Trackio ASGI 进程，不另起 Node 业务服务。`trackio show` 仍是上游查看器，不能代替这个入口；SDK 打印的上游查看器提示尚保留。
- 此版本不提供前端接线；后端健康检查为 `/api/vis/v1/health`，请求模型为 `/api/vis/v1/schema`。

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
- SQLite 事务与上游进程锁分配唯一记录 step；训练轴仍通过 payload + define_metric 声明。shared 不接受显式 `log(step=...)`，媒体/Table/Trace 尚不支持。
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
- **当前每回合新会话**，带冻结的有界历史摘录，不假装原生 resume，也不声称摘录是模型总结。完成后回收，不保留空闲进程。
- 必须协商并设置原生 read-only 模式；不支持则拒绝启动。沙箱边界仍由 CLI 负责，ACP 授权弹窗不是完整沙箱。
- 权限请求默认 60 秒超时拒绝，一次性处理；停止会取消协议并在超时后终止独占进程组。
- 刷新/断线不停止回合；服务重启把未完成回合标为 interrupted，记录保留，不假装进程续跑。
- agent 获得回合级 scoped token：可查数据、提议指标卡/分析/笔记；不能审批自身权限、应用笔记、删 run 或改项目。
- 内置 skill 为 `visml/skill/SKILL.md`，其内容也进入冻结预览。读取数据和提交产物走同一套 API。

## 指标卡、分析和笔记

指标卡必须提交结构化内容、commit 和文件/行引用；服务读取该 commit 的文件，检查行号并保存 blob hash。不存在的出处被拒绝。文件未变只表示引用未变，不等于证明所有语义未变。

分析必须引用冻结快照里的点或精确统计。伪造数字会被拒绝；通过的依据带图表 marks、query 与数据 revision。**数值通过校验不等于自然语言因果结论正确**，普通聊天也不会自动变成验证产物。

笔记是普通 Markdown，默认在 `~/.vis-ml/notes/`，读取时扫描文件，因此外部编辑会在下次读取时出现。frontmatter 日期返回 ISO 字符串；循环/过量 YAML aliases 会报解析错误，同时保留原文。CAS 防止静默覆盖；agent 只能提案或修改明确的 agent 管理区，人审核 diff 后才能应用。撤销也是逆向提案，不做 git reset。新文件的自动删除式撤销尚未提供。

```sh
.venv/bin/vis card propose my-project --file card.json
.venv/bin/vis analysis propose my-project --file analysis.json
.venv/bin/vis note propose --path projects/my-project/notes/result.md --file result.md
.venv/bin/vis note apply --id CHANGE_ID          # 人审核后执行
```

文件格式见 skill 与 API schema。原始模型/数据集引用、版本、别名和血缘沿用 Trackio Artifact/Registry；Vis-ML API 提供读取，不托管 checkpoint 副本。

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

当前导出/导入会把一份 run 的 JSON 载入内存，尚不是大规模流式迁移器；中断后重试当前 run，而不是从行级 checkpoint 续传。部分旧导出可配同名 `.definitions.json` sidecar 补充轴定义。源端曾经采样/丢失的数据无法恢复，媒体/产物文件不随这个指标导入器迁移。

## 检查

```sh
.venv/bin/python -m pytest tests/visml -q
.venv/bin/ruff check visml tests/visml
```

扩展点和上游基线见[UPSTREAM](../development/UPSTREAM.md)。不要用复制正在写入的单个 `.db` 文件代替一致性备份；正式跨文件备份/导出包尚未实现。
