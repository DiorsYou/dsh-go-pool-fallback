window.__ModuleLoader__.load({
  id: 'dsh-go-pool-fallback',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'go-fallback'
    const NAV = 'Go 订阅额度'
    const STATE_URL = '/dsh-go-pool-fallback/api/v2/state'
    const ACTION_URL = '/dsh-go-pool-fallback/api/v2/action'

    const C = {
      ok: '#3fb950',
      warn: '#d29922',
      bad: '#f85149',
      muted: '#8b949e',
      line: 'rgba(128,128,128,.25)',
      card: 'rgba(128,128,128,.07)',
    }

    const pctColor = (p) => (p == null ? C.muted : p >= 90 ? C.bad : p >= 75 ? C.warn : C.ok)
    const btn = {
      padding: '4px 10px',
      borderRadius: '6px',
      border: `1px solid ${C.line}`,
      background: 'transparent',
      color: 'inherit',
      cursor: 'pointer',
      fontSize: '12px',
    }

    const fmtReset = (iso) => {
      if (!iso) return ''
      const diff = new Date(iso).getTime() - Date.now()
      if (!Number.isFinite(diff)) return ''
      if (diff <= 0) return '已过重置点'
      const hh = Math.floor(diff / 3600000)
      const mm = Math.floor((diff % 3600000) / 60000)
      if (hh >= 24) return `${Math.floor(hh / 24)}天${hh % 24}小时后`
      if (hh >= 1) return `${hh}小时${mm}分后`
      return `${mm}分后`
    }

    async function call(action, extra) {
      const res = await fetch(ACTION_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...(extra || {}) }),
      })
      return res.json().catch(() => ({ ok: false }))
    }

    function Bar({ label, tier }) {
      const p = tier && typeof tier.percent === 'number' ? tier.percent : null
      return h(
        'div',
        { style: { flex: '1 1 0', minWidth: '130px' } },
        h(
          'div',
          { style: { display: 'flex', justifyContent: 'space-between', fontSize: '12px', marginBottom: '4px', color: C.muted } },
          h('span', null, label),
          h('span', { style: { color: pctColor(p), fontWeight: 600 } }, p == null ? '—' : `${p}%`),
        ),
        h(
          'div',
          { style: { height: '6px', borderRadius: '3px', background: 'rgba(128,128,128,.2)', overflow: 'hidden' } },
          h('div', { style: { width: `${Math.min(100, p || 0)}%`, height: '100%', background: pctColor(p), transition: 'width .3s' } }),
        ),
        tier && tier.resetsAt
          ? h('div', { style: { fontSize: '11px', color: C.muted, marginTop: '3px' } }, fmtReset(tier.resetsAt))
          : null,
      )
    }

    function AccountCard({ acc, active, onActivate, onRemove, busy }) {
      const [confirmRemove, setConfirmRemove] = React.useState(false)
      const tiers = (acc.usage && acc.usage.tiers) || {}
      const at = acc.usage && acc.usage.at ? new Date(acc.usage.at).toLocaleTimeString() : '未取到'
      return h(
        'div',
        {
          style: {
            border: `1px solid ${active ? C.ok : C.line}`,
            borderRadius: '8px',
            padding: '12px 14px',
            background: C.card,
            marginBottom: '10px',
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '10px', flexWrap: 'wrap' } },
          h('span', { style: { fontWeight: 600, fontSize: '13px' } }, acc.id),
          active
            ? h('span', { style: { fontSize: '11px', color: C.ok, border: `1px solid ${C.ok}`, borderRadius: '10px', padding: '1px 7px' } }, '当前使用')
            : null,
          acc.expired
            ? h('span', { style: { fontSize: '11px', color: C.bad, border: `1px solid ${C.bad}`, borderRadius: '10px', padding: '1px 7px' } }, '已过期')
            : acc.blocked
              ? h('span', { style: { fontSize: '11px', color: C.bad, border: `1px solid ${C.bad}`, borderRadius: '10px', padding: '1px 7px' } }, `已封锁${acc.blockedBy ? ' · ' + acc.blockedBy : ''}`)
              : null,
          h('span', { style: { fontSize: '11px', color: C.muted } }, acc.source === 'config' ? '来自配置' : '界面添加'),
          h('span', { style: { marginLeft: 'auto', fontSize: '11px', color: C.muted } }, `更新于 ${at}`),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: '16px', flexWrap: 'wrap' } },
          h(Bar, { label: '5 小时', tier: tiers.rolling }),
          h(Bar, { label: '本周', tier: tiers.weekly }),
          h(Bar, { label: '本月', tier: tiers.monthly }),
        ),
        acc.blockingTiers && acc.blockingTiers.length
          ? h('div', { style: { fontSize: '11px', color: C.bad, marginTop: '8px' } }, `耗尽档位：${acc.blockingTiers.join('、')}`)
          : null,
        h(
          'div',
          { style: { display: 'flex', gap: '8px', alignItems: 'center', marginTop: '10px', flexWrap: 'wrap' } },
          h('button', { onClick: () => onActivate(acc.id), disabled: active || busy, style: { ...btn, opacity: active ? 0.4 : 1 } }, '设为当前'),
          acc.source === 'ui' && !confirmRemove
            ? h('button', { onClick: () => setConfirmRemove(true), disabled: busy, style: { ...btn, color: C.bad } }, '删除')
            : null,
          acc.source === 'ui' && confirmRemove
            ? h(
                React.Fragment,
                null,
                h('button', {
                  onClick: () => { setConfirmRemove(false); onRemove(acc.id) },
                  disabled: busy,
                  style: { ...btn, color: C.bad, borderColor: C.bad },
                }, '确认移除'),
                h('button', { onClick: () => setConfirmRemove(false), disabled: busy, style: btn }, '取消'),
                h('span', { style: { fontSize: '11px', color: C.muted } }, '仅从池移除，凭据服务中的 key 仍保留'),
              )
            : null,
        ),
      )
    }

    function AddForm({ onAdd, busy }) {
      const [id, setId] = React.useState('')
      const [key, setKey] = React.useState('')
      const trimmedId = id.trim()
      const trimmedKey = key.trim()
      const input = { padding: '6px 10px', borderRadius: '6px', border: `1px solid ${C.line}`, background: 'transparent', color: 'inherit', fontSize: '12px' }
      return h(
        'div',
        { style: { border: `1px dashed ${C.line}`, borderRadius: '8px', padding: '12px 14px', marginTop: '4px' } },
        h('div', { style: { fontSize: '12px', color: C.muted, marginBottom: '8px' } }, '添加账号（key 存进 DSH 凭据服务，不写入普通文件；名称支持字母、数字、_ 和 -，最长 32 位）'),
        h(
          'div',
          { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          h('input', { value: id, onChange: (e) => setId(e.target.value), placeholder: '账号名，如 b', style: { ...input, width: '120px' } }),
          h('input', { value: key, onChange: (e) => setKey(e.target.value), placeholder: 'oc_sk_...', type: 'password', style: { ...input, flex: '1 1 260px' } }),
          h('button', {
            onClick: async () => {
              if (!trimmedId || !trimmedKey) return
              const ok = await onAdd(trimmedId, trimmedKey)
              if (ok) { setId(''); setKey('') }
            },
            disabled: busy || !trimmedId || !trimmedKey,
            style: btn,
          }, busy ? '添加中…' : '添加'),
        ),
      )
    }

    function Section() {
      const [state, setState] = React.useState(null)
      const [busy, setBusy] = React.useState('')
      const [msg, setMsg] = React.useState('')
      const mountedRef = React.useRef(true)
      const refreshingRef = React.useRef(false)

      const load = React.useCallback(async () => {
        try {
          const r = await fetch(STATE_URL, { cache: 'no-store' })
          const data = await r.json()
          if (mountedRef.current) setState(data)
        } catch (e) {
          if (mountedRef.current) setState({ ok: false, error: String(e && e.message ? e.message : e) })
        }
      }, [])

      // 主动拉取所有账号的最新额度（宿主会真正打上游 /usage）
      const refreshAll = React.useCallback(async () => {
        if (refreshingRef.current) return
        refreshingRef.current = true
        try {
          const r = await call('refresh')
          if (mountedRef.current && r && r.ok === false) setMsg(`刷新失败：${r.error || '未知'}`)
        } catch (e) {
          if (mountedRef.current) setMsg(`刷新失败：${String(e && e.message ? e.message : e)}`)
        } finally {
          refreshingRef.current = false
        }
        await load()
      }, [load])

      React.useEffect(() => {
        mountedRef.current = true
        // 打开面板先拉一次最新值
        ;(async () => {
          await load()
          if (mountedRef.current) await refreshAll()
        })()
        // 之后每 30 秒自动刷新（页面不可见时跳过，避免后台空耗）
        const t = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          refreshAll()
        }, 30000)
        return () => {
          mountedRef.current = false
          clearInterval(t)
        }
      }, [load, refreshAll])

      const run = async (name, extra) => {
        setBusy(name)
        setMsg('')
        try {
          const r = await call(name, extra)
          setMsg(r && r.ok ? '' : `失败：${(r && r.error) || '未知'}`)
          await load()
          return !!(r && r.ok)
        } finally {
          setBusy('')
        }
      }

      if (!state) return h('div', { style: { padding: '16px', color: C.muted, fontSize: '13px' } }, '读取中…')
      if (state.ok === false) return h('div', { style: { padding: '16px', color: C.bad, fontSize: '13px' } }, `读取失败：${state.error || ''}`)

      const accounts = state.accounts || []
      const problems = state.poolProblems || []
      const poolEnabled = !state.keyPool || state.keyPool.enabled !== false
      const versionLabel = state.version ? `v${state.version}` : `v${state.liveVersion || '?'}`

      // 分段轮转进度：本段已消耗 / 本段阈值
      const rot = state.rotation || {}
      const seg = Number(rot.seg) > 0 ? Number(rot.seg) : Number(rot.segmentPercent) || 50
      const used = typeof rot.consumed === 'number' ? rot.consumed : null
      const REASON = {
        hold: '保持',
        pinned: '手动锁定',
        segment: '段满重选',
        rebalance: '再平衡',
        max: '最多余量',
        reset_first: '先重置优先',
        hold_best: '自己最优',
        hold_reset_boundary: '等周重置',
        establish: '定基准',
        reset: '重置重建',
        sync: '槽位同步',
        boot: '启动初始化',
        adopt: '接管官方',
        expired: '账号过期',
        exhausted: '额度耗尽',
        manual: '手动切换',
        auto: '自动切换',
        removed: '原账号已移除',
        no_current: '当前被封',
        all_blocked: '全池封锁',
        no_accounts: '无账号',
      }
      const reasonText = REASON[rot.reason] || rot.reason || '—'

      return h(
        'div',
        { style: { padding: '4px 2px 24px' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '12px', flexWrap: 'wrap' } },
          h('span', { style: { fontSize: '13px', color: C.muted } },
            `${versionLabel} · ${!state.enabled ? '插件已停用' : poolEnabled ? '轮转已开启' : '仅采集模式'}${state.dryRun ? ' · 观察模式' : ''}${state.paused ? ' · 已暂停' : ''}`),
          h('span', { style: { fontSize: '12px', color: C.muted } }, `当前账号：${state.activeAccountId || '—'}`),
          h('span', { style: { fontSize: '11px', color: C.muted, opacity: 0.8 } }, `每 30 秒自动刷新`),
          h(
            'div',
            { style: { marginLeft: 'auto', display: 'flex', gap: '8px' } },
            h('button', { onClick: () => run('refresh'), disabled: busy === 'refresh', style: btn }, busy === 'refresh' ? '刷新中…' : '刷新额度'),
            h('button', { onClick: () => run(state.paused ? 'unpause' : 'pause'), disabled: !!busy, style: btn }, state.paused ? '恢复轮转' : '暂停轮转'),
          ),
        ),
        !poolEnabled
          ? h('div', { style: { border: `1px solid ${C.warn}`, borderRadius: '8px', padding: '10px 12px', marginBottom: '12px', fontSize: '12px', color: C.warn } },
              '轮转与官方兜底已关闭（keyPool.enabled: false）：当前仅采集并展示用量，不会改写凭据或切换通道。确认独立账号凭据后请在配置中显式开启。')
          : null,
        state.lastPersistError
          ? h('div', { style: { border: `1px solid ${C.bad}`, borderRadius: '8px', padding: '8px 12px', marginBottom: '10px', fontSize: '12px', color: C.bad } },
              `状态文件写入失败：${state.lastPersistError}`)
          : null,
        msg ? h('div', { style: { fontSize: '12px', color: C.bad, marginBottom: '10px' } }, msg) : null,
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px', fontSize: '12px', color: C.muted, flexWrap: 'wrap' } },
          h('span', null, '轮转分段'),
          h(
            'div',
            { style: { flex: '0 1 160px', minWidth: '80px', height: '6px', borderRadius: '3px', background: 'rgba(128,128,128,.2)', overflow: 'hidden' } },
            h('div', {
              style: {
                width: `${Math.min(100, used == null ? 0 : (used / seg) * 100)}%`,
                height: '100%',
                background: used != null && used >= seg ? C.warn : C.ok,
                transition: 'width .3s',
              },
            }),
          ),
          h('span', null, `${used == null ? '—' : used.toFixed(0)} / ${seg.toFixed(0)}`),
          h('span', { style: { opacity: 0.8 } }, `· ${reasonText}`),
          h('span', { style: { opacity: 0.8 } }, `· 重选 ${state.totals ? state.totals.reselections || 0 : 0} 次`),
        ),
        problems.length
          ? h('div', { style: { border: `1px solid ${C.bad}`, borderRadius: '8px', padding: '10px 12px', marginBottom: '12px', fontSize: '12px', color: C.bad } },
              h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, '配置问题'),
              problems.map((p, i) => h('div', { key: i }, '· ' + p)))
          : null,
        accounts.length === 0
          ? h('div', { style: { fontSize: '13px', color: C.muted, marginBottom: '10px' } }, '还没有账号。在下面添加，key 会存进凭据服务。')
          : h(
              'div',
              {
                style: {
                  maxHeight: '46vh',
                  overflowY: 'auto',
                  overflowX: 'hidden',
                  paddingRight: '6px',
                },
              },
              accounts.map((a) =>
              h(AccountCard, {
                key: a.id,
                acc: a,
                active: a.id === state.activeAccountId,
                busy: !!busy,
                onActivate: (id) => run('activate', { id }),
                onRemove: (id) => run('removeAccount', { id }),
              }),
              ),
            ),
        h(AddForm, {
          busy: !!busy,
          onAdd: async (id, apiKey) => {
            const ok = await run('addAccount', { id, apiKey })
            if (ok) await run('refresh')
            return ok
          },
        }),
        h('div', { style: { marginTop: '14px', fontSize: '12px', color: C.muted, lineHeight: 1.7 } },
          h('div', null, `官方兜底：${(state.official && state.official.ready) ? state.official.provider + ' / ' + state.official.model : '未配置'}`),
          h('div', null, `官方调用：今日 ${state.totals ? state.totals.officialCallsToday : 0} 次 · 累计 ${state.totals ? state.totals.officialCalls : 0} 次（次数，不是余额）`),
          h('div', null, `换 key ${state.totals ? state.totals.keySwaps : 0} 次（自动 ${  state.totals ? (state.totals.autoKeySwaps || 0) : 0} / 手动 ${state.totals ? (state.totals.manualKeySwaps || 0) : 0}） · 切换 ${  state.totals ? state.totals.switches : 0} 次`),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.effect(
          () =>
            ctx.slots.inject(
              'settings.section',
              () =>
                ctx.slots.register(
                  { name: 'settings.section', id: NS, order: 6, label: () => NAV },
                  Section,
                ),
              'go-fallback: settings section',
            ),
          'go-fallback: settings section',
        )
      },
    }
  },
})
