// dsh-model-health - host half
//
// 1. 读 DSH_HOME 下每个 profile 的 cordis.patch.yml，找出 providers 段里已配好的
//    provider（小米 MiMo / 美团 LongCat / 火山方舟 ...）与 apiKeyEnv；
// 2. 从 .credentials.yaml 的 refs 取密钥，逐个模型发一次 max_tokens:1 的探测；
// 3. 账号池模型（trae / CodeArts / AStudio / xdpool）通过 ctx.llm 适配器探测；
// 4. 把状态文字（正常 1.2s / 限流 / 未开通 ...）写回配置模型的 name 字段；
// 5. 提供 HTTP 入口 report / state / refresh。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-model-health'
export const inject = ['webServer']

const MARK = '(?:[\uD83D\uDFE2|\uD83D\uDFE1|\uD83D\uDFE0|\u26AA|\uD83D\uDD34|\u26D4])'
const REPORT_ROUTE = '/api/dsh-model-health/report'
const STATE_ROUTE = '/api/dsh-model-health/state'
const REFRESH_ROUTE = '/api/dsh-model-health/refresh'
const CONCURRENCY = 4
const TIMEOUT_MS = 45000
const ADAPTER_TIMEOUT_MS = Number(process.env.MODEL_HEALTH_ADAPTER_TIMEOUT_MS || 20000) || 20000
const ADAPTER_CONCURRENCY = 3
const ADAPTER_MAX = Number(process.env.MODEL_HEALTH_ADAPTER_MAX || 80) || 80

function dshHome() {
  const env = process.env.DSH_HOME && String(process.env.DSH_HOME).trim()
  return env || path.join(os.homedir(), '.dsh')
}

function readCachedSnapshot() {
  try {
    return JSON.parse(fs.readFileSync(path.join(dshHome(), 'cache', 'model-health', 'last.json'), 'utf8'))
  } catch {
    return null
  }
}

function unquote(value) {
  const text = String(value == null ? '' : value).trim()
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1)
  }
  return text
}

function parseProviders(text) {
  const lines = text.split(/\r?\n/)
  let base = -1
  let start = -1
  for (let index = 0; index < lines.length; index += 1) {
    const m = lines[index].match(/^(\s*)providers:\s*$/)
    if (m) { base = m[1].length; start = index; break }
  }
  if (base < 0 || start < 0) return []
  const providers = []
  let current = null
  let model = null
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line.trim()) continue
    const indent = line.match(/^ */)[0].length
    if (indent <= base) break
    const body = line.trim()
    if (indent === base + 2) {
      const m = body.match(/^([^:\s][^:]*):\s*$/)
      if (m) {
        current = { id: m[1].trim(), models: [] }
        providers.push(current)
        model = null
      }
      continue
    }
    if (!current) continue
    if (indent === base + 4) {
      const m = body.match(/^([A-Za-z][A-Za-z0-9_]*):\s*(.*)$/)
      if (m) {
        const key = m[1]
        const value = unquote(m[2])
        if (key === 'displayName') current.displayName = value
        else if (key === 'apiKeyEnv') current.apiKeyEnv = value
        else if (key === 'baseURL') current.baseURL = value
      }
      model = null
      continue
    }
    if (indent >= base + 6) {
      const item = body.match(/^-\s+id:\s*(.+)$/)
      if (item) {
        model = { id: unquote(item[1]) }
        current.models.push(model)
        continue
      }
      if (model) {
        const m = body.match(/^name:\s*(.*)$/)
        if (m) model.name = unquote(m[1])
      }
    }
  }
  const KNOWN = { xiaomi: 'https://api.xiaomimimo.com/v1' }
  for (const provider of providers) {
    if (!provider.baseURL && KNOWN[provider.id]) provider.baseURL = KNOWN[provider.id]
  }
  return providers.filter((p) => p.apiKeyEnv && p.baseURL && p.models.length > 0)
}

