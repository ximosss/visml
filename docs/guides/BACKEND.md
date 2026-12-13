# Vis-ML 后端使用指南

系统架构与缓存/并发模型见[系统架构与知识库](../design/ARCHITECTURE.md)，实现状态、W&B 差距和实测记录见[状态文档](../status/BACKEND_STATUS.md)，需求见[PRD](../product/PRD.md)，全部材料见[文档索引](../README.md)。前端 Notebook 工作区用法见[前端指南](WEB.md)；外部 coding agent 速查见[Vis-ML Agent Skill](../../.agents/skills/visml/SKILL.md)。下文命令与数据路径相对仓库根目录。

## 安装与启动

Python **3.11+**，开发/CI 使用 `.python-version`（3.13）。依赖已锁在 `uv.lock`。开发规范与 worktree 流程见[AGENTS](../../AGENTS.md)、[开发指南](../development/DEVELOPMENT.md)。

```sh
make install       # Python + web 锁定依赖，本仓库 hooks
make dev           # 隔离的 .local/data，不默认读取真实数据库
make check
make test
```

仅需后端可用 `make install-backend`。以下是直接面向真实数据的运维 CLI，而非另一套开发入口：

```sh
.venv/bin/vis doctor
.venv/bin/vis serve                       # 默认 ~/.vis-ml，127.0.0.1:7861
```

开发入口从 PATH 或 `~/.local/bin/uv` 查找 uv；不存在时须先准备工具。`spaces` 仅用于保留上游 Parquet 回归测试，不是要求部署到 Space。真实 W&B 导出另装 `--extra vis-import`。

- 默认数据根目录 `~/.vis-ml/`，不是系统缓存。可设置 `TRACKIO_DIR`，或 `vis --data-dir /path ...`；须在 import SDK **之前**设置。
- CLI 默认请求 `http://127.0.0.1:7861`；设置 `VISML_URL` 可改端口。核心读写与查询命令均支持 `--offline`（配合可选 `--data-dir`）在服务未启动时直接读写本地存储。
- **本机安全模型**：默认仅绑定 loopback（`127.0.0.1`），对所有 HTTP 与 WebSocket 请求执行 `Host` / `Origin` 白名单校验（`localhost`、`127.0.0.1`、`::1`）；本机已移除 `service.token` Bearer 鉴权。CLI 启动器拒绝绑定公网，远程浏览请走 SSH 隧道或在受保护反向代理前加鉴权层。
- `vis serve` 是同一个 Trackio Starlette ASGI 进程，不另起 Node 业务服务，单 worker 运行并持有 `service.lock`。`trackio show` 仍是上游查看器，不能代替这个入口。
- 后端健康检查为 `/api/vis/v1/health`，请求契约 schema 为 `/api/vis/v1/schema`，诊断为 `/api/vis/v1/diagnostics`。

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

支持稳定 ID、按 ID resume、config 字典/属性更新、summary 与基础 reducer、`commit=False` 聚合、上下文管理器、`finish(exit_code=...)`、disabled 模式，以及 `trackio.Table` / `Image` / `Audio` / `Video` 与 Trace。`online`/`offline` 默认都写本地，并不表示连接 W&B。

**不是完整 W&B SDK 替代品**：已支持有限的本机 SQLite shared mode，但 W&B 云 shared mode、workspace 和完整 `wandb.sdk.*` 未实现。使用 `run = init(...)` 获取运行对象。Vis-ML 提供原生记录与研究能力，不接入或适配特定训练框架。

自动捕获命令、commit、dirty 和有限大小的 diff；无 git 或捕获失败会明确标记 unknown/partial。未跟踪文件不自动拷贝。`Settings(disable_git=True)` 禁用 git 采集。采集不是秘密扫描器，命令、配置和 diff 可能含敏感信息；不要记录密钥。

`log()` 是后台队列，不等于返回时已经持久化。`run.flush()` 返回是否成功，`write_failures` 和 `last_persisted_step` 可检查记录健康；SQLite 写失败尝试上游 JSONL recovery inbox，服务启动后由后台轮询导入。磁盘满、断电或 SIGKILL 仍可能丢失未持久化数据。

**本地恢复与升级。** SQLite 会话的恢复片段绑定数据库实例和 run 代次。项目恢复、run 删除重建或移动后，旧片段不能直接写入另一实例。旧版片段缺少身份信息且目标是受管 run 时也会隔离。告警会给出数据根目录下 `quarantine/<writer>/*.jsonl` 的位置。核对原项目、备份、时间与 log_id 后再决定怎样恢复。不要把隔离文件直接移回 inbox。

