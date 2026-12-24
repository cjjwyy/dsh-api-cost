window.__ModuleLoader__.load({
  id: 'dsh-api-cost',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement
    const { useCallback, useEffect, useId, useRef, useState } = React
    const createPortal = ReactDOM.createPortal || (ReactDOM.default && ReactDOM.default.createPortal)

    const STYLE_ID = 'dsh-api-cost/styles'
    const STORAGE_KEY = 'dsh-api-cost:plan'
    const SNAPSHOT_URL = '/api/api-cost/snapshot'
    const PRICE_SOURCE = 'https://opencode.ai/inference/go/v1/models'
    const DOCS_SOURCE = 'https://opencode.ai/docs/console/go/'
    const POLL_MS = 30000

    const PLANS = [
      { id: 'api', label: 'API 按量', subscription: false },
      { id: 'go', label: 'Go', subscription: true },
      { id: 'go-plus', label: 'Go Plus', subscription: true },
      { id: 'go-teams', label: 'Go Teams', subscription: true },
    ]
    const WINDOWS = [
      { id: 'rolling', label: '5 小时', share: 0.2 },
      { id: 'weekly', label: '每周', share: 0.5 },
      { id: 'monthly', label: '每月', share: 1 },
    ]

    function isPlan(id) {
      return PLANS.some((plan) => plan.id === id)
    }

    function planInfo(id) {
      return PLANS.find((plan) => plan.id === id) || PLANS[1]
    }

    function readStoredPlan() {
      try {
        const stored = window.localStorage.getItem(STORAGE_KEY)
        if (isPlan(stored)) return stored
      } catch {
        // Storage can be unavailable in locked-down webviews.
      }
      return 'go'
    }

    // --- The following compact calculators mirror lib/pricing.js. -----------
    const UTC_DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

    function clockMinutes(value) {
      if (typeof value !== 'string') return null
      const m = /^(\d{1,2}):(\d{2})$/.exec(value)
      if (!m) return null
      const hh = Number(m[1])
      const mm = Number(m[2])
      return hh <= 23 && mm <= 59 ? hh * 60 + mm : null
    }

    function compareClock(actual, operator, expected) {
      const limit = clockMinutes(expected)
      if (limit === null) return false
      if (operator === 'gte') return actual >= limit
      if (operator === 'gt') return actual > limit
      if (operator === 'lte') return actual <= limit
      if (operator === 'lt') return actual < limit
      if (operator === 'eq') return actual === limit
      return false
    }

    function matchesWindow(condition, when) {
      if (!condition || typeof condition !== 'object' || Array.isArray(condition)) return false
      const date = new Date(when)
      if (!Number.isFinite(date.getTime())) return false
      if (Array.isArray(condition.all) && !condition.all.every((part) => matchesWindow(part, when))) return false
      if (Array.isArray(condition.any) && !condition.any.some((part) => matchesWindow(part, when))) return false
      for (const [key, rule] of Object.entries(condition)) {
        if (key === 'all' || key === 'any') continue
        if (key === 'utc_days') {
          if (!rule || typeof rule !== 'object' || !Array.isArray(rule.in) || !rule.in.includes(UTC_DAYS[date.getUTCDay()])) return false
          continue
        }
        if (key === 'utc_hours') {
          if (!rule || typeof rule !== 'object') return false
          const actual = date.getUTCHours() * 60 + date.getUTCMinutes()
          const checks = Object.entries(rule)
          if (checks.length === 0 || !checks.every(([op, expected]) => compareClock(actual, op, expected))) return false
          continue
        }
        return false
      }
      return true
    }

    function multiplierAt(rules, when) {
      if (!Array.isArray(rules)) return 1
      let factor = 1
      for (const rule of rules) {
        if (rule && matchesWindow(rule.when, when)) factor *= rule.factor
      }
      return factor
    }

    function bucketCost(model, bucket) {
      if (!model) return { amount: null, reason: 'missing_model' }
      if (model.conditional) return { amount: null, reason: 'conditional_pricing' }
      const tokens = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
        .map((field) => bucket[field] ?? 0)
      if (tokens.some((value) => typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
        return { amount: null, reason: 'invalid_usage' }
      }
      const tiers = Array.isArray(model.tiers) ? model.tiers : []
      let rates = model
      let tier = null
      if (tiers.length > 0) {
        const promptTokens = tokens[0] + tokens[2] + tokens[3]
        const tierIndex = (value) => {
          let index = -1
          for (let i = 0; i < tiers.length; i += 1) {
            if (value > tiers[i].inputTokensAbove) index = i
          }
          return index
        }
        let index
        const min = bucket.minPromptTokens
        const max = bucket.maxPromptTokens
        const validRange = typeof min === 'number' && Number.isFinite(min) && min >= 0
          && typeof max === 'number' && Number.isFinite(max) && max >= min
        if (validRange) {
          const low = tierIndex(min)
          const high = tierIndex(max)
          if (low !== high) return { amount: null, reason: 'tier_ambiguous' }
          index = high
        } else if (min !== undefined && min !== null || max !== undefined && max !== null) {
          return { amount: null, reason: 'invalid_usage' }
        } else if ((bucket.responses ?? 1) === 1) {
          index = tierIndex(promptTokens)
        } else if (promptTokens <= tiers[0].inputTokensAbove) {
          index = -1
        } else {
          return { amount: null, reason: 'tier_ambiguous' }
        }
        if (index >= 0) {
          rates = tiers[index]
          tier = tiers[index].inputTokensAbove
        }
      }
      const needs = [
        ['input', 'inputTokens', rates.input],
        ['output', 'outputTokens', rates.output],
        ['cacheRead', 'cacheReadTokens', rates.cacheRead],
        ['cacheWrite', 'cacheWriteTokens', rates.cacheWrite],
      ]
      let amount = 0
      for (let index = 0; index < needs.length; index += 1) {
        const [label, , price] = needs[index]
        const count = tokens[index]
        if (count === 0) continue
        if (price === null || price === undefined) return { amount: null, reason: `unpriced_${label}` }
        amount += count * price
      }
      const multipliers = Array.isArray(model.multipliers) ? model.multipliers : []
      if (multipliers.length > 0 && (typeof bucket.hour !== 'number' || !Number.isFinite(bucket.hour) || bucket.hour < 0)) {
        return { amount: null, reason: 'invalid_usage' }
      }
      const factor = multiplierAt(multipliers, bucket.hour)
      return { amount: amount * factor / 1e6, factor, tier }
    }

    function isGoProvider(pricing, provider) {
      if (pricing && pricing.routes && Object.hasOwn(pricing.routes, provider)) return pricing.routes[provider] === 'opencode-go'
      return provider === 'opencode-go' || provider === 'opencode-go-new'
    }

    function resolveModel(pricing, provider, modelId) {
      let owner
      if (pricing && pricing.routes && Object.hasOwn(pricing.routes, provider)) owner = pricing.routes[provider]
      else if (provider === 'opencode-go') owner = 'opencode-go'
      if (!owner) return undefined
      const aliases = pricing && pricing.routeModels && Object.hasOwn(pricing.routeModels, provider) ? pricing.routeModels[provider] : null
      const alias = aliases && Object.hasOwn(aliases, modelId) ? aliases[modelId] : undefined
      const resolvedId = alias ?? modelId
      const providerData = pricing && pricing.providers && Object.hasOwn(pricing.providers, owner) ? pricing.providers[owner] : null
      if (providerData) return providerData.models && Object.hasOwn(providerData.models, resolvedId) ? providerData.models[resolvedId] : undefined
      return owner === 'opencode-go' && pricing && pricing.models && Object.hasOwn(pricing.models, resolvedId) ? pricing.models[resolvedId] : undefined
    }

    function summarize(pricing, buckets) {
      const groups = new Map()
      for (const bucket of buckets || []) {
        const key = `${bucket.provider}/${bucket.model}`
        let row = groups.get(key)
        if (!row) {
          row = {
            key,
            provider: bucket.provider,
            model: bucket.model,
            owner: pricing && pricing.routes ? pricing.routes[bucket.provider] : undefined,
            info: resolveModel(pricing, bucket.provider, bucket.model),
            amount: 0,
            priced: 0,
            unpriced: 0,
            reasons: new Set(),
            factors: new Set(),
            tiers: new Set(),
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            responses: 0,
          }
          groups.set(key, row)
        }
        row.inputTokens += bucket.inputTokens || 0
        row.outputTokens += bucket.outputTokens || 0
        row.cacheReadTokens += bucket.cacheReadTokens || 0
        row.cacheWriteTokens += bucket.cacheWriteTokens || 0
        row.responses += bucket.responses || 0
        const priced = row.info
          ? bucketCost(row.info, bucket)
          : { amount: null, reason: row.owner ? 'missing_model' : 'unsupported_provider' }
        if (priced.amount === null) {
          row.unpriced += 1
          row.reasons.add(priced.reason)
        } else {
          row.amount += priced.amount
          row.priced += 1
          if (priced.factor !== 1) row.factors.add(priced.factor)
          if (Array.isArray(row.info.tiers) && row.info.tiers.length > 0) row.tiers.add(priced.tier)
        }
      }
      const rows = Array.from(groups.values())
      rows.sort((a, b) => (b.priced ? b.amount : -1) - (a.priced ? a.amount : -1))
      let amount = 0
      let pricedBuckets = 0
      let unpricedBuckets = 0
      let priced = 0
      let unpriced = 0
      let responses = 0
      for (const row of rows) {
        amount += row.amount
        pricedBuckets += row.priced
        unpricedBuckets += row.unpriced
        if (row.priced) priced += 1
        if (row.unpriced) unpriced += 1
        responses += row.responses
      }
      return { rows, amount, pricedBuckets, unpricedBuckets, priced, unpriced, responses }
    }

    function latestQuotaModelId(projection, pricing) {
      if (!projection) return null
      if (projection.last && isGoProvider(pricing, projection.last.provider)) return projection.last.model
      let latest = null
      for (const bucket of projection.buckets || []) {
        if (!bucket || !isGoProvider(pricing, bucket.provider)) continue
        if (!latest || bucket.hour > latest.hour) latest = bucket
      }
      return latest ? latest.model : null
    }

    function windowQuota(model, plan, windowId) {
      const window = WINDOWS.find((item) => item.id === windowId)
      const monthly = model && model.monthlyUsage ? model.monthlyUsage[plan] : undefined
      if (!window || typeof monthly !== 'number' || !Number.isFinite(monthly) || monthly < 0) return null
      return monthly * window.share
    }

    function quotaUsed(model, plan, windowId, percent) {
      const quota = windowQuota(model, plan, windowId)
      if (quota === null || typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0) return null
      return { used: quota * percent / 100, quota }
    }

    function formatUsd(amount) {
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return '--'
      if (amount === 0) return '$0.00'
      if (amount < 0.0001) return `$${amount.toFixed(6)}`
      if (amount < 1) return `$${amount.toFixed(4)}`
      if (amount < 100) return `$${amount.toFixed(3)}`
      if (amount < 10000) return `$${amount.toFixed(2)}`
      return `$${Math.round(amount).toLocaleString('en-US')}`
    }

    function formatQuota(amount) {
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return '--'
      if (Number.isInteger(amount)) return `$${amount}`
      if (amount < 0.01) return `$${amount.toFixed(4)}`
      if (amount < 1) return `$${amount.toFixed(2)}`
      return `$${amount.toFixed(2).replace(/\.?0+$/, '')}`
    }

    function formatRate(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '--'
      return `$${String(Number(value.toFixed(6)))}`
    }

    function formatTokens(n) {
      if (typeof n !== 'number' || !Number.isFinite(n)) return '0'
      if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
      if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e8 ? 1 : 2)}M`
      if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e5 ? 1 : 1)}K`
      return String(n)
    }

    function formatPercent(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '--'
      return `${Number.isInteger(value) ? value : value.toFixed(1)}%`
    }

    function clockTime(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return ''
      const date = new Date(ms)
      if (!Number.isFinite(date.getTime())) return ''
      return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
    }

    function resetLabel(ms) {
      if (typeof ms !== 'number' || !Number.isFinite(ms)) return ''
      const date = new Date(ms)
      if (!Number.isFinite(date.getTime())) return ''
      const today = new Date()
      const sameDay = date.getFullYear() === today.getFullYear() && date.getMonth() === today.getMonth() && date.getDate() === today.getDate()
      const time = clockTime(ms)
      return sameDay ? `重置于 ${time}` : `重置 ${date.getMonth() + 1}月${date.getDate()}日 ${time}`
    }

    function unpricedMessage(reason, provider) {
      if (reason === 'unsupported_provider') return `未识别供应商 ${provider} 的价目路由，未计入总价`
      if (reason === 'conditional_pricing') return '该模型含条件定价，未自动估算'
      if (reason === 'missing_model') return '对应官方目录中没有这个模型'
      if (reason === 'tier_ambiguous') return '同一时段的多次响应跨越了阶梯阈值，聚合 token 不足以精确分档'
      if (reason === 'invalid_usage') return '该时段的 token 用量记录不完整，无法分档计价'
      if (reason === 'not_published') return '官方目录未公布输入、输出或缓存单价'
      if (typeof reason === 'string' && reason.startsWith('unpriced_')) return '目录缺少该 token 类型的单价'
      return '暂不可计价'
    }

    function usageErrorMessage(usage) {
      if (!usage) return '暂时读不到官方订阅用量。'
      if (usage.status === 'not_configured') return '凭据库中未找到 OPENCODE_GO_API_KEY；配置后即可查询订阅额度。'
      if (usage.status === 'auth_error') return '官方用量接口未接受当前凭据（鉴权失败）。'
      if (usage.status === 'rate_limited') return '官方用量查询暂时被限流，稍后刷新即可。'
      if (usage.error === 'timeout') return '查询官方用量超时，稍后刷新即可。'
      if (usage.error === 'invalid_usage_response') return '官方用量响应的格式有变化，暂时未能解读。'
      return '暂时未能读取官方订阅用量。'
    }

    // --- Presentation --------------------------------------------------------
    function Icon({ name, size = 16 }) {
      const paths = {
        refresh: ['M20 11a8 8 0 0 0-14.9-3', 'M4 4v5h5', 'M4 13a8 8 0 0 0 14.9 3', 'M20 20v-5h-5'],
        close: ['M6 6l12 12', 'M18 6L6 18'],
        external: ['M14 5h5v5', 'M19 5l-8 8', 'M11 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-5'],
        alert: ['M12 8v5', 'M12 16.5h.01'],
        info: ['M12 11v5', 'M12 8h.01'],
      }
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
      }, (paths[name] || ['M12 8v5', 'M12 16.5h.01']).map((d) => h('path', { key: d, d })))
    }

    function usageTone(window) {
      if (!window) return 'ok'
      if (window.status === 'rate-limited' || window.percent >= 100) return 'danger'
      if (window.percent >= 80) return 'warn'
      return 'ok'
    }

    function UsageCard({ id, window, plan, model }) {
      if (!window) return null
      const label = WINDOWS.find((item) => item.id === id).label
      const tone = usageTone(window)
      const info = quotaUsed(model, plan, id, window.percent)
      const reset = resetLabel(window.resetsAt)
      const width = Math.max(0, Math.min(100, window.percent))
      const main = id === 'rolling'
      return h('div', { className: `dac-usage-card dac-usage-${id} dac-tone-${tone}` },
        h('div', { className: 'dac-usage-top' },
          h('span', { className: 'dac-usage-label' }, main ? '5 小时滚动额度' : label),
          h('span', { className: 'dac-usage-percent' }, formatPercent(window.percent))),
        h('div', {
          className: 'dac-progress',
          role: 'progressbar',
          'aria-label': `${main ? '5 小时滚动额度' : label}官方已用比例`,
          'aria-valuemin': 0,
          'aria-valuemax': 100,
          'aria-valuenow': Math.round(width),
        }, h('div', { className: 'dac-progress-fill', style: { width: `${width}%` } })),
        h('div', { className: 'dac-usage-foot' },
          h('span', { className: 'dac-usage-money' },
            window.status === 'rate-limited' ? '已达限额 · ' : '',
            info ? h(React.Fragment, null, main ? '折合已用 ' : '折合 ', h('b', null, formatQuota(info.used)), ` / ${formatQuota(info.quota)}`) : '官方仅返回已用比例'),
          reset ? h('span', { className: 'dac-reset' }, reset) : null))
    }

    function UsageSection({ plan, snapshot, loading, error, quotaModel, quotaBasisName }) {
      if (plan === 'api') {
        return h('div', { className: 'dac-payg-note' },
          h(Icon, { name: 'info', size: 15 }),
          h('span', null, '当前按 API 牌价估算，不查询订阅套餐用量。'))
      }
      if (!snapshot || snapshot.usage?.status === 'not_requested') {
        if (loading || error) {
          return h('div', { className: 'dac-loading-row' },
            loading ? h('span', { className: 'dac-spinner', 'aria-hidden': 'true' }) : h(Icon, { name: 'alert', size: 15 }),
            h('span', null, loading ? '正在向官方查询订阅用量…' : '暂时未能读取官方订阅用量。'))
        }
        return null
      }
      const usage = snapshot.usage
      if (usage.status !== 'ok' || !usage.windows) {
        return h('div', { className: 'dac-usage-error', role: 'status' },
          h(Icon, { name: 'alert', size: 16 }),
          h('span', null, usageErrorMessage(usage)))
      }
      const info = planInfo(plan)
      const hasQuota = quotaModel && typeof quotaModel.monthlyUsage?.[plan] === 'number'
      let note
      if (!quotaBasisName) note = '本次对话尚无 OpenCode Go 响应，无法确定额度换算基准；这里仅显示该套餐的官方已用比例。'
      else if (!hasQuota) note = `官方未公布 ${quotaBasisName} 在 ${info.label} 下的月度额度，这里仅显示官方已用比例。`
      else note = `折合金额按最近使用的 ${quotaBasisName} 在 ${info.label} 下的官方额度换算；已用百分比来自官方账户。`
      return h(React.Fragment, null,
        h('div', { className: 'dac-usage-grid' },
          h(UsageCard, { id: 'rolling', window: usage.windows.rolling, plan, model: quotaModel }),
          h('div', { className: 'dac-usage-pair' },
            h(UsageCard, { id: 'weekly', window: usage.windows.weekly, plan, model: quotaModel }),
            h(UsageCard, { id: 'monthly', window: usage.windows.monthly, plan, model: quotaModel }))),
        h('p', { className: 'dac-quota-note' }, note))
    }

    function ModelRow({ row }) {
      const known = row.info
      const name = known && known.name && known.name !== row.model ? known.name : row.model
      const hasAmount = row.priced > 0
      const amount = hasAmount ? `${row.unpriced > 0 ? '≥' : ''}${formatUsd(row.amount)}` : '未计价'
      const isGo = row.owner ? row.owner === 'opencode-go' : isGoProvider(null, row.provider)
      const tokenBits = [`输入 ${formatTokens(row.inputTokens)}`, `输出 ${formatTokens(row.outputTokens)}`, `缓存读 ${formatTokens(row.cacheReadTokens)}`]
      if (row.cacheWriteTokens > 0) tokenBits.push(`缓存写 ${formatTokens(row.cacheWriteTokens)}`)
      tokenBits.push(`${row.responses} 次响应`)
      let rateText = ''
      if (known && hasAmount && !known.conditional) {
        const hasTiers = Array.isArray(known.tiers) && known.tiers.length > 0
        if (!hasTiers || row.tiers.size === 1) {
          let rates = known
          let label = isGo ? '官方单价 / 百万 tokens' : '目录单价 / 百万 tokens'
          if (hasTiers) {
            const [threshold] = Array.from(row.tiers)
            if (threshold !== null) {
              rates = known.tiers.find((item) => item.inputTokensAbove === threshold) || known
              label = `阶梯单价（输入 > ${formatTokens(threshold)}）/ 百万 tokens`
            } else {
              label = '基础档单价 / 百万 tokens'
            }
          }
          const bits = [`输入 ${formatRate(rates.input)}`, `输出 ${formatRate(rates.output)}`]
          if (row.cacheReadTokens > 0 || rates.cacheRead !== null) bits.push(`缓存读 ${formatRate(rates.cacheRead)}`)
          if (row.cacheWriteTokens > 0) bits.push(`缓存写 ${formatRate(rates.cacheWrite)}`)
          rateText = `${label} · ${bits.join(' · ')}`
        } else if (hasTiers) {
          const hit = Array.from(row.tiers).filter((threshold) => threshold !== null).sort((a, b) => a - b)
          rateText = hit.length > 0
            ? `按每次响应的输入 token 分档计价 · 已命中 ${hit.map((threshold) => `> ${formatTokens(threshold)}`).join('、')} 档`
            : '按每次响应的输入 token 分档计价 · 本时段均为基础档'
        }
      }
      const factors = Array.from(row.factors).filter((factor) => factor !== 1)
      return h('div', { className: `dac-model ${hasAmount ? '' : 'dac-model-unpriced'}` },
        h('div', { className: 'dac-model-head' },
          h('div', { className: 'dac-model-name-wrap' },
            h('div', { className: 'dac-model-name' }, name),
            h('div', { className: 'dac-model-id' }, isGo ? row.model : `${row.provider} / ${row.model}`)),
          h('div', { className: 'dac-model-amount' }, amount)),
        h('div', { className: 'dac-model-tokens' }, tokenBits.join(' · ')),
        rateText ? h('div', { className: 'dac-model-rate' }, rateText) : null,
        factors.length > 0 ? h('div', { className: 'dac-model-factor' }, `已计入高峰倍率 ${factors.map((factor) => `${factor}×`).join('、')}`) : null,
        !hasAmount || row.unpriced > 0
          ? h('div', { className: 'dac-model-warning' }, Array.from(row.reasons).map((reason) => unpricedMessage(reason, row.provider)).join('；'))
          : null)
    }

    function DetailPanel({
      snapshot, projection, plan, setPlan, loading, error, onRefresh, onClose,
      titleId, closeRef, panelRef, anchor, summary,
    }) {
      const pricing = snapshot && snapshot.pricing
      const models = (pricing && pricing.models) || {}
      const providers = (pricing && pricing.providers) || {}
      const pricingReady = Object.keys(providers).length > 0 || Object.keys(models).length > 0
      const requests = projection ? projection.requests : null
      const rows = summary.rows
      let amount = '…'
      if (projection) {
        if (requests === 0) amount = '≈ $0.00'
        else if (summary.pricedBuckets > 0) amount = `${summary.unpricedBuckets > 0 ? '≥' : '≈'} ${formatUsd(summary.amount)}`
        else if (!loading || snapshot) amount = '--'
      }
      let badgeClass = 'ok'
      let badgeText = '官方价目'
      if (!snapshot && loading) { badgeClass = 'loading'; badgeText = '读取中' }
      else if (!pricingReady) { badgeClass = 'danger'; badgeText = '价目不可用' }
      else if (pricing.stale) {
        badgeClass = 'warn'
        badgeText = providers['opencode-go'] && providers['opencode-go'].kind === 'catalog-fallback'
          ? '官方目录回退' : '沿用官方缓存'
      }
      const alerts = []
      if (error) alerts.push(snapshot ? '刷新失败，正在显示上次获取的数据。' : '暂时未能连接计费数据接口，费用估算与订阅额度暂不可用。')
      if (snapshot && !pricingReady) alerts.push('尚未取得官方价目，费用估算暂不可用。')
      else if (snapshot && pricing.stale) {
        alerts.push(providers['opencode-go'] && providers['opencode-go'].kind === 'catalog-fallback'
          ? 'Go 实时官方价目暂不可用，已回退到随 DSH 附带的官方模型目录快照。'
          : '本次官方价目刷新失败，正在沿用上次缓存，价格可能不是最新。')
      }
      if (requests > 0 && summary.unpricedBuckets > 0) alerts.push(`${summary.unpricedBuckets} 个计费时段缺少可用单价或分档信息，总价仅汇总已计价部分。`)
      const quotaModelId = latestQuotaModelId(projection, pricing)
      const quotaModel = quotaModelId ? resolveModel(pricing, 'opencode-go', quotaModelId) : null
      const quotaBasisName = quotaModelId ? ((quotaModel && quotaModel.name) || quotaModelId) : null
      const fetchedAt = pricing && pricing.fetchedAt
      const priceTime = fetchedAt ? `价目更新于 ${clockTime(fetchedAt)}` : '尚未取得价目'
      const sections = []

      sections.push(h('div', { className: 'dac-hero', key: 'hero' },
        h('div', { className: 'dac-hero-copy' },
          h('div', { className: 'dac-eyebrow' }, '本次对话估算'),
          h('div', { className: 'dac-total', 'data-dsh-api-cost': 'total' }, amount),
          h('div', { className: 'dac-hero-meta' },
            projection
              ? (requests === 0 ? '尚无模型响应，下一条消息开始累计' : `${requests} 次模型响应 · 按每条响应发生时的官方牌价计算`)
              : '正在读取本次对话的模型用量…')),
        h('div', { className: `dac-badge dac-badge-${badgeClass}` },
          h('span', { className: 'dac-badge-dot', 'aria-hidden': 'true' }),
          badgeText)))

      sections.push(h('div', { className: 'dac-plans', role: 'radiogroup', 'aria-label': '计费方式与订阅套餐', key: 'plans' },
        PLANS.map((item) => h('button', {
          key: item.id,
          type: 'button',
          role: 'radio',
          'aria-checked': plan === item.id ? 'true' : 'false',
          className: `dac-plan ${plan === item.id ? 'dac-plan-active' : ''}`,
          onClick: () => setPlan(item.id),
        }, item.label))))

      if (alerts.length > 0) {
        sections.push(h('div', { className: 'dac-alerts', key: 'alerts' },
          alerts.map((text) => h('div', { className: 'dac-alert', role: 'status', key: text },
            h(Icon, { name: 'alert', size: 15 }),
            h('span', null, text)))))
      }

      sections.push(h('section', { className: 'dac-section', key: 'usage' },
        h('div', { className: 'dac-section-head' },
          h('h3', { className: 'dac-section-title' }, planInfo(plan).subscription ? `OpenCode Go · ${planInfo(plan).label} 额度` : '计费方式'),
          planInfo(plan).subscription
            ? h('span', { className: 'dac-section-meta' }, '官方账户用量')
            : h('span', { className: 'dac-section-meta' }, '按实际 token')),
        h(UsageSection, { plan, snapshot, loading, error, quotaModel, quotaBasisName })))

      let breakdownBody
      if (!projection) {
        breakdownBody = h('div', { className: 'dac-empty' }, '正在读取本次对话的模型用量…')
      } else if (rows.length === 0) {
        breakdownBody = h('div', { className: 'dac-empty' }, '本次对话尚无模型响应。发出消息后，这里会按每次响应自动累计。')
      } else {
        breakdownBody = h('div', { className: 'dac-models' }, rows.map((row) => h(ModelRow, { key: row.key, row })))
      }
      sections.push(h('section', { className: 'dac-section', key: 'breakdown' },
        h('div', { className: 'dac-section-head' },
          h('h3', { className: 'dac-section-title' }, '计费明细'),
          requests !== null ? h('span', { className: 'dac-section-meta' }, `${requests} 次响应`) : null),
        breakdownBody,
        h('p', { className: 'dac-disclaimer' }, 'Go 按实时官方牌价与倍率、其他供应商按随 DSH 附带的官方目录牌价估算；不含积分、赠金或套餐抵扣，实际扣费以各供应商账单为准。')))

      return createPortal(h('div', {
        className: 'dac-layer',
        'data-dsh-api-cost': 'layer',
      }, h('div', {
        ref: panelRef,
        id: `${titleId}-dialog`,
        className: 'dac-panel',
        role: 'dialog',
        'aria-modal': 'false',
        'aria-labelledby': titleId,
        'data-dsh-api-cost': 'panel',
        style: {
          left: `${anchor.left}px`,
          bottom: `${anchor.bottom}px`,
          width: `${anchor.width}px`,
          maxHeight: `${anchor.maxHeight}px`,
        },
      },
      h('header', { className: 'dac-head' },
        h('div', { className: 'dac-brand' },
          h('div', { className: 'dac-brand-copy' },
            h('h2', { className: 'dac-title', id: titleId }, '费用与额度'),
            h('div', { className: 'dac-subtitle' }, '本轮对话 · 官方价目与订阅用量'))),
        h('div', { className: 'dac-actions' },
          h('button', {
            type: 'button',
            className: 'dac-icon-button',
            onClick: onRefresh,
            disabled: loading,
            'aria-label': loading ? '正在查询官方数据' : '刷新官方价目与用量',
            title: loading ? '正在查询官方数据' : '刷新官方价目与用量',
          }, h('span', { className: loading ? 'dac-rotate' : '' }, h(Icon, { name: 'refresh', size: 17 }))),
          h('button', {
            ref: closeRef,
            type: 'button',
            className: 'dac-icon-button',
            onClick: onClose,
            'aria-label': '关闭费用详情',
            title: '关闭',
          }, h(Icon, { name: 'close', size: 18 })))),
      h('div', { className: 'dac-body' }, sections),
      h('footer', { className: 'dac-foot' },
        h('div', { className: 'dac-sources' },
          h('a', { href: PRICE_SOURCE, target: '_blank', rel: 'noopener noreferrer' }, 'Go 官方价目', h(Icon, { name: 'external', size: 11 })),
          h('span', { className: 'dac-sep', 'aria-hidden': 'true' }, '·'),
          h('a', { href: DOCS_SOURCE, target: '_blank', rel: 'noopener noreferrer' }, '套餐计费说明', h(Icon, { name: 'external', size: 11 }))),
        h('span', { className: 'dac-price-time' }, priceTime)))), document.body)
    }

    function ApiCostDock(props) {
      const useProjection = props.useProjection
      const projection = typeof useProjection === 'function' ? useProjection('apiCost') : undefined
      const [plan, setPlan] = useState(readStoredPlan)
      const [reloadSeq, setReloadSeq] = useState(0)
      const [state, setState] = useState({ data: null, loading: true, error: null })
      const [open, setOpen] = useState(false)
      const [anchor, setAnchor] = useState(null)
      const triggerRef = useRef(null)
      const closeRef = useRef(null)
      const panelRef = useRef(null)
      const forceNext = useRef(false)
      const titleId = useId()
      const requests = projection ? projection.requests : -1

      useEffect(() => {
        try { window.localStorage.setItem(STORAGE_KEY, plan) } catch { /* no persistence available */ }
      }, [plan])

      useEffect(() => {
        const controller = new AbortController()
        const force = forceNext.current
        forceNext.current = false
        setState((previous) => ({ ...previous, loading: true, error: null }))
        const query = `?plan=${encodeURIComponent(plan)}&refresh=${force ? '1' : '0'}`
        fetch(SNAPSHOT_URL + query, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
          signal: controller.signal,
        }).then(async (response) => {
          if (!response.ok) throw new Error('snapshot request failed')
          const data = await response.json()
          if (!data || data.ok !== true || !data.pricing || !data.usage) throw new Error('invalid snapshot')
          return data
        }).then((data) => {
          if (!controller.signal.aborted) setState({ data, loading: false, error: null })
        }).catch(() => {
          if (!controller.signal.aborted) setState((previous) => ({ ...previous, loading: false, error: 'unreachable' }))
        })
        return () => controller.abort()
      }, [plan, requests, reloadSeq])

      useEffect(() => {
        if (plan === 'api') return undefined
        const timer = window.setInterval(() => {
          if (document.visibilityState === 'visible') setReloadSeq((n) => n + 1)
        }, POLL_MS)
        return () => window.clearInterval(timer)
      }, [plan])

      const refresh = useCallback(() => {
        forceNext.current = true
        setReloadSeq((n) => n + 1)
      }, [])

      const close = useCallback(() => {
        setOpen(false)
        window.requestAnimationFrame(() => {
          if (triggerRef.current && typeof triggerRef.current.focus === 'function') triggerRef.current.focus()
        })
      }, [])

      useEffect(() => {
        if (!open) {
          setAnchor(null)
          return undefined
        }
        const updateAnchor = () => {
          const trigger = triggerRef.current
          if (!trigger) return
          const rect = trigger.getBoundingClientRect()
          const viewportWidth = window.innerWidth
          const viewportHeight = window.innerHeight
          const margin = viewportWidth <= 520 ? 8 : 12
          const gap = 10
          const width = Math.round(Math.min(432, viewportWidth - margin * 2))
          const bottom = Math.max(margin, Math.round(viewportHeight - rect.top + gap))
          const maxHeight = Math.max(160, Math.min(720, viewportHeight - bottom - margin))
          const left = Math.round(Math.max(margin, Math.min(rect.right - width, viewportWidth - width - margin)))
          const next = { left, bottom, width, maxHeight }
          setAnchor((previous) => previous
            && previous.left === next.left && previous.bottom === next.bottom
            && previous.width === next.width && previous.maxHeight === next.maxHeight ? previous : next)
        }
        updateAnchor()
        const trigger = triggerRef.current
        const observer = typeof ResizeObserver === 'function' && trigger ? new ResizeObserver(updateAnchor) : null
        if (observer && trigger) observer.observe(trigger)
        window.addEventListener('resize', updateAnchor)
        window.addEventListener('scroll', updateAnchor, true)
        const viewport = window.visualViewport
        if (viewport) viewport.addEventListener('resize', updateAnchor)
        return () => {
          if (observer) observer.disconnect()
          window.removeEventListener('resize', updateAnchor)
          window.removeEventListener('scroll', updateAnchor, true)
          if (viewport) viewport.removeEventListener('resize', updateAnchor)
        }
      }, [open])

      useEffect(() => {
        if (!open) return undefined
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            close()
          }
        }
        window.addEventListener('keydown', onKeyDown, true)
        const onPointerDown = (event) => {
          const target = event.target
          if (panelRef.current && panelRef.current.contains(target)) return
          if (triggerRef.current && triggerRef.current.contains(target)) return
          close()
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        const focusTimer = window.setTimeout(() => {
          if (closeRef.current && typeof closeRef.current.focus === 'function') closeRef.current.focus()
        }, 0)
        return () => {
          window.clearTimeout(focusTimer)
          window.removeEventListener('keydown', onKeyDown, true)
          document.removeEventListener('pointerdown', onPointerDown, true)
        }
      }, [open, close])

      const snapshot = state.data
      const pricing = snapshot && snapshot.pricing
      const buckets = projection ? projection.buckets : []
      const summary = summarize(pricing, buckets)
      const usage = snapshot && snapshot.usage
      const subscription = plan !== 'api'
      const hasGoUsage = buckets.some((bucket) => isGoProvider(pricing, bucket.provider))
        || Boolean(!pricing && projection && projection.last && isGoProvider(null, projection.last.provider))
      const showsUsage = subscription && hasGoUsage
      const quotaModelId = latestQuotaModelId(projection, pricing)
      const quotaModel = quotaModelId ? resolveModel(pricing, 'opencode-go', quotaModelId) : null

      let costText
      if (!projection) costText = '费用 …'
      else if (projection.requests === 0) costText = '≈$0.00'
      else if (!snapshot) costText = state.loading ? '费用 …' : '费用 --'
      else if (summary.pricedBuckets > 0) costText = `${summary.unpricedBuckets > 0 ? '≥' : '≈'}${formatUsd(summary.amount)}`
      else costText = '费用 --'
      let usageText = ''
      if (showsUsage) {
        if (!snapshot && state.loading) usageText = '5h …'
        else if (!usage) usageText = '5h --'
        else if (usage.status === 'ok' && usage.windows && usage.windows.rolling) {
          const rolling = usage.windows.rolling
          const info = quotaUsed(quotaModel, plan, 'rolling', rolling.percent)
          usageText = info
            ? `5h ${formatQuota(info.used)}/${formatQuota(info.quota)}`
            : `5h ${formatPercent(rolling.percent)}`
        } else if (usage.status === 'not_requested') usageText = state.loading ? '5h …' : '5h --'
        else if (usage.status === 'not_configured') usageText = '5h 未连接'
        else if (usage.status === 'auth_error') usageText = '5h 鉴权失败'
        else if (usage.status === 'rate_limited') usageText = '5h 查询受限'
        else usageText = '5h --'
      }
      let title = '查看本轮对话的 API 费用与订阅额度'
      if (snapshot && usage && usage.status === 'ok' && showsUsage && projection) {
        const info = quotaUsed(quotaModel, plan, 'rolling', usage.windows.rolling.percent)
        if (projection.requests > 0) title = `本轮对话 API 费用估算：${costText}。`
        else title = '本轮对话尚未产生模型响应。'
        title += info
          ? `${planInfo(plan).label} 5 小时滚动额度已用折合 ${formatQuota(info.used)}，额度 ${formatQuota(info.quota)}。`
          : `${planInfo(plan).label} 5 小时额度已用 ${formatPercent(usage.windows.rolling.percent)}。`
      } else {
        title = `${costText}${showsUsage ? `；${usageText}` : ''}。点击查看${subscription ? '官方计费与订阅用量' : '官方价目与费用明细'}。`
      }
      if (open) title = '本轮对话 API 费用与订阅额度详情'

      return h(React.Fragment, null,
        h('button', {
          ref: triggerRef,
          type: 'button',
          className: 'dac-trigger',
          'data-dsh-api-cost': 'trigger',
          'aria-haspopup': 'dialog',
          'aria-expanded': open ? 'true' : 'false',
          'aria-controls': open ? `${titleId}-dialog` : undefined,
          'aria-label': title,
          title,
          onClick: () => setOpen((value) => !value),
        }, h('span', { className: 'dac-trigger-text' },
          h('span', { className: 'dac-trigger-cost' }, costText),
          showsUsage ? h('span', { className: 'dac-trigger-sub' }, ` · ${usageText}`) : null)),
        open && anchor && typeof document !== 'undefined' && createPortal
          ? h(DetailPanel, {
            snapshot,
            projection,
            plan,
            setPlan,
            loading: state.loading,
            error: state.error,
            onRefresh: refresh,
            onClose: close,
            titleId,
            closeRef,
            panelRef,
            anchor,
            summary,
          })
          : null)
    }

    const CSS = `
      .dac-trigger {
        appearance: none;
        -webkit-appearance: none;
        display: inline-flex;
        align-items: center;
        max-width: 100%;
        min-width: 0;
        height: 26px;
        margin: 0;
        padding: 0 7px;
        border: 0;
        border-radius: 8px;
        background: rgba(38, 49, 72, .05);
        color: #61666b;
        font: inherit;
        font-size: 12px;
        font-weight: 500;
        line-height: 20px;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        cursor: pointer;
        transition: background-color .12s ease, color .12s ease;
      }
      .dac-trigger:hover,
      .dac-trigger[aria-expanded="true"] {
        background: rgba(38, 49, 72, .09);
        color: #0f1115;
      }
      .dac-trigger:active { background: rgba(38, 49, 72, .12); }
      .dac-trigger:focus-visible { outline: 2px solid #4176e6; outline-offset: 2px; }
      .dac-trigger-text { overflow: hidden; text-overflow: ellipsis; }
      .dac-trigger-cost { white-space: nowrap; }

      .dac-layer {
        position: fixed;
        inset: 0;
        z-index: 2147483000;
        pointer-events: none;
        color: #0f1115;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Helvetica Neue", Helvetica, Arial, sans-serif;
        font-size: 13px;
        line-height: 20px;
        text-align: left;
        -webkit-font-smoothing: antialiased;
      }
      .dac-panel, .dac-panel * { box-sizing: border-box; }
      .dac-panel {
        position: absolute;
        pointer-events: auto;
        display: flex;
        flex-direction: column;
        overflow: hidden;
        border: 0;
        border-radius: 16px;
        background: rgba(252, 253, 254, .94);
        -webkit-backdrop-filter: blur(40px) saturate(1.5);
        backdrop-filter: blur(40px) saturate(1.5);
        color: #0f1115;
        box-shadow: rgba(0, 0, 0, .08) 0 0 0 .5px, rgba(0, 0, 0, .04) 0 3px 8px 0, rgba(0, 0, 0, .08) 0 12px 32px 0;
        font-family: inherit;
        font-size: 13px;
        line-height: 20px;
        font-weight: 400;
        letter-spacing: normal;
        text-align: left;
        transform-origin: bottom right;
        animation: dac-pop .16s cubic-bezier(.2, .75, .3, 1);
      }
      @keyframes dac-pop {
        from { opacity: 0; transform: translateY(4px) scale(.985); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
      .dac-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        flex: none;
        padding: 12px 10px 8px 16px;
      }
      .dac-brand { min-width: 0; }
      .dac-brand-copy { min-width: 0; }
      .dac-title {
        margin: 0;
        padding: 0;
        color: #0f1115;
        font-size: 14px;
        line-height: 22px;
        font-weight: 600;
        letter-spacing: normal;
      }
      .dac-subtitle {
        margin-top: 1px;
        color: #6c7179;
        font-size: 12px;
        line-height: 18px;
        font-weight: 400;
      }
      .dac-actions { display: flex; align-items: center; gap: 2px; flex: none; }
      .dac-icon-button {
        display: grid;
        place-items: center;
        width: 28px;
        height: 28px;
        padding: 0;
        border: 0;
        border-radius: 8px;
        background: transparent;
        color: #6c7179;
        font: inherit;
        cursor: pointer;
        transition: background-color .12s ease, color .12s ease;
      }
      .dac-icon-button:hover:not(:disabled) { background: rgba(38, 49, 72, .07); color: #0f1115; }
      .dac-icon-button:active:not(:disabled) { background: rgba(38, 49, 72, .11); }
      .dac-icon-button:focus-visible { outline: 2px solid #4176e6; outline-offset: -2px; }
      .dac-icon-button:disabled { cursor: default; opacity: .55; }
      .dac-rotate { display: grid; animation: dac-spin .9s linear infinite; }
      @keyframes dac-spin { to { transform: rotate(360deg); } }
      .dac-body {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        overscroll-behavior: contain;
        padding: 0 16px 2px;
        scrollbar-width: thin;
        scrollbar-color: rgba(38, 49, 72, .22) transparent;
      }
      .dac-body::-webkit-scrollbar { width: 8px; }
      .dac-body::-webkit-scrollbar-thumb {
        border: 2px solid transparent;
        border-radius: 99px;
        background: rgba(38, 49, 72, .2);
        background-clip: padding-box;
      }
      .dac-hero {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 12px;
        padding: 6px 0 12px;
      }
      .dac-hero-copy { min-width: 0; }
      .dac-eyebrow {
        color: #61666b;
        font-size: 12px;
        line-height: 18px;
        font-weight: 500;
        letter-spacing: normal;
      }
      .dac-total {
        margin: 1px 0 2px;
        color: #0f1115;
        font-family: inherit;
        font-size: 26px;
        line-height: 32px;
        font-weight: 600;
        letter-spacing: -.02em;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .dac-hero-meta { color: #6c7179; font-size: 12px; line-height: 1.5; }
      .dac-badge {
        display: inline-flex;
        align-items: center;
        gap: 5px;
        flex: none;
        margin-top: 2px;
        padding: 1px 7px;
        border: 0;
        border-radius: 6px;
        background: rgba(38, 49, 72, .06);
        color: #61666b;
        font-size: 11.5px;
        line-height: 18px;
        font-weight: 500;
        white-space: nowrap;
      }
      .dac-badge-dot { width: 5px; height: 5px; border-radius: 50%; background: #4176e6; }
      .dac-badge-warn { color: #805315; background: rgba(188, 120, 24, .1); }
      .dac-badge-warn .dac-badge-dot { background: #c88024; }
      .dac-badge-danger { color: #ad3535; background: rgba(205, 60, 60, .09); }
      .dac-badge-danger .dac-badge-dot { background: #d55555; }
      .dac-badge-loading { color: #61666b; }
      .dac-badge-loading .dac-badge-dot { background: #6c7179; animation: dac-pulse 1s ease-in-out infinite alternate; }
      @keyframes dac-pulse { from { opacity: .35; } to { opacity: 1; } }

      .dac-plans {
        display: flex;
        gap: 2px;
        margin: 0 0 12px;
        padding: 2px;
        border: 0;
        border-radius: 10px;
        background: rgba(38, 49, 72, .06);
      }
      .dac-plan {
        flex: 1 1 0;
        min-width: 0;
        height: 28px;
        padding: 0 4px;
        border: 0;
        border-radius: 8px;
        background: transparent;
        color: #61666b;
        font: inherit;
        font-size: 12.5px;
        line-height: 28px;
        font-weight: 500;
        white-space: nowrap;
        cursor: pointer;
        transition: color .12s ease, background-color .12s ease, box-shadow .12s ease;
      }
      .dac-plan:hover { color: #0f1115; background: rgba(38, 49, 72, .035); }
      .dac-plan:focus-visible { outline: 2px solid #4176e6; outline-offset: -1px; }
      .dac-plan-active, .dac-plan-active:hover {
        color: #0f1115;
        background: #fff;
        font-weight: 600;
        box-shadow: 0 1px 2px rgba(15, 17, 21, .1), 0 0 0 .5px rgba(15, 17, 21, .06);
      }

      .dac-alerts { display: grid; gap: 6px; margin-bottom: 12px; }
      .dac-alert {
        display: flex;
        align-items: flex-start;
        gap: 7px;
        padding: 8px 10px;
        border: 0;
        border-radius: 10px;
        background: rgba(188, 120, 24, .09);
        color: #805315;
        font-size: 12px;
        line-height: 1.55;
      }
      .dac-alert svg { flex: none; margin-top: 2px; color: #9a651d; }

      .dac-section {
        margin: 0 0 12px;
        padding: 0 0 10px;
        border-bottom: 1px solid rgba(15, 17, 21, .075);
      }
      .dac-section:last-child { margin-bottom: 0; padding-bottom: 2px; border-bottom: 0; }
      .dac-section-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        margin-bottom: 6px;
      }
      .dac-section-title {
        margin: 0;
        padding: 0;
        color: #61666b;
        font-size: 12px;
        line-height: 20px;
        font-weight: 600;
        letter-spacing: normal;
      }
      .dac-section-meta { color: #6c7179; font-size: 11.5px; line-height: 20px; white-space: nowrap; }

      .dac-payg-note {
        display: flex;
        align-items: flex-start;
        gap: 7px;
        padding: 9px 10px;
        border: 0;
        border-radius: 10px;
        background: rgba(38, 49, 72, .045);
        color: #61666b;
        font-size: 12px;
        line-height: 1.55;
      }
      .dac-payg-note svg { flex: none; margin-top: 2px; color: #6c7179; }
      .dac-loading-row {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 8px 0 4px;
        color: #61666b;
        font-size: 12.5px;
      }
      .dac-spinner {
        width: 12px;
        height: 12px;
        flex: none;
        border: 1.5px solid rgba(38, 49, 72, .16);
        border-top-color: #4176e6;
        border-radius: 50%;
        animation: dac-spin .8s linear infinite;
      }
      .dac-usage-error {
        display: flex;
        align-items: flex-start;
        gap: 7px;
        padding: 9px 10px;
        border: 0;
        border-radius: 10px;
        background: rgba(188, 120, 24, .09);
        color: #805315;
        font-size: 12px;
        line-height: 1.55;
      }
      .dac-usage-error svg { flex: none; margin-top: 2px; color: #9a651d; }

      .dac-usage-grid, .dac-usage-pair { display: contents; }
      .dac-usage-card {
        --dac-accent: #4176e6;
        min-width: 0;
        padding: 9px 0 10px;
        border: 0;
        border-top: 1px solid rgba(15, 17, 21, .06);
        border-radius: 0;
        background: none;
      }
      .dac-usage-rolling { padding-top: 2px; border-top: 0; background: none; }
      .dac-usage-monthly { padding-bottom: 3px; }
      .dac-usage-card.dac-tone-warn { --dac-accent: #d18a2a; }
      .dac-usage-card.dac-tone-danger { --dac-accent: #d55555; }
      .dac-usage-top { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
      .dac-usage-label { color: #0f1115; font-size: 13px; line-height: 20px; font-weight: 400; }
      .dac-usage-rolling .dac-usage-label { color: #0f1115; font-weight: 500; }
      .dac-usage-percent {
        color: #0f1115;
        font-family: inherit;
        font-size: 13px;
        line-height: 20px;
        font-weight: 600;
        letter-spacing: normal;
        font-variant-numeric: tabular-nums;
      }
      .dac-tone-warn .dac-usage-percent { color: #8c5917; }
      .dac-tone-danger .dac-usage-percent { color: #ad3535; }
      .dac-progress {
        height: 4px;
        margin: 5px 0 6px;
        overflow: hidden;
        border-radius: 99px;
        background: rgba(38, 49, 72, .08);
      }
      .dac-usage-rolling .dac-progress { height: 4px; margin: 5px 0 6px; }
      .dac-progress-fill {
        height: 100%;
        min-width: 0;
        border-radius: inherit;
        background: var(--dac-accent);
        box-shadow: none;
        transition: width .3s ease;
      }
      .dac-usage-foot {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        flex-wrap: wrap;
        gap: 1px 8px;
        color: #6c7179;
        font-size: 12px;
        line-height: 18px;
        font-variant-numeric: tabular-nums;
      }
      .dac-usage-rolling .dac-usage-foot { font-size: 12px; }
      .dac-usage-money { color: #61666b; }
      .dac-usage-money b { display: inline; margin: 0; color: #0f1115; font-weight: 600; }
      .dac-reset { color: #6c7179; white-space: nowrap; }
      .dac-quota-note {
        margin: 7px 0 0;
        color: #6c7179;
        font-size: 11.5px;
        line-height: 1.55;
      }

      .dac-models { display: block; }
      .dac-model {
        padding: 9px 0 10px;
        border: 0;
        border-top: 1px solid rgba(15, 17, 21, .06);
        border-radius: 0;
        background: none;
      }
      .dac-model:first-child { padding-top: 2px; border-top: 0; }
      .dac-model:last-child { padding-bottom: 2px; }
      .dac-model-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
      .dac-model-name-wrap { min-width: 0; }
      .dac-model-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        color: #0f1115;
        font-size: 13px;
        line-height: 20px;
        font-weight: 500;
      }
      .dac-model-id {
        margin-top: 1px;
        color: #6c7179;
        font: 11px/16px "Cascadia Mono", "SFMono-Regular", Consolas, monospace;
        overflow-wrap: anywhere;
      }
      .dac-model-amount {
        flex: none;
        color: #0f1115;
        font-size: 13px;
        line-height: 20px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .dac-model-unpriced .dac-model-amount { color: #8c5917; font-size: 12.5px; font-weight: 500; }
      .dac-model-tokens {
        margin-top: 5px;
        color: #61666b;
        font-size: 12px;
        line-height: 18px;
        font-variant-numeric: tabular-nums;
      }
      .dac-model-rate {
        margin-top: 1px;
        color: #6c7179;
        font-size: 11.5px;
        line-height: 17px;
        font-variant-numeric: tabular-nums;
      }
      .dac-model-factor {
        display: inline-block;
        margin-top: 5px;
        padding: 0 6px;
        border-radius: 6px;
        background: rgba(188, 120, 24, .09);
        color: #805315;
        font-size: 11.5px;
        line-height: 18px;
      }
      .dac-model-warning { margin-top: 5px; color: #8c5917; font-size: 11.5px; line-height: 17px; }
      .dac-empty {
        padding: 8px 0 4px;
        border: 0;
        border-radius: 0;
        color: #6c7179;
        font-size: 12.5px;
        line-height: 1.6;
        text-align: left;
      }
      .dac-disclaimer { margin: 8px 0 0; color: #6c7179; font-size: 11.5px; line-height: 1.55; }

      .dac-foot {
        display: flex;
        align-items: center;
        justify-content: space-between;
        flex-wrap: wrap;
        flex: none;
        gap: 4px 12px;
        padding: 9px 16px 11px;
        border-top: 1px solid rgba(15, 17, 21, .075);
        background: transparent;
        color: #6c7179;
        font-size: 11.5px;
        line-height: 18px;
      }
      .dac-sources { display: flex; align-items: center; gap: 6px; }
      .dac-sources a {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        color: #3f66c4;
        text-decoration: none;
        transition: color .12s ease;
      }
      .dac-sources a:hover { color: #2f54b3; text-decoration: underline; text-underline-offset: 2px; }
      .dac-sources a:focus-visible { outline: 2px solid #4176e6; outline-offset: 2px; border-radius: 3px; }
      .dac-sep { opacity: .45; }
      .dac-price-time { margin-left: auto; color: #6c7179; white-space: nowrap; font-variant-numeric: tabular-nums; }

      /* DSH marks its resolved dark theme on <body>; the portal follows it live. */
      body[data-ds-dark-theme] .dac-trigger {
        color: #b1b6bd;
        background: rgba(255, 255, 255, .06);
      }
      body[data-ds-dark-theme] .dac-trigger:hover,
      body[data-ds-dark-theme] .dac-trigger[aria-expanded="true"] {
        color: #f9fafb;
        background: rgba(255, 255, 255, .11);
      }
      body[data-ds-dark-theme] .dac-trigger:active { background: rgba(255, 255, 255, .15); }
      body[data-ds-dark-theme] .dac-trigger:focus-visible { outline-color: #7aaaff; }
      body[data-ds-dark-theme] .dac-layer { color: #f9fafb; }
      body[data-ds-dark-theme] .dac-panel {
        color: #f9fafb;
        background: rgba(48, 49, 54, .82);
        box-shadow: rgba(255, 255, 255, .16) 0 0 0 .5px, rgba(0, 0, 0, .16) 0 3px 8px 0, rgba(0, 0, 0, .28) 0 12px 32px 0;
      }
      body[data-ds-dark-theme] .dac-title,
      body[data-ds-dark-theme] .dac-total,
      body[data-ds-dark-theme] .dac-usage-label,
      body[data-ds-dark-theme] .dac-usage-percent,
      body[data-ds-dark-theme] .dac-usage-money b,
      body[data-ds-dark-theme] .dac-model-name,
      body[data-ds-dark-theme] .dac-model-amount { color: #f9fafb; }
      body[data-ds-dark-theme] .dac-subtitle,
      body[data-ds-dark-theme] .dac-hero-meta,
      body[data-ds-dark-theme] .dac-section-meta,
      body[data-ds-dark-theme] .dac-usage-foot,
      body[data-ds-dark-theme] .dac-reset,
      body[data-ds-dark-theme] .dac-model-id,
      body[data-ds-dark-theme] .dac-model-rate,
      body[data-ds-dark-theme] .dac-empty,
      body[data-ds-dark-theme] .dac-disclaimer,
      body[data-ds-dark-theme] .dac-foot,
      body[data-ds-dark-theme] .dac-price-time { color: #9da2a9; }
      body[data-ds-dark-theme] .dac-eyebrow,
      body[data-ds-dark-theme] .dac-section-title,
      body[data-ds-dark-theme] .dac-usage-money,
      body[data-ds-dark-theme] .dac-model-tokens,
      body[data-ds-dark-theme] .dac-quota-note { color: #c5c9ce; }
      body[data-ds-dark-theme] .dac-icon-button { color: #9da2a9; }
      body[data-ds-dark-theme] .dac-icon-button:hover:not(:disabled) {
        color: #f9fafb;
        background: rgba(255, 255, 255, .08);
      }
      body[data-ds-dark-theme] .dac-icon-button:active:not(:disabled) { background: rgba(255, 255, 255, .13); }
      body[data-ds-dark-theme] .dac-icon-button:focus-visible { outline-color: #7aaaff; }
      body[data-ds-dark-theme] .dac-body { scrollbar-color: rgba(255, 255, 255, .22) transparent; }
      body[data-ds-dark-theme] .dac-body::-webkit-scrollbar-thumb { background: rgba(255, 255, 255, .2); background-clip: padding-box; }
      body[data-ds-dark-theme] .dac-badge {
        color: #c5c9ce;
        background: rgba(255, 255, 255, .075);
      }
      body[data-ds-dark-theme] .dac-badge-dot { background: #7aaaff; }
      body[data-ds-dark-theme] .dac-badge-loading { color: #b1b6bd; }
      body[data-ds-dark-theme] .dac-badge-loading .dac-badge-dot { background: #9da2a9; }
      body[data-ds-dark-theme] .dac-badge-warn { color: #f0c477; background: rgba(232, 162, 60, .14); }
      body[data-ds-dark-theme] .dac-badge-warn .dac-badge-dot { background: #f0b25a; }
      body[data-ds-dark-theme] .dac-badge-danger { color: #ffa1a1; background: rgba(244, 110, 110, .15); }
      body[data-ds-dark-theme] .dac-badge-danger .dac-badge-dot { background: #ff8c8c; }
      body[data-ds-dark-theme] .dac-plans { background: rgba(255, 255, 255, .075); }
      body[data-ds-dark-theme] .dac-plan { color: #b1b6bd; }
      body[data-ds-dark-theme] .dac-plan:hover { color: #f9fafb; background: rgba(255, 255, 255, .05); }
      body[data-ds-dark-theme] .dac-plan:focus-visible { outline-color: #7aaaff; }
      body[data-ds-dark-theme] .dac-plan-active,
      body[data-ds-dark-theme] .dac-plan-active:hover {
        color: #fff;
        background: rgba(255, 255, 255, .17);
        box-shadow: 0 1px 2px rgba(0, 0, 0, .32), 0 0 0 .5px rgba(255, 255, 255, .09);
      }
      body[data-ds-dark-theme] .dac-alert,
      body[data-ds-dark-theme] .dac-usage-error { color: #f0c477; background: rgba(232, 162, 60, .14); }
      body[data-ds-dark-theme] .dac-alert svg,
      body[data-ds-dark-theme] .dac-usage-error svg { color: #e6b15a; }
      body[data-ds-dark-theme] .dac-section { border-bottom-color: rgba(255, 255, 255, .1); }
      body[data-ds-dark-theme] .dac-payg-note { color: #c5c9ce; background: rgba(255, 255, 255, .06); }
      body[data-ds-dark-theme] .dac-payg-note svg { color: #9da2a9; }
      body[data-ds-dark-theme] .dac-loading-row { color: #c5c9ce; }
      body[data-ds-dark-theme] .dac-spinner { border-color: rgba(255, 255, 255, .18); border-top-color: #7aaaff; }
      body[data-ds-dark-theme] .dac-usage-card {
        --dac-accent: #7aaaff;
        border-top-color: rgba(255, 255, 255, .1);
      }
      body[data-ds-dark-theme] .dac-usage-card.dac-tone-warn { --dac-accent: #e6aa5c; }
      body[data-ds-dark-theme] .dac-usage-card.dac-tone-danger { --dac-accent: #ff8f8f; }
      body[data-ds-dark-theme] .dac-tone-warn .dac-usage-percent { color: #f0b866; }
      body[data-ds-dark-theme] .dac-tone-danger .dac-usage-percent { color: #ff9b9b; }
      body[data-ds-dark-theme] .dac-progress { background: rgba(255, 255, 255, .12); }
      body[data-ds-dark-theme] .dac-model { border-top-color: rgba(255, 255, 255, .1); }
      body[data-ds-dark-theme] .dac-model-unpriced .dac-model-amount { color: #f0b866; }
      body[data-ds-dark-theme] .dac-model-factor { color: #f0c477; background: rgba(232, 162, 60, .14); }
      body[data-ds-dark-theme] .dac-model-warning { color: #f0b866; }
      body[data-ds-dark-theme] .dac-foot { border-top-color: rgba(255, 255, 255, .1); }
      body[data-ds-dark-theme] .dac-sources a { color: #8db4ff; }
      body[data-ds-dark-theme] .dac-sources a:hover { color: #b1ccff; }
      body[data-ds-dark-theme] .dac-sources a:focus-visible { outline-color: #7aaaff; }

      @media (max-width: 520px) {
        .dac-trigger-sub { display: none; }
        .dac-panel { transform-origin: bottom center; }
        .dac-head { padding: 11px 8px 7px 14px; }
        .dac-body { padding: 0 14px 2px; }
        .dac-foot { padding: 8px 14px 10px; }
        .dac-total { font-size: 25px; line-height: 31px; }
      }
      @media (max-width: 360px) {
        .dac-plan { padding: 0 1px; font-size: 11.5px; }
        .dac-subtitle { max-width: 220px; }
      }
      @media (prefers-reduced-motion: reduce) {
        .dac-panel, .dac-trigger, .dac-plan, .dac-icon-button, .dac-progress-fill { animation: none; transition: none; }
        .dac-rotate, .dac-spinner, .dac-badge-loading .dac-badge-dot { animation: none; }
      }

    `

    function mountStyles() {
      let style = document.getElementById(STYLE_ID)
      if (!style) {
        style = document.createElement('style')
        style.id = STYLE_ID
        document.head.appendChild(style)
      }
      style.textContent = CSS
      return () => {
        if (style && style.parentNode) style.parentNode.removeChild(style)
      }
    }

    return {
      name: 'dsh-api-cost',
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(mountStyles, 'dsh-api-cost: styles')
        ctx.effect(() => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'dsh-api-cost:meter',
          order: 10,
          registrant: 'dsh-api-cost',
        }, (props) => h(ApiCostDock, props))), 'dsh-api-cost: composer dock meter')
      },
    }
  },
})
