# NEXUS AWS Access

AWS 多账号统一访问中心。账号记录由 DynamoDB 保存，控制台临时会话由 Lambda Broker 和 STS 签发。

客户账号限制按成员账号 ID 直接挂载 `NEXUS-Restricted-Guardrails` SCP，不依赖 OU 名称或成员账号位置。管理员可以在 NEXUS 搜索客户账号并单独添加或临时取消 5 项限制。每日任务会补齐新增客户账号、恢复临时取消的限制，并将旧“禁止 SP/RI” OU 中的账号迁移到 Organization Root。只有 CloudSweep 明确执行的释放保留持久豁免。

CloudSweep 仍可在管理员确认后，将指定子账号移到 Root、解除直接挂载的限制 SCP，并写入相同的持久豁免。Root 级共享 SCP 不会被自动修改。

Business Support+ 对账由 EventBridge 每天北京时间 14:15 触发调度判断：普通日期距上次自动扫描满 3 天才执行；当月最后 3 天每天检查本月，次月前 10 天每天同时复查上月和本月；单次扫描能读取多少就同步多少，无数据的账单视图本次跳过，不在当天额外重试；网页手动刷新仍可随时发起检查。

## Support 对账接入

管理员使用 NEXUS 外层的「添加账号」登记 PMA 或 CMA。旧 CMA 开通原价组后，可在 NEXUS 移除旧登记、在对应 AWS 账号中运行更新后的 CloudShell 命令，再重新添加。命令更新现有角色的账单策略，不创建 AK/SK。

二级对账沿用现有账单任务的排程，从已登记的 PMA 账单转账视图识别 CMA 所属关系，无需手动绑定。只处理该 CMA 当期唯一启用的 `yuanjia`（原价）账单组，按同账号、同账期核对 Support 费用和客户已可见的费用；不确定时不写入。Jenkins 的 `infra/deploy-lambda.sh` 更新 Lambda Broker 和现有独立 Support 定时函数的代码，不改定时规则。

## Docker

```bash
cp .env.example .env.production
docker compose -f compose.production.yml up -d --build
```

运行环境必须提供：

- `AWS_CONSOLE_BROKER_URL`
- `AWS_CONSOLE_BROKER_TOKEN`

生产入口应放在受信任的反向代理鉴权之后。当前部署使用 Caddy `forward_auth`，容器不映射宿主机端口。

## Jenkins

流水线拉取仓库后执行：

```bash
docker compose -f compose.production.yml up -d --build
```

`.env.production` 由 Jenkins Credentials 或服务器安全文件提供，不应提交到 Git。

Jenkins 节点还需要 `aws` 和 `zip`，以发布 Broker Lambda：

```bash
./infra/deploy-lambda.sh
```