升级旧库时建议先备份。摘要按 run 迁移，自动累计从已提交行恢复。旧库若没有手工键历史，迁移仅能根据已有摘要与重算值的差异推断手工覆盖。与自动值完全相同的历史手工赋值无法区分，已被覆盖且没有备份的值无法从原始指标推回。

### 捕获进程日志和退出码

```sh
.venv/bin/vis run --project my-project --id experiment-002 -- python train.py
```

包装器通过环境变量让子进程 SDK 接入同一 run，保存 stdout/stderr，并记录退出码。脚本内部 `init(project=...)` 的项目需相同。已有 ID 不会被包装器覆盖。捕获日志可通过 `vis console PROJECT RUN_ID --stream stderr` 读取。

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

其他进程使用相同 project/id、不同 `x_label`、`x_primary=False`；指定一个 finisher 的 `x_update_finish_state=True`。secondary 可先启动，最多等待 `init_timeout`（默认 60 秒）让 primary 创建 run。primary 与 finisher 可以不是同一进程。

- primary 拥有 canonical config/name，其他 producer 的配置另存，避免互相覆盖。
- SDK 的 `run.summary` 是本 producer 的本地状态；全局 summary 从服务/CLI 查询。按变动键与新观测合并，min/max/mean 跨 producer 汇总；shared summary 删除不支持，会告警并保留全局值。每次提交日志前读取 run 级指标定义，其他 producer 后声明的 reducer/横轴也会生效（建议在开始记录前声明）；读取失败会告警并暂用本地定义，不阻断训练。
- SQLite `BEGIN IMMEDIATE` 事务与上游进程锁分配唯一记录 step；训练轴仍通过 payload + `define_metric` 声明。shared 不接受显式 `log(step=...)`；支持原生媒体、嵌套 Table/Trace，文件使用 UUID，记录/Trace 以 `log_id` 关联 producer。rich payload 不参与 scalar summary/reducer。
- 每个点带 `producer_id`；`vis run-info PROJECT RUN_ID` 或 `vis show` 可查角色与各次尝试，`vis metrics ... --producers ID` 可筛选。
- finisher 请求结束后，等所有已注册 producer 停止才设置全局终态。缺 finisher 时显示 stale，不冒充成功。
- 同标签崩溃进程可在 finish 请求前被替换，保留 interrupted 尝试；按各标签最后一次尝试决定终态。已关闭 shared ID 不重新开放，新任务需新 ID。普通模式也不能接管 shared ID；模式冲突会明确报错，而不是降级成未注册的写入者。
- 只支持同机 POSIX + SQLite；不支持网络文件系统共享 WAL、远端 writer 或透明跨机器采集。

## 发现、查询、对比与布局

```sh
.venv/bin/vis projects
.venv/bin/vis overview my-project
.venv/bin/vis search my-project "loss" --kind metric --kind table --kind note
.venv/bin/vis catalog my-project
.venv/bin/vis runs my-project --sort-by summary.loss --limit 20
.venv/bin/vis run-info my-project experiment-001
.venv/bin/vis metrics my-project --runs experiment-001 --keys loss --axis defined --max-points 200
.venv/bin/vis metrics my-project --runs experiment-001 --keys loss --range 100 300 --raw
.venv/bin/vis compare my-project RUN_A RUN_B --keys train/loss,eval/score --axis defined --include-code
.venv/bin/vis aggregate my-project GROUP_ID --keys train/loss --axis defined
.venv/bin/vis group list my-project
.venv/bin/vis layout show my-project --name runs
.venv/bin/vis layout save my-project --file layout.json --expected-revision 0
.venv/bin/vis state my-project
.venv/bin/vis show 'vis://my-project/run/experiment-001/metric/loss@100..200' --json
# 服务离线时，显式指定只读本地查询：
.venv/bin/vis show 'vis://my-project/run/experiment-001' --offline --json
```

关键查询语义与性能机制：