function readRefs(home) {
  const file = path.join(home, '.credentials.yaml')
  const refs = Object.create(null)
  let text = ''
  try { text = fs.readFileSync(file, 'utf8') } catch { return refs }
  const start = text.search(/^refs:\s*$/m)
  if (start < 0) return refs
  for (const line of text.slice(start).split(/\r?\n/)) {
    const m = line.match(/^ {2}([A-Za-z0-9_]+):\s*(.*)$/)
    if (m) refs[m[1]] = unquote(m[2])
  }
  return refs
}

const VERDICTS = {
  ok: { status: '正常', color: 'green', badge: '正常' },
  limited: { status: '限流', color: 'yellow', badge: '限流' },
  quota: { status: '额度不足', color: 'orange', badge: '额度不足' },
  credit: { status: '积分不足', color: 'orange', badge: '积分不足' },
  balance: { status: '余额不足', color: 'orange', badge: '余额不足' },
  tokens: { status: 'Token不足', color: 'orange', badge: 'Token不足' },
  notopen: { status: '未开通', color: 'grey', badge: '未开通' },
  keyless: { status: '无密钥', color: 'grey', badge: '无密钥' },
  missing: { status: '不可用', color: 'red', badge: '不可用' },
  auth: { status: '密钥失效', color: 'red', badge: '密钥失效' },
  banned: { status: '封禁', color: 'dark', badge: '封禁' },
  timeout: { status: '超时', color: 'grey', badge: '超时' },
  error: { status: '异常', color: 'red', badge: '异常' }
}

function classify(text, httpStatus) {
  const body = String(text || '')
  if (/banned|suspended|account.*(disabled|blocked)|封号|封禁|账号.*(停用|冻结|封)|risk.?control|violat|abuse|illegal/i.test(body)) return VERDICTS.banned
  if (/arrearage|arrears|overdue|欠费|余额不足|balance.?low|no.?credit|insufficient.?balance|payment.?required/i.test(body)) return VERDICTS.balance
  if (/积分不足|insufficient.?credit|credit.?exhaust|no.?credit/i.test(body)) return VERDICTS.credit
  if (/insufficient.?quota|exceeded your current quota|free.?quota|quota.?exhaust|额度不足|免费额度|超出.*额度/i.test(body)) return VERDICTS.quota
  if (/context.?length|maximum context|too many tokens|max.?tokens|token.?limit|超出.*(长度|上限)|上下文|tokens? (exceed|limit)|token.?quot/i.test(body)) return VERDICTS.tokens
  if (/rate.?limit|too.?many.?requests|throttl|限流|TPM|RPM|burst/i.test(body)) return VERDICTS.limited
  if (/ModelNotOpen|not.?activated|is not open|未开通|未上架/i.test(body)) return VERDICTS.notopen
  if (/InvalidEndpointOrModel|not.?found|does not exist|no such model/i.test(body)) return VERDICTS.missing
  if (/invalid.?api.?key|InvalidApiKey|unauthor|authentication|api.?key.*(invalid|expired)|密钥/i.test(body)) return VERDICTS.auth
  if (httpStatus === 402) return VERDICTS.balance
  if (httpStatus === 429) return VERDICTS.limited
  if (httpStatus === 401) return VERDICTS.auth
  if (httpStatus === 403) return VERDICTS.banned
  if (httpStatus === 404) return VERDICTS.missing
  return VERDICTS.error
}

async function callOnce(url, modelId, key, signal) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1 }),
    signal
  })
  const text = await response.text()
  return { status: response.status, ok: response.ok, text }
}

