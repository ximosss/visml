# Vis-ML 设计讨论纪要

日期:2026-11-16(最近更新:2026-11-23)
状态:历史设计讨论纪要,不是最终规格。现已有前端 demo 与部分后端实现;需求以[PRD](../product/PRD.md)为准,实现和实测情况见[状态文档](../status/BACKEND_STATUS.md)。

本文旧目录图/文件名保留为讨论历史；当前路径以[文档索引](../README.md)为准，上游集成记录见[UPSTREAM](../development/UPSTREAM.md)。

## 1. 定位

一个轻量化的个人 ML 实验全可视化平台。一句话:针对个人特化的 wandb,去掉不必要的冗长记录,加入 agent 层和 idea 层。

- agent 跑实验、改代码,人提供决策和方向。
- agent 可以在后台运行,但它产出的东西必须能随时观察。
- agent 看原始轨迹,人看转化后的产物,两者明确分开。
- 界面本身就是可视化的一部分,不只是实验数据的可视化。

核心判断:coding agent 在简陋的工具下已经能把实验跑起来,所以瓶颈不在 agent 的能力,而在人的注意力、验收成本和纠偏回路。Vis-ML 的价值要落在这三点上。

### 1.1 三层架构

| 层 | 职责 | 实现方式 |
|---|---|---|
| Basic | 记录、存储、查询实验数据 | fork Trackio,扩展它的 Python 后端和数据库;补上 LLM 训练(SFT、RLVR、OPD)的可观测性;增强 registry。见第 3 节 |
| Agent | 接入 coding agent,解读产物 | 通过 ACP。见第 5 节 |
| Idea | 记录和维护思考 | kanban 和 notes。见第 6 节 |

地址格式贯穿三层:Basic 层的对象有地址,Agent 层的评价锚定在地址上,Idea 层的卡片和笔记通过地址引用证据。

### 1.2 地址格式(建议,待确认)

形式:`vis://<项目>/<类型>/<标识>[/<子路径>][@<选区>]`

| 对象 | 地址示例 |
|---|---|
| run | `vis://proj/run/<run_id>` |
| 一个 run 的一条指标 | `vis://proj/run/<run_id>/metric/train/loss` |
| 指标的一段或一个点 | `...metric/train/loss@120..180`、`@120`、`@final`、`@min` |
| 一组 run 的同一指标(一张对比图) | `vis://proj/group/<group_id>/metric/reward` |
| 指标本身(指标卡) | `vis://proj/metric/train/loss` |
| 配置项 | `vis://proj/run/<run_id>/config/optimizer.lr` |
| 日志行 | `vis://proj/run/<run_id>/log@L120..L140` |
| episode | `vis://proj/episode/<episode_id>` |
| token 区间 | `vis://proj/seq/<seq_id>@t120..t180` |
| 某条 token 流的区间 | `vis://proj/seq/<seq_id>/stream/advantage@t120..t180` |
| trace 的一个 span | `vis://proj/trace/<trace_id>/span/<span_id>` |
| 产物版本 | `vis://proj/artifact/<名称>:v3`、`:best` |
| registry 里的资产 | `vis://registry-models/artifact/<collection>:<别名>` |
| 卡片、笔记 | `vis://workspace/card/<card_id>`、`vis://workspace/note/<路径>#<标题>` |

规则:

1. **路径标识对象,`@` 之后是选区。** 视图状态(平滑系数、坐标轴)不进地址,需要时放在网页 URL 的查询参数里。评论和评价只锚定“路径 + 选区”。
2. **用 id,不用显示名。** `run_id` 不随改名变化。
3. **指标名放在路径最后**,可以含 `/`。
4. **同一个字符串用在四处**:网页深链(把 `vis://` 换成站点前缀)、笔记里的证据链接、命令行 `vis show <地址>`、数据库里评论和评分的目标列。
5. **一个解析接口**:输入地址,返回类型、标题、数据、可执行的动作。这就是 5.3 的“地址 + 数据 + 动作”。
6. **数据版本不进地址。** 评价和评论另存一个数据指纹(如最后一步的步数),用来判断是否过期。

## 2. 现有工具调研

### 2.1 各家该取什么、该弃什么

| 工具 | 值得借鉴 | 不要学 |
|---|---|---|
| TensorBoard | 训练进程只往本地追加写文件,服务端是纯读者 | 没有 config 和 run 元数据 |
| MLflow | 数据模型:Experiment → Run → params / metrics / tags / artifacts;元数据库和产物存储分离;跨实验的模型目录 | 部署、线上服务、发布审批流程 |
| wandb | `init/log/finish`;config / history / summary 三分;日志非阻塞;面板布局可保存 | 云端同步、账号体系 |
| Jupyter | 输出按 MIME 类型渲染,分析等于任意代码产出富媒体 | 内核和 cell 状态,重且不可复现 |
| Hydra | 每个 run 一个目录,保存解析后的最终配置和命令行覆盖项 | 配置组合语法 |
| Trackio | 每项目一个 SQLite,API 兼容 wandb,给 LLM 用的 SQL 查询命令行,trace 与 logbook,artifact 与 registry 的数据模型 | Web 交互部分(你的判断) |
| Aim | RocksDB 存序列 + SQLite 存元数据,每个 run 独立容器再合并索引 | 个人平台初期用不上这个量级 |
| mlsweep | 笔记即 git 仓库、证据链接、活图表块、lint、界面与命令行对等 | 集群调度(个人平台不需要) |
| prime-rl | episode 数据模型、逐 token 流、agent 操控界面、带引文的报告 | 与 verifiers 的类型耦合 |
| Langfuse / Weave | Score / Feedback 实体,trace → span 结构 | 以请求为中心,没有训练步概念 |

### 2.2 mlsweep(仓库:apaz-cli/mlsweep)

核心是集群 sweep 调度(manager + worker + sweep 配置文件),跟踪和界面是附带的。与 Vis-ML 最相关的是 Notes:

- 笔记是 manager 托管的 git 仓库,agent 在任何机器上 clone、提交、推送,人在界面里看同一份。
- 证据链接:`[0.412](mlsweep:实验/run/val_loss@20000)`,打开笔记时与记录的指标比对,显示 ✓ 或 ⚠。
- 活图表块:笔记里写查询,页面按最新数据渲染,不贴截图。
- lint:检查链接、实验 ID、数字是否与指标一致;可生成提示词交给没写过笔记的 agent 做独立审查。
- 界面能做的事都有对应命令;`mlsweep wait` 的退出码专为 agent 轮询设计。

它没做的(在前端和数据库代码里搜索,未找到实现):

- 人到 agent 的反馈通道:锚定评论、“上次看过之后的变化”、问题队列只写在 `HCI_IDEAS.md` 里。
- 代码快照与 diff。
- 非标量数据:logger 只记标量。
- 脱离调度器使用:logger 只在 worker 启动的进程里生效。

### 2.3 Trackio(main 分支,2026-11-12)

