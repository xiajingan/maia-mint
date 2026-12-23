# 固定单聊与活跃待办

[总仓交接约定](../../../docs/iterations/2026-12-plugin-action/mint-execution.md)规定派发顺序。Mint 挂载在 Mud 的 Fastify 进程内。宿主提供登录、授权、绑定、客户查询、版本解析、服务凭据和加密记录。Stem 保存执行事实并串行派发，Mint 只保留读页面所需的当前值。

## 业务入口

- `src/routes.ts` 和 `src/fixed-tasks.ts` 处理任务提交、重试、候选人、列表、详情、受影响任务与终端队列。提交按稳定请求号交给 Stem。公共授权查询仍在 Mud 路径。
- `POST /internal/mint/v1/dispatch` 要求 Stem 的 `task:authority` 和严格 JSON。先按执行与步骤登记交接码，再写入账号当前待办。`preparing` 开聊，`running` 只接受新版动作和外部客户，`closed` 清空载荷。写入冲突不确认派发。
- `POST /internal/mint/v1/active-todos` 处理准备或观察交接结果。主动派发的凭证随原租约到期，普通准备的凭证最多 45 秒。相同执行和步骤不能换码或重复获取 SDK 调用许可。回执绑定浏览器、目标与步骤。
- `src/account-routes.ts` 挂载 `/api/mint/v1/wecom/account/execution` 及步骤、确认入口。Mud 从会话取得账号，重新核对身份、租户、实例、终端和绑定。只读取该账号的当前执行，空读不猜测下一条。

## Redis 水位

每个租户与账号占一个键。按补零后的绑定版本、十进制执行号和阶段排序，正文与目标等字段进入密封记录。相同执行须有相同载荷摘要和截止时刻。整值比较交换最多尝试五次，重复事件不刷新期限。收到终结事件后仅保留水位与摘要，拒绝旧执行及阶段回退。水位最长保留 150 秒以覆盖可接收租约，实际可读期限由原始租约限定。租约在重领或写入时到期也不确认派发。

## 检查与交付

使用 Node 24，在相邻的同版 maia-mud 已按锁文件安装依赖后，从 Mint 目录运行以下命令。检查脚本在临时目录组合宿主源码与本仓源码，排除宿主现有的 Mint 副本。工具、编译配置和运行库复用宿主，结束时清理临时目录。检查不要求先向宿主交付。

- 运行 `pnpm lint`、`pnpm typecheck` 和 `pnpm build` 验证静态规则、严格类型与编译。构建只作验证，最终制品由宿主生成。
- 运行 `pnpm test` 验证[本仓用例](../test-cases/index.md)。需要 Docker，本地启动独立 Redis 容器，随机端口仅绑定回环地址，结束即清理。
- 运行 `pnpm coverage` 联跑 Mud 的固定任务和终端绑定 HTTP 测试。需要宿主工具目录可解析与 Vitest 同版本的 `@vitest/coverage-v8`。语句范围为本仓全部 `src/*.ts`，排除宿主、测试和脚本。原始报告在 `coverage/coverage-final.json`，计数见 `coverage/coverage-summary.json`。
- 运行 `pnpm deliver` 将带来源注释的副本写入相邻 maia-mud 的 `src/mint`，再用 `pnpm check:host` 核对文件集合及规范化换行后的内容。若目标有多余文件，先核实来源。交付前记录两仓版本并在 Mud 复验。

## H5 完成与发送状态

侧栏 sendChatMessage 成功后，H5 的 execution/confirm 由 Mint 核对当前执行，再以 task:submit 调用 Stem 内部 page-complete。Stem 按原租约记录完成，幂等接受同一次回调。持久化完成后才开放填入回执。开聊回调只确认导航。终端不回报也保留已完成，超时不重放。

任务详情请求包含已发布动作时，固定发送动作另有 sendStatus。未取得结果或无法确认时为 unknown，终端明确成功为 sent、明确未发出为 not_sent。此值不改变 H5 已完成的业务状态。

POST /api/mint/v1/entity-state 使用账号绑定的短期密钥，接受登记接口、执行 ID 和本轮码，只返回对应码和 waiting/opened。mint.open_chat.v1 对应 preparing，mint.sidebar_draft.v1 对应 running。等待后再次检查活跃执行。接口不下发联系人、正文或密钥。