- `step` 是记录时的 step，`record_id` 是数据库记录身份；时间戳、声明的 `step_metric`、绘图横坐标是另外的字段，**不要混用**。
- `vis://` 地址支持 `run`、`group`、`metric`、`run_metric`、`group_metric`、`config`、`table`、`episode`、`note`、`idea`、`code`。地址内的 `@` 须编码（如 `avg%401`），`/` 保留为路径分隔符；选区（`@100..200` / `@final` / `@min` / `@max`）按存储 logging step 解析。
- `--axis defined` 按 `define_metric(step_metric=...)` 选轴；原始 bird 导入保留 `prime_step` 等轴定义。
- 指标查询返回 revision、精确原始统计（`statistics: {count, min, max, mean}`）、是否降采样及算法；平滑先作用于完整前缀，再切片/降采样。不能拿降采样点计算精确统计或显著性。
- 规模与并发上限：单次 `metrics/query` 最多 200 个 run × 200 个 key、最多 10,000 展示点（默认 1,000），原始分页单次最多 200,000 点（`--raw --after ...`）；`runs/query`、`tables/query`、`episodes/query` 单页上限 500；请求体上限 2 MB。NaN/Inf 有明确标记，不输出非法 JSON 数字。
- 本地增量缓存。项目库维护按 run 的目录和汇总元数据。曲线缓存位于数据根目录下的 `.visml-cache/series-v3.sqlite`，可重建，不进入备份。停止本机 Vis-ML 后可删除该缓存目录以释放空间。首次查看需重新提取。
- 实时推送。SDK 提交更新版本。打开本机工作区后，指标订阅在最近有变化时每 250 ms 检查 DB 和 WAL，连续 5 秒无变化恢复为每秒检查。工作区元数据独立刷新。检查间隔不代表从记录到绘制的总延迟。
- 对比与聚合：`compare` 返回右减左差值、配置 diff 与可验证的历史 Git 代码 diff（未知/不同口径不强算可比差值）；`aggregate` 要求明确 `replicate_key`、不同种子、其余配置一致、可信同口径，仅按精确公共 x 对齐，返回 n/mean/样本标准差/min/max（不插值，不把 shared producer 当种子，不证明显著性）。

## 表格、多模态媒体、Rollout 与产物

```sh
# Tables（已增量索引至 vis_table_rows，支持通用过滤与排序）
.venv/bin/vis table catalog my-project
.venv/bin/vis table query my-project --key eval/samples --runs RUN_A,RUN_B \
  --filters '[{"field":"reward","op":"eq","value":"0"}]' --sort-by step --descending --limit 50

# 原生 Episode / 多模态 Rollout 轨迹
.venv/bin/vis episode put my-project --run RUN --file episode.json
.venv/bin/vis episode list my-project --runs RUN_A,RUN_B \
  --filters '[{"field":"status","op":"eq","value":"error"}]' --sort-by reward --limit 30
.venv/bin/vis episode compare my-project --sample question-42 --runs RUN_A,RUN_B
.venv/bin/vis episode show my-project --id EPISODE_ID

# Console 日志与本地 Artifact 目录
.venv/bin/vis console my-project RUN_ID --stream stderr --limit 65536
.venv/bin/vis artifact list my-project
.venv/bin/vis artifact run my-project --run RUN_ID
```

原生 Python Episode API：

```python
from visml import log_episode

log_episode(
    run=run, step=100, sample_id="question-42", sampling_group="batch-1",
    reward=0.5, status="normal",
    scores={"exact_match": True},
    tokens=["SELECT", " 1"],
    streams={"advantage": [0.2, -0.1], "loss_weight": [1, 1]},
)
```

- `log_episode` 是显式、同步、有界的本地 SQLite API，不改变 scalar `log()` 的后台队列；默认失败告警并递增 `write_failures`，传 `strict=True` 可传播异常。记录不可变、同采样身份精确重试幂等、不同内容报冲突；支持纯文本或多模态 `ContentPart[]`（`text` / `media`）、工具事件、`reward_components`、`scores`、文本 `tokens` 与任意同长度有限数值 `streams`。
### 训练中查看 Rollouts

在训练机上使用本地 SQLite 数据目录。用 SSH 转发 Notebook 端口，媒体和 SQLite 文件留在训练机。每个进程单独初始化 Trackio Run。共享 run 时按现有 shared 模式设置不同的 `x_label`，用稳定的 `sampling_group` 和 `sample_index` 区分同题的多次采样。同一采样重试要复用原始身份和内容。

```python
from visml import EpisodeWriter

# run 已由当前进程初始化。先排空 writer，再调用 run.finish()。
with EpisodeWriter(run=run, max_pending=4) as writer:
    for step, responses in enumerate(rollouts):
        batch = [
            dict(
                step=step, sample_id=r.prompt_id, sampling_group=actor_id,
                sample_index=i, reward=r.reward, scores={"exact": r.exact},
                tokens=r.text_tokens, streams={"advantage": r.advantages},
            )
            for i, r in enumerate(responses)
        ]
        receipt = writer.submit(batch)
    writer.flush()
```

