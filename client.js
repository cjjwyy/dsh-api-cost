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
      const needs = [
        ['input', 'inputTokens', model.input],
        ['output', 'outputTokens', model.output],
        ['cacheRead', 'cacheReadTokens', model.cacheRead],
        ['cacheWrite', 'cacheWriteTokens', model.cacheWrite],
      ]
      let amount = 0
      for (const [label, field, price] of needs) {
        const tokens = bucket[field] || 0
        if (tokens === 0) continue
        if (price === null || price === undefined) return { amount: null, reason: `unpriced_${label}` }
        amount += tokens * price
      }
      const factor = multiplierAt(model.multipliers, bucket.hour)
      return { amount: amount * factor / 1e6, factor }
    }

    function summarize(models, buckets) {
      const groups = new Map()
      for (const bucket of buckets || []) {
        const key = `${bucket.provider}/${bucket.model}`
        let row = groups.get(key)
        if (!row) {
          row = {
            key,
            provider: bucket.provider,
            model: bucket.model,
            info: models && models[bucket.model],
            amount: 0,
            priced: 0,
            unpriced: 0,
            reasons: new Set(),
            factors: new Set(),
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
        const priced = bucket.provider === 'opencode-go'
          ? bucketCost(row.info, bucket)
          : { amount: null, reason: 'unsupported_provider' }
        if (priced.amount === null) {
          row.unpriced += 1
          row.reasons.add(priced.reason)
        } else {
          row.amount += priced.amount
          row.priced += 1
          if (priced.factor !== 1) row.factors.add(priced.factor)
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

    function latestQuotaModelId(projection) {
      if (!projection) return null
      if (projection.last && projection.last.provider === 'opencode-go') return projection.last.model
      let latest = null
      for (const bucket of projection.buckets || []) {
        if (!bucket || bucket.provider !== 'opencode-go') continue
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
      if (provider !== 'opencode-go') return '目前只按 OpenCode Go 的官方牌价计价'
      if (reason === 'conditional_pricing') return '该模型含条件定价，未自动估算'
      if (reason === 'missing_model') return '官方价目中没有这个模型'
      if (typeof reason === 'string' && reason.startsWith('unpriced_')) return '官方价目缺少该 token 类型的单价'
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
      if (!quotaBasisName) note = '本次对话尚无 OpenCode Go 响应，无法确定额度换算基准；这里仅显示官方已用比例。'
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
      const support = row.info || row.provider === 'opencode-go'
      const tokenBits = [`输入 ${formatTokens(row.inputTokens)}`, `输出 ${formatTokens(row.outputTokens)}`, `缓存读 ${formatTokens(row.cacheReadTokens)}`]
      if (row.cacheWriteTokens > 0) tokenBits.push(`缓存写 ${formatTokens(row.cacheWriteTokens)}`)
      tokenBits.push(`${row.responses} 次响应`)
      let rateText = ''
      if (known && hasAmount && !known.conditional) {
        const bits = [`输入 ${formatRate(known.input)}`, `输出 ${formatRate(known.output)}`]
        if (row.cacheReadTokens > 0 || known.cacheRead !== null) bits.push(`缓存读 ${formatRate(known.cacheRead)}`)
        if (row.cacheWriteTokens > 0) bits.push(`缓存写 ${formatRate(known.cacheWrite)}`)
        rateText = `官方单价 / 百万 tokens · ${bits.join(' · ')}`
      }
      const factors = Array.from(row.factors).filter((factor) => factor !== 1)
      return h('div', { className: `dac-model ${hasAmount ? '' : 'dac-model-unpriced'}` },
        h('div', { className: 'dac-model-head' },
          h('div', { className: 'dac-model-name-wrap' },
            h('div', { className: 'dac-model-name' }, name),
            h('div', { className: 'dac-model-id' }, row.provider === 'opencode-go' ? row.model : `${row.provider} / ${row.model}`)),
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
      titleId, closeRef, triggerRef, summary, meterTitle,
    }) {
      const models = (snapshot && snapshot.pricing && snapshot.pricing.models) || {}
      const pricingReady = Object.keys(models).length > 0
      const requests = projection ? projection.requests : null
      const handleBackdrop = (event) => {
        if (event.target === event.currentTarget) onClose()
      }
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
      else if (snapshot.pricing.stale) { badgeClass = 'warn'; badgeText = '沿用官方缓存' }
      const alerts = []
      if (error) alerts.push(snapshot ? '刷新失败，正在显示上次获取的数据。' : '暂时未能连接计费数据接口，费用与订阅额度均未显示。')
      if (snapshot && !pricingReady) alerts.push('尚未取得官方价目，费用估算暂不可用。')
      else if (snapshot && snapshot.pricing.stale) alerts.push('本次官方价目刷新失败，正在沿用上次缓存，价格可能不是最新。')
      if (requests > 0 && summary.unpricedBuckets > 0) alerts.push(`${summary.unpricedBuckets} 个计费时段缺少可用官方单价，总价仅汇总已计价部分。`)
      const quotaModelId = latestQuotaModelId(projection)
      const quotaModel = quotaModelId ? models[quotaModelId] : null
      const quotaBasisName = quotaModelId ? ((quotaModel && quotaModel.name) || quotaModelId) : null
      const fetchedAt = snapshot && snapshot.pricing && snapshot.pricing.fetchedAt
      const priceTime = fetchedAt ? `价目获取于 ${clockTime(fetchedAt)}` : '尚未取得价目'
      const sections = []

      sections.push(h('div', { className: 'dac-hero', key: 'hero' },
        h('div', { className: 'dac-hero-copy' },
          h('div', { className: 'dac-eyebrow' }, '本次对话估算'),
          h('div', { className: 'dac-total', 'data-dsh-api-cost': 'total' }, amount),
          h('div', { className: 'dac-hero-meta' },
            projection
              ? (requests === 0 ? '尚无模型响应，下一条消息开始累计' : `${requests} 次模型响应 · 按每条响应发生时的倍率计算`)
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
          h('h3', { className: 'dac-section-title' }, planInfo(plan).subscription ? `${planInfo(plan).label} 订阅额度` : '计费方式'),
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
        h('p', { className: 'dac-disclaimer' }, '按官方牌价估算，不含积分抵扣或额外折扣；实际扣费以 OpenCode 账单为准。')))

      return createPortal(h('div', {
        className: 'dac-backdrop',
        onMouseDown: handleBackdrop,
        'data-dsh-api-cost': 'backdrop',
      }, h('div', {
        id: `${titleId}-dialog`,
        className: 'dac-panel',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-labelledby': titleId,
        'data-dsh-api-cost': 'panel',
        onMouseDown: (event) => event.stopPropagation(),
      },
      h('header', { className: 'dac-head' },
        h('div', { className: 'dac-brand' },
          h('div', { className: 'dac-brand-mark', 'aria-hidden': 'true' }, '$'),
          h('div', { className: 'dac-brand-copy' },
            h('h2', { className: 'dac-title', id: titleId }, '本轮对话费用'),
            h('div', { className: 'dac-subtitle' }, 'OpenCode Go · 官方牌价与订阅用量'))),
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
          h('a', { href: PRICE_SOURCE, target: '_blank', rel: 'noopener noreferrer' }, '官方价目', h(Icon, { name: 'external', size: 11 })),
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
      const triggerRef = useRef(null)
      const closeRef = useRef(null)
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
        if (!open) return undefined
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            close()
          }
        }
        window.addEventListener('keydown', onKeyDown, true)
        const focusTimer = window.setTimeout(() => {
          if (closeRef.current && typeof closeRef.current.focus === 'function') closeRef.current.focus()
        }, 0)
        return () => {
          window.clearTimeout(focusTimer)
          window.removeEventListener('keydown', onKeyDown, true)
        }
      }, [open, close])

      const snapshot = state.data
      const models = (snapshot && snapshot.pricing && snapshot.pricing.models) || {}
      const buckets = projection ? projection.buckets : []
      const summary = summarize(models, buckets)
      const usage = snapshot && snapshot.usage
      const subscription = plan !== 'api'
      const quotaModelId = latestQuotaModelId(projection)
      const quotaModel = quotaModelId ? models[quotaModelId] : null

      let costText
      if (!projection) costText = '费用 …'
      else if (projection.requests === 0) costText = '≈$0.00'
      else if (!snapshot) costText = state.loading ? '费用 …' : '费用 --'
      else if (summary.pricedBuckets > 0) costText = `${summary.unpricedBuckets > 0 ? '≥' : '≈'}${formatUsd(summary.amount)}`
      else costText = '费用 --'
      let usageText = ''
      if (subscription) {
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
      if (snapshot && usage && usage.status === 'ok' && subscription && projection) {
        const info = quotaUsed(quotaModel, plan, 'rolling', usage.windows.rolling.percent)
        if (projection.requests > 0) title = `本轮对话 API 费用估算：${costText}。`
        else title = '本轮对话尚未产生模型响应。'
        title += info
          ? `${planInfo(plan).label} 5 小时滚动额度已用折合 ${formatQuota(info.used)}，额度 ${formatQuota(info.quota)}。`
          : `${planInfo(plan).label} 5 小时额度已用 ${formatPercent(usage.windows.rolling.percent)}。`
      } else {
        title = `${costText}${subscription ? `；${usageText}` : ''}。点击查看官方计费与订阅用量。`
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
          subscription ? h('span', { className: 'dac-trigger-sub' }, ` · ${usageText}`) : null)),
        open && typeof document !== 'undefined' && createPortal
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
            triggerRef,
            summary,
            meterTitle: title,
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
        margin: 0;
        padding: 4px 7px;
        border: 0;
        border-radius: 7px;
        background: transparent;
        color: inherit;
        font: inherit;
        font-variant-numeric: tabular-nums;
        line-height: 1.35;
        white-space: nowrap;
        cursor: pointer;
        opacity: .86;
        transition: background-color .15s ease, opacity .15s ease;
      }
      .dac-trigger:hover {
        opacity: 1;
        background: color-mix(in srgb, currentColor 9%, transparent);
      }
      .dac-trigger:active { background: color-mix(in srgb, currentColor 14%, transparent); }
      .dac-trigger:focus-visible { outline: 2px solid #79dfb8; outline-offset: 2px; opacity: 1; }
      .dac-trigger-text { overflow: hidden; text-overflow: ellipsis; }
      .dac-trigger-cost { white-space: nowrap; }
      .dac-backdrop {
        position: fixed;
        inset: 0;
        z-index: 2147483000;
        display: flex;
        align-items: flex-end;
        justify-content: center;
        box-sizing: border-box;
        padding: 22px 12px 76px;
        background: rgba(4, 7, 6, .54);
        -webkit-backdrop-filter: blur(3px);
        backdrop-filter: blur(3px);
        font-family: inherit;
        color: #edf2ef;
        text-align: left;
      }
      .dac-panel, .dac-panel * { box-sizing: border-box; }
      .dac-panel {
        position: relative;
        width: min(462px, calc(100vw - 24px));
        max-height: calc(100vh - 98px);
        max-height: calc(100dvh - 98px);
        overflow: hidden;
        display: flex;
        flex-direction: column;
        border: 1px solid rgba(161, 183, 172, .18);
        border-radius: 18px;
        background:
          radial-gradient(120% 80% at 100% 0%, rgba(84, 186, 144, .10), transparent 52%),
          #171b19;
        color: #edf2ef;
        box-shadow: 0 24px 70px rgba(0, 0, 0, .52), 0 4px 18px rgba(0, 0, 0, .28), inset 0 1px 0 rgba(255, 255, 255, .035);
        animation: dac-rise .18s cubic-bezier(.2, .75, .3, 1);
        font-family: "Segoe UI Variable Text", "Microsoft YaHei UI", "PingFang SC", "Segoe UI", sans-serif;
        font-size: 13px;
        line-height: 1.45;
        -webkit-font-smoothing: antialiased;
      }
      @keyframes dac-rise {
        from { opacity: 0; transform: translateY(10px) scale(.985); }
        to { opacity: 1; transform: translateY(0) scale(1); }
      }
      .dac-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 14px;
        padding: 18px 19px 13px 21px;
        flex: none;
      }
      .dac-brand { display: flex; align-items: center; gap: 11px; min-width: 0; }
      .dac-brand-mark {
        width: 35px;
        height: 35px;
        flex: none;
        display: grid;
        place-items: center;
        border-radius: 11px;
        background: linear-gradient(145deg, #8be9c4, #4ebc99);
        color: #0e2a20;
        font: 750 19px/1 "Segoe UI", sans-serif;
        box-shadow: 0 4px 14px rgba(81, 203, 160, .18), inset 0 1px 0 rgba(255, 255, 255, .35);
      }
      .dac-brand-copy { min-width: 0; }
      .dac-title { margin: 0; padding: 0; color: #f4f7f5; font-size: 16px; line-height: 1.3; font-weight: 650; letter-spacing: .01em; }
      .dac-subtitle { margin-top: 2px; color: #8e9c96; font-size: 11.5px; letter-spacing: .015em; }
      .dac-actions { display: flex; align-items: center; gap: 4px; flex: none; }
      .dac-icon-button {
        width: 32px;
        height: 32px;
        padding: 0;
        display: grid;
        place-items: center;
        border: 0;
        border-radius: 9px;
        background: transparent;
        color: #94a59e;
        cursor: pointer;
        transition: background-color .15s ease, color .15s ease;
      }
      .dac-icon-button:hover:not(:disabled) { background: rgba(255, 255, 255, .07); color: #eef5f1; }
      .dac-icon-button:focus-visible { outline: 2px solid #79dfb8; outline-offset: 1px; }
      .dac-icon-button:disabled { cursor: default; opacity: .75; }
      .dac-rotate { display: grid; animation: dac-spin .9s linear infinite; }
      @keyframes dac-spin { to { transform: rotate(360deg); } }
      .dac-body { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 0 21px 4px; scrollbar-width: thin; scrollbar-color: #3d4a45 transparent; }
      .dac-body::-webkit-scrollbar { width: 6px; }
      .dac-body::-webkit-scrollbar-thumb { background: #3d4a45; border-radius: 99px; }
      .dac-hero { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 8px 0 17px; }
      .dac-hero-copy { min-width: 0; }
      .dac-eyebrow { color: #8fa29a; font-size: 11.5px; font-weight: 550; letter-spacing: .05em; }
      .dac-total {
        margin: 4px 0 5px;
        color: #f4fbf7;
        font-family: "Segoe UI Variable Display", "Segoe UI", sans-serif;
        font-size: 36px;
        line-height: 1.16;
        font-weight: 600;
        letter-spacing: -.035em;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }
      .dac-hero-meta { color: #91a099; font-size: 11.5px; line-height: 1.5; }
      .dac-badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        flex: none;
        margin-top: 21px;
        padding: 4px 9px;
        border: 1px solid rgba(132, 222, 187, .16);
        border-radius: 99px;
        background: rgba(103, 204, 164, .075);
        color: #9fe4c7;
        font-size: 11px;
        font-weight: 550;
        white-space: nowrap;
      }
      .dac-badge-dot { width: 5px; height: 5px; border-radius: 50%; background: currentColor; box-shadow: 0 0 0 2px rgba(124, 224, 186, .12); }
      .dac-badge-warn { color: #e8c588; border-color: rgba(232, 197, 136, .18); background: rgba(232, 197, 136, .07); }
      .dac-badge-danger { color: #ff9f9f; border-color: rgba(255, 132, 132, .18); background: rgba(255, 132, 132, .07); }
      .dac-badge-loading { color: #a5b5ae; background: rgba(165, 181, 174, .07); }
      .dac-badge-loading .dac-badge-dot { animation: dac-pulse 1s ease-in-out infinite alternate; }
      @keyframes dac-pulse { from { opacity: .3; } to { opacity: 1; } }
      .dac-plans {
        display: flex;
        gap: 3px;
        padding: 3px;
        margin-bottom: 16px;
        border: 1px solid rgba(155, 177, 167, .09);
        border-radius: 11px;
        background: #0f1311;
      }
      .dac-plan {
        flex: 1 1 0;
        min-width: 0;
        padding: 6px 5px;
        border: 1px solid transparent;
        border-radius: 8px;
        background: transparent;
        color: #899890;
        font: inherit;
        font-size: 12px;
        font-weight: 550;
        line-height: 1.4;
        white-space: nowrap;
        cursor: pointer;
        transition: color .15s ease, background-color .15s ease, border-color .15s ease;
      }
      .dac-plan:hover { color: #dce8e1; background: rgba(255, 255, 255, .035); }
      .dac-plan:focus-visible { outline: 2px solid #79dfb8; outline-offset: 1px; }
      .dac-plan-active, .dac-plan-active:hover {
        color: #b7f0d8;
        border-color: rgba(124, 222, 185, .14);
        background: #23332d;
        box-shadow: inset 0 1px 0 rgba(255, 255, 255, .035), 0 2px 6px rgba(0, 0, 0, .18);
      }
      .dac-alerts { display: grid; gap: 7px; margin-bottom: 14px; }
      .dac-alert {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        padding: 8px 10px;
        border: 1px solid rgba(232, 184, 116, .17);
        border-radius: 10px;
        background: rgba(220, 162, 82, .075);
        color: #e5c793;
        font-size: 11.5px;
        line-height: 1.55;
      }
      .dac-alert svg { flex: none; margin-top: 1px; }
      .dac-section { padding: 0 0 15px; margin-bottom: 15px; border-bottom: 1px solid rgba(153, 178, 167, .105); }
      .dac-section:last-child { border-bottom: 0; margin-bottom: 0; padding-bottom: 4px; }
      .dac-section-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 10px; }
      .dac-section-title { margin: 0; padding: 0; color: #dfece5; font-size: 12.5px; line-height: 1.4; font-weight: 600; letter-spacing: .02em; }
      .dac-section-meta { color: #7f9188; font-size: 11px; white-space: nowrap; }
      .dac-payg-note { display: flex; align-items: flex-start; gap: 8px; padding: 10px 11px; border: 1px solid rgba(157, 179, 169, .11); border-radius: 10px; background: rgba(255, 255, 255, .022); color: #98a9a0; font-size: 12px; line-height: 1.55; }
      .dac-payg-note svg { flex: none; margin-top: 2px; color: #82bda4; }
      .dac-loading-row { display: flex; align-items: center; gap: 9px; padding: 12px 2px; color: #99aaa1; font-size: 12px; }
      .dac-spinner { width: 13px; height: 13px; flex: none; border: 1.7px solid rgba(143, 180, 164, .25); border-top-color: #81d6b6; border-radius: 50%; animation: dac-spin .8s linear infinite; }
      .dac-usage-error { display: flex; align-items: flex-start; gap: 9px; padding: 11px 12px; border: 1px solid rgba(236, 185, 117, .15); border-radius: 11px; background: rgba(221, 160, 77, .065); color: #e3c593; font-size: 12px; line-height: 1.55; }
      .dac-usage-error svg { flex: none; margin-top: 2px; }
      .dac-usage-grid { display: grid; gap: 8px; }
      .dac-usage-card {
        --dac-accent: #78dcb9;
        padding: 11px 12px 10px;
        border: 1px solid rgba(154, 181, 168, .10);
        border-radius: 12px;
        background: linear-gradient(150deg, rgba(255, 255, 255, .033), rgba(255, 255, 255, .014));
        min-width: 0;
      }
      .dac-usage-rolling { padding: 13px 14px 11px; background: radial-gradient(100% 160% at 0% 0%, rgba(88, 194, 152, .075), transparent 55%), rgba(255, 255, 255, .018); }
      .dac-usage-card.dac-tone-warn { --dac-accent: #e8bb73; }
      .dac-usage-card.dac-tone-danger { --dac-accent: #ff9696; }
      .dac-usage-top { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
      .dac-usage-label { color: #b4c7bd; font-size: 12px; font-weight: 550; }
      .dac-usage-rolling .dac-usage-label { color: #d5e6dd; }
      .dac-usage-percent { color: var(--dac-accent); font-family: "Segoe UI Variable Display", "Segoe UI", sans-serif; font-size: 18px; font-weight: 650; line-height: 1.2; letter-spacing: -.02em; font-variant-numeric: tabular-nums; }
      .dac-usage-pair { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 8px; }
      .dac-usage-pair .dac-usage-percent { font-size: 15px; }
      .dac-progress { height: 5px; margin: 8px 0 9px; overflow: hidden; border-radius: 99px; background: rgba(255, 255, 255, .075); }
      .dac-usage-rolling .dac-progress { height: 6px; margin: 10px 0 10px; }
      .dac-progress-fill { height: 100%; min-width: 0; border-radius: inherit; background: var(--dac-accent); box-shadow: 0 0 10px color-mix(in srgb, var(--dac-accent) 28%, transparent); transition: width .35s ease; }
      .dac-usage-foot { display: flex; align-items: baseline; justify-content: space-between; flex-wrap: wrap; gap: 3px 8px; color: #8ea099; font-size: 11px; line-height: 1.45; font-variant-numeric: tabular-nums; }
      .dac-usage-rolling .dac-usage-foot { font-size: 11.5px; }
      .dac-usage-money { color: #9fb1a8; }
      .dac-usage-money b { display: inline-block; margin: 0 1px; color: #d7e9df; font-weight: 600; }
      .dac-reset { color: #7e9188; white-space: nowrap; }
      .dac-quota-note { margin: 9px 1px 0; color: #7d9087; font-size: 10.5px; line-height: 1.6; }
      .dac-models { display: grid; gap: 8px; }
      .dac-model { padding: 11px 12px 10px; border: 1px solid rgba(153, 179, 167, .095); border-radius: 12px; background: rgba(255, 255, 255, .022); }
      .dac-model-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
      .dac-model-name-wrap { min-width: 0; }
      .dac-model-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #e0ede6; font-size: 12.5px; font-weight: 600; line-height: 1.4; }
      .dac-model-id { margin-top: 2px; color: #7f9389; font: 10.5px/1.4 "Cascadia Mono", "SFMono-Regular", Consolas, monospace; }
      .dac-model-amount { flex: none; color: #a9ebd0; font-size: 14px; font-weight: 600; line-height: 1.35; font-variant-numeric: tabular-nums; white-space: nowrap; }
      .dac-model-unpriced .dac-model-amount { color: #e2bd87; font-size: 12px; font-weight: 550; padding-top: 1px; }
      .dac-model-tokens { margin-top: 8px; color: #a3b6ac; font-size: 11.5px; line-height: 1.55; font-variant-numeric: tabular-nums; }
      .dac-model-rate { margin-top: 3px; color: #81948b; font-size: 10.5px; line-height: 1.6; font-variant-numeric: tabular-nums; }
      .dac-model-factor { display: inline-block; margin-top: 7px; padding: 2px 7px; border-radius: 6px; color: #e6c286; background: rgba(222, 174, 103, .085); font-size: 10.5px; line-height: 1.55; }
      .dac-model-warning { margin-top: 7px; color: #dfbb85; font-size: 10.5px; line-height: 1.55; }
      .dac-empty { padding: 13px 12px; border: 1px dashed rgba(153, 178, 167, .16); border-radius: 11px; color: #899d93; font-size: 12px; line-height: 1.65; text-align: center; }
      .dac-disclaimer { margin: 10px 1px 0; color: #7d9087; font-size: 10.5px; line-height: 1.6; }
      .dac-foot { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 5px 12px; flex: none; padding: 11px 21px 13px; border-top: 1px solid rgba(153, 178, 167, .095); background: rgba(10, 13, 12, .22); color: #7f9289; font-size: 10.5px; }
      .dac-sources { display: flex; align-items: center; gap: 7px; }
      .dac-sources a { display: inline-flex; align-items: center; gap: 3px; color: #9eb8aa; text-decoration: none; transition: color .15s ease; }
      .dac-sources a:hover { color: #c6efdd; text-decoration: underline; text-underline-offset: 2px; }
      .dac-sources a:focus-visible { outline: 2px solid #79dfb8; outline-offset: 2px; border-radius: 3px; }
      .dac-sep { opacity: .4; }
      .dac-price-time { margin-left: auto; color: #768a80; white-space: nowrap; font-variant-numeric: tabular-nums; }
      @media (max-width: 520px) {
        .dac-trigger-sub { display: none; }
        .dac-backdrop { align-items: flex-end; padding: 12px 8px 16px; }
        .dac-panel { width: calc(100vw - 16px); max-height: calc(100vh - 32px); max-height: calc(100dvh - 32px); border-radius: 17px; }
        .dac-head { padding: 16px 15px 12px 17px; }
        .dac-body { padding: 0 16px 4px; }
        .dac-foot { padding: 10px 17px 12px; }
        .dac-total { font-size: 33px; }
        .dac-usage-foot { font-size: 10.5px; }
        .dac-usage-pair .dac-reset { font-size: 10px; }
        .dac-badge { margin-top: 20px; }
      }
      @media (max-width: 360px) {
        .dac-usage-pair { grid-template-columns: 1fr; }
        .dac-subtitle { max-width: 210px; }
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