- 核心跟踪功能与 wandb 基本对齐(指标、配置、媒体、表格、系统指标、告警、产物、报告)。
- 已有应用侧 trace:`trackio.Trace`,OpenAI 格式的 messages 加 spans(`span` / `generation` / `tool`),带 token、成本、延迟、状态;有 Traces 页面和命令行。
- 已有 logbook:`trackio logbook run -- <命令>` 自动记录命令、脚本、输出、产物,可挂载 coding agent 的会话记录。
- 已有 artifact 和 registry:artifact 有版本(内容相同则去重)、别名、与 run 的输入/输出关联;registry 是跨项目的目录,其中的 collection 通过链接指向源版本,不复制文件。
- 缺训练侧的 LLM 可观测性:没有训练步、episode、奖励、逐 token 信号的概念。
- 文档明确写了故意不提供一等的 sweep API,立场是 sweep 等于 Python 循环加 `group`。

### 2.4 prime-rl(2026-11-15)

仓库里有一个本地 dashboard,是目前看到最接近训练侧需求的实现。只读了监控代码和 dashboard 技能文档,没有实际运行。

| 层 | 内容 |
|---|---|
| 单位 | episode,按(训练步、train/eval、环境)寻址,下分 trace → 分支 → 节点 |
| 每条 episode 的摘要 | 各奖励分量、环境指标、耗时分解、token 与成本、截断/超时/错误、advantage |
| 逐 token 流 | `advantages`、`trainer_logprobs`、`entropies`,float32 二进制存储,摘要行只放偏移 |
| 事后标注 | trainer 算完后把逐 token 数据补写到已记录的 trace 上 |
| 实时 | 进行中的 rollout 单独成流,界面每秒轮询 |

三种训练范式的统一方式:每个 token 带一个(损失分量,权重),分量只有 `rl`、`ce`、`ref_kl`。SFT 走 `ce`,RLVR 走 `rl`,OPD 走 `ref_kl`(对教师的逐 token 反向 KL)。

agent 接入上的两个设计:

- `POST /api/view`:agent 让所有打开的标签页跳到指定的步、episode、节点,并高亮一段引文和理由。
- 带引文的报告:每条结论的脚注是一段 JSON,指向具体的 episode、节点和原文引用,提交前通过 API 验证能解析。

## 3. 基础层

### 3.1 组件

1. **数据模型**:Project → Run。Run 包含 config、指标序列、summary、媒体与产物、日志、代码状态(commit + diff)、环境、状态。
2. **记录 SDK**:兼容 wandb 的 `init/log/finish`,非阻塞,只写本地。
3. **存储**:每个 run 一个目录放产物、日志、原始轨迹,加 SQLite 存元数据。
4. **启动器**:形如 `vis run -- python train.py lr=1e-3`,快照配置、命令、git diff,捕获 stdout 和退出码。
5. **查询服务**:只读 API,服务端降采样,实时推送。
6. **人类界面**:多标签页查看器;runs 表格、多 run 对比、run 详情、可保存的视图。
7. **Registry**:跨项目的模型与数据集目录,见 3.5。
8. **Agent 接口与决策层**:见第 5 节。

后续决定:数据模型、记录 SDK、存储、查询服务和 Registry 的基础部分不再自研,由 Trackio 提供,见 3.6。启动器、界面和 agent 接口由 Vis-ML 实现。

### 3.2 整体结构

一条写入路径、一个存储、两个读取面:

```
agent 改代码
   │
   ▼
启动器 ──快照 config / git diff / 命令──┐
   │                                    ▼
训练脚本 ── SDK log ──────────►  run 目录 + SQLite
                                        │
                 ┌──────────────────────┴───────────────────┐
                 ▼                                          ▼
        原始层(agent 读)                          整理层(人读)
   完整日志、轨迹、SQL、命令行              表格、曲线、diff、样本、摘要
                 ▲                                          │
                 └────────── 决策与批注(人写,agent 读)◄──┘
```

“agent 看的和人看的分开”落在数据层:每条记录标明属于原始层还是整理层,界面默认只显示整理层。

### 3.3 LLM 训练可观测性

在 run / metrics / config 之上加四个实体:

1. **Episode**:奖励分量、环境指标、耗时、token 与成本、状态标记,外加稳定的样本 ID(用来看同一道题在不同训练步的回答怎么变)。
2. **Trace**:messages + spans 格式,让训练 rollout、应用 trace、coding agent 会话共用一个查看器。
3. **Token 流**:任意命名的浮点数组,与 token 对齐,二进制存储。SQLite 里的 JSON 放不下这个量级。
4. **Score**:(目标地址、名称、值、来源、评语),来源分为环境、judge、人、agent。同时承载人的锚定评论。

查看器:对话文本 + 按任意 token 流着色,一个组件覆盖 SFT、RLVR、OPD。

### 3.4 超参调优与 run 组

已定:Vis-ML 不做超参调优。搜索算法、搜索空间、预算、trial 调度都属于调参器(Optuna,或 agent 写的循环),Vis-ML 只记录和展示它们产出的 run。

已定:不设单独的 sweep 记录类型,用通用的 **run 组**,sweep 是它的一种用法。

- 理由一:sweep 视图(平行坐标、参数敏感度、种子波动带)只需要三样东西,即一组 run、它们的 config、一个目标指标。变化的维度可以由组内 config 的差异推导出来。
- 理由二:需要分组的不只有 sweep,还有多种子重复、消融、agent 的一轮迭代,它们要的是同一个东西。
- 理由三:搜索空间、预算、trial 状态是调参器的状态,Vis-ML 再存一份会与调参器不同步。

run 组的字段:

- 名称,以及成员 run。
- 目标指标和方向(可选),用于排序和敏感度视图。
- 重复维度(可选,如 `seed`),用于把同配置的 run 聚合成波动带。
- 附加元数据(自由格式),调参器可以把搜索空间和计划写在这里,Vis-ML 只展示,不解释。

“目的或假设”和父子关系不放在 run 组上,放在 Idea 层的卡片上(见第 6 节)。一个 run 可以属于多个组,例如同一个基线被多次对比引用。

代价:计划了但没启动的 trial 和被剪枝的 trial,Vis-ML 看不到,除非调参器写进附加元数据。失败的 run 不受影响,它们本身就是 run。

### 3.5 Registry:模型与数据集目录

需求:即使是个人,项目多了之后也需要一个统一的地方浏览和查阅所有模型和数据集。

Registry 位于项目之上,是全局的。数据模型参考 Trackio:

- **Artifact**:有类型(模型、数据集、评测结果等)。
- **Version**:按内容哈希去重。
- **Alias**:指向某个版本的可移动指针,如 `best`、`baseline`、`latest`。
- **Link**:run 与版本之间的关联,分输入和输出两个方向,由此得到血缘。
- **Collection**:registry 里的一项资产,通过链接指向各项目里的源版本,不复制文件。

不做的部分:发布审批流程、`staging` / `production` 的部署语义、线上服务。别名机制保留,含义由个人自己定。

Vis-ML 要在此之上做的:

1. **默认登记引用,不复制文件。** 记录本地路径或 Hub ID,加哈希和大小。checkpoint 很大,个人磁盘有限。
2. **模型页**:血缘链(基座 → 微调 → 再微调)、产出它的 run 的配置和代码 diff、在各数据集上的评测结果。
3. **数据集页**:版本、字段和样本预览、统计、被哪些 run 用过。样本 ID 与 Episode 的样本 ID 保持一致,这样能从一道题反查它在各个模型、各个训练步上的表现。
4. **模型 × 数据集评测矩阵**:跨项目的排行视图。
5. **磁盘视角**:哪些 checkpoint 没有被任何别名、笔记或评测引用,可以清理。agent 会产出大量 checkpoint,这一项对个人使用很实际。

