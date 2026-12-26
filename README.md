# dsh-api-cost

在 DeepSeek Harness（DSH）输入区底栏、速度 / 用量 / 上下文占用旁边，显示本轮对话的美元牌价估算。OpenCode Go 使用实时官方价目并显示官方订阅额度；DSH 内置的其他 pi-ai 供应商，以及原生 DeepSeek Account / DeepSeek API 路由，按随 DSH 版本提供的官方目录牌价估算。

![费用与额度面板](docs/preview.png)

<sub>浅色主题实机预览；另见 [暗色主题](docs/preview-dark.png)、[移动端 390 × 844](docs/preview-mobile.png)。</sub>

## 功能

- **底栏实时估算**：汇总本轮已结算响应的美元牌价，包括输入、输出、缓存读、缓存写。OpenCode Go 订阅模式还会显示 5 小时最小计费窗口的折合已用额度 / 总额度；窄屏（≤ 520 px）底栏只保留金额，额度与明细看面板。
- **多供应商牌价**：覆盖 DSH 实际作为对话模型提供的 42 个 pi-ai 供应商、1,699 个 chat 模型，包括 OpenAI、Anthropic、Google、Amazon Bedrock、OpenRouter、DeepSeek、Moonshot、通义千问、MiniMax、xAI、Groq、Mistral 等。Go 使用实时官方价目；其余供应商使用随 DSH 版本打包的 pi-ai 官方目录快照估算，不需要这些供应商的密钥。DSH 原生的 `deepseek-account` 与 `deepseek-official` 路由自动按目录中的 `deepseek` API 牌价计价，无需配置。
- **按响应计价**：按模型、供应商与响应时段的 token 用量、单价、缓存读写、阶梯价和适用倍率计算；不能唯一确定的价格不猜值。
- **明细与口径**：逐模型显示 token、响应数、目录或官方单价、阶梯档位、高峰倍率、估算金额及未计价原因。
- **官方订阅用量**：通过 OpenCode 官方用量接口读取账户 5 小时、每周、每月已用比例与重置时间；只对 Go 订阅计算折合额度。
- **套餐切换**：API 按量、Go、Go Plus、Go Teams。选择保存在浏览器 `localStorage`，默认 `Go`；API 按量模式不查询订阅用量。
- **原生主题**：跟随 DSH 浅色 / 深色主题实时切换；悬浮详情不改变官方底栏、输入框和侧栏布局。
- **自定义 pi-ai 路由映射**：可把自定义 route 映射到目录内已有供应商的牌价（可选模型 ID 映射）；映射只查目录价，不接收自报价格。
- **降级可见**：凭据未配置、鉴权失败、限流、超时、价目刷新失败、模型不在目录、条件定价、阶梯无法判定都会在界面标记，不用猜测值补齐总价。

插件只向 DSH 的 `conversation.composer.dock` 插槽追加一项，不替换速度、用量或上下文组件。

## 数据来源与计算口径

| 数据 | 来源 | 刷新与缓存 |
| --- | --- | --- |
| Go 模型牌价、高峰倍率、套餐月度额度 | `GET https://opencode.ai/inference/go/v1/models` | 服务端成功缓存 6 小时；手动刷新立即重取 |
| Go 账户订阅已用比例、重置时间 | `GET https://opencode.ai/inference/go/v1/usage` | 成功 15 秒 / 失败 5 秒；显式刷新不复用旧值 |
| 其他 pi-ai 供应商、模型的目录价、阶梯 | DSH 自带 `@earendil-works/pi-ai@1.9.0` 中实际可服务的 chat 模型静态目录，生成于 2026-12-24 | 随插件打包，运行时零目录网络请求；升级 DSH 后需用新版重新生成目录并更新插件 |