async function probe(provider, model, key) {
  const url = provider.baseURL.replace(/\/+$/, '') + '/chat/completions'
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    let result = await callOnce(url, model.id, key, controller.signal)
    if (result.status === 429) {
      await new Promise((resolve) => setTimeout(resolve, 1500))
      result = await callOnce(url, model.id, key, controller.signal)
    }
    const ms = Date.now() - started
    if (result.ok) {
      let usable = false
      try {
        const parsed = JSON.parse(result.text)
        usable = Array.isArray(parsed.choices) && parsed.choices.length > 0
      } catch { usable = false }
      if (usable) return { ...VERDICTS.ok, badge: '正常 ' + (ms / 1000).toFixed(1) + 's', ms, httpStatus: result.status, detail: '' }
      return { ...VERDICTS.error, ms, httpStatus: result.status, detail: '返回体里没有 choices：' + result.text.replace(/\s+/g, ' ').slice(0, 140) }
    }
    const verdict = classify(result.text, result.status)
    return { ...verdict, ms, httpStatus: result.status, detail: result.text.replace(/\s+/g, ' ').slice(0, 160) }
  } catch (error) {
    const ms = Date.now() - started
    const message = String((error && error.message) || error)
    const verdict = /abort|timeout/i.test(message) ? VERDICTS.timeout : classify(message, 0)
    return { ...verdict, ms, httpStatus: 0, detail: message.slice(0, 160) }
  } finally {
    clearTimeout(timer)
  }
}

function verdictFromFailure(code, message) {
  const codeText = String(code || '')
  const text = codeText + ' ' + String(message || '')
  if (/MISSING_CREDENTIAL|NO_CREDENTIAL|无密钥/i.test(text)) return VERDICTS.keyless
  if (/model_error|pricingUrl|model.?not.?available/i.test(text)) return VERDICTS.notopen
  if (/FORBIDDEN|BANNED|SUSPEND|封禁|封号|risk.?control/i.test(text)) return VERDICTS.banned
  if (/ACCOUNT_QUOTA|QUOTA|BALANCE|CREDIT|BUDGET|insufficient|额度|积分|余额/i.test(text)) {
    const verdict = classify(message, 0)
    return verdict === VERDICTS.error ? VERDICTS.quota : verdict
  }
  if (/RATE_LIMIT|TOO_MANY|THROTTL/i.test(codeText)) return VERDICTS.limited
  if (/AUTH|CREDENTIAL|UNAUTHOR|SESSION|INVALID_CREDENTIAL/i.test(codeText)) return VERDICTS.auth
  if (/refresh.?token|token request failed|STS5\./i.test(text)) return VERDICTS.auth
  if (/NOT_FOUND|NO_ADAPTER|UNKNOWN_MODEL|UNSUPPORTED_MODEL/i.test(codeText)) return VERDICTS.missing
  if (/ABORT|TIMEOUT|超时/i.test(text)) return VERDICTS.timeout
  return classify(message, 0)
}

// 通过 ctx.llm 的适配器发一次最小请求（maxTokens:1）。
// 登录态、令牌刷新、端点选择全由对应适配器负责，插件不用碰 cookie 和 STS。
async function probeAdapter(llm, providerId, modelId) {
  const started = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ADAPTER_TIMEOUT_MS)
  let sawContent = false
  let failure = null
  let finished = false
  try {
    const chunks = llm.stream({
      provider: providerId,
      model: modelId,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      maxTokens: 1,
      signal: controller.signal,
    })
    for await (const chunk of chunks) {
      if (!chunk || typeof chunk !== 'object') continue
      const type = String(chunk.type || '')
      if (type === 'finish') {
        finished = true
        const reason = chunk.reason || {}
        if (reason.kind === 'error' || reason.kind === 'aborted') {
          failure = reason.failure || { code: reason.kind === 'aborted' ? 'ABORTED' : 'ERROR' }
        }
        break
      }
      if (typeof chunk.text === 'string' && chunk.text !== '') sawContent = true
      else if (/text|delta/i.test(type)) sawContent = true
    }
    const ms = Date.now() - started
    if (failure) {
      const code = String((failure && failure.code) || '')
      const message = String((failure && (failure.message || failure.reason)) || code || '适配器报错')
      const verdict = verdictFromFailure(code, message)
      return { ...verdict, ms, httpStatus: 0, detail: (code ? code + ' · ' : '') + message.replace(/\s+/g, ' ').slice(0, 150) }
    }
    if (!finished) {
      if (!sawContent) return { ...VERDICTS.missing, ms, httpStatus: 0, detail: '适配器没有返回任何数据块' }
      return { ...VERDICTS.error, ms, httpStatus: 0, detail: '没有收到结束帧（连接被中断或超时）' }
    }
    return {
      ...VERDICTS.ok,
      badge: '正常 ' + (ms / 1000).toFixed(1) + 's',
      ms,
      httpStatus: 0,
      detail: sawContent ? '适配器连通' : '适配器连通（空回包）',
    }
  } catch (error) {
    const ms = Date.now() - started
    const code = String((error && error.code) || '')
    const message = String((error && error.message) || error)
    const verdict = /abort|timeout|超时/i.test(code + ' ' + message) ? VERDICTS.timeout : verdictFromFailure(code, message)
    return { ...verdict, ms, httpStatus: 0, detail: message.replace(/\s+/g, ' ').slice(0, 150) }
  } finally {
    clearTimeout(timer)
  }
}