已定的范围:只支持本地的模型和数据集,做登记和引用;不托管副本,暂不接外部来源。Trackio 已有对应能力:`artifact.add_reference("file:///路径")` 只把 URI 和 sha256 记进清单,不复制文件,版本、别名、血缘照常可用。

与其他部分的关系:

- 模型版本和数据集版本也是可寻址对象,所以弹窗评价、证据链接、锚定评论对它们同样适用(见 5.3)。
- 产物血缘与实验谱系树互补:谱系树回答“代码和配置怎么演变的”,产物血缘回答“这份权重从哪来、用了哪份数据”。

### 3.6 以 Trackio 为后端

已定:Basic 层 fork Trackio,直接扩展它的后端和数据库。不另起服务,不用旁路库。前端自己写。

核实结果(Trackio 0.45.1,读了代码和文档,没有运行):

- 后端是 Starlette + uvicorn,依赖里已经没有 Gradio。
- 官方支持自定义前端:`trackio show --frontend <目录>`,前端调用 `POST /api/<名称>`(文档 `docs/source/launch.md`)。
- API 约 45 个函数,覆盖 run、config、指标、系统指标、trace、artifact、registry、告警,以及只读 SQL 查询。
- trace 表已按 run 和训练步寻址,rollout 的对话内容可以直接用 `trackio.Trace` 记录。
- 自带前端靠定时轮询刷新数据。

fork 是 Trackio 认可的用法:README 有“Forking Trackio”一节,鼓励 fork 后加页面、指标和 API 路由;CONTRIBUTING 说非核心功能请 fork。

Trackio 不提供、需要在 fork 里补的:

| 缺口 | 做法 |
|---|---|
| 没有注册自定义接口的入口,API 表写死在 `_api_registry()` 里 | 在 fork 里往 API 表加函数;新路由通过 `create_trackio_starlette_app` 的 `extra_routes` 参数加入。ACP 会话需要的 WebSocket,Starlette 原生支持 |
| 不记录 git commit 和 diff,也不记录 `log()` 的调用位置 | 在 fork 的 `Run` 里加 |
| 没有 episode 摘要、token 流、run 组、评论、idea 的表 | 加到 Trackio 的项目库里 |
| trace 只能按 run、步和全文搜索筛选,不能按元数据(如奖励)筛选 | episode 摘要单独成表,奖励等字段做成可索引的列 |

扩展数据库时的约束(来自代码):

1. **每个项目一个 SQLite 文件。** run 组、episode、评论、指标卡属于项目,放项目库。跨项目的 idea 卡片和看板没有天然位置。Trackio 自己的 registry 用的是保留前缀 `registry-` 的项目,Vis-ML 可以照此用一个保留项目。
2. **删除和移动 run 的代码里写死了表名**(metrics、configs、system_metrics、alerts、traces)。新表必须加进 `delete_run` 和 `move_run`,否则会留下孤儿数据。新表按 `run_id` 关联,不按 `run_name`,这样改名应当不需要动新表;这一点只看了 SQL 语句,实现时要测。
3. **表结构版本记在 `PRAGMA user_version` 里**(当前 `SCHEMA_VERSION = 2`),上游会继续递增。Vis-ML 的迁移版本另存到 `project_metadata` 表,不动 `user_version`。
4. **Parquet 导出、导入和静态 Space 导出都按写死的表名工作。** 新表不会同步到 Hugging Face。只在本地用没有影响;公网 demo 如果走 Trackio 的同步路径,新数据不会出现。
5. **token 流是二进制**,不放进 SQLite 的 JSON 列,表里只存文件位置和偏移。

与上游保持同步(建议):

- 新代码放新文件。Trackio 自己的 `registry_storage.py` 就是这样:独立模块,复用 `SQLiteStorage` 的连接和锁。
- 上游文件只在少数几个点上改:`init_db` 里调一次建表函数,`_api_registry()` 合并一次,`delete_run` 和 `move_run` 各一处。`sqlite_storage.py` 有 6600 多行,改得越散,合并越难。
- 包名保持 `trackio`,这样 `import trackio as wandb` 和第三方集成继续可用。

同步策略(建议,待确认):停在发布版本上,按需合并;既不持续跟 main,也不永久冻结。

- 以某个发布标签为基线(当前是 0.45.1),保留 `upstream` 远端,只合并发布标签,不合并 main。
- 需要上游的某个功能或修复时才合并。上游的很多改动落在 Vis-ML 不用的部分(Svelte 前端、Space 同步和部署),只要不动这些目录,它们不会产生冲突。所以不要删除上游的 `trackio/frontend/`。
- 为改动点写一组测试:删除和移动 run 时新表的清理、两套迁移并存。每次合并后跑一遍。
- 仓库里放一个 `UPSTREAM.md`,记录基线版本和所有改过的上游位置。
- 退路:新表有前缀、新代码在独立目录,所以哪天合并成本太高,可以直接停止合并。

风险:Trackio 版本是 0.45,更新很快。fork 之后每次合并上游都有成本。

部署:自部署,不用 Hugging Face Space,所以“导出不含新表”不构成问题。需要注意的是另一点:Agent 层会在服务器上启动 coding agent,公网可访问时等于对外提供了执行命令的入口。公网 demo 应关闭 Agent 层或加认证。

### 3.7 Schema(建议,待确认)

#### 主流 RL 微调库怎么表示这些数据

读了五个库的类型定义(未运行):

| 库 | 组 | 单条轨迹 | 逐 token |
|---|---|---|---|
| Atropos `ScoredDataGroup` | 一组样本共用一个结构 | `tokens`、`masks`、`scores`、`messages`、`images` | `advantages`、`ref_logprobs`、`inference_logprobs`;蒸馏用 `[序列][位置][top_k]` 的 id 和 logprob |
| Tinker cookbook | `TrajectoryGroup`,奖励按组给出 | `Trajectory` → `Transition`(观测、动作、奖励、指标、日志) | `TokensWithLogprobs`;advantage 在组内中心化 |
| ART | `TrajectoryGroup` | `Trajectory`:消息与采样结果、`reward`、`metrics`、`metadata`、`logs`、起止策略版本 | 采样结果里的 logprob |
| verifiers v1 / prime-rl | `Episode.group` | `Episode` → `Trace` → 节点;`rewards` 是(分数,权重)的字典 | `prompt_ids`、`completion_ids`、`completion_logprobs`;另有 advantage、trainer logprob、熵三条流 |
| TRL GRPO | `num_generations` | 提示、补全、奖励、advantage 的表格 | 只记聚合值(kl、熵、clip 比例) |

共同点,也是 schema 必须覆盖的:

1. **组是一个层级。** 同一道题采样多次,advantage 在组内相对计算。
2. **奖励是总分加若干命名分量。**
3. **逐 token 至少四样**:id、采样时的 logprob、哪些 token 参与训练的掩码或权重、advantage。
4. **蒸馏需要每个位置多个值**(top-k),所以流不能只是一维。
5. **轨迹带策略版本**,用于看数据有多旧。