Go 计费规则见 [OpenCode 官方文档](https://opencode.ai/docs/console/go/)；牌价原始数据见 [Go Models 官方接口](https://opencode.ai/inference/go/v1/models)。Go 价目请求不需要凭据。

### API 费用估算

1. DSH 的 `assistant/message` 投影只读取已结算响应的 usage，不读取流式增量，因此一次模型响应只计一次。服务端按 `provider + model + UTC 整点小时` 聚合，并保留每一步的响应数与提示 token 的最小 / 最大值，存入会话投影 `apiCost`。
2. 供应商路由决定计价身份：Go 本身及其声明别名使用实时官方价目；内置目录的供应商各用自己的目录；DSH 原生 DeepSeek 路由名与目录所有者不同，插件内置把 `deepseek-account`（DeepSeek Account）与 `deepseek-official`（DeepSeek API）映射到 `deepseek` 的官方 API 牌价，当前可计价 `deepseek-flash` 和 `deepseek-v4-pro`；配置 `catalogRoutes` 的自定义 route 可映射到目录供应商。未映射的 route 不猜测价格。
3. 金额以美元计，单价为每百万 token：

   `(输入 token × 输入单价 + 输出 token × 输出单价 + 缓存读 token × 缓存读单价 + 缓存写 token × 缓存写单价) ÷ 1,000,000 × 适用倍率`

4. Go 的 `cost.multipliers` 按每条响应发生时的 UTC 星期与时段判定，各响应倍率相乘后作用于该小时桶。跨高峰与非高峰的用量会落入不同小时桶。
5. 支持阶梯价的目录模型按**单条响应的提示 token 总量**选择档位（输入 + 缓存读 + 缓存写）。投影保留每条响应的最小 / 最大提示 token 数：区间完全落入同一档才按该档计价；跨档或只有旧版聚合值而无法判断时标记为“阶梯价无法判定”，不计入总价。
6. 估算只覆盖 DSH usage 能提供的文本与缓存 token 维度。目录生成器只收录 DSH 作为 chat 服务提供的模型，排除只用于图片生成、分类等非对话条目，以及 DSH 应用自有的非 pi-ai 供应商。目录中标为条件定价的模型（例如上游声明了图片输出等额外计费维度）、普通 token 字段缺失单价的模型，以及不在目录中的模型不猜价；全部可计价时总价前带 `≈`，只有部分可计价时带 `≥`，详情列出未计价原因。部分 chat 模型还可能按图片输出、搜索工具等额外维度收费，这些不在 DSH 的 token 统计里，本插件只估算可获得的 token 牌价。

   目录本身是上游随包发布的静态快照：促销价、供应商对特定路由的加价、模型改名或尚未同步的新模型可能与供应商账单不同。
7. 这是**牌价估算**，不含积分抵扣、赠送额度、额外折扣、最低消费或实际账单调整。切换套餐不改变 API 牌价估算；只有 Go 的订阅额度随所选套餐换算。

DeepSeek Account 路由的识别不读取 API Key，也不查询 DeepSeek 账户余额、订阅或实际账单；它只把 DSH 记录的本轮 token 用量乘以目录中的 DeepSeek API 牌价。模型不在该目录中时仍标记未计价。

### 订阅额度换算

OpenCode Go 的官方用量接口只返回整个账户的 `rolling` / `weekly` / `monthly` 已用百分比，不直接返回美元余额。官方额度规则：

- 5 小时滚动窗口 = 月度额度的 **20%**
- 每周窗口 = 月度额度的 **50%**
- 每月窗口 = 月度额度的 **100%**

官方价目同时给出各模型在 `go` / `go-plus` / `go-teams` 下的 `monthly_usage`。插件取本轮最近一次 Go 响应的模型作为“折算基准”（若最后一条响应来自其他供应商，则取最近小时桶中的 Go 模型），把官方百分比换算为：

`折合已用 = 该模型所选套餐的月度额度 × 窗口比例 × 官方已用百分比`

例如 5 小时窗口额度为 `monthly_usage × 20%`。因为 Go 各模型共享同一个账户额度，而不同模型对应不同月度额度，这个美元数字是**按最近 Go 模型计价的等值额度**，不是实际支付金额；混合使用多个模型时也应按该口径理解。最近响应不是 Go、价目缺少该模型或缺少所选套餐额度时，仅显示官方百分比，不显示折合金额。

目前只有 OpenCode Go 接入了官方订阅用量查询。其他 pi-ai 供应商没有统一可用的订阅用量接口，因此只显示目录牌价估算；它们的订阅额度、余额或实际账单以对应供应商控制台为准。

底栏订阅部分只在订阅模式且本轮存在 Go 响应时显示，取最小窗口（5 小时滚动）的折合已用 / 额度；详情面板同时列出每周和每月。

## 安装

本机已在 DSH `0.3.0-rc.5` 的官方 Web 运行时完成实机验证，并安装到 `web` 与 `desktop` 两个 profile。

```powershell
cd E:\code\dsh-plugins\dsh-api-cost
npm test
dsh plugin --profile desktop add file:E:/code/dsh-plugins/dsh-api-cost
```

`dsh plugin` 的参数顺序是 `dsh plugin --profile <name> add <package>`。安装后 DSH 会把依赖和 bundle 写入对应 profile 的清单；如果界面没有出现费用项或仍显示旧界面，重新加载或重启 DSH。

从本地源码刷新已安装版本时，先递增版本号，再移除并重新添加。`pnpm` 对同一个本地路径的 `add` 可能直接复用已安装副本：

```powershell
dsh plugin --profile web remove dsh-api-cost
dsh plugin --profile web add file:E:/code/dsh-plugins/dsh-api-cost
```

### 凭据

官方订阅用量需要 DSH 凭据库中存在 `OPENCODE_GO_API_KEY`，服务端通过 `ctx.get('credentials').resolve('OPENCODE_GO_API_KEY')` 解析，并只作为向 `opencode.ai` 发起官方用量请求的 `Authorization: Bearer` 头发送。

- 凭据不写入插件目录、日志或返回给浏览器的快照；服务端仅以 SHA-256 摘要作为失败缓存的键。
- 浏览器只拿到价目、已用百分比、重置时间和派生额度。
- 官方牌价请求与所有 pi-ai 目录计价都无需凭据；没有 Go 凭据时，价格估算仍可用，订阅区域显示未连接 / 鉴权失败。
- 其他供应商的 API 密钥继续由 DSH pi-ai 自己管理；本插件不读取、不请求这些密钥。

## 配置

可在 DSH profile 的 `cordis.patch.yml` 中为插件增加配置。普通内置供应商和模型不需要任何配置。

### 自定义 pi-ai 路由的牌价映射

在 DSH「设置 → 模型」添加“自定义模型 API”时，Provider ID 是自定义 route（例如 `my-relay`）。DSH 不会给自定义 route 内置价格；若该路由实际提供的是目录中某供应商的模型，可把 route 映射到目录供应商：

```yaml
- id: dsh-api-cost
  name: dsh-api-cost
  config:
    catalogRoutes:
      # 自定义 route -> 目录供应商；模型 ID 相同时直接查其目录价
      my-relay: openrouter
      # 也支持把本地模型 ID 映射到目录中的标准 ID
      my-bedrock:
        provider: amazon-bedrock
        models:
          local-nova: amazon.nova-pro-v1:0
```

- 键是 DSH 中实际出现在 usage 的 provider route；值必须是内置目录的供应商 ID（不含 `opencode-go`，Go 请用下方 `goRoutes`）。不能被内置供应商、Go 路由或保留键覆盖。
- 映射只选择**上游内置目录的官方字段**作为价格表，不能自定义单价、汇率或倍率。自定义路由的模型 ID 不在目录、目录标记为条件定价或不支持阶梯判断时，仍会明确显示未计价。
- 自部署、中转站或其他没有对应目录价的模型不会仅因映射而变成可信价格；不要把它映射到不相关的供应商来制造估算值。

### 声明其他 Go 路由

若其他 provider route 也指向 OpenCode Go 的官方用量接口，可用 `goRoutes` 声明其凭据名；对应的实时牌价仍从官方 Go 价目取得，订阅用量也会依次尝试这些凭据：

```yaml
- id: dsh-api-cost
  name: dsh-api-cost
  config:
    goRoutes:
      opencode-go: { apiKeyEnv: OPENCODE_GO_API_KEY }
      opencode-go-new: { apiKeyEnv: OPENCODE_GO_NEW_API_KEY }
      my-go: { apiKeyEnv: MY_GO_API_KEY }
```

`goRoutes` 提供时按所给表解析（`opencode-go` 始终保留，缺少有效凭据名时回退 `OPENCODE_GO_API_KEY`）；默认已含 `opencode-go` 与 `opencode-go-new`。`apiKeyEnv` 只写凭据名，不写密钥值。

## 使用

1. 在普通对话中正常发送消息；每出现一次已结算的模型响应，底栏费用自动更新。
2. 点击底栏的 `≈$… · 5h $…/$…`（非 Go 会话只显示金额）打开“费用与额度”面板；右上角刷新按钮立即查询最新 Go 官方牌价与用量并重新计算当前统计。点击面板外空白处、`×` 或按 `Esc` 关闭，焦点返回底栏触发项。
3. 在面板顶部切换 API 按量 / Go / Go Plus / Go Teams。订阅模式且浏览器标签页可见时，每 30 秒轮询一次官方用量；新响应到达时也会更新。
4. “官方价目”和“套餐计费说明”链接会打开 OpenCode 官方页面，底部显示价目取得时间及静态目录版本。

## 接口

同源、仅回环地址、要求 DSH Web 鉴权：

```http
GET /api/api-cost/snapshot?plan=go
GET /api/api-cost/snapshot?plan=go-plus&refresh=1
GET /api/api-cost/snapshot?plan=api
```

成功返回 `{ ok: true, now, plans, pricing, usage }`。`pricing.routes` 是 route → 计价 owner，`pricing.providers` 包含 `official-live` 的 Go 与各 `catalog` 供应商；`pricing.routeModels` 给出自定义路由的模型 ID 映射。`refresh=1` 强制重取官方 Go 价目与用量（已有同刻在途价目请求会合并）；非法 `plan` 回退到 `go`。认证、方法或来源校验失败分别返回 `401/403`、`405`，内部异常返回不回显上游详情的 `500`。

## 结构

```text
dsh-api-cost/
├─ index.js                       # Cordis 服务端入口：投影与快照路由
├─ client.js                      # Web 客户端：底栏触发项、详情面板、样式
├─ cordis.patch.yml               # DSH bundle patch
├─ lib/
│  ├─ projection.js               # assistant/message usage → apiCost 会话投影
│  ├─ pricing.js                  # 官方 Go 价目、目录路由、倍率、阶梯与额度计算
│  ├─ official.js                 # Go 官方请求、缓存、错误降级、凭据解析
│  ├─ catalog.generated.js        # 从 pi-ai 1.9.0 生成的 42 供应商 / 1,699 个 chat 模型目录（含许可元数据）
│  └─ http.js                     # 同源回环校验与 JSON 响应
├─ scripts/generate-catalog.mjs   # 维护工具：从安装包重新生成静态目录
├─ test/                          # node:test 逻辑、目录与官方客户端测试
├─ docs/                          # 实机截图
├─ THIRD_PARTY_NOTICES.md         # pi-ai 目录来源与 MIT 许可文本
└─ LICENSE
```

运行时依赖只有 `zod`（投影状态校验），无需构建步骤。修改服务端代码后重启 DSH；修改客户端后可重新加载页面 / 重启 DSH 验证。运行 `npm test` 执行全部测试。

维护目录快照时，在 DSH 安装目录提取 `@earendil-works/pi-ai` 后执行：

```powershell
node scripts/generate-catalog.mjs <path-to-pi-ai-package>
```

## 边界

- 只有 OpenCode Go 使用实时在线官方价目与订阅用量；其他供应商使用随插件打包的 DSH pi-ai 官方目录快照，不实时抓取各厂商 API，不查询其他供应商的订阅或余额，也不验证自定义中转站的真实模型或加价。
- DSH 的 usage 只含文本 / 缓存的持久 token 计数。目录只收录 DSH 实际作为 chat 提供的模型；纯图片生成、分类等非对话条目不在计价范围。chat 模型可能存在的图片输出、按图计费、搜索工具等额外收费维度不虚构估算，结果仅为可获得的 token 牌价估算。
- 自定义 route 只有在 `catalogRoutes` 明确映射到一个目录供应商时才计价（内置 Go 与 DeepSeek 原生路由无需配置）；映射后的模型 ID 必须存在，或者通过值对象的 `models` 映射到存在的 ID。
- 目录中未知字段、未知倍率条件、负数或非数字用量、跨阶梯的聚合桶按未计价处理；官方 Go 接口结构或倍率规则变化时倾向标记不可用，不继续给出误导性数字。
- 订阅已用额度、重置时间以官方接口为准；套餐选择是本地偏好，不会修改账户设置或触发计费。

## License

[MIT](LICENSE)。pi-ai 目录数据的第三方许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
