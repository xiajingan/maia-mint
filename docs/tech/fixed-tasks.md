# 执行模板与账号任务

## 模板任务

- Mint 以源码交付至 Mud 进程，使用独立的 mint_tasks、mint_account_todos、mint_targets 表。提交选择已发布模板版本、一个执行账号和 1 至 32 个客户。按租户、发起人、请求号幂等，换参冲突。同事务冻结目标、内容、主动作和组件版本，快照加密。注册失败由后台重试。
- Stem 按目标行分配执行项，人工与设备互斥。H5 经同源账号会话适配器调用 Stem 当前项、步骤与确认。填入成功即完成，页面展示下一位，等待点击。设备回报发送结果可晚于完成，两者分别计版本。人工发送状态未知，任务不跟踪送达。
- Mint 收到经过服务认证的 /internal/mint/v1/execution-events 后校验任务、账号待办、目标行和执行项。按事实版本幂等更新。/api/mint/v1/execution-tasks 及其详情按发起人与空间隔离，汇总目标行，不累计尝试次数。

## 创建与读取

[路由](../../src/task-routes.ts)只注册 execution-tasks 系列业务接口。账号列表按每页 32 条返回，客户查询和提交都按[任务服务](../../src/tasks.ts)复核本人、终端、绑定版本和联系人。提交传 accountId、templateId、templateVersion、targetIds、text 与 requestId。未知字段、重复目标或旧 type 直接拒绝。

[当前执行适配器](../../src/account-routes.ts)使用账号会话与 Stem 交互。任务页展示投影，不再从 Mint 的 Redis 查询活跃待办。投影更新和派发重试见[执行管理](../../src/execution-management.ts)。同一请求重试不会重复建任务，用户更换目标或内容应使用新请求号。

修改本仓后以 node scripts/deliver.mjs 同步宿主。node scripts/deliver.mjs --check 核对副本。测试见[用例](../test-cases/index.md)。
