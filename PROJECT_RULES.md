# Mint 工程规则

本工程遵守[总仓项目规则](../PROJECT_RULES.md)；本文只补充本工程适用差异。技术栈为 TypeScript / Node.js / Fastify，版本及边界以[本工程架构](ARCHITECTURE.md)和[技术栈基线](../docs/architecture/technology-stack.md)为准。

## 本工程约束

- Resolver 只适配真实所有者的授权查询端口，提交/投影各有本地记录；不把 Step/Workflow 执行逻辑藏在业务策略或队列 processor。
- 修改 Submission/Reservation 时验证预览版本、稳定关联、并发占用和未知响应对账；按账号发送时间安排及实际发送的边界引用[业务提交契约](../docs/architecture/business-submission.md)，不另建客户额度模型。
- 目标解析按真实规模有界处理，投影按来源版本/水位恢复；检查分片失败、重复提交、取消竞争及新鲜度，不承诺未经验证的规模或导出能力。

## 检查要求

当前文档变更须检查结构、链接/锚点、语义及 diff。实现建立后，本工程在真实清单/CI 中登记群发预览、提交与投影所需的静态、行为、契约检查及必要的环境验证。只运行已配置且适用于本次变更的检查，不使用占位命令，不宣称尚未验证的门槛已通过。