- `submit` 在调用线程校验并编码，默认同时将微批原子落盘到 `<data_root>/inbox/episodes/` 持久缓冲（`durable=True`，可选 `fsync=True`），后台线程按提交顺序写 SQLite 并在提交确认后删除缓冲文件；即便进程 OOM 或被强杀，服务后台轮询或 `visml.replay_episode_spool()` 会按身份幂等回放并隔离过期/冲突批次。调用 `receipt.result()` 可得到这一批已提交的 ID。队列满时提交会等待。校验错误直接抛出，后台错误在读取回执、后续提交、`flush()` 或退出上下文时抛出。
- 同步调用可用 `visml.log_episodes(batch, run=run, strict=True)` 获得完整详情。每批最多 256 条、编码合计最多 64 MiB，单条最多 16,000,000 字节、131,072 个 token、64 路数值流；长上下文数值流（≥256 token）自动无损压缩存储，读取详情透明解包。超过任一上限需在调用前分批。单批发生冲突整体回滚。默认非严格模式沿用 `log_episode` 告警行为。
- 多进程 shared run 的实时曲线查询与普通 run 共享 `.visml-cache/series-v3.sqlite` 按键增量缓存并保留 `producer_id`；媒体端点 `/api/vis/v1/projects/{p}/media` 支持 `GET`/`HEAD`、`Accept-Ranges: bytes`、`206 Partial Content` 分段流式读取（音视频最高 2 GiB、不整文件读入内存），以及面向 SSH 低带宽预览的图片缩略图（`?max_width=`）与视频首帧海报（`?preview=poster`）。
- 已有 `run.log({"eval/dialog": trackio.Trace(...)})` 直接出现在 Traces。用 metadata 传入 `sample_id`、`sampling_group`、`reward`、`scores` 等。原生消息、metadata 和 spans 可在详情展开。视觉评估样本继续使用 `trackio.Table` 和媒体对象；同一条轨迹只需选一种写入方式。
- 命令行示例为 `vis episode list my-project --include-native --search-content --search timeout --descending --live`。查询后续页时保持过滤与排序不变，附带 `--snapshot TOKEN --offset 100`。`vis table query` 同样支持 `--live` 和 `--snapshot`。历史编辑或索引重建后从第一页重新取快照。

- 表格与媒体契约见[表格与多模态 Rollout 规范](../design/TABLES_AND_MULTIMODAL_ROLLOUTS.md)。媒体字节由 `GET /api/vis/v1/projects/{p}/media?path=...` 提供，严格限制目录边界、`O_NOFOLLOW` 防符号链接逃逸与扩展名白名单。
- 原始模型/数据集引用、版本、别名和血缘沿用 Trackio Artifact/Registry；Vis-ML API 提供只读目录，不托管外部 checkpoint 副本。

## 笔记、Idea 与外部 Agent 协作

Notes 和 Ideas 是保存在 `<data_dir>/notes/` 的普通 Markdown 文件（带 YAML frontmatter），读取时实时扫描文件，外部编辑器与外部 coding agent 的修改即时可见。每次通过 API/CLI 写入自动提交到本地 Git，保留完整修改历史。

```sh
# 笔记直接读写与删除（省略 --expected-hash 为直接覆盖，传入则启用 CAS）
.venv/bin/vis note list --project my-project
.venv/bin/vis note show --path projects/my-project/notes/findings.md
.venv/bin/vis note write --path projects/my-project/notes/findings.md --file findings.md
.venv/bin/vis note delete --path projects/my-project/notes/old.md

# Idea 卡片与谱系
.venv/bin/vis idea list my-project
.venv/bin/vis idea lineage my-project           # 包含未关联 Idea 的孤立 run
.venv/bin/vis idea tree my-project
.venv/bin/vis idea search my-project --query loss
.venv/bin/vis idea create my-project --file idea.json
.venv/bin/vis idea update my-project --file update.json
```