// 列出所有已注册适配器的 provider 与模型（含账号池、内置目录）。
async function collectAdapterTargets(llm) {
  const targets = []
  let providers = []
  try { providers = await llm.listProviders() } catch { return targets }
  for (const provider of providers || []) {
    const pid = String((provider && provider.id) || '')
    if (!pid) continue
    const providerName = String((provider && (provider.name || provider.displayName)) || pid)
    let models = null
    try { models = await llm.listModels(pid) } catch (error) {
      targets.push({ provider: pid, providerName, catalogError: String((error && error.message) || error) })
      continue
    }
    for (const model of models || []) {
      const mid = String((model && model.id) || '')
      // 账号池目录里会混着 0 / 9 这类占位编号，不是模型，探它只会得到假的异常
      if (!mid || /^\d+$/.test(mid)) continue
      targets.push({ provider: pid, providerName, model: mid, name: String(model.name || mid) })
    }
  }
  return targets
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// 名字尾部可能是旧 emoji 标记，也可能是纯文字状态（含延迟），都要先剥掉再写新的。
const STATUS_TAIL = new RegExp(
  '(?:\\s*' + MARK + '[^\\r\\n]*' + '|' +
  '\\s*(?:正常(?:\\s*\\d+(?:\\.\\d+)?\\s*s)?|限流|额度不足|积分不足|余额不足|Token\\s*不足|未开通|无密钥|不可用|密钥失效|封禁|超时|异常|未检测)\\s*)$'
)

function baseModelName(name, modelId) {
  let base = String(name || '').trim()
  for (let i = 0; i < 6; i += 1) {
    const next = base.replace(STATUS_TAIL, '').trim()
    if (next === base) break
    base = next
  }
  return base || modelId
}

// 把 badge 写回 name 行；只替换 name 那一行，其余原样保留。
function rewriteNames(text, badges) {
  let changed = 0
  let output = text
  for (const [modelId, badge] of Object.entries(badges)) {
    const re = new RegExp('(\\n[ \\t]*- id: ' + escapeRegExp(modelId) + '[ \\t]*\\r?\\n)([ \\t]*name: )([^\\r\\n]*)')
    const match = output.match(re)
    if (!match) continue
    const oldName = match[3].trim()
    const baseName = baseModelName(oldName, modelId)
    const nextName = baseName + ' ' + badge
    if (nextName === oldName) continue
    output = output.replace(re, (_all, head, nameKey) => head + nameKey + nextName)
    changed += 1
  }
  return { text: output, changed }
}

function profileTargets(home) {
  const profilesDir = path.join(home, 'profiles')
  const targets = []
  let entries = []
  try { entries = fs.readdirSync(profilesDir, { withFileTypes: true }) } catch { return targets }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const file = path.join(profilesDir, entry.name, 'cordis.patch.yml')
    if (!fs.existsSync(file)) continue
    targets.push({ profile: entry.name, file })
  }
  return targets
}

