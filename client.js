// dsh-model-health — 模型体检插件（Client / UI 半边）
//
// 做两件事，都只改“显示”，不动内置模型选择器本身：
//   1. 接管输入框里那个模型名标签（slot: conversation.input.model.label），
//      把名字后面的状态文字按状态上色：正常绿 / 限流黄 / 额度·积分·余额·Token 橙 /
//      未开通·超时·无密钥·未检测灰 / 密钥失效·封号·异常红。
//   2. 在输入框上方（slot: conversation.composer.dock）挂一条“模型状态”条，
//      点开能看到全部模型的彩色状态与延迟，可一键重测。
//
// 状态来源：host 半边暴露的 GET /api/dsh-model-health/state（同源请求）。
window.__ModuleLoader__.load({
  id: 'dsh-model-health',
  factory: (require) => {
    let React
    try {
      React = require('react')
    } catch (error) {
      // 拿不到 React 就什么都不注册，避免影响客户端启动
      if (typeof console !== 'undefined') console.warn('[dsh-model-health] 无法加载 react，UI 半边跳过：', error)
      return { inject: [], apply() {} }
    }
    const h = React.createElement
    const useSyncExternalStore = React.useSyncExternalStore

    // React 18 有 useSyncExternalStore 就直接用；老版本退回 useState + useEffect
    const useStore = typeof useSyncExternalStore === 'function'
      ? function useExternalStore() { return useSyncExternalStore(subscribe, getSnapshot) }
      : function useFallbackStore() {
          const [value, setValue] = React.useState(getSnapshot)
          React.useEffect(() => subscribe(() => setValue(getSnapshot())), [])
          return value
        }

    const STATE_URL = '/api/dsh-model-health/state'
    const REFRESH_URL = '/api/dsh-model-health/refresh'
    const POLL_MS = 20000

    const COLORS = {
      green: '#3ddc84',
      yellow: '#ffc107',
      orange: '#ff9436',
      grey: '#8b94a3',
      red: '#ff6b6b',
      dark: '#c8402f',
    }

    // 模型名尾部的状态文字（host 写回的名字格式：“MiMo V2.6 Flash 正常 0.6s”）
    const STATUS_TAIL = /(正常\s*\d+(?:\.\d+)?\s*s?|限流|额度不足|积分不足|余额不足|Token\s*不足|未开通|无密钥|不可用|密钥失效|封禁|超时|异常)\s*$/

    // ---------- 共享状态 ----------
    let snapshot = { at: 0, total: 0, ok: 0, items: [], byKey: {}, byModel: {}, failed: false }
    const listeners = new Set()
    let timer = null
    let inflight = false

    function emit() {
      for (const listener of listeners) {
        try { listener() } catch { /* 单个订阅者出错不影响其他人 */ }
      }
    }

    function build(items) {
      const byKey = {}
      const byModel = {}
      let ok = 0
      for (const item of items) {
        if (!item) continue
        byKey[String(item.provider) + '|' + String(item.model)] = item
        // 账号池与内置目录的 provider 分组 id 未必和探测记录完全一致，
        // 再按 model.id 单独建一份索引，让同名模型也能贴到状态。
        const mid = String(item.model)
        if (mid && !byModel[mid]) byModel[mid] = item
        if (item.status === '正常') ok += 1
      }
      return { at: Date.now(), total: items.length, ok, items, byKey, byModel, failed: false }
    }

    // 模型选择器每渲染一个模型都会调用标签插槽，顺手把见过的模型记下来；
    // 这样状态条能把这些“还没探到”的模型也列出来（显示灰色未检测）。
    const seenModels = new Map()

    function noteModel(provider, model, label) {
      const pid = String((provider && provider.id) || '')
      const mid = String((model && model.id) || '')
      if (!mid) return
      seenModels.set(pid + '|' + mid, {
        provider: pid,
        providerName: String((provider && (provider.name || provider.displayName)) || pid || '其他'),
        model: mid,
        label: String(label || mid),
      })
    }

    function lookup(snap, providerId, modelId) {
      const key = String(providerId) + '|' + String(modelId)
      return snap.byKey[key] || (modelId ? snap.byModel[String(modelId)] : undefined)
    }

    function publish(next) {
      snapshot = next
      emit()
    }

    async function load() {
      if (inflight) return
      inflight = true
      try {
        const res = await fetch(STATE_URL + '?t=' + Date.now(), {
          cache: 'no-store',
          headers: { accept: 'application/json' },
        })
        if (!res.ok) throw new Error('HTTP ' + res.status)
        const data = await res.json()
        publish(build(Array.isArray(data && data.items) ? data.items : []))
      } catch {
        publish(Object.assign({}, snapshot, { failed: true }))
      } finally {
        inflight = false
      }
    }

    async function refresh() {
      try {
        await fetch(REFRESH_URL, { method: 'POST', headers: { accept: 'application/json' } })
      } catch { /* 失败也继续读一次当前状态 */ }
      await load()
    }

    function subscribe(listener) {
      listeners.add(listener)
      if (timer === null) {
        load()
        timer = setInterval(load, POLL_MS)
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size === 0 && timer !== null) {
          clearInterval(timer)
          timer = null
        }
      }
    }

    function getSnapshot() {
      return snapshot
    }

    function colorOf(item) {
      return (item && COLORS[item.color]) || COLORS.grey
    }

    // ---------- 1. 模型名标签上色 ----------
    function ModelHealthLabel(props) {
      const snap = useStore()
      const provider = props && props.provider
      const model = props && props.model
      const rawName = String((model && (model.name || model.id)) || '')
      if (!model) return null

      const item = provider ? lookup(snap, provider.id, model.id) : undefined
      const match = rawName.match(STATUS_TAIL)
      const base = match ? rawName.slice(0, match.index).trim() : rawName
      noteModel(provider, model, base)
      // 没探到过的模型也给一个状态，别让“不可用/没数据”的模型看起来什么都没显示
      const tail = item && item.badge ? String(item.badge) : (match ? match[1].replace(/\s+/g, ' ').trim() : '未检测')

      return h('span', {
        style: { display: 'inline-flex', alignItems: 'baseline', gap: '5px', whiteSpace: 'nowrap', maxWidth: '100%' },
        title: item
          ? (String(item.providerName || item.provider || '') + ' / ' + model.id +
             (item.httpStatus ? ' · HTTP ' + item.httpStatus : '') +
             (item.detail ? ' · ' + item.detail : ''))
          : rawName,
      },
        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis' } }, base),
        h('span', { style: { color: colorOf(item), fontWeight: 400 } }, tail)
      )
    }

    // ---------- 2. 输入框上方的模型状态条 ----------
    function groupByProvider(items) {
      const groups = new Map()
      for (const item of items) {
        const key = String(item.providerName || item.provider || '其他')
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(item)
      }
      return Array.from(groups.entries())
    }

    function chip(item) {
      const label = String(item.name || item.model || '')
      const badgeText = String(item.badge || item.status || '未检测')
      return h('span', {
        key: String(item.provider) + '|' + String(item.model),
        title: label + (item.httpStatus ? ' · HTTP ' + item.httpStatus : '') + (item.detail ? ' · ' + item.detail : ''),
        style: {
          display: 'inline-flex',
          alignItems: 'baseline',
          gap: '5px',
          padding: '2px 8px',
          borderRadius: '999px',
          background: 'rgba(127,127,127,0.10)',
          fontSize: '12px',
          lineHeight: '18px',
          maxWidth: '100%',
        },
      },
        h('span', { style: { color: 'var(--dsw-alias-label-secondary, #9aa4b2)', overflow: 'hidden', textOverflow: 'ellipsis' } }, label),
        h('span', { style: { color: colorOf(item), whiteSpace: 'nowrap' } }, badgeText)
      )
    }

    // 快照里的探测结果 + 界面上见过的模型（未探到的补成灰色「未检测」）
    function mergedItems(snap) {
      const out = []
      const covered = new Set()
      for (const item of snap.items) {
        if (!item) continue
        out.push(item)
        covered.add(String(item.provider) + '|' + String(item.model))
      }
      for (const [key, meta] of seenModels) {
        if (covered.has(key)) continue
        const hit = snap.byModel[meta.model]
        out.push({
          provider: meta.provider,
          providerName: meta.providerName,
          model: meta.model,
          name: meta.label,
          badge: (hit && hit.badge) || '未检测',
          status: (hit && hit.status) || '未检测',
          color: (hit && hit.color) || 'grey',
          httpStatus: hit ? hit.httpStatus : 0,
          ms: hit ? hit.ms : 0,
          detail: hit ? (hit.detail || '') : '尚未检测（下次重新检测时补测）',
        })
      }
      return out
    }

    function ModelHealthDock() {
      const snap = useStore()
      const [open, setOpen] = React.useState(false)
      const [busy, setBusy] = React.useState(false)

      // 磁盘上还没有体检结果时也要出现在界面上，先如实显示「未检测」
      const snapshotItems = mergedItems(snap)
      if (!snapshotItems.length) return null

      const total = snapshotItems.length
      const ok = snapshotItems.filter((item) => item.status === '正常').length
      const bad = total - ok
      const summaryColor = bad === 0 ? COLORS.green : COLORS.yellow
      const groups = groupByProvider(snapshotItems)

      const head = h('div', {
        style: { display: 'flex', alignItems: 'center', gap: '10px', fontSize: '12px', lineHeight: '20px', flexWrap: 'wrap' },
      },
        h('button', {
          type: 'button',
          onClick: () => setOpen(!open),
          title: open ? '收起模型状态' : '展开全部模型状态',
          style: {
            display: 'inline-flex', alignItems: 'center', gap: '6px',
            background: 'transparent', border: 'none', padding: 0, cursor: 'pointer',
            fontSize: '12px', color: 'var(--dsw-alias-label-secondary, #9aa4b2)',
          },
        }, (open ? '▾ ' : '▸ ') + '模型状态'),
        h('span', { style: { color: summaryColor } }, '正常 ' + ok + '/' + total),
        bad > 0 ? h('span', { style: { color: COLORS.red } }, '异常 ' + bad) : null,
        h('button', {
          type: 'button',
          disabled: busy,
          onClick: async () => {
            setBusy(true)
            await refresh()
            setBusy(false)
          },
          style: {
            background: 'transparent',
            border: '1px solid var(--dsw-alias-border-l2, rgba(127,127,127,0.35))',
            borderRadius: '999px',
            padding: '1px 8px',
            fontSize: '12px',
            cursor: busy ? 'default' : 'pointer',
            opacity: busy ? 0.55 : 1,
            color: 'var(--dsw-alias-label-secondary, #9aa4b2)',
          },
        }, busy ? '检测中…' : '重新检测'),
        h('span', { style: { color: 'var(--dsw-alias-label-tertiary, #7d8797)', fontSize: '11px' } },
          snap.at ? '更新于 ' + new Date(snap.at).toLocaleTimeString('zh-CN', { hour12: false }) : '')
      )

      if (!open) return h('div', { style: { padding: '0 2px 4px' } }, head)

      const body = h('div', {
        style: {
          display: 'flex', flexDirection: 'column', gap: '6px',
          marginTop: '6px', maxHeight: '38vh', overflowY: 'auto',
          padding: '8px 10px', borderRadius: '10px',
          background: 'var(--dsw-alias-interactive-bg-hover-solid, rgba(127,127,127,0.08))',
        },
      }, groups.map(([providerName, items]) =>
        h('div', { key: providerName, style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
          h('div', { style: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary, #7d8797)' } }, providerName),
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } }, items.map(chip))
        )
      ))

      return h('div', { style: { padding: '0 2px 4px' } }, head, body)
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // 模型名标签上色（内置模型选择器提供这个子插槽）。
        // 这是 single 槽位：万一以后有别的插件占了同一优先级，注册会抛错，
        // 这里吞掉错误，只保留下面那条状态条，不让整个插件失效。
        try {
          ctx.slots.inject('conversation.input.model.label', () => ctx.slots.register({
            name: 'conversation.input.model.label',
            id: 'model-health-label',
          }, ModelHealthLabel))
        } catch (error) {
          if (typeof console !== 'undefined') console.warn('[dsh-model-health] 模型名标签上色不可用：', error)
        }

        // 输入框上方的状态条
        try {
          ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
            name: 'conversation.composer.dock',
            id: 'model-health-dock',
            order: 20,
          }, ModelHealthDock))
        } catch (error) {
          if (typeof console !== 'undefined') console.warn('[dsh-model-health] 状态条不可用：', error)
        }
      },
    }
  },
})
