# Vis-ML 正确性与性能基准

## 运行与比较

在同一台机器上，使用同一版 Python 和相同的负载。首次使用或依赖变化后运行 `make install-backend`。以下命令都在仓库根目录执行。

```sh
make test-backend                                      # 离线正确性契约与 Hypothesis 差分测试
make benchmark                                         # 运行全量 tracking-v3 耗时基准并保存本机基线
make benchmark BENCH_COMPARE=0001                      # 与指定基线编号对比（也支持绝对路径）
make benchmark BENCH_COMPARE=0001 BENCH_FAIL=median:20%
make benchmark BENCH_FILTER=wide                       # 仅跑子集用于局部调优（不覆盖完整基线）
make benchmark-memory                                  # pytest-memray 峰值内存回归门禁（Linux/macOS）
make benchmark-load                                    # Grafana k6 HTTP+WS 真实并发压测（需本机安装 k6）
```

`BENCH_FAIL=median:20%` 演示可选门槛，任一匹配场景的中位耗时比基线增加超过 20% 就失败（具体比例视优化目标调整）。日常 `make ci` 跑正确性回归，耗时、内存与并发压测均单独执行。命令复用离线测试的临时目录和环境隔离，无需模型、GPU、云账号或真实训练数据。

[pytest-benchmark](https://pytest-benchmark.readthedocs.io/en/latest/usage.html) 把每轮秒数、汇总、Git 版本、工作区是否有修改和机器信息写到 `.local/benchmarks/<平台>/<编号>_tracking-v3.json`。保留成功的完整报告作为基线；传入 `BENCH_FILTER` 时仅做局部测量，不写入新的完整基线文件。跨 worktree 比较可把 `BENCH_COMPARE` 设为基线 JSON 的绝对路径。插件按用例名匹配，检查两边都有下表的 32 项，特别留意基线缺失与机器差异警告。修改样本规模或计时边界时要更新负载版本并重建基线。报告可能包含主机名，不提交到仓库。

看同一场景的 `Median` 和 `IQR`，复测异常值。终端 `OPS` 是每秒完成的轮数（基于均值）。JSON 的 `extra_info` 同时记录：
- `throughput_median`（每轮工作量除以中位秒数，抗单次 OS 调度/GC 毛刺，作为主要吞吐指标）与 `throughput`（基于均值，便于与旧报告兼容）；
- `median_ms`、`iqr_ms`；
- `p95_ms`（`rounds >= 50`）与 `p99_ms`（`rounds >= 100`）。5 或 10 轮只作初步比较，样本不足以估计尾延迟。

## 一、Python 耗时基准（`tracking-v3`）

[基准实现](../../tests/visml/bench_tracking.py) 每轮计时一次。造数、结果断言、显式等待缓存后台发布与 `gc.collect()` 均在计时区间外的 `setup`/`teardown` 中执行，避免校验分配触发的 GC 污染下一轮计时。稳态场景默认执行 1 轮预热（`warmup_rounds=1`）；冷启动场景每轮独立建库，不预热。SDK 场景均关闭自动 CPU、GPU 和 Git 采集。

| 分类 | 场景 | 每轮计时内容 | 轮数 |
|---|---|---|---:|
| SDK 写入 | `test_sdk[empty]` | 空 run 的 `init` 与 `finish` 生命周期开销 | 10 |
| SDK 写入 | `test_sdk[scalars]` | 单写入者端到端 100 步 × 100 标量（含 `init`/`finish`） | 10 |
| SDK 写入 | `test_sdk[tables]` | 单写入者端到端 10 步 × 20 单行单列表（含 `init`/`finish`） | 10 |
| SDK 写入 | `test_sdk_log_loop` | 训练热循环阻塞开销：仅计 1000 次 `run.log`（每步 20 标量），`init`/`finish` 在计时外 | 20 |
| SDK 写入 | `test_sdk_multiprocess` | 4 个独立 OS 进程并发向同一 SQLite 项目各写 250 步 × 10 标量（4 个不同 run） | 5 |
| SDK 写入 | `test_sdk_shared_multiprocess` | `Settings(mode="shared")`：1 primary + 3 workers 共 4 个 OS 进程并发写**同一个 run ID** | 5 |
| 曲线查询 | `test_metrics[cold]` | 每轮新项目首次查 5 万步，内存与磁盘缓存均为空（OS 页缓存未清空） | 5 |
| 曲线查询 | `test_metrics[disk-warm]` | 清空内存 LRU 后，从 `.visml-cache/series-v3.sqlite` 解压加载 5 万步检查点 | 50 |
| 曲线查询 | `test_metrics[warm]` | 同一项目内存 LRU 命中，重复查 5 万步 | 100 |
| 曲线查询 | `test_metrics[append]` | 从 5 万步起，每轮先追加 10 步，只计追加后第一次增量查询 | 100 |
| 曲线查询 | `test_metrics[four-readers]` | 线程池并发提交 4 次 5 万步热查询，计整批完成耗时 | 100 |
| 曲线查询 | `test_metrics_live_rw` | 后台线程在 WAL 下持续追加批量步数时，实时执行 `metric_query` 的读延迟 | 50 |
| 宽表/非缓存 | `test_metrics_wide[cold]` | 宽表 RL run（200 指标 × 5000 步 = 100 万标量）冷查 4 个指标 | 5 |
| 宽表/非缓存 | `test_metrics_wide[smooth-range]` | 宽表上 `smooth=0.9` + 逐轮移动 `range` 缩放窗口（绕过 `series_cache` 与内存查询缓存） | 15 |
| 宽表/非缓存 | `test_metrics_wide[defined-axis]` | 宽表上 `x_axis="defined"`（按 `global_step` 自定义横轴）查询 | 20 |
| 目录与列表 | `test_catalog[cold]` | 50 个 run × 500 步 × 10 指标，首次冷建指标目录 | 5 |
| 目录与列表 | `test_catalog[warm]` | 50 个 run 缓存命中路径（零 `metrics` 全表扫描） | 100 |
| 目录与列表 | `test_catalog[append]` | 50 个 run 中单 run 追加 5 步，增量更新指标目录 | 50 |
| 目录与列表 | `test_runs_query[warm]` | 50 个 run 上按 `config.seed >= 25` 过滤并按 `summary.loss` 排序分页 | 100 |
| 目录与列表 | `test_runs_query[append]` | 单 run 追加 5 步后，增量刷新 `runs_agg` / `committed_summary` 并查询 | 50 |
| 目录与列表 | `test_subscriptions_state[warm]` | `subscriptions.state()` 热文件签名缓存命中（WebSocket 轮询路径） | 100 |
| 目录与列表 | `test_subscriptions_state[append]` | 单 run 追加 1 步后，增量刷新项目状态摘要 | 50 |
| Rollouts | `test_rollout_table[cold]` | 1 万行短表首次构建 `vis_table_rows` 索引并取首页 | 5 |
| Rollouts | `test_rollout_table[sql-page]` | 已建索引 1 万行短表走 SQL 快路径（`search` + `sort_by="step"` 跳过 100 取 50） | 100 |
| Rollouts | `test_rollout_table[cell-filter-sort]` | 已建索引 1 万行短表按 JSON 单元 `score >= 5000` 过滤并倒序排序（Python 回退路径） | 50 |
| Rollouts | `test_rollout_large_text[cold]` | 2000 行 × ~4 KB LLM Prompt/CoT/SQL 大文本表（~8 MB）冷建索引 | 5 |
| Rollouts | `test_rollout_large_text[sql-search]` | 2000 行大文本表走 SQL 快路径全文搜索与分页 | 50 |
| Rollouts | `test_rollout_large_text[cell-filter-sort]` | 2000 行大文本表按 JSON `score >= 0.5` 过滤并倒序排序 | 20 |
| Rollouts | `test_episodes_page` | 2000 条原生 Episode 只读 SQL 下推搜索、过滤（`status`/`reward`）与排序分页 | 100 |
| 精确对比 | `test_comparison_group` | `comparison.aggregate_group`：8 个 replicate 种子 × 5000 步精确公共 X 原始点对齐聚合 | 20 |
| HTTP API | `test_metrics_api` | Starlette TestClient 进程内 POST，8 个 run 各 5000 步，计请求和响应序列化 | 100 |
| HTTP API | `test_workspace_boot_api` | 模拟浏览器首屏：并发触发 `/overview`、`/runs/query`、`/metrics/catalog`、`/layouts/runs`、`/groups` 与 4 路 `/metrics/query` | 30 |

## 二、峰值内存回归门禁（`pytest-memray`）

[内存基准](../../tests/visml/bench_memory.py) 使用 [pytest-memray](https://pytest-memray.readthedocs.io/)（通过 `make benchmark-memory` 在 Linux / macOS 上运行）。造数放在 pytest fixture 中，使 `@pytest.mark.limit_memory(...)` 仅约束查询与增量刷新的**堆内存峰值（high-water mark）**：

| 用例 | 负载 | 内存上限 |
|---|---|---:|
| `test_streaming_50k_steps_memory_bound` | 5 万步冷查询（验证 `StreamingSeriesAccumulator` 常数级内存） | `8 MB` |
| `test_wide_scoped_cold_query_memory_bound` | 10.5k 步 × 100 指标（约 100 万标量）按需提取 4 个指标（验证 `_SCOPED_MIN_ROWS` 作用域裁剪） | `16 MB` |
| `test_large_text_rollouts_sql_page_memory_bound` | 2000 行 × ~4 KB（~8 MB）大文本表 SQL 快路径分页（不把全表载入 Python 堆） | `4 MB` |
| `test_episodes_2k_sql_page_memory_bound` | 2000 条含完整对话的 Episode 只读 SQL 分页 | `4 MB` |
| `test_catalog_50_runs_incremental_memory_bound` | 50 个 run 中单 run 追加 5 步后的增量目录刷新 | `4 MB` |

## 三、HTTP + WebSocket 真实并发压测（Grafana `k6`）

[benchmarks/k6/](../../benchmarks/k6/workspace_load.js) 提供独立于离线单测的真实 `vis serve`（uvicorn + Starlette + `read_guard` + `/api/vis/v1/events` WebSocket）并发压测套件，不进入默认 `make ci`：

- [seed.py](../../benchmarks/k6/seed.py)：在隔离临时目录生成 24 runs × 1000 步 × 20 指标、1000 行 ~4 KB LLM Rollout 表、400 条 Episode、Replicate 组与默认 Layout（拒绝污染 `~/.vis-ml/`），并支持 `--live-writer` 后台持续在 SQLite WAL 下追加数据；
- [workspace_load.js](../../benchmarks/k6/workspace_load.js)：同时运行 `workspace_boot`（含缓存与 `smooth=0.9` + `range` 非缓存并发扇出）、`rollouts_browse`（SQL 快路径 + JSON 单元过滤 + Episodes）、`ws_live_events`（持久 WebSocket 订阅 `metrics.changed` / `workspace.changed`），内置错误率 `<1%`、P95 延迟与检查通过率 `>99%` 门槛；
- [run.py](../../benchmarks/k6/run.py)：通过 `make benchmark-load` 一键拉起隔离数据目录、本机 `vis serve`、后台实时写入者并执行 `k6 run --summary-export=.local/benchmarks/k6-workspace-summary.json`，结束后自动清理进程与临时目录。

安装 `k6`（例如 macOS `brew install k6`）后即可运行，可用环境变量调优负载：`K6_DURATION=30s K6_VUS_WORKSPACE=6 K6_VUS_ROLLOUTS=2 K6_VUS_WS=6 K6_LIVE_WRITER=1 make benchmark-load`。

真实浏览器渲染与“写入到 Canvas 可见”的端到端延迟仍使用隔离真实数据副本的 Playwright 验收脚本（见 [WEB](../guides/WEB.md)）。

## 公开套件与适配范围

[正确性用例](../../tests/visml/test_tracking_contracts.py) 使用本地合成数据，通过独立参考预言机（reference oracle）给出预期值。这里复用公开题型、契约矩阵和测量方法，未运行外部服务或完整上游套件，结果不能直接用于产品间排名。

- **W&B 核心系统测试**（[test_resume.py](https://github.com/wandb/wandb/blob/190d4678c225e5def72edf9b70b2471ba6cb3f96/tests/system_tests/test_core/test_resume.py) 及同目录 history/logging/metric/summary 契约）：
  - 覆盖显式步数续跑、`never` / `allow` / `must` 完整状态机矩阵、失败后（`exit_code=1`）多轮续跑时 `config`/`tags`/`define_metric`/手工 `summary` 覆盖与删除标记的保留；
  - 覆盖 `commit=False` 多调用合并、显式跳步刷盘、`finish()` 尾部刷盘、空字典日志、乱序/重复显式步数；
  - 覆盖 `min`/`max`/`mean`/`last`/`none` 归约器面对 `NaN`/`±Infinity`/`None`/`bool` 时不污染数值归约结果。
- **Langfuse MCP Bench**（[mean-reward-by-model-domain](https://github.com/langfuse/langfuse/blob/370bd76bf28d92c9b7140832dc3c3f97a812aa39/packages/mcp-bench/experiments/tau2-support/questions/mean-reward-by-model-domain.ts)）与 **MLflow 风格查询契约**：
  - 将模型映射为 run、领域映射为指标，检查 `vis metrics --offline` 在缺失评分、零分和两点显示预算下的精确统计；
  - 对 `tables.query_tables`（SQL 快路径与 JSON 过滤排序路径）、`episodes.list_episodes` 与 `tracking.query_runs` 使用 Hypothesis 随机生成多 run / 多步 / 可空字段数据，逐页核对 `total`、排序稳定性与分页无重无漏。
- **[Hypothesis](https://hypothesis.readthedocs.io/en/latest/quickstart.html) 差分属性测试**：
  - 核对 `committed_summary` 在随机交错的日志、非有限数、手工覆盖、删除、多次续跑与历史 SQL `UPDATE` 变更下与纯 Python 预言机完全一致；
  - 核对 `metric_query` 在普通路径、低阈值强制触发的流式分块降采样（`StreamingSeriesAccumulator`）、清空内存后的磁盘检查点重载（`series-v3.sqlite`）、布尔隔离、非有限点保留、增量追加与原始游标分页下与精确输入完全一致。
- **W&B SDK 负载、LangSmith 与开源性能工具栈**：
  - [W&B SDK 负载配置](https://github.com/wandb/wandb/blob/190d4678c225e5def72edf9b70b2471ba6cb3f96/tools/bench/_load_profiles.py) 提供空 run、标量与表格负载设计，并在此基础上拆出训练热循环 `run.log()` 阻塞延迟、多进程独立 run 写竞争与 `shared` 同 run 多进程写竞争；
  - [LangSmith Python SDK 基准](https://github.com/langchain-ai/langsmith-sdk/blob/290f06a628dffb2ca690e389dc48b629f5623312/python/bench/test_bench.py) 同样使用 `pytest-benchmark`；Vis-ML 另结合 `pytest-memray` 与 Grafana `k6` 补齐内存峰值回归和真实 HTTP+WS 并发压测。