- Idea `create` JSON 支持 `title`（必填）及可选 `hypothesis`、`parent`、`runs`、`groups`、`related_cards`、`related_notes`、`target_steps`；`runs`/`groups` 使用规范 `vis://` 地址；状态枚举为 `idea | doing | done | dropped`。
- 笔记重命名走 HTTP `POST /api/vis/v1/notes/rename`；外部修改、元数据、Idea 和布局变化会刷新 `GET /api/vis/v1/projects/{p}/state` 与 WS `workspace.changed`。
- **外部 Agent 边界**：Vis-ML 不再在后端进程内启动或管理 ACP agent，也无嵌入式研究页、指标卡提案或笔记审批墙。外部 coding agent（Codex、Claude Code、Antigravity 等）直接加载 [`.agents/skills/visml/SKILL.md`](../../.agents/skills/visml/SKILL.md)（同步打包在 `visml/skill/SKILL.md`）并使用 `vis` CLI 调查实验与沉淀结论。

## 从本机 W&B 只读导出、导入

```sh
# 用已有 W&B 客户端/凭证；不调用 init、login 或写接口
python -m visml.cli export-wandb ENTITY/PROJECT/RUN_ID --output /private/export.json
.venv/bin/vis import my-project --file /private/export.json --dry-run
.venv/bin/vis import my-project --file /private/export.json
.venv/bin/vis import my-project --file /private/export.json --verify
```

导出使用 `scan_history`（非采样 `history()`），保留原 `_step`、时间、配置、summary、状态和 metric 定义。导入单事务、来源指纹幂等、逐行核对；同 ID 的非导入 run 不会被覆盖，不修改 W&B 源数据。

大文件使用流式 JSONL 断点续传路径：

```sh
vis export-wandb ENTITY/PROJECT/RUN --output /private/run.jsonl --jsonl
vis convert-export --file /private/export.json --output /private/run.jsonl
vis import-job create my-project --file /private/run.jsonl
vis import-job run my-project --id IMPORT_ID --batch-size 1000
vis import-job show my-project --id IMPORT_ID
vis import-job cancel my-project --id IMPORT_ID
```

HTTP 仅提供 `/projects/PROJECT/imports` 的列表、详情和取消，不接受服务器任意文件路径，也不隐式启动导入。源端曾经采样/丢失的数据无法恢复；媒体、结构化历史、产物文件和 console 日志不随此 scalar 导入器迁移。

## 离线备份、单项目包、资源迁移与离线 Run 移动

```sh
# 离线全目录备份与恢复（先停止服务和所有 writer）
vis --data-dir /private/vis-data backup --output /private/backups/vis.tar
vis restore --file /private/backups/vis.tar --destination /private/restored-data

# 单项目包导出与导入
vis --data-dir /private/data export-project PROJECT --output /private/project.tar
vis import-project --file /private/project.tar --destination /private/new-root

# 本地资源 manifest 导入（visml.resources.v1）
vis import-resources PROJECT RUN --file /private/assets/manifest.json
vis resources PROJECT RUN

# 离线跨项目移动 run 与中断恢复
vis --data-dir /private/data move-run SOURCE RUN_ID TARGET --offline
vis --data-dir /private/data recover-moves
vis doctor --check-storage
```

- **全目录备份/恢复**：覆盖整个数据目录的 SQLite、笔记和普通文件，使用 SQLite backup/integrity 校验、manifest/hash 与源树稳定性检查；恢复只向不存在的新目录原子发布（Linux `renameat2(RENAME_NOREPLACE)` / macOS `renamex_np(RENAME_EXCL)`）。不承诺在线跨文件快照；已记录在 run config/笔记/日志中的密钥不会被自动脱敏。
- **单项目包**：保留项目 DB、笔记/历史、原生媒体、捕获日志与资源 CAS，导入只接受新独立数据目录，明确报告外部引用与未包含共享笔记。
- **资源 manifest**：支持 console 与签名可识别的 image/audio/video，按明确 `record_id`/`log_id` 绑定，artifact 条目只登记引用元数据，HTTP 仅按 opaque ID 下载。
- **离线 run 移动**：仅支持同一本机 SQLite data-root、规范 run ID 与预初始化的目标项目；必须停服务与所有 writer 并恢复 inbox；使用 pre/post images 与 journal 逐文件发布/fsync，中断后读写/导出/删除/备份均被准入锁拒绝，直到 `recover-moves` 或服务启动自动 roll-forward。旧地址可多跳重定向，终点删除后 ID 保留防复用，有依赖项目禁止直接删除。

## 检查

```sh
make check
make test
make ci
```

测试与门禁范围见[开发指南](../development/DEVELOPMENT.md)，扩展点和上游基线见[UPSTREAM](../development/UPSTREAM.md)，确切验收状态与保留边界见[状态文档](../status/BACKEND_STATUS.md)。