#### token 的通用表示

任何 transformer 的输入都是一串位置。与模态有关的只有一件事:一个位置对应原始内容的哪一块。其余(流、着色、选区、地址)都与模态无关。

- **序列**:一串位置,切成若干片段。
- **片段**:一段连续位置,带角色(system、user、assistant、tool 等)和布局。布局说明位置如何映射回原始内容:
  - 文本:每个 token 对应的字符串,界面不需要加载 tokenizer。
  - 图像(ViT):行数、列数、patch 大小、图片路径,位置换算成图上的方块。
  - 音频:每帧时长、音频路径,位置换算成时间段。
  - 其他(动作 token 等):只按序号显示。
- **流**:与位置对齐的一组数。token 的 id 本身也是一条流。每条流有名称、类型、每个位置的值个数、覆盖的位置范围、来源。

布局挂在片段上,所以一条序列里可以先是图像 patch 再是文本,覆盖 VLM。不支持 N×N 的数据(如注意力图),需要时另加。

流的命名约定:`ids`、`logprob`、`entropy`、`advantage`、`weight/rl`、`weight/ce`、`weight/ref_kl`、`ref_logprob`、`kl`、`topk_ids`、`topk_logprob`。名称不限于这些。

#### 表

新表统一加 `vis_` 前缀,避免与上游将来新增的表重名。全部按 `run_id` 关联。

```sql
-- run 组(项目库)
CREATE TABLE vis_groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT,                       -- 自由标签:sweep / seeds / ablation
  objective_metric TEXT,
  objective_goal TEXT,             -- min / max
  replicate_key TEXT,              -- 如 seed
  meta TEXT NOT NULL DEFAULT '{}', -- 调参器可写入搜索空间和计划
  created_at TEXT NOT NULL
);
CREATE TABLE vis_group_runs (
  group_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  PRIMARY KEY (group_id, run_id)
);

-- episode 摘要(项目库)
CREATE TABLE vis_episodes (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  step INTEGER NOT NULL,
  split TEXT NOT NULL,             -- train / eval
  env TEXT,                        -- 环境或数据集名
  sample_id TEXT,                  -- 题目 id,与数据集里的样本 id 一致
  rollout_group TEXT,              -- 同一道题的多次采样
  policy_version INTEGER,          -- 采样时的权重版本
  reward REAL,
  rewards TEXT,                    -- {分量名: 值}
  metrics TEXT,
  status TEXT,                     -- ok / error / timeout / truncated
  n_turns INTEGER,
  n_input_tokens INTEGER,
  n_output_tokens INTEGER,
  duration_ms REAL,
  cost_usd REAL,
  trace_id TEXT,                   -- 指向 Trackio 的 traces.id
  created_at TEXT NOT NULL
);
CREATE INDEX vis_episodes_run_step ON vis_episodes (run_id, step, split);
CREATE INDEX vis_episodes_sample ON vis_episodes (sample_id);

-- token 序列(项目库)
CREATE TABLE vis_sequences (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  episode_id TEXT,                 -- 可空,序列可以独立存在
  ordinal INTEGER,                 -- episode 内第几条
  vocab TEXT,                      -- tokenizer 或 codebook 的标识
  n_tokens INTEGER NOT NULL,
  segments TEXT NOT NULL           -- [{start, end, role, layout}]
);

-- token 流(项目库)
CREATE TABLE vis_token_streams (
  sequence_id TEXT NOT NULL,
  name TEXT NOT NULL,
  dtype TEXT NOT NULL,             -- int32 / float32 / uint8
  width INTEGER NOT NULL DEFAULT 1,-- 每个位置的值个数,top-k 时为 k
  start INTEGER NOT NULL DEFAULT 0,-- 覆盖的起始位置
  count INTEGER NOT NULL,          -- 覆盖的位置数
  source TEXT,                     -- sampler / trainer / teacher
  file TEXT NOT NULL,
  offset INTEGER NOT NULL,
  written_at TEXT NOT NULL,
  PRIMARY KEY (sequence_id, name)
);

-- 评分、评论、agent 评价(项目库;跨项目的放保留项目)
CREATE TABLE vis_scores (
  id TEXT PRIMARY KEY,
  target TEXT NOT NULL,            -- 地址
  name TEXT NOT NULL,              -- 评论用 comment,agent 评价用 review
  value REAL,
  label TEXT,
  body TEXT,
  source TEXT NOT NULL,            -- env / judge / human / agent
  author TEXT,                     -- 人,或 agent 名加模型名
  data_fingerprint TEXT,           -- 写下时的数据指纹,用于标记过期
  thread_id TEXT,                  -- 弹窗里的对话线程
  created_at TEXT NOT NULL
);
CREATE INDEX vis_scores_target ON vis_scores (target);
```

说明:

- **Trace**:沿用 Trackio 的 `traces` 表,不改。episode 通过 `trace_id` 指向它。
- **Artifact、版本、别名、链接**:沿用 Trackio 的四张表和 registry 的表,不改。
- **SFT 的样本也是 episode**:没有奖励,损失放在 `metrics` 里,逐 token 损失是一条流。
- **流可以事后补写**:采样时写 `ids` 和 `logprob`,训练器算完再补 `advantage` 和 `entropy`,所以主键是(序列,流名)。
- **token 流的文件**放在数据目录下 `sequences/<项目>/<run_id>/`,追加写。
- **代码快照**:Trackio 已经把启动命令记在 config 的 `_Command` 里。照同样方式加 `_GitCommit` 和 `_GitDirty`,diff 存成文件。


## 4. 可视化要揭示什么

原则:揭示 agent 的文字总结里看不到、或会被它掩盖的东西。

| 揭示的信息 | 为什么 agent 的总结给不了 |
|---|---|
| 实验谱系树:每个实验从哪个分支来、改了什么、结果如何、哪些是死路 | 总结是线性叙事,看不出搜索过程和预算花在哪 |
| 未被任何笔记引用的 run 和失败的 run | agent 倾向只报告成功的,这是选择性报告的检测器 |
| 种子间的波动带,差异是否大于噪声 | “提升 3%”这句话不带方差 |
| 样本级输出:预测、rollout、逐 token 信号 | 指标正常但行为错误的 bug 只能在样本里看到 |
| 上次查看之后的变化 | 人的注意力稀缺,不该重读全部 |

谱系树和未引用 run 可视化的是研究过程,不是单次实验的数据,这是与现有工具差别最大的地方。

## 5. Agent 层

### 5.1 接入:ACP

ACP(Agent Client Protocol):客户端把 agent 的 CLI 作为子进程启动,通过 stdio 上的 JSON-RPC 收发消息、工具调用、权限请求、流式更新。

| Agent | 接入方式 |
|---|---|
| Claude Code | 适配器 `@agentclientprotocol/claude-agent-acp` |
| Codex | 适配器 `@zed-industries/codex-acp` |
| OpenCode | 原生 `opencode acp` |
| Antigravity | 原生 `agy acp` |
| Pi | 社区适配器 `pi-acp`,桥接到 Pi 的 RPC 模式 |

反方向(agent 读 Vis-ML 的数据)以命令行 + skill 文件为主,MCP 为辅。Pi 的适配器目前会忽略客户端传入的 MCP 配置,命令行对所有 agent 都可用。

