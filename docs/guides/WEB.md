# 真实数据前端与指标研究闭环

[文档索引](../README.md) · [后端](BACKEND.md) · [开发入口](../development/DEVELOPMENT.md) · [验收状态](../status/BACKEND_STATUS.md)

`web/src/main.tsx` 默认加载 `LiveApp`，不启动样例 store、模拟 step 定时器或脚本 agent。旧 demo 源码仍保留作设计参考。Runs、Overview、指标研究页与 History 已接真实服务；Idea、Episode/token 查看器、指标卡编辑和笔记审批界面尚未接线。

## 启动

在安装完依赖的同一任务 worktree，两个终端分别运行：

```sh
make dev
make dev-web
```

两端默认端口由 worktree 派生，前端代理自动指向同 worktree 后端。浏览器打开 Vite 打印的 loopback 地址。自定义后端端口时必须显式同步代理：

```sh
make dev PORT=18641 DATA_DIR=/absolute/path/to/isolated-data
VISML_API_TARGET=http://127.0.0.1:18641 make dev-web PORT=18642
```

`make dev` 默认使用 `.local/data`，不会读取 `~/.vis-ml`。查看真实导入数据须显式指定其数据目录；建议先做离线备份/隔离副本，特别是需要测试写入时。不要在仍有 writer 的目录上直接复制 SQLite 文件，使用 SQLite backup 或后端备份入口。

在本机安全打开对应数据目录的 `service.token`，粘贴到页面顶部密码框，点击 **Apply**。不要将 token 放进 URL、命令参数、截图、终端日志或 Git。token 仅驻留内存，刷新页面后需重新输入，**Clear token** 会断开订阅并清除已加载的 run 数据。

- 项目列表、指标目录和单 run 详情是 GET；run 列表和曲线查询是 POST，仍需要 Bearer token。
- Vite 代理 `/api/vis/v1` 的 HTTP 和 WS；没有放宽后端 Host/Origin 或 token 校验。
- `vis serve` 仍只提供后端，未内嵌这个 Vite 前端；生产构建需要同源反向代理 `/api/vis/v1`（包括 WS）。不支持公网部署。

## 读取与实时语义

- Overview 显示服务返回的项目元数据、run 状态/来源计数及已登记的组 ID，不推测目标进度或实验结论。
- Runs 按真实 ID 选择，最多比较 8 个 run；详情保留 config、summary、tags、来源与未知代码版本，不套用 demo 指标卡。
- 指标搜索覆盖完整目录，下拉最多显示 200 个匹配项；每次只查询一个指标，每 run 最多 500 个展示点。
- 默认使用 `defined` 轴，展示每 run 实际 `step_metric`；未声明时明确回退 `_step`。另可选存储 step、record ID、时间戳。
- 默认不平滑，采样使用后端 min/max；图下统计来自选区全部有限原始点，不从展示采样估算。非有限值不画成 0；连线不能证明中间连续覆盖。
- From / To 是当前横轴的包含端点区间；**Exact query statistics and resolved axes** 可查看未四舍五入的统计。
- WS 只通知失效，客户端合并通知后重拉列表、目录、详情和当前曲线。断线显示 stale 提示并指数退避重连；鉴权失败不无限重试。切换项目/查询和卸载会取消旧请求与订阅。
- 这是 **Vis-ML 数据库** 的实时更新，不是 W&B 持续同步。已有导入 run 的 W&B 变化需要显式再次导入；不会自动访问 W&B 凭证。

## 从选区到真实 agent、笔记提案与 History

默认 `make dev` 不启用 agent。需要真实分析时，使用已审核的本机 profile 启动自己的后端（不安装/登录外部训练环境）：

```sh
.venv/bin/vis --data-dir /absolute/path/to/isolated-data \
  serve --port 18741 --agent-profiles /absolute/path/to/agent-profiles.local.json
VISML_API_TARGET=http://127.0.0.1:18741 make dev-web PORT=18742
```

profile 的 allowed_roots 必须包含项目配置的 repo，且 CLI 必须支持配置的只读模式。页面只显示后端返回的 profile；`executable_found` 不保证已登录。没有可用 profile 时明确提示，不替换成脚本 agent。安全与真实 Codex ACP 用法见[后端指南](BACKEND.md)。

