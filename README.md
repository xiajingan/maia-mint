# maia-mint

群发与获准群管理应用，负责目标预览、发送时间安排、可靠提交和结果投影。

技术栈：TypeScript / Node.js / Fastify；具体版本见[技术栈基线](../docs/architecture/technology-stack.md)。

当前已实现[模板任务与账号待办](docs/tech/fixed-tasks.md)。Mint 独立维护模块源码，与 Mud 共进程发布。当前支持一个账号和多个客户，按标签筛选与多账号群发仍属规划。阶段和流程入口见[总仓状态](../AGENTS.md#当前状态)。

## 阅读入口

- [本工程架构](ARCHITECTURE.md)：结构、数据/模块职责及边界。
- [工程职责与需求](../docs/product/mint/overview.md)：先看当前采用范围，再按[主故事索引](../docs/product/index.md)与[故事地图](../docs/product/story-map.md)选取业务。
- [公共规则](../PROJECT_RULES.md)与[工程规则](PROJECT_RULES.md)：实施及检查要求；[AGENTS](AGENTS.md)提供任务导航。
- [总仓架构分篇](../ARCHITECTURE.md#2-架构分篇索引)和[部署设计](../docs/DEPLOYMENT.md)：跨工程契约、运行及发布配置。

`docs/tech/` 保存当前模块设计，`docs/test-cases/` 保存本工程用例；普通文档维护按总仓规则检查并以 Git 追溯，明确启动的业务或修复流程才维护必要过程记录。[用例索引](docs/test-cases/index.md)登记本仓可复验范围。