### 5.2 核心想法:每个组件附带 agent 的理解和评价

界面上每个可见组件都可以打开一个弹窗,里面是 agent 对它的理解和评价,并能接着对话。目的是帮研究者学习,同时判断问题。

三处调整:

1. **不预先给所有组件生成评价。** 分两级:
   - 规则检测器始终运行(NaN、发散、平台期、run 间差异小于噪声),只在组件角上打标记。
   - agent 的评价在点开时才生成,按“组件地址 + 数据版本”缓存,数据变了标为过期。
2. **给 agent 数据,不给截图,并让它算。** 发过去的是数值序列和视图状态(平滑系数、筛选、选中区间)。用 coding agent 的理由就在这里:它能写代码算斜率、方差、显著性。
3. **依据画回组件上。** 引用的步数区间在曲线上高亮,引用的 run 可点击跳转。

### 5.3 统一抽象:组件 = 地址 + 数据 + 动作

每个可见对象有一个稳定地址、一份可序列化的数据上下文、一组可执行动作。以下几件事共用这套机制:

- 人问 agent:弹窗把地址和数据发过去。
- agent 标注组件:评价和高亮区间锚定在地址上。
- agent 操控界面:跳转到某个地址。
- 笔记引用证据:证据链接和引文本质都是这个地址。
- 人留评论:Score 实体的目标字段就是这个地址。

| 组件 | agent 默认回答什么 |
|---|---|
| 曲线 | 趋势、平台期、发散;差异是否大于噪声 |
| runs 表格中选中的两行 | 两个 run 差在哪:配置 diff、代码 diff、指标差 |
| 某个配置项 | 参数含义,相对默认值和其他 run 改了多少 |
| 一条 rollout | 奖励为什么低,哪一轮开始出错,对应的 token 区间 |
| 奖励分布 | 是否双峰,哪些题目稳定失败 |
| 一组 run 的平行坐标 | 哪个参数最敏感,有无交互作用 |
| 一个模型版本 | 它从哪来、和上一版差在哪、在哪些数据集上变好或变差 |
| 一个数据集版本 | 字段含义、分布有无异常、和上一版的差别、哪些模型在它上面评测过 |
| 日志报错 | 根因,指向哪行代码 |
| 系统指标 | 利用率低的瓶颈在哪 |

### 5.4 弹窗结构(已由第 7 节的指标页取代)

- 上部:组件本身的放大版,保持可交互。
- 中部:固定四段,即结论、依据、不确定、建议查看。
- 下部:接着对话。

对话线程持久化并挂在地址上。线程有两个出口:“存为笔记”和“交给执行 agent”。居中弹窗会遮住上下文,依据链接在新标签页打开。

评价示例(针对一张 reward 曲线,3 个 run、20 步):

- 结论:20 步内三个 run 都没有上升趋势,其中一个还从约 0.63 缓降到约 0.56。
- 依据:平滑后的三条线基本水平;原始值单步在约 0.05 到 0.9 之间摆动,远大于 run 之间约 0.1 到 0.2 的差距。
- 不确定:每步样本数可能太少,三个 run 的排序未必可信。
- 建议查看:每步的 episode 数量,以及该步的奖励分布。

### 5.5 两类会话

同一套 ACP 连接,配两种会话:

- **解读会话**:只读,绑定一个组件,生命周期短。
- **执行会话**:在代码仓库里长时间运行,改代码、跑实验。

权限(已定):解读会话的只读和沙箱交给各个 agent CLI 自己处理,Vis-ML 不另做沙箱。有一点绕不开:在 ACP 里,agent 需要授权时是向客户端发请求,而 Vis-ML 就是客户端。所以 Vis-ML 至少要把授权请求转到界面上让人点,或者对解读会话统一拒绝写操作。

支持多个 agent 的最大用处:让没有跑这个实验的 agent 来做解读,相当于独立审查。执行 agent 评价自己的结果时倾向于自圆其说。

### 5.6 agent 接入该突出的四点

1. 产出可核查:每个结论绑定到数据,机器能查出编造或过期的数字。
2. 出处自动记录:每次运行自动快照代码 diff、配置、命令。
3. 反馈带上下文:人在某个对象上留言,agent 收到留言加所指对象,在下一个自然停顿点读取。
4. agent 负责写视图:人说“给我看 X”,agent 写视图描述,平台用实时数据渲染并保存。

### 5.7 解读的重心:指标

已定:目前 agent 带来的理解集中在解释指标上,共五项:

1. 指标的定义和意义。
2. 对应的定义代码。
3. 训练中指标的发生链路。
4. 指标的图形表示。
5. 判断发展趋势和好坏。

建议(待确认):做成“指标卡”。

- 前四项是“指标名 + 代码版本”的属性,与具体 run 的数据无关。每个指标生成一次,代码变了才重新生成,所有 run 共用。
- 只有第五项依赖数据,按 5.2 的方式在点开时生成。
- 为支持第二、三项,记录每个指标名第一次被 `log()` 时的调用位置(文件和行号),并配合代码快照。调用位置只是起点:在训练框架里它常常指向一个通用的日志函数,真正的计算在上游,需要 agent 顺着代码往回找。
- 发生链路的末端应能落到样本。例如平均奖励下降时,链路要能指到是哪些 episode 造成的。

## 6. Idea 层

已定:Idea 层记录和维护思考,形式是 kanban 和 notes。agent 在这一层的作用:

- 领取实验任务(暂时保留)。
- 即时更新实验进度。
- 自动整理 notes。
- 总结实验。

### 6.1 卡片模型(建议,待确认)

- **卡片就是一篇 markdown 笔记。** 属性写在文件开头的 frontmatter 里,正文是这个想法的记录。
- **属性**:标题、状态、父卡片、关联的 run 组(可以多个,可以跨项目,用地址引用)、结论。
- **状态**:想法、进行中、已有结论、放弃。“已有结论”再区分支持、不支持、不确定。
- **看板**:卡片按状态分列。
- **谱系树**:卡片按父子关系展开,每张卡片下面可以展开到 run 组,再到 run。
- **进度**:run 在跑、完成、失败这些从关联的 run 组自动汇总,不靠 agent 汇报。结论由 agent 或人写,带证据链接。
- **未归属的 run**:不属于任何卡片的 run 单独列出。agent 跑了但没有对应想法的实验会出现在这里。

关系:卡片 1 对多 run 组;run 组多对多 run。父子关系和“假设”只存在于卡片上。

### 6.2 notes 的形式

已定:notes 就是普通的 markdown 文档。不做 Notion 式的块编辑。

建议(待确认):

- **放在一个 git 仓库里**,按项目分目录。agent 用普通的文件工具读写,git 提供历史和 diff。
- **想法卡片也是 markdown 文件**,状态、父卡片、关联的 run 组写在 frontmatter 里。看板和谱系树从这些文件读出来。
- **数据库里只放从文件派生的索引**,可以随时重建。文件是唯一的事实来源。保留项目里因此不存卡片本身,只存索引和跨项目的评论。
- **界面**是文件树加 markdown 编辑和预览。图表和证据链接写成代码块和普通链接,预览时渲染。

## 7. 前端:项目视图与指标页

