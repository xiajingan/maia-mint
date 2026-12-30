# 执行模板与账号任务

## 模板和客户跟进

[定义与预置模板](../../src/execution-template.ts)、[操作目录与参数映射](../../src/template-operations.ts)在 Mint 维护。保存与提交按按钮关联操作 ID 和字段来源，运行时只接收受控组件值。账号绑定使用模板 33，系统任务建在 Stem，身份核对由 Mud 负责。首次领取固定本执行项的模板和动作快照。

模板 34 关联自动跟进动作 35，不带单聊正文。创建任务时 followupMode 默认 manual，可选 automatic。人工由本人填写、保存与提交。自动由 Celt 在本轮工作台填写带【自动测试】前缀的随机内容并提交，不开放保存或侧栏填写，不处理聊天记录。自动与人工不能在同一任务中切换。自动完成以 Mint 成功写入为准，终端先报成功不计完成。

创建时可设置截止时间，目标项按账号排队。[业务写入](../../src/followups.ts)以原待办明细为主键，草稿与提交在同一行演进。当前客户由服务端决定，侧栏还需通过客户匹配。持有有效会话的本人经同源入口调用。Mint 验证 Stem 的一次性调用授权，校验当前任务、人员及记录版本，按冻结模板读取值。失败不推进，单独补发未确认的回执。

[停止处理](../../src/followup-lifecycle.ts)将取消、到期、写入串行化。取消预览包含修订和草稿数，变化时重新确认。到期或取消删除未提交内容，保留提交与原因，通知 Stem 释放账号队列。运行 node scripts/test-followup-services.mjs 验证双服务协作。

## 模板任务

- Mint 以源码交付至 Mud 进程，使用独立的 mint_tasks、mint_account_todos、mint_targets 表。提交选择已发布模板 ID、一个执行账号和 1 至 32 个客户。按租户、发起人、请求号幂等，换参冲突。同事务冻结目标、内容、执行方式，登记快照加密。每项首次领取前按 ID 解析最新发布。已开始项使用原快照。旧视图不能继续提交，Mint 只按 Stem 授权中确认的本项映射构参。注册失败由后台重试。
- Stem 按目标行分配执行项，人工与设备互斥。H5 经同源账号会话适配器调用 Stem 当前项、步骤与确认。填入成功即完成，页面展示下一位，等待点击。设备回报发送结果可晚于完成，两者分别计版本。人工发送状态未知，任务不跟踪送达。
- Mint 收到经过服务认证的 /internal/mint/v1/execution-events 后校验任务、账号待办、目标行和执行项。按事实版本幂等更新。/api/mint/v1/execution-tasks 及其详情按发起人与空间隔离，汇总目标行，不累计尝试次数。

## 创建与读取

[路由](../../src/task-routes.ts)只注册 execution-tasks 系列业务接口。账号列表按每页 32 条返回，客户查询和提交都按[任务服务](../../src/tasks.ts)复核本人、终端、绑定版本和联系人。提交传 accountId、templateId、templateVersion、targetIds、text 与 requestId。未知字段、重复目标或旧 type 直接拒绝。

[当前执行适配器](../../src/account-routes.ts)使用账号会话与 Stem 交互。任务页展示投影，不再从 Mint 的 Redis 查询活跃待办。投影更新和派发重试见[执行管理](../../src/execution-management.ts)。同一请求重试不会重复建任务，用户更换目标或内容应使用新请求号。

修改本仓后以 node scripts/deliver.mjs 同步宿主。node scripts/deliver.mjs --check 核对副本。测试见[用例](../test-cases/index.md)。