async function runHealth({ write, llm }) {
  const home = dshHome()
  const refs = readRefs(home)
  const results = []
  const pending = []

  for (const target of profileTargets(home)) {
    let text = ''
    try { text = fs.readFileSync(target.file, 'utf8') } catch { continue }
    const providers = parseProviders(text)
    if (!providers.length) continue

    for (const provider of providers) {
      const key = refs[provider.apiKeyEnv] || ''
      for (const model of provider.models) {
        if (!key) {
          results.push({
            profile: target.profile, provider: provider.id, providerName: provider.displayName || provider.id,
            model: model.id, source: 'config', status: '无密钥', color: 'grey', badge: '无密钥', ms: 0,
            detail: 'credentials.yaml 里没有 ' + provider.apiKeyEnv
          })
          continue
        }
        pending.push({ target, provider, model, key })
      }
    }
  }

  for (let index = 0; index < pending.length; index += CONCURRENCY) {
    const batch = pending.slice(index, index + CONCURRENCY)
    const settled = await Promise.all(batch.map(async (job) => {
      const verdict = await probe(job.provider, job.model, job.key)
      return {
        profile: job.target.profile,
        provider: job.provider.id,
        providerName: job.provider.displayName || job.provider.id,
        model: job.model.id,
        source: 'config',
        ...verdict
      }
    }))
    results.push(...settled)
  }

  // 适配器侧：账号池（trae / CodeArts / AStudio ...）与内置目录的模型。
  const adapterInfo = { enabled: Boolean(llm), providers: [], catalogErrors: [], probed: 0, skipped: 0 }
  if (llm) {
    const covered = new Set(results.map((item) => String(item.provider) + '|' + String(item.model)))
    let targets = []
    try { targets = await collectAdapterTargets(llm) } catch { targets = [] }
    const seenProviders = new Set()
    for (const target of targets) {
      if (seenProviders.has(target.provider)) continue
      seenProviders.add(target.provider)
      adapterInfo.providers.push({ provider: target.provider, providerName: target.providerName })
    }
    for (const target of targets) {
      if (target.catalogError) adapterInfo.catalogErrors.push({
        provider: target.provider,
        providerName: target.providerName,
        error: String(target.catalogError).slice(0, 160)
      })
    }
    const todo = targets.filter((t) => !t.catalogError && !covered.has(t.provider + '|' + t.model)).slice(0, ADAPTER_MAX)
    adapterInfo.skipped = Math.max(0, targets.filter((t) => !t.catalogError).length - todo.length)
    for (let index = 0; index < todo.length; index += ADAPTER_CONCURRENCY) {
      const batch = todo.slice(index, index + ADAPTER_CONCURRENCY)
      const settled = await Promise.all(batch.map(async (target) => {
        const verdict = await probeAdapter(llm, target.provider, target.model)
        return {
          profile: '(adapter)',
          provider: target.provider,
          providerName: target.providerName,
          model: target.model,
          source: 'adapter',
          ...verdict
        }
      }))
      results.push(...settled)
    }
    adapterInfo.probed = todo.length
  }

  const written = []
  if (write) {
    const byProfile = new Map()
    for (const item of results) {
      // 只有配置里写着的模型才能把状态写回 name；账号池的是活目录，写 yml 无效还可能串名
      if (item.source === 'adapter') continue
      if (!byProfile.has(item.profile)) byProfile.set(item.profile, {})
      byProfile.get(item.profile)[item.model] = item.badge
    }
    for (const target of profileTargets(home)) {
      const badges = byProfile.get(target.profile)
      if (!badges) continue
      let text = ''
      try { text = fs.readFileSync(target.file, 'utf8') } catch { continue }
      const { text: nextText, changed } = rewriteNames(text, badges)
      if (changed === 0) continue
      const temp = target.file + '.tmp-model-health'
      fs.writeFileSync(temp, nextText, 'utf8')
      fs.renameSync(temp, target.file)
      written.push({ profile: target.profile, changed })
    }
  }

  const snapshot = { startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), home, adapter: adapterInfo, items: results, written }
  try {
    const cacheDir = path.join(home, 'cache', 'model-health')
    fs.mkdirSync(cacheDir, { recursive: true })
    fs.writeFileSync(path.join(cacheDir, 'last.json'), JSON.stringify(snapshot, null, 2), 'utf8')
  } catch { /* 缓存写不进去不影响主流程 */ }
  return snapshot
}

