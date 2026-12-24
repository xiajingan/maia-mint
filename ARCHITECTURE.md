# Mint 架构

**当前 Profile**：`simple-layered`

产品入口见 [Mint 概览](../docs/product/mint/overview.md)。跨工程的[预览与提交](../docs/architecture/business-submission.md#1-mint-预览与提交)、[发送节奏](../docs/architecture/business-submission.md#2-跨任务发送节奏)及[预览和结果恢复](../docs/architecture/business-submission.md#14-预览计算与结果投影恢复)由总仓维护。

## 1. 定位与边界

Mint 将单目标发送、联系人/群群发和获准群管理意图整理为 Stem Task Command，负责草稿、目标解析、去重、影响预览、发送时间安排和只读结果投影。模板链路由 Mint 保存 Task、按执行账号划分的 Todo 和冻结目标。Mud 提供账号、授权与资产，Stem 保存 Execution、ExecutionAttempt、步骤及回执，Mint 不直控 Celt/Vine。

业务范围、目标排除和确认见[群发与素材](../docs/product/constraints/reach.md)；草稿只保存未完成任务，不是可反复套用的模板。Workflow、暂停、多账号、标签及周期能力按[当前范围](../docs/product/mint/overview.md#当前范围与技术入口)采用，不复活业务回放或预设平台。

Mint 是业务 App，与 Tea 共用每渠道唯一的 ChannelApp 和对应企业实例。安装后联系人由 Mud 自动同步，Celt 登录核对后登记执行账号；Mint 首个任务不要求开通 Tea 存档。客户添加 US-092 是 draft，平台能力与交互确认前不开放。

现行[任务模块](docs/tech/fixed-tasks.md)支持按模板向同一账号的多个目标提交，任务创建入口只接受发布过的模板，当前项和回执由 Stem 维护。下文的批量预览、安排、独立提交与投影记录为后续设计。

## 2. 结构与数据

`HTTP/Consumer → Use Cases → 目标/提交策略 → Mud Resolvers / Stem Gateway`。Resolver 适配资源所有者发布的版本化查询与授权端口；输入 Schema、Owner 依赖校验和安全排除结果沿总仓契约，不复制 Own/Use 算法或跨库查询。

CampaignDraft 仅由 Mint 保存，提交前没有 Stem Task/Todo；它记录业务 App、渠道应用实例、未完成输入、所选 Owner/使用范围、目标稳定引用与并发版本；这些字段用于形成任务请求，不另创 Campaign 权限主对象。Submission 保存预览/发送安排关联、稳定提交键、请求摘要、Task 引用和响应状态；Projection 保存 Stem 来源版本、水位及新鲜度。已提交任务及投影授权随所属 Task 或合法账号责任切片，规则见[权限模型](../docs/product/constraints/permission-model.md)。

目标解析限定实例与账号，执行前后核验身份，不能只凭名称/群人数；每个目标候选以稳定 `target_snapshot_id` 关联请求与执行事件；实际拆分需要时用 `target_unit_id` 关联 Todo，按 Stem 的当前目标事实和重试关系聚合，不将每次 Execution 重计。大目标集分页/有界分片，内存和批量预算随实际业务量验证，不承诺百万目标容量。

## 3. 核心流程

**预览与可靠提交**

Mint 先通过 Resolver 解析草稿中的目标，去重后生成影响预览。提交时，先持久化提交意图，再调用 Stem 提交接口；需要确认的任务先进入待确认状态，无需确认的动作不新增审批。随后，Mint 根据执行事件更新目标结果投影。预览不能代替 Stem 固定的权威快照。

Mint 在调用 Stem 前保存 Submission 与稳定幂等关联，超时按原键查询事实；不将未知响应当拒绝、不换键重投。

**跨任务发送安排**

FrequencyReservation 记录按账号跨任务安排的发送时间及预计发完时间，不按 `(account,target,policy,window)` 建客户额度池。账号串行化、唯一约束和释放规则在实际方案验证；Stem 结合最早发送时间及实际发送事实派发，不能仅以 reservation consumed 证明节奏已满足。

**结果投影与恢复**

Mint 按来源版本和 cursor 更新投影；发现断档时，通过 Stem 的授权快照或事件接口补查，乱序事件不能使投影回退。恢复查询不触发业务 Task 回放。取消和失败重试由 Stem 接口处理，Mint 不改写执行终态。

### 3.1 业务模块

| 模块 | 本地对象与职责 |
|---|---|
| Draft | CampaignDraft、AudienceSpec、DeliverySpec；未完成输入和并发修改 |
| Resolver | ResolutionSet、RejectedTarget；来源/版本与安全错误 |
| Audience | TargetSnapshot、TargetUnit、去重与目标关系校验适配 |
| Submission / Reservation | 持久提交关联、按账号发送时间安排和恢复 |
| Projection | CampaignOutcome、TargetOutcome；只读来源事实及新鲜度 |

联系人群发、群群发及获准群管理复用真实重复的解析/提交/聚合代码，以窄策略端口隔离目标差异；新增业务类型先有主故事，不预建所有 CampaignType、RiskPolicy 或客户黑名单平台。

### 3.2 对外契约

按草稿保存、预览、提交与查询组织 API；写入使用适用的 draft version 和 idempotency key。Task Command 传递 draft/target snapshot、内容/动作引用、发送安排及适用的确认关联；Stem 解析权威版本，不能用“仅 published”拒绝合法试用动作。结果事件仅表达 Mint 的提交/投影变化，不复制 Todo/Execution 状态机。

### 3.3 质量边界

查询须逐目标返回用户有权查看的结果与原因，并明确显示结果未知或尚未完成的目标。等待发送间隔不能成为排除目标的理由。Schema/权限、预览版本、同键冲突、取消竞争及提交未知的拒绝和恢复路径随真实业务验证；不新增解析 ETA、导出或任意代码入口。

### 3.4 BullMQ 异步节点

| 工作 | 本地队列组织 | 完成与恢复依据 |
|---|---|---|
| 有界目标解析 | `mint-resolve` 分页/分片 Job，必要高 CPU 去重用 sandboxed processor | ResolutionSet/分片持久结果，不在单 Job 装载全量目标 |
| 预览汇总 | 真实需要分片时用 FlowProducer 和固定清单 | 必需分片及版本均通过后才形成可提交预览 |
| 草稿重算 | 同一可替换草稿版本可防抖 | 运行中结果提交前仍重验版本，取消不只删 Job |
| 提交与对账 | `mint-submit` Worker 持稳定 Submission key | Stem 接受事实与本地关联恢复，不重复安排/提交 |
| 结果投影 | `mint-outcome` 按来源版本/水位更新 | 持久业务记录可补查，QueueEvents 只作通知 |

一次性计划由 Stem 保存和执行；技术唤醒不产生 Mint 的第二套业务 Schedule。Flow 只组织解析/汇总，不运行 Action/Workflow。异步故障和幂等要求链接总仓恢复契约，具体事务、键及性能预算留在采用切片的技术方案。

## 4. 依赖与验证

采用[技术栈基线](../docs/architecture/technology-stack.md)的 TS/Node.js/Fastify、TiDB/Drizzle 与原生 BullMQ，按真实缺口消费 Seed；Campaign/Resolver/提交与查询逻辑留在 Mint。

按[观测规范](../docs/architecture/observability.md)关联 Campaign、operation、分片、Submission 与 Stem，区分解析积压、CPU、发送等待、提交延迟及投影新鲜度。按[交付约束](../docs/product/constraints/delivery.md)验证真实 Mud/Stem/Celt 链路，以及分片失败、确认过期、重复提交、未知对账和恢复后的实际发送间隔。资源与运行配置只在[部署设计](../docs/DEPLOYMENT.md)维护。