除标明“已定”的部分外,本节是建议,要通过前端 demo 来检验(见第 10 节)。

用词:本节的“指标卡”指关于一个指标的知识;第 6 节的卡片是想法卡片,两者无关。

### 7.1 项目视图

来自草图,已定的部分:

- **首页**:新建、导入、导出项目,以及最近打开的项目。
- **项目视图的标签栏分两段**:左边是固定标签,右边是额外标签。
- **固定标签**:Overview(项目元信息、registry 等)、Runs(主要工作区)、Idea(本项目的实验总结和人的思考)、History(曾经关闭的指标页)。
- **额外标签**:从 Runs 里把一个指标展开得到的指标页,带完整的 agent 对话。

建议补充:

- **Overview** 里放一段项目简介(任务、模型、数据集、主要指标和目标值)和代码仓库路径。它们是 agent 的默认上下文。
- **Runs** 左侧是 run 列表(多选、显隐),右侧是分节的面板。每个面板有标题、图、规则检测器的标记、指标卡的一行摘要、展开按钮。
- **Idea** 分 plan、progress、notes。跨项目的范围已定:想法卡片归属一个项目;关联了本项目 run 组的外项目卡片也显示,带来源标记。全部卡片的总览放在首页。
- **导出**的内容是项目库、媒体、token 流文件和该项目的笔记目录。

之前 5.4 的居中弹窗由额外标签页取代。

### 7.2 两个对象:指标卡和指标页

| | 指标卡 | 指标页 |
|---|---|---|
| 是什么 | 关于一个指标的知识:定义和意义、定义代码、发生链路、怎么读图 | 一个工作区:指标、run 集合、视图状态、对话线程 |
| 由什么决定 | 项目、指标名、代码快照 | 自己的 id |
| 是否共享 | 多个页、多个 run 共用 | 不共享 |
| 是否随数据变 | 不变,代码变了才变 | 其中的趋势判断随数据变 |

打开规则(已定):

- 点展开时,如果已有打开的页,且指标名和 run 集合都相同,就切过去;否则新建。
- 从 History 重新打开是恢复原来那一页,不新建。
- 一个面板里有多个指标名时,展开的是点中的那条;其余的作为上下文自动带上。

页的类型是通用的。先做指标页,以后 run、episode、模型版本都可以用同一套机制展开成页。

### 7.3 指标页的布局

```
┌ 指标名 · run 标签 · 代码版本状态 · agent 选择 ─────────────────────┐
│ 左栏:指标                          │ 右栏:对话                    │
│  图(可刷选区间)                    │  上下文条(可增删的标签)      │
│  1 定义和意义                        │  消息流                        │
│  2 定义代码(文件和行号)            │  (工具调用、授权请求、依据)  │
│  3 发生链路(节点列表)              │                                │
│  4 怎么读这张图                      │                                │
│  5 趋势判断(带过期标记)            │  输入框(用 @ 引用)           │
└──────────────────────────────────────────────────────────────────┘
```

| 段 | 内容 | 属于 | 何时生成 |
|---|---|---|---|
| 1 定义和意义 | 文字说明 | 指标卡 | 第一次打开时,之后复用 |
| 2 定义代码 | 计算处和记录处的文件、行号,可点开看快照里的代码 | 指标卡 | 同上 |
| 3 发生链路 | 有序节点,例如 rollout → 奖励函数 → 每条 episode 的奖励 → 筛选 → 批内平均 → 记录。每个节点带代码位置,能对应到数据的节点带数据地址,末端可到 episode | 指标卡 | 同上 |
| 4 怎么读这张图 | 坐标轴、单位、平滑和阴影带的含义、正常范围 | 指标卡 | 同上 |
| 5 趋势判断 | 结论、依据、不确定、建议查看;依据的区间画回图上 | 指标页 | 点击生成;数据变了标过期,不自动重算 |

### 7.4 上下文组装

原则:小而精确的东西直接放进提示词;大的东西只给地址,由 agent 自己取。

默认上下文(自动带上,显示为标签):

| 项 | 给法 |
|---|---|
| 本页的指标和 run 集合 | 地址,加每个 run 的摘要:点数、首末值、最值、约 200 点的降采样序列 |
| 当前视图和选区 | 平滑系数、x 范围、刷选的区间 |
| 实验代码 | 不贴内容。会话的工作目录就是代码仓库;另给出该 run 的 commit 和 `log()` 的调用位置作为起点 |
| 已有的指标卡 | 四段内容,以及是否过期 |
| 项目简介 | Overview 里的那段文字 |
| 所属的想法卡片 | 假设、目标指标和方向、基线 run、已有结论 |
| 提到这个指标的笔记和评论 | 只给标题和地址 |

用 @ 可选加入:其他 run 或 run 组、另一个指标、某一步的 episode、笔记或想法卡片、以往的对话、代码文件或行、配置项、模型或数据集版本。

对四个候选的回答:

1. **整个实验代码**:默认提供,方式是把会话的工作目录设为代码仓库,不是贴进提示词。
2. **以往对话**:本页自己的对话自动延续。其他页的对话用 @ 加入,只给摘要和地址。
3. **notes**:相关笔记的标题默认给,正文用 @ 加入。
4. **当前 run**:默认给,它是页面身份的一部分。

Idea 层要让 agent 知道的核心是参照物。判断“好坏”需要目标值、基线和假设,这三样都来自想法卡片和 run 组。没有它们,agent 只能描述形状,不能下判断。

规则:

- **@ 插入的是地址**,发送时才解析。解析失败的标签标红,不静默丢弃。
- **组装是一个纯函数**:输入页面状态、引用列表、agent 的能力,输出内容块列表。可以单元测试,也可以在界面上预览将要发送的内容。
- **每类上下文有固定的大小上限**,超出只给地址。
- **每条用户消息存一份上下文快照**。与上一条不同的部分,作为“视图变化”发给 agent。
- **对应到 ACP**:文本块和资源链接是所有 agent 必须支持的;内嵌资源需要 agent 声明 `embeddedContext` 能力,没有就降级成文本。

### 7.5 指标卡的生成、校验和复用

代码版本按最简单的做法(已定),暂不考虑性能:

- **记录**:启动 run 时记下 git commit、工作区是否有未提交的改动,有的话把 diff 存成文件。
- **会话直接在代码仓库目录里运行**,不建 worktree。
- **提示**:当前代码与该 run 记录的 commit 不一致时,页头显示提示,并把这一点告诉 agent。

其余(建议):

- **生成**:agent 从 `log()` 的调用位置出发,顺着代码往上找计算过程。
- **写入**:agent 通过命令(如 `vis card set`)写入指标卡,不从聊天文本里解析。写入时校验:引用的文件和行存在,引用的地址能解析。校验失败把错误返回给 agent 让它改。
- **复用**:指标卡记下它引用了哪些文件和当时的 commit。另一个 run 的 commit 里这些文件没有变,就直接复用;变了就标“定义可能已变”。
- **没有 git 仓库时**:页头提示代码版本无法保证。

以后需要时再升级:把工作区写成一个 git commit 对象,会话在它的 worktree 里运行。那样 agent 看到的代码与跑实验时完全一致,写临时文件也不影响真实仓库。

### 7.6 页面和会话的生命周期

