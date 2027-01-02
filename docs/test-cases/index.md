# 测试用例索引

- [模板任务](../../tests/tasks.test.mjs)覆盖唯一入口、拒绝旧类型、账号分页、绑定变化、撤权与错误请求。
- [TC-003](TC-003.md)覆盖单聊与跟进的焦点页面、跨端映射、签名兼容和历史阶段。
- [执行投影](../../tests/execution-management.test.mjs)覆盖逐行注册、交接与发送分开、乱序重放。
- [跨仓回环](../../../tests/e2e/execution-template-loopback.test.mjs)覆盖真实签发、提交幂等、四目标串行、手动与设备互斥和执行回执。

用 node scripts/check.mjs test 运行本仓用例。