function renderReport(snapshot) {
  const items = (snapshot && snapshot.items) || []
  const groups = new Map()
  for (const item of items) {
    const key = item.providerName + '|' + item.provider
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(item)
  }
  const colors = { green: '#3ddc84', yellow: '#ffc107', orange: '#ff9436', grey: '#8b94a3', red: '#ff6b6b', dark: '#c8402f' }
  const rows = []
  for (const [key, list] of groups) {
    rows.push('<section><h2>' + key.split('|')[0] + '</h2>')
    for (const item of list) {
      rows.push(
        '<div class="row" style="border-left-color:' + (colors[item.color] || '#888') + '">' +
        '<span class="name">' + item.model + '</span>' +
        '<span class="badge" style="color:' + (colors[item.color] || '#888') + '">' + item.badge + '</span>' +
        '<span class="ms">' + (item.httpStatus ? 'HTTP ' + item.httpStatus + ' · ' : '') + (item.ms ? item.ms + ' ms' : '') + '</span>' +
        (item.detail ? '<div class="detail">' + item.detail.replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c])) + '</div>' : '') +
        '</div>'
      )
    }
    rows.push('</section>')
  }
  const ok = items.filter((i) => i.status === '正常').length
  const warn = items.filter((i) => ['限流', '额度不足', '积分不足', '余额不足', 'Token不足', '未开通', '超时', '无密钥'].includes(i.status)).length
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<title>模型体检报告</title><style>' +
    'body{background:#111318;color:#e6e6e6;font:14px/1.6 system-ui,"Microsoft YaHei",sans-serif;margin:0;padding:28px}' +
    'h1{font-size:20px;margin:0 0 4px}h2{font-size:14px;color:#9aa4b2;margin:22px 0 8px;font-weight:600}' +
    '.meta{color:#7d8797;font-size:12px;margin-bottom:8px}' +
    '.row{position:relative;background:#1a1e26;border-left:4px solid #888;border-radius:6px;padding:9px 12px;margin:6px 0}' +
    '.name{font-weight:600}.badge{margin-left:10px;font-weight:600}.ms{float:right;color:#7d8797;font-size:12px}' +
    '.detail{color:#8b94a3;font-size:12px;margin-top:3px;word-break:break-all}' +
    '.sum{margin:14px 0 0;color:#9aa4b2}</style></head><body>' +
    '<h1>模型体检报告</h1>' +
    '<div class="meta">检测时间 ' + (snapshot && snapshot.startedAt ? new Date(snapshot.startedAt).toLocaleString('zh-CN') : '—') +
    '　·　共 ' + items.length + ' 个模型</div>' +
    '<div class="sum">正常 ' + ok + '　限流 ' + warn + '　其他 ' + (items.length - ok - warn) + '</div>' +
    rows.join('') + '</body></html>'
}

