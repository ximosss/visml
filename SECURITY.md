# Vis-ML 安全边界

本 fork 当前面向个人、本机、单用户使用，不作为已完成公网安全审计的多租户服务。默认绑定 loopback；鉴权 token、本地数据、agent 的权限和实际限制见[后端指南](docs/guides/BACKEND.md)及[实现状态](docs/status/BACKEND_STATUS.md)。

- 不把 API key、service.token、真实数据库、模型对话或敏感 diff 提交到 Git/公开 issue。
- 默认测试清理继承的远端记录地址与鉴权，使用临时数据；显式外部集成不等于已被操作系统网络沙箱隔离。
- agent 的原生命令/文件沙箱依赖所用 CLI；ACP 授权不是全局 OS 沙箱。
- Git hooks 是基础防误操作，不是万能秘密扫描器或远端分支保护。
- 若发现漏洞，先通过已有私下渠道联系项目维护者，不要在公开 issue 贴凭证/私人数据。当前没有配置独立漏洞受理邮箱或漏洞奖励承诺。

[原 Trackio 安全说明](docs/upstream/SECURITY.md)作为上游参考保留；其中的 Hugging Face 联系方式、支持版本和受理政策**不自动代表本 fork**。上游组件问题可按其上游渠道反馈，本项目配置问题不要假定由上游负责。
