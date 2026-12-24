# dsh-api-cost

在 DeepSeek Harness（DSH）输入区底栏、速度 / 用量 / 上下文占用旁边，增加本轮对话的 API 牌价估算与 OpenCode Go 订阅额度。

![费用与订阅额度面板](docs/preview.png)

<sub>桌面端实机预览；[移动端 390 × 844 预览](docs/preview-mobile.png)。</sub>

## 功能

- **底栏实时估算**：显示本轮对话按官方牌价估算的美元金额；选中订阅套餐时，同时显示 5 小时滚动窗口折合已用额度 / 窗口额度。窄屏（≤ 520 px）底栏只保留金额，订阅额度与完整信息在详情中查看，避免挤压宿主的状态项。
- **费用明细**：按模型列出输入、输出、缓存读、缓存写 token、响应次数、官方单价、实际计入的高峰倍率及估算金额。
- **官方订阅用量**：通过 OpenCode 官方用量接口读取账户的 5 小时、每周、每月已用百分比与重置时间，并换算成当前计费模型的等值额度。
- **套餐切换**：API 按量、Go、Go Plus、Go Teams。选择保存在浏览器 `localStorage`，默认 `Go`；API 按量模式不查询订阅用量。
- **降级可见**：未配置凭据、鉴权失败、限流、超时、价目刷新失败、模型缺价或条件定价都会在界面明确标记，不用猜测值补齐总价。

插件只向 DSH 的 `conversation.composer.dock` 插槽追加一项，不替换速度、用量或上下文组件。

## 数据来源与计算口径

| 数据 | 官方来源 | 服务端缓存 |
| --- | --- | --- |
| 模型牌价、高峰倍率、各套餐月度额度 | `GET https://opencode.ai/inference/go/v1/models` | 6 小时；手动刷新会立即重取 |
| 账户订阅已用比例与重置时间 | `GET https://opencode.ai/inference/go/v1/usage` | 成功 15 秒 / 失败 5 秒；显式刷新不复用旧值 |