export function apply(ctx) {
  let current = null
  let running = false
  let llm = null

  // 拿 llm 服务：账号池模型的登录态在它自己的适配器里，借它发探测请求最稳
  try {
    ctx.inject(['llm'], (llmCtx) => {
      llm = llmCtx.llm || null
      llmCtx.effect(() => () => { llm = null })
    })
  } catch { /* 没有 llm 就只探测配置里的模型 */ }

  const ensure = async (write) => {
    if (running) return current
    running = true
    try {
      current = await runHealth({ write, llm })
      return current
    } finally {
      running = false
    }
  }

  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: REPORT_ROUTE,
      handler: async (req, res) => {
        const remote = (req.socket && req.socket.remoteAddress) || ''
        if (!(remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1')) {
          res.writeHead(403)
          res.end('forbidden')
          return
        }
        let snapshot = current
        if (!snapshot) {
          try {
            snapshot = JSON.parse(fs.readFileSync(path.join(dshHome(), 'cache', 'model-health', 'last.json'), 'utf8'))
          } catch { snapshot = null }
        }
        const body = Buffer.from(renderReport(snapshot), 'utf8')
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': String(body.length) })
        res.end(body)
      }
    }), 'dsh-model-health: route ' + REPORT_ROUTE)

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: STATE_ROUTE,
      handler: async (req, res) => {
        // 还没在本进程里跑过体检时，退回上次落盘的快照，别让界面空白
        const snapshot = current || readCachedSnapshot()
        const body = Buffer.from(JSON.stringify(snapshot || { items: [] }), 'utf8')
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': String(body.length) })
        res.end(body)
      }
    }), 'dsh-model-health: route ' + STATE_ROUTE)

    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: REFRESH_ROUTE,
      handler: async (req, res) => {
        const remote = (req.socket && req.socket.remoteAddress) || ''
        if (!(remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1')) {
          res.writeHead(403); res.end('forbidden'); return
        }
        if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }); res.end(); return }
        const snapshot = await ensure(true)
        const body = Buffer.from(JSON.stringify({
          ok: true,
          total: snapshot.items.length,
          okCount: snapshot.items.filter((i) => i.status === '正常').length,
          written: snapshot.written
        }), 'utf8')
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': String(body.length) })
        res.end(body)
      }
    }), 'dsh-model-health: route ' + REFRESH_ROUTE)
  })

  // 启动后自动跑一次（默认开启）：只在最近 2 小时内没体检过时才动手，
  // 避免配置热加载让插件反复重启、反复探测。
  const autoOnStart = String(process.env.MODEL_HEALTH_AUTO_START || '1') !== '0'
  if (autoOnStart) {
    ctx.effect(() => {
      const timer = setTimeout(async () => {
        try {
          const cacheFile = path.join(dshHome(), 'cache', 'model-health', 'last.json')
          const last = fs.existsSync(cacheFile) ? fs.statSync(cacheFile).mtimeMs : 0
          if (Date.now() - last < 2 * 60 * 60 * 1000) return
          await ensure(true)
        } catch { /* 探测失败不影响 Agent 启动 */ }
      }, 25000)
      timer.unref && timer.unref()
      return () => clearTimeout(timer)
    }, 'dsh-model-health: startup probe')
  }

  // 可选定时复检：MODEL_HEALTH_INTERVAL_MIN=30 才开启，默认关闭。
  const intervalMinutes = Number(process.env.MODEL_HEALTH_INTERVAL_MIN || 0)
  if (Number.isFinite(intervalMinutes) && intervalMinutes > 0) {
    ctx.effect(() => {
      const interval = setInterval(() => { ensure(true).catch(() => {}) }, intervalMinutes * 60 * 1000)
      interval.unref && interval.unref()
      return () => clearInterval(interval)
    }, 'dsh-model-health: interval probe')
  }

  // 外部触发：往 $DSH_HOME/cache/model-health/ 放一个 refresh.request 文件，
  // 插件看到就立刻体检一轮并删掉该文件（给不暴露 HTTP 的客户端用）。
  ctx.effect(() => {
    const dir = path.join(dshHome(), 'cache', 'model-health')
    const trigger = path.join(dir, 'refresh.request')
    try { fs.mkdirSync(dir, { recursive: true }) } catch { return () => {} }
    let watcher = null
    try {
      watcher = fs.watch(dir, (event, filename) => {
        if (!filename || String(filename) !== 'refresh.request') return
        if (!fs.existsSync(trigger)) return
        try { fs.rmSync(trigger, { force: true }) } catch { /* ignore */ }
        ensure(true).catch(() => {})
      })
      watcher.unref && watcher.unref()
    } catch { watcher = null }
    if (fs.existsSync(trigger)) {
      try { fs.rmSync(trigger, { force: true }) } catch { /* ignore */ }
      ensure(true).catch(() => {})
    }
    return () => { try { watcher && watcher.close() } catch { /* ignore */ } }
  }, 'dsh-model-health: trigger file')
}
// 便于离线自测（不影响加载）
export { runHealth, parseProviders, renderReport, classify, rewriteNames }