- **服务端拥有会话,浏览器只是订阅者。** 每个对话线程有一份只追加、带序号的事件日志。刷新、断线、多窗口都按序号补齐。界面是事件日志的投影。
- **对话记录以 Vis-ML 的事件日志为准**,不依赖 agent 自己保存的会话。
- **进程**:发第一条消息时才启动 agent;空闲超时后结束;并发会话数有上限。
- **关闭标签**:取消进行中的回合,保存已有内容,页面进入 History。
- **从 History 恢复**:页面内容和对话记录直接可看。继续对话时,按 agent 声明的能力依次尝试 `session/resume`、`session/load`;都不支持或失败,就开新会话并带入摘要。界面明确显示是哪一种。
- **一个会话同时只跑一个回合**。回合进行中,发送按钮变为停止,新消息排队。
- **授权请求**显示为对话里的一项。没有浏览器连接时,等待超时后拒绝。
- **换 agent**:在同一线程里开新会话,带入摘要;事件日志里记录分段。
- **能力表**:初始化时读取每个 agent 声明的能力,界面据此显示或隐藏功能。

### 7.7 新增的表

都在项目库里。

```sql
CREATE TABLE vis_pages (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,              -- metric,以后可扩展
  target TEXT NOT NULL,            -- 地址,如 vis://proj/metric/reward
  runs TEXT NOT NULL,              -- run_id 列表
  view TEXT NOT NULL DEFAULT '{}', -- 视图状态
  thread_id TEXT,
  status TEXT NOT NULL,            -- open / closed
  position INTEGER,                -- 在标签栏里的顺序
  opened_at TEXT NOT NULL,
  closed_at TEXT
);

CREATE TABLE vis_threads (
  id TEXT PRIMARY KEY,
  title TEXT,
  summary TEXT,                    -- 用于恢复和被 @ 引用
  created_at TEXT NOT NULL
);

CREATE TABLE vis_thread_events (
  thread_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  ts TEXT NOT NULL,
  type TEXT NOT NULL,              -- 用户消息、agent 消息、工具调用、授权、会话分段等
  agent TEXT,
  session_id TEXT,
  payload TEXT NOT NULL,
  PRIMARY KEY (thread_id, seq)
);

CREATE TABLE vis_metric_cards (
  id TEXT PRIMARY KEY,
  metric_key TEXT NOT NULL,
  commit_hash TEXT,                -- 生成时所依据的 commit
  sections TEXT NOT NULL,          -- 四段内容
  cited_files TEXT NOT NULL,       -- 引用的文件和行
  author TEXT,                     -- agent 名加模型名
  created_at TEXT NOT NULL
);
```

趋势判断存在 3.7 的 `vis_scores` 里,目标是页的地址,带数据指纹和线程 id。

### 7.8 容易出问题的地方

| 问题 | 设计上的对策 |
|---|---|
| 同一指标重复开页,或不该合并的被合并 | 页有自己的 id;去重只看(指标名,run 集合) |
| 刷新、断线、多窗口后对话丢失或重复 | 服务端事件日志带序号,界面只做投影 |
| 关闭后恢复不了 | 记录存在 Vis-ML;恢复按能力逐级降级,并告诉用户 |
| agent 读到的代码不是跑实验时的代码 | 先只做提示:记录 commit,不一致时在页头和上下文里说明 |
| 指标卡过期但没人知道 | 记下引用的文件,按文件是否变化判断 |
| 趋势判断对应的是旧数据 | 数据指纹;过期只标记,不自动重算 |
| 上下文重复、过期或过大 | 纯函数组装、固定上限、快照差异、发送前可预览 |
| agent 的输出格式不稳定 | 指标卡由命令写入并校验,不解析聊天文本 |
| 回合进行中又发消息或关页 | 排队和取消的规则写死 |
| 各 agent 能力不一致 | 能力表,缺能力时降级 |

## 8. 技术栈与目录布局(建议,待确认)

### 8.1 技术栈

| 部分 | 选择 | 说明 |
|---|---|---|
| 后端 | Trackio fork 现有的 Python、Starlette、uvicorn、SQLite、orjson、numpy | 不引入新的 Web 框架 |
| ACP | 官方 Python SDK(`agent-client-protocol`) | 自带启动 agent 子进程并接管 stdio 的函数 |
| 实时 | WebSocket | ACP 会话的流式输出,以及数据更新的推送 |
| 前端 | TypeScript、React、Vite | 见下 |
| 多标签布局 | dockview(候选) | 标签页、分栏、拖拽 |
| 图表 | ECharts(候选) | 自带平行坐标和区间标记,后者用于把 agent 的依据画回曲线 |
| 表格和长列表 | TanStack Table 与 Virtual(候选) | runs 表格,上万 token 的序列视图 |
| 笔记编辑器 | CodeMirror(候选) | 普通的 markdown 编辑加预览 |

demo 实际装的版本:React 19.3、Vite 8.3、TypeScript 7.0、ECharts 6.1、marked 18.2。demo 没有用 dockview、TanStack 和 CodeMirror,标签栏是手写的,笔记的源码模式是普通文本框。
| agent 用的命令行 | `vis` 命令加一份 SKILL.md | 对所有 agent CLI 都可用 |

前端选 React 而不是沿用 Trackio 的 Svelte:Trackio 的前端是 Svelte 5 加 Vega-Lite,沿用可以借它的组件,但已经决定不用它的 Web 部分;多标签布局和块编辑器在 React 生态里可选的成熟库更多。这是判断,不是硬约束。

标了“候选”的库没有核对当前版本和维护状态,选定前要查。

### 8.2 目录布局

```
Vis-ML/                    # git 仓库,fork 自 gradio-app/trackio
├── trackio/               # 上游代码,只在几个点上改
│   └── frontend/          # 上游的 Svelte 界面,不用,不删
├── visml/                 # 所有新增的 Python 代码
│   ├── schema.py          # 新表和自己的迁移
│   ├── storage/           # groups、episodes、sequences、scores
│   ├── address.py         # 地址的解析、生成、求值
│   ├── api.py             # 合并进 Trackio 的 API 表
│   ├── routes.py          # WebSocket 等新路由
│   ├── acp/               # ACP 客户端、会话管理、agent 列表
│   ├── capture.py         # git 快照、log() 调用位置
│   ├── detectors.py       # 规则检测器
│   ├── notes/             # 笔记仓库、索引、lint
│   ├── cli.py             # vis 命令
│   └── skill/SKILL.md
├── web/                   # 新前端,构建产物通过 --frontend 提供
├── tests/visml/
├── DESIGN.md
└── UPSTREAM.md            # 基线版本和改过的上游位置
```

数据目录:Trackio 默认放在 `~/.cache/huggingface/trackio`,这是缓存目录,不适合放主数据。用 `TRACKIO_DIR` 改到独立位置:

```
~/.vis-ml/
├── <项目>.db              # 每个项目一个库
├── vis-workspace.db       # 保留项目
├── media/  artifacts/     # Trackio 原有
├── sequences/<项目>/<run_id>/   # token 流的二进制文件
└── notes/                 # 笔记的 git 仓库
```

## 9. 已定与未定

### 已定