计费说明见 [OpenCode Go 官方文档](https://opencode.ai/docs/console/go/)；牌价原始数据见 [Go Models 官方接口](https://opencode.ai/inference/go/v1/models)。

### API 费用估算

1. DSH 的 `assistant/message` 投影只读取已结算的响应 usage，不读取流式增量，因此一次模型响应只计一次。
2. 服务端按 `provider + model + UTC 整点小时` 聚合 token 与响应次数，存入会话投影 `apiCost`，随会话保留。
3. 只对 `opencode-go` provider 计价。金额以美元计，单价为每百万 token：

   `(输入 token × 输入单价 + 输出 token × 输出单价 + 缓存读 token × 缓存读单价 + 缓存写 token × 缓存写单价) ÷ 1,000,000 × 该响应小时的官方倍率`

4. 倍率条件（UTC 星期与时段）由官方价目中的 `cost.multipliers` 驱动，按每条响应发生的时间判定；同一模型跨高峰与非高峰的用量会落入不同小时桶。
5. 这是**牌价估算**，不含积分抵扣、赠送额度、额外折扣或实际账单调整。缺单价、条件定价或非 Go provider 的桶显示为「未计价」；部分计价时总价带 `≥`。切换套餐不改变这项牌价估算。

### 订阅额度换算

官方用量接口只返回整个账户的 `rolling` / `weekly` / `monthly` 已用百分比，不直接返回美元余额。官方额度规则：

- 5 小时滚动窗口 = 月度额度的 **20%**
- 每周窗口 = 月度额度的 **50%**
- 每月窗口 = 月度额度的 **100%**

官方价目同时给出各模型在 `go` / `go-plus` / `go-teams` 下的 `monthly_usage`。插件取本轮最近一次 Go 响应的模型作为「折算基准」（若最后一条响应来自其他 provider，则取最近小时桶中的 Go 模型），把官方百分比换算为：

`折合已用 = 该模型所选套餐的月度额度 × 窗口比例 × 官方已用百分比`

例如 5 小时窗口额度为 `monthly_usage × 20%`。因为 Go 各模型共享同一个账户额度，而不同模型对应不同月度额度，这个美元数字是**按最近模型计价的等值额度**，不是实际支付金额；混合使用多个模型时也应按该口径理解。最近响应不是 Go、价目缺少该模型或缺少所选套餐额度时，仅显示官方百分比，不显示折合金额。

底栏订阅部分显示的是最小窗口（5 小时滚动）的折合已用 / 额度；详情面板同时列出每周和每月。

## 安装

在本机已验证 DSH `0.3.0-rc.5`、`desktop` profile，插件已经安装并在运行中的桌面端生效。

```powershell
cd E:\code\dsh-plugins\dsh-api-cost
npm test
dsh plugin --profile desktop add file:E:/code/dsh-plugins/dsh-api-cost
```

`dsh plugin` 的参数顺序是 `dsh plugin --profile <name> add <package>`。安装后 DSH 会把依赖和 bundle 写入对应 profile 的清单；如果界面没有出现费用项，重新加载 DSH。

### 凭据

订阅用量需要 DSH 凭据库中存在 `OPENCODE_GO_API_KEY`，服务端通过 `ctx.get('credentials').resolve('OPENCODE_GO_API_KEY')` 解析，并只作为向 `opencode.ai` 发起官方用量请求的 `Authorization: Bearer` 头发送。

- 凭据不写入插件目录、日志或返回给浏览器的快照；服务端仅以 SHA-256 摘要作为失败缓存的键。
- 浏览器只拿到价目、已用百分比、重置时间和派生额度。
- API 牌价请求无需凭据；没有凭据或凭据无效时，费用估算仍可用，订阅区域显示未连接 / 鉴权失败。

## 使用

1. 在普通对话中正常发送消息；每出现一次已结算的模型响应，底栏费用自动更新。
2. 点击底栏的 `≈$… · 5h $…/$…` 打开详情；点击右上角刷新按钮立即查询官方最新牌价与用量，点击遮罩、`×` 或按 `Esc` 关闭。
3. 在详情顶部选择计费方式。订阅模式且浏览器标签页可见时，每 30 秒轮询一次官方用量；新响应到达时也会更新。
4. 「官方价目」和「套餐计费说明」链接会打开 OpenCode 官方页面。

## 接口

同源、仅回环地址、要求 DSH Web 鉴权：

```http
GET /api/api-cost/snapshot?plan=go
GET /api/api-cost/snapshot?plan=go-plus&refresh=1
GET /api/api-cost/snapshot?plan=api
```

成功返回 `{ ok: true, now, plans, pricing, usage }`。`refresh=1` 强制重取价目与用量（若已有同刻在途价目请求会合并）；非法 `plan` 回退到 `go`。认证、方法或来源校验失败分别返回 `401/403`、`405`，内部异常返回不回显上游详情的 `500`。

## 结构

```text
dsh-api-cost/
├─ index.js               # Cordis 服务端入口：注册投影与快照路由
├─ client.js              # Web 客户端：底栏触发项、详情面板、样式
├─ cordis.patch.yml       # DSH bundle patch
├─ lib/
│  ├─ projection.js       # assistant/message usage → apiCost 会话投影
│  ├─ pricing.js          # 官方价目归一化、倍率、费用与额度计算
│  ├─ official.js         # 官方请求、缓存、错误降级、凭据解析
│  └─ http.js             # 同源回环校验与 JSON 响应
├─ test/                  # node:test 纯逻辑与官方客户端测试
└─ docs/                  # 实机截图
```

依赖只有 `zod`（投影状态校验），无需构建步骤。修改服务端代码后重启 DSH；修改客户端后可重新加载页面 / 重启 DSH 验证。运行 `npm test` 执行全部测试。

## 边界

- 目前只支持 OpenCode Go provider 的官方牌价与用量；其他 provider 的响应保留在会话统计中，但不计入美元总价。
- 订阅已用额度、重置时间以官方接口为准；套餐选择是本地偏好，不会修改账户设置或触发计费。
- 官方接口结构或倍率规则变化时，插件倾向于标记不可计价 / 不可用，而不是继续给出误导性的数字。

## License

[MIT](LICENSE)