1. 在 Runs 选择真实 run、指标和横轴，通过拖拽刷选或 From / To 选区，点击 **Open research page**。声明轴数值不会被当成存储 step 地址，也不会取整/截断负数。换轴会清空旧区间。
2. 页面身份由指标与 run 集合决定。已有打开页会复用；History 有同页时，明确选择恢复旧线程或新建独立线程。当前选区会单独通过 CAS 保存。
3. 研究页可调整 Selection / Chart range。输入后先点对应的 **Set bounds**；未应用/不完整的草稿不能保存或编译。**Save view (CAS)** 保存视图；外部 revision 改变时必须重新加载，不能静默覆盖。平滑由服务器在完整原始序列上计算后采样，冻结分析和统计始终使用未平滑数据。
4. 选择 profile，输入问题，点击 **Save view & preview frozen prompt**。先核对轴、原始 count / mean、来源限制、预算和完整发送文本/hash。v3 同时展示 native / fallback 两份精确文本；CLI 内部记忆不可见，fallback 摘录不是模型总结。
5. 点击 **Send frozen snapshot** 才启动回合。改消息/profile/选区会使预览失效；发送不重新编译。网络返回不确定时，只能用原 snapshot/request key 重试，避免重复回合。数据继续增长不会改写已预览证据；当前曲线独立更新，旧冻结数据仍可分析。
6. 线程显示真实流式文本、工具/权限事件与终态。权限只提供服务返回的选项，迟到/重复决定会被拒绝。**Cancel active turn** 请求取消并保留已存事件；刷新/断线不会取消。刷新后重新输入 token，HTTP/WS 按 seq 补齐并去重。
7. 已完成回答可 **Save as note proposal**。填写新笔记路径，先 **Preview verification**；有歧义时按报告的 ordinal/span、run、metric、statistic、必要的 record_id/receipt_address 填写 JSON bindings，再次预览。`complete:false/saved:false` 不是成功。识别到的数字必须有精确冻结依据；检查器不解释中文数词，不验证全部散文或因果关系。确认完整后 **Create verified proposal** 只创建待审提案，显示 ID、状态和 diff，**不自动应用、不放行未核验内容**。审批及刷新后再次查询提案使用 Notes API/CLI，本轮未做提案列表/审批页。
8. **Close page** 需要确认并取消活跃回合。History 显示页 ID、时间与 revision，可以恢复指定的原页/原线程；如同身份新页已打开，显示冲突和跳转入口，不替换旧线程。删除入口仍走 CLI，本轮不做缺少 CAS 的浏览器删除。

## 浏览器验收（可选，不进入默认 CI）

默认 `make ci` 不需要浏览器安装、真实数据或登录。`web/tests/bird.browser.cjs` 是针对本机已导入 bird 数据的只读浏览器验收脚本，需要已有 Playwright 和 Chromium；不会自动安装依赖或访问 W&B。

启动上述后端与前端后：

```sh
VISML_PLAYWRIGHT_MODULE=/absolute/path/to/playwright \
VISML_BROWSER_URL=http://127.0.0.1:18642 \
VISML_BROWSER_DATA_DIR=/absolute/path/to/isolated-data \
node web/tests/bird.browser.cjs
```

可选 `VISML_BROWSER_SCREENSHOT=/private/path/bird.png`；截图可能含实验配置/summary，不能提交。脚本验证鉴权失败、Overview、两个真实 ID、pilot40 详情、70 点曲线、声明轴 300–450 的 8 点与精确均值，以及两个 run 的奖励曲线（2 / 1,336 原始点，后者采样为 500 点，保留负值）。锚点是这次导入样本的验收值，不代表其他 run 或新导出永远相同。

实时写入验收另在隔离副本中创建原生测试 run：SDK 写入后无需点刷新，检查 run 列表新增；选中它的指标，再 resume 追加一点，检查点数自动增加。不要给导入的 run ID 写入假点。断线验收只停止自己启动的 Vis-ML 测试进程，不重启 W&B 容器或外部训练进程。Runs 实测见状态文档第 12 节，研究闭环见第 13 节。

真实 agent 闭环还有显式可选脚本：

```sh
VISML_PLAYWRIGHT_MODULE=/absolute/path/to/playwright \
VISML_BROWSER_URL=http://127.0.0.1:18742 \
VISML_BROWSER_DATA_DIR=/absolute/path/to/isolated-data \
VISML_RESEARCH_AGENT=codex VISML_ALLOW_AGENT_TURN=1 \
node web/tests/research.browser.cjs
```

这会实际启动所选 profile、消耗其服务额度、保存研究页/线程、创建一个待审笔记提案并关闭/恢复页面。它拒绝默认 `~/.vis-ml` 数据目录，仍须自行确保其他目录是独立副本。不会自动登录、应用提案、取消已有活跃回合或访问 W&B；模型若输出舍入/额外数值，脚本会失败并要求人工核对，不伪造通过。权限、取消、冲突与实时数据增长另用本机协议端/原生 SDK 手工验收，不能把协议端回复冒充真实模型。