- 三层架构:Basic、Agent、Idea(见 1.1)。
- 前端从零写,后端充分利用现有工具。
- 界面自己设计,整体做成多标签页查看器。
- Basic 层 fork Trackio:扩展它的后端和数据库,不另起服务、不用旁路库;不用它的 Web 部分(见 3.6)。
- 需要 LLM 训练可观测性(SFT、RLVR、OPD)。
- 不做超参调优,那不是 Vis-ML 该做的事。
- 需要 Registry:跨项目统一浏览模型和数据集。
- 通过 Web/GUI 使用主流 coding agent CLI,接入走 ACP。
- 每个组件可弹窗查看 agent 的评价并继续对话;“地址 + 数据 + 动作”的抽象。
- agent 的解读目前集中在指标上(见 5.7)。
- 项目视图的标签栏分固定标签(Overview、Runs、Idea、History)和额外标签;指标从 Runs 展开成额外标签页,带完整的 agent 对话;关闭后进入 History(见 7.1)。
- Idea 层用 kanban 和 notes;agent 负责更新进度、整理 notes、总结实验,领取任务暂时保留(见第 6 节)。
- 跨项目数据放在一个保留项目里(见 3.6)。
- 自部署,不用 Hugging Face Space。
- Registry 只支持本地模型和数据集的登记与引用,不托管副本,暂不接外部来源(见 3.5)。
- 解读会话的权限和沙箱交给 agent CLI 处理(见 5.5)。
- 用通用的 run 组代替 sweep 记录类型(见 3.4)。
- notes 是普通的 markdown 文档(见 6.2)。
- 指标页的去重只看“指标名 + run 集合”(见 7.2)。
- 代码版本按最简单的做法:记录 commit,会话在仓库目录里运行,不一致时提示(见 7.5)。
- Idea 标签的跨项目范围(见 7.1)。
- 前端先做一个 demo 来看(见第 10 节)。

### 未定

我给出、你没有反对但也没有明确确认的建议。它们都不妨碍做前端 demo:

- **地址格式**(见 1.2)。
- **与 Trackio 上游的同步策略**:停在发布版本,按需合并(见 3.6)。
- **Schema**(见 3.7、7.7)。
- **Idea 层的卡片模型**,以及 notes 放在 git 仓库里(见 6.1、6.2)。
- **技术栈和目录布局**(见第 8 节)。

要靠 demo 检验的:

- **项目视图、指标页的布局、上下文条和 @ 的交互**(见第 7 节)。

### 待办(来自你的笔记)

- demo 部署到公网,接入 bird-text2sql 的数据。

## 10. 第一版范围和前端 demo(建议,待确认)

本文记录的设计比“个人特化的 wandb 加 agent 层和 idea 层”这句话大得多。第一版只做主干,其余推后。

### 10.1 第一版做什么

| 做 | 推后 |
|---|---|
| fork Trackio,数据目录、run 组、记录 commit | token 流和 episode 的查看器 |
| Runs:run 列表加分节的面板 | 规则检测器 |
| 指标页:五段内容、对话、上下文条和 @ | registry 的增强(评测矩阵、磁盘视角) |
| 接一个 agent(ACP),对话记录存事件日志 | 多 agent 切换,`session/resume` 和 `session/load` 的恢复 |
| 指标卡由命令写入并校验 | 谱系树、证据链接的 lint |
| Idea:markdown 笔记、想法卡片、看板 | 代码快照的 worktree |
| History | agent 领取实验任务 |

### 10.2 前端 demo

目的:在写后端之前,先看布局和交互对不对。

- **形式**:纯前端,数据是写死的样例,对话是预先写好的脚本。不接 Trackio,不接真实 agent。
- **样例数据**:仿照 bird-text2sql 的 RL 训练,几个 run,奖励、验证集指标、token 数等十来个指标。
- **包含的页面**:首页;项目视图的四个固定标签;Runs 的面板;从面板展开成指标页并进入额外标签;指标页的五段、对话、上下文条和 @ 菜单;关闭后进 History 并可恢复;Idea 的 plan、progress、notes。
- **不包含**:真实数据、真实 agent、token 查看器、registry 页面。
- **位置**:仓库的 `web/` 目录,以后直接在它上面接后端。

状态:已做出第一版,在 `web/` 目录。运行方式:

```sh
cd web
npm install
npm run dev      # http://localhost:5173
npm run build    # 类型检查加打包
```

demo 里的简化,与设计不同的地方:

- **数据**是按固定种子生成的,刷新页面后所有状态(打开的页、对话、对笔记的修改)都会重置。
- **agent 是脚本**。它只响应五类问题:判断趋势、解释指标、比较 run、分析选区、生成指标卡。回答里的数字是从样例数据实时算出来的。
- **指标卡**有 3 个预先生成,其余 9 个要点“生成指标卡”,用来演示生成、授权、校验失败后重试的过程。
- **有一个 run 一直在跑**(每 2 秒加 5 步),用来演示实时更新和趋势判断的过期标记。
- **从 Runs 展开时,如果 History 里有同一页**,会弹出对话框让你选恢复还是新建。7.2 节原来写的是直接新建,这一点待你看过后决定。

## 11. 核实程度说明

- **ACP 协议细节**:读了官方文档的内容块、会话建立、提示回合三页。各个 agent 实际声明了哪些能力没有逐个核对。
- **代码快照的 git 做法**:是标准的底层命令组合,没有在本项目里实测。
- **RL 微调库的数据类型**:读了 Atropos、Tinker cookbook、ART、verifiers、TRL 的类型定义和日志代码,没有运行。
- **ACP 的 Python SDK**:只看了官方文档的快速开始。
- **第 8 节的前端库**:凭通用认识列出,没有核对当前版本和维护状态。
- **Trackio 作为后端的可行性**:读了 `asgi_app.py`、`server.py`、`frontend_server.py`、`sqlite_storage.py`、`run.py` 和 `docs/source/launch.md`,没有实际启动服务或接入自定义前端。“不记录调用位置和 git 信息”来自代码搜索未命中。
- **扩展 Trackio 数据库的约束**:读了 `init_db`、迁移、`delete_run`、`rename_run`、`move_run`、Parquet 导出导入的代码,没有实际加表测试。
- **读过代码或文档**:mlsweep、Trackio、prime-rl(克隆后阅读,未运行);Aim 存储、Langfuse 数据模型、Weave 的 Call 与 Feedback、ACP 支持列表(查阅官方文档)。
- **未在本次讨论中核实,来自通用认识**:TensorBoard、MLflow、wandb、Jupyter、Hydra 的描述;Langfuse 的 Score 细节。
- **依据代码搜索得出的“没有”**:mlsweep 缺锚定评论、代码快照、媒体记录。搜索未命中不等于绝对不存在。

## 12. 参考

- mlsweep:https://github.com/apaz-cli/mlsweep
- Trackio:https://github.com/gradio-app/trackio
- prime-rl:https://github.com/PrimeIntellect-ai/prime-rl
- Aim 存储:https://aimstack.readthedocs.io/en/latest/understanding/data_storage.html
- Langfuse 数据模型:https://langfuse.com/docs/observability/data-model
- ACP agent 列表:https://agentclientprotocol.com/get-started/agents
- Antigravity CLI 的 ACP:https://antigravity.google/docs/cli/acp/
