# NEXUS AWS Access

AWS 多账号统一访问中心。账号记录由 DynamoDB 保存，控制台临时会话由 Lambda Broker 和 STS 签发。

客户账号限制按成员账号 ID 直接挂载 `NEXUS-Restricted-Guardrails` SCP，不依赖 OU 名称或成员账号位置。管理员可以在 NEXUS 搜索客户账号并单独添加或临时取消 5 项限制。每日任务会补齐新增客户账号、恢复临时取消的限制，并将旧“禁止 SP/RI” OU 中的账号迁移到 Organization Root。只有 CloudSweep 明确执行的释放保留持久豁免。

CloudSweep 仍可在管理员确认后，将指定子账号移到 Root、解除直接挂载的限制 SCP，并写入相同的持久豁免。Root 级共享 SCP 不会被自动修改。

Business Support+ 对账由 EventBridge 每天北京时间 14:15 触发调度判断：普通日期距上次自动扫描满 3 天才执行；当月最后 3 天每天检查本月，次月前 10 天每天同时复查上月和本月；单次扫描能读取多少就同步多少，无数据的账单视图本次跳过，不在当天额外重试；网页手动刷新仍可随时发起检查。

## Support 对账接入

管理员可在「Support 对账」窗口左侧添加 PMA 或 CMA。已登记的 CMA 可以直接关联上级 PMA，无需再建账号记录或填写 AK/SK。关联后选择该 CMA，点「重新扫描」验证账单权限。

二级对账只处理该 CMA 当期唯一启用的 `yuanjia`（原价）账单组。以上级 PMA 记录的当期 Support 金额为准，并先核对客户账单已经显示的费用。未找到原价组、账单未更新或发现已有其他费用时不会自动写入。功能上线时须同时更新网页和 Lambda Broker。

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
