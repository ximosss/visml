# Vis-ML 正确性与性能基准

## 运行与比较

在同一台机器上，使用同一版 Python 和相同的负载。首次使用或依赖变化后运行 `make install-backend`。以下命令都在仓库根目录执行。

```sh
make test-backend                         # 包括正确性用例
make benchmark                            # 保存一份新的本机报告
make benchmark BENCH_COMPARE=0001         # 用实际基线编号替换 0001
make benchmark BENCH_COMPARE=0001 BENCH_FAIL=median:20%
```

最后一行演示可选门槛，任一匹配场景的中位耗时比基线增加超过 20% 就失败。这个比例仅作示例。日常 `make ci` 跑正确性回归，耗时基准单独执行。命令复用离线测试的临时目录和环境隔离，无需模型、GPU、云账号或真实训练数据。

[pytest-benchmark](https://pytest-benchmark.readthedocs.io/en/latest/usage.html) 把每轮秒数、汇总、Git 版本、工作区是否有修改和机器信息写到 `.local/benchmarks/<平台>/<编号>_tracking-v1.json`。保留成功的完整报告作为基线，跨 worktree 比较可把 `BENCH_COMPARE` 设为基线 JSON 的绝对路径。插件按用例名匹配，检查两边都有下表的 9 项，特别留意基线缺失、机器差异警告。修改样本规模或计时边界时要更新负载版本并重建基线。报告可能包含主机名，不提交到仓库。

看同一场景的 `Median` 和 `IQR`，复测异常值。终端 `OPS` 是每秒完成的轮数。JSON 的 `extra_info.throughput` 用每轮工作量除以平均秒数，单位见 `unit`，例如标量数/秒、查询数/秒。100 轮场景另有 `extra_info.p95_ms`，取耗时升序第 95 个样本。5 或 10 轮只作初步比较，样本不足以估计尾延迟。

## 负载与计时范围

[基准实现](../../tests/visml/bench_tracking.py) 每轮计时一次。造数、结果断言和显式等待缓存后台发布都在计时区间外。SDK 测量含新项目初始化、日志调用和退出时的 `finish()`，关闭自动 CPU、GPU 和 Git 采集。查询数据通过本地批量写入准备。

| 场景 | 每轮计时内容 | 轮数 |
|---|---|---:|
| `sdk[empty]` | 空 run 的启动与收尾 | 10 |
| `sdk[scalars]` | 单写入者连续 100 步，每步 100 个标量 | 10 |
| `sdk[tables]` | 10 步，每步 20 个单行单列表 | 10 |
| `metrics[cold]` | 每轮新项目首次查 5 万步，曲线缓存为空，操作系统页缓存未清空 | 5 |
| `metrics[warm]` | 同一项目预热后重复查 5 万步 | 100 |
| `metrics[append]` | 从 5 万步起，每轮先追加 10 步，只计追加后第一次查询 | 100 |
| `metrics[four-readers]` | 线程池并发提交 4 次热查询，计整批完成耗时 | 100 |
| `rollout_page` | 已建索引的 1 万行表，按分数过滤、倒序排序并跳过 100 行取 50 行 | 100 |
| `metrics_api` | Starlette TestClient 进程内 POST，8 个 run 各 5000 步，预热后计请求和响应序列化，客户端解析在计时外 | 100 |

每个 run 同时查稠密曲线和每 250 步记录一次的稀疏曲线，单条最多返回 256 点。每轮回读检查写入量或查询结果，包括最新步、极值和稀疏序列。并发读取的 P95 反映整批完成时间。实际网络、浏览器绘图、从写入到屏幕可见的延迟、多进程持续写入和长时间稳定性仍需单独验收。

## 公开套件与适配范围

[正确性用例](../../tests/visml/test_tracking_contracts.py) 使用本地合成数据，独立给出预期值。这里复用公开题型和测量方法，未运行外部服务或完整上游套件，结果不能直接用于产品间排名。

- [W&B 续跑系统测试](https://github.com/wandb/wandb/blob/190d4678c225e5def72edf9b70b2471ba6cb3f96/tests/system_tests/test_core/test_resume.py) 提供显式指定步数后续跑的用例。通过 SDK 记录第 15 步，再以 `must` 和 `allow` 恢复，原始历史应恰好包含第 15、16 步。
- [Langfuse MCP Bench](https://github.com/langfuse/langfuse/tree/370bd76bf28d92c9b7140832dc3c3f97a812aa39/packages/mcp-bench) 的 [mean-reward-by-model-domain](https://github.com/langfuse/langfuse/blob/370bd76bf28d92c9b7140832dc3c3f97a812aa39/packages/mcp-bench/experiments/tau2-support/questions/mean-reward-by-model-domain.ts) 要求按模型和领域给出评分数量和均值。本地将模型映射为 run、领域映射为指标，检查 `vis metrics --offline` 在缺失评分、零分和两点显示预算下的精确统计，不评判 agent 的工具选择。
- [Hypothesis](https://hypothesis.readthedocs.io/en/latest/quickstart.html) 每次最多生成 32 组可复现输入，把写入前的 Python 数据与分批追加后查询的点、统计、降采样和原始分页历史逐一核对。失败时会尝试缩小反例。
- [W&B 的 SDK 负载配置](https://github.com/wandb/wandb/blob/190d4678c225e5def72edf9b70b2471ba6cb3f96/tools/bench/_load_profiles.py) 提供空 run、标量与表格的负载设计。这里保留单个 run 的步数与宽度，标量场景采用单写入者。[LangSmith Python SDK 基准](https://github.com/langchain-ai/langsmith-sdk/blob/290f06a628dffb2ca690e389dc48b629f5623312/python/bench/test_bench.py) 同样使用 pytest-benchmark。Vis-ML 另测本地存储、曲线缓存、表格和查询 API。
