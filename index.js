/**
 * dsh-model-queue — Host 半区。
 *
 * 以「伪模型」方式把有序队列接入 DSH：
 *  - 注册 provider=model-queue / model=queue 的适配器，模型选择器可直接选中；
 *  - 在该适配器内把调用转发给队列当前生效的真实 provider/model；
 *  - 监听 agent/request-finish（仅失败结束原因）：按真实供应商的 DSH 重试策略重试，重试耗尽后
 *    本轮切到下一个模型并返回 retry；全部失败则持久化耗尽状态并暂停新消息；
 *  - 每轮（turn/start）与每个新会话都从队首重新开始；
 *  - 设置页通过同源 JSON 路由 /__dsh-model-queue/api 维护队列与重置状态。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  API_ROUTE,
  DEFAULT_MAX_DELAY_MS,
  DEFAULT_INITIAL_DELAY_MS,
  DEFAULT_JITTER_RATIO,
  DEFAULT_RETRYABLE_CODES,
  MAX_QUEUE_ENTRIES,
  MODEL,
  MODEL_DISPLAY_NAME,
  NOTICE_SOURCE_KIND,
  PROVIDER,
  PROVIDER_DISPLAY_NAME,
  boundSummary,
  computeRetryPlan,
  errorMessage,
  firstAvailableIndex,
  nextAvailableIndex,
  normalizeEntry,
  normalizeQueue,
  queueKey,
  reorderCatalog,
  serializeFailure,
  truncate,
} from './lib/failover.js'

export const name = 'dsh-model-queue'
export const inject = ['llm']

const CONFIG_VERSION = 1
const MAX_BODY_BYTES = 64 * 1024
const DEFAULT_CONTEXT_WINDOW = 128000
const MAX_NOTICE_ERROR_CHARS = 800

function dshHome() {
  const configured = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return configured !== '' ? configured : path.join(os.homedir(), '.dsh')
}

function readJsonFile(file) {
  try {
    let text = fs.readFileSync(file, 'utf8')
    // 允许手工编辑 / Windows 编辑器保存的 UTF-8 BOM。
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1)
    return { value: JSON.parse(text), missing: false, error: null }
  } catch (error) {
    if (error && error.code === 'ENOENT') return { value: null, missing: true, error: null }
    return { value: null, missing: false, error: errorMessage(error) }
  }
}

function writeJsonFile(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
}

function failureChunk(code, message, signal) {
  return {
    type: 'finish',
    reason: {
      kind: signal?.aborted ? 'aborted' : 'error',
      failure: { message, code },
    },
  }
}

function cancellableSleep(ms, signal) {
  if (!(ms > 0)) return Promise.resolve(!signal?.aborted)
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      cleanup()
      resolve(true)
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      cleanup()
      resolve(false)
    }
    function cleanup() {
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    req.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'))
        try { req.destroy() } catch { /* ignore */ }
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text.trim() === '' ? {} : JSON.parse(text))
      } catch (error) {
        reject(new Error(`JSON 解析失败：${errorMessage(error)}`))
      }
    })
    req.on('error', error => reject(error))
  })
}

export function apply(ctx) {
  const home = dshHome()
  const configDir = path.join(home, 'dsh-model-queue')
  const configPath = path.join(configDir, 'config.json')
  const statePath = path.join(configDir, 'state.json')

  /** @type {{provider: string, model: string}[]} */
  let queue = []
  /** @type {null | {at: string, reason: string, message: string, failures: object[]}} */
  let exhausted = null
  let configError = null
  /** @type {Map<string, SessionState>} */
  const sessions = new Map()
  /** @type {Map<string, object[]>} 最近一次故障转移/暂停提示，按会话保存，供客户端在会话中醒目展示。 */
  const notices = new Map()
  /** 适配器注册句柄：队列由空变非空/由非空变空时用它广播 llm/adapters-updated 刷新模型目录。 */
  let adapterHandle = null
  /** 伪模型上下文窗口缓存：避免每次模型目录刷新都同步解析队列中每个真实模型。 */
  let contextWindowCache = DEFAULT_CONTEXT_WINDOW
  let contextWindowComputedAt = 0
  let contextWindowRefreshing = null

  /**
   * @typedef {{
   *   sessionId: string,
   *   turn: number | null,
   *   step: number | null,
   *   activeIndex: number | null,
   *   failed: Map<number, {provider: string, model: string, failure: object}>,
   *   retryCounts: Map<number, number>,
   *   retryIds: Map<number, string>,
   *   updatedAt: number,
   * }} SessionState
   */

  function loadConfig() {
    const parsed = readJsonFile(configPath)
    configError = parsed.error
    const raw = parsed.value
    queue = normalizeQueue(Array.isArray(raw) ? raw : raw?.queue)
  }

  function loadState() {
    const parsed = readJsonFile(statePath)
    if (parsed.error !== null) {
      ctx.logger?.warn?.(`dsh-model-queue: 读取 ${statePath} 失败：${parsed.error}`)
      exhausted = null
      return
    }
    const raw = parsed.value?.exhausted
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      exhausted = null
      return
    }
    exhausted = {
      at: typeof raw.at === 'string' ? raw.at : new Date().toISOString(),
      reason: typeof raw.reason === 'string' ? raw.reason : 'all-failed',
      message: typeof raw.message === 'string' ? raw.message : '模型队列已全部失败。',
      failures: Array.isArray(raw.failures) ? raw.failures.filter(item => item !== null && typeof item === 'object') : [],
    }
  }

  function saveConfig() {
    try {
      writeJsonFile(configPath, { version: CONFIG_VERSION, queue })
      configError = null
    } catch (error) {
      configError = errorMessage(error)
      ctx.logger?.warn?.(`dsh-model-queue: 保存队列失败：${configError}`)
    }
  }

  /** 通知模型目录刷新（客户端 ModelCatalogDirectory 监听 llm/adapters-updated）。 */
  function notifyCatalogChanged() {
    try {
      adapterHandle?.replace([PROVIDER])
    } catch (error) {
      ctx.logger?.warn?.(`dsh-model-queue: 通知模型目录刷新失败：${errorMessage(error)}`)
    }
  }

  function saveState() {
    try {
      writeJsonFile(statePath, { version: CONFIG_VERSION, exhausted })
    } catch (error) {
      ctx.logger?.warn?.(`dsh-model-queue: 保存状态失败：${errorMessage(error)}`)
    }
  }

  function markExhausted(reason, message, failures) {
    exhausted = {
      at: new Date().toISOString(),
      reason,
      message,
      failures: Array.isArray(failures) ? failures : [],
    }
    saveState()
  }

  function clearExhausted() {
    exhausted = null
    saveState()
  }

  function sessionState(sessionId) {
    const key = String(sessionId)
    let state = sessions.get(key)
    if (state === undefined) {
      state = {
        sessionId: key,
        turn: null,
        step: null,
        activeIndex: null,
        failed: new Map(),
        retryCounts: new Map(),
        retryIds: new Map(),
        updatedAt: Date.now(),
      }
      sessions.set(key, state)
    }
    return state
  }

  function resetTurnState(sessionId, turn) {
    notices.delete(String(sessionId))
    const state = sessionState(sessionId)
    state.turn = Number.isInteger(turn) ? turn : null
    state.step = 0
    state.activeIndex = null
    state.failed = new Map()
    state.retryCounts = new Map()
    state.retryIds = new Map()
    state.updatedAt = Date.now()
  }

  function resetStepState(sessionId, turn, step) {
    const state = sessionState(sessionId)
    if (Number.isInteger(turn)) state.turn = turn
    state.step = Number.isInteger(step) ? step : null
    state.retryCounts = new Map()
    state.retryIds = new Map()
    state.updatedAt = Date.now()
  }

  function ensureActiveIndex(state) {
    if (state.activeIndex !== null) {
      const index = state.activeIndex
      if (Number.isInteger(index) && index >= 0 && index < queue.length && !state.failed.has(index)) return index
    }
    const index = firstAvailableIndex(queue, state.failed)
    state.activeIndex = index
    state.updatedAt = Date.now()
    return index
  }

  /**
   * @param {object} agent
   * @param {string} summary
   * @param {string} body
   * @param {{kind?: string, detail?: string, from?: string, to?: string}} [meta]
   */
  function appendNotice(agent, summary, body, meta = {}) {
    try {
      const id = randomUUID()
      const message = {
        id,
        role: 'user',
        content: [{ type: 'text', text: body }],
        source: {
          kind: NOTICE_SOURCE_KIND,
          form: 'notice',
          summary: boundSummary(summary),
        },
      }
      agent.session.append('user/message', message, { surfaceOp: 'append' })
      const sessionId = String(agent.id)
      const list = notices.get(sessionId) ?? []
      list.push({
        id,
        sessionId,
        at: new Date().toISOString(),
        kind: typeof meta.kind === 'string' ? meta.kind : 'info',
        summary: boundSummary(summary),
        ...(typeof meta.detail === 'string' && meta.detail !== '' ? { detail: meta.detail } : {}),
        ...(typeof meta.from === 'string' ? { from: meta.from } : {}),
        ...(typeof meta.to === 'string' ? { to: meta.to } : {}),
      })
      while (list.length > 5) list.shift()
      notices.set(sessionId, list)
      // 防御性上限：极端多会话下只保留最近 100 个会话的提示。
      while (notices.size > 100) {
        const oldest = notices.keys().next().value
        if (oldest === undefined) break
        notices.delete(oldest)
      }
    } catch (error) {
      ctx.logger?.warn?.(`dsh-model-queue: 写入切换提示失败：${errorMessage(error)}`)
    }
  }

  function describeFailure(failure) {
    const code = typeof failure?.code === 'string' && failure.code !== '' ? failure.code : 'UNKNOWN'
    const status = typeof failure?.status === 'number' ? ` · HTTP ${failure.status}` : ''
    let message = typeof failure?.message === 'string' ? failure.message : '未知错误'
    // 部分适配器把 HTTP 状态重复写进 message（如 "500: {...}"）；状态已单列时去掉前缀更易读。
    if (typeof failure?.status === 'number') message = message.replace(/^\d{3}:\s*/, '')
    message = truncate(message, MAX_NOTICE_ERROR_CHARS)
    return `${code}${status}：${message}`
  }

  function routeOf(entry) {
    return `${entry.provider}/${entry.model}`
  }

  function noticeSwitch(agent, failedEntry, failure, nextEntry) {
    const from = routeOf(failedEntry)
    const to = routeOf(nextEntry)
    const summary = `模型 ${from} 调用失败，本轮已切换到 ${to}`
    const detail = `错误：${describeFailure(failure)}`
    const body = `[model-queue] 模型 ${from} 调用失败（${describeFailure(failure)}），本轮已自动切换到 ${to} 继续执行。`
    appendNotice(agent, summary, body, { kind: 'switch', detail, from, to })
  }

  function noticeAllFailed(agent, failures) {
    const lines = failures.map(item => `- ${item.provider}/${item.model}：${describeFailure(item)}`)
    const summary = '模型队列全部模型均失败，已暂停调用；请到「设置 → 模型队列」重置队列状态'
    const detail = failures.map(item => `${item.provider}/${item.model}：${describeFailure(item)}`).join('；')
    const body = `[model-queue] 模型队列中全部模型均调用失败，已停止继续尝试。请到「设置 → 模型队列」点击「重置队列状态」后再发送消息。\n${lines.join('\n')}`
    appendNotice(agent, summary, body, { kind: 'all-failed', detail })
  }

  function noticeExhaustedBlock(agent) {
    const failures = exhausted?.failures ?? []
    const lines = failures.map(item => `- ${item.provider}/${item.model}：${describeFailure(item)}`)
    const summary = '模型队列已全部失败，请先到「设置 → 模型队列」点击「重置队列状态」'
    const detail = failures.length > 0
      ? failures.map(item => `${item.provider}/${item.model}：${describeFailure(item)}`).join('；')
      : (exhausted?.message ?? '')
    const body = `[model-queue] 模型队列当前处于全部失败状态，已拦截本次消息且未调用任何模型。请到「设置 → 模型队列」点击「重置队列状态」。${lines.length > 0 ? `\n${lines.join('\n')}` : ''}`
    appendNotice(agent, summary, body, { kind: 'blocked', detail })
  }

  function noticeEmptyQueue(agent) {
    const summary = '模型队列为空，请先在「设置 → 模型队列」添加模型并重置队列状态'
    const body = '[model-queue] 当前选中的「模型队列（自动切换）」没有任何队列元素，已按失败处理。请到「设置 → 模型队列」添加至少一个供应商/模型，然后点击「重置队列状态」。'
    appendNotice(agent, summary, body, { kind: 'empty', detail: '队列中没有任何供应商/模型。' })
  }

  function serializeSessionState(state) {
    const activeEntry = state.activeIndex !== null && queue[state.activeIndex] ? queue[state.activeIndex] : null
    return {
      sessionId: state.sessionId,
      turn: state.turn,
      step: state.step,
      active: activeEntry === null ? null : { provider: activeEntry.provider, model: activeEntry.model },
      failed: [...state.failed.values()].map(item => ({
        provider: item.provider,
        model: item.model,
        ...serializeFailure(item.failure),
      })),
      updatedAt: state.updatedAt,
    }
  }

  function runtimeStatus() {
    return {
      exhausted: exhausted === null ? null : { ...exhausted, failures: [...exhausted.failures] },
      queueLength: queue.length,
      queue: queue.map(entry => ({ provider: entry.provider, model: entry.model })),
      sessions: [...sessions.values()]
        .filter(state => state.activeIndex !== null || state.failed.size > 0)
        .map(serializeSessionState),
      notices: [...notices.values()].flat().slice(-50),
    }
  }

  function statusPayload() {
    return { ok: true, status: runtimeStatus(), configPath, statePath }
  }

  async function liveCatalog() {
    const providers = ctx.llm.listProviders()
    const groups = []
    for (const provider of providers) {
      if (provider.id === PROVIDER) continue
      try {
        const models = await ctx.llm.listModels(provider.id)
        groups.push({
          id: provider.id,
          name: provider.name,
          models: models.map(model => ({ id: model.id, name: model.name })),
        })
      } catch (error) {
        groups.push({ id: provider.id, name: provider.name, models: [], error: errorMessage(error) })
      }
    }
    return groups.toSorted((left, right) =>
      (left.id === 'deepseek-account' ? 0 : left.id === 'deepseek-official' ? 1 : 2)
      - (right.id === 'deepseek-account' ? 0 : right.id === 'deepseek-official' ? 1 : 2))
  }

  async function statePayload() {
    const catalog = await liveCatalog()
    const modelNames = new Map()
    for (const group of catalog) {
      for (const model of group.models) {
        modelNames.set(queueKey({ provider: group.id, model: model.id }), {
          providerName: group.name,
          modelName: model.name,
        })
      }
    }
    return {
      ok: true,
      queue: queue.map((entry, index) => {
        const names = modelNames.get(queueKey(entry))
        return {
          index,
          provider: entry.provider,
          model: entry.model,
          providerName: names?.providerName ?? entry.provider,
          modelName: names?.modelName ?? entry.model,
          available: names !== undefined,
        }
      }),
      catalog,
      status: runtimeStatus(),
      configPath,
      statePath,
      configError,
      limits: { maxQueueEntries: MAX_QUEUE_ENTRIES },
    }
  }

  async function handleMutation(body) {
    const action = typeof body?.action === 'string' ? body.action : ''
    if (action === 'add') {
      const entry = normalizeEntry({ provider: body.provider, model: body.model })
      if (entry === null) throw new Error('请选择供应商和模型（不能添加队列自身）')
      if (entry.provider === PROVIDER) throw new Error('不能把「模型队列」本身加入队列')
      if (queue.some(item => queueKey(item) === queueKey(entry))) throw new Error('该供应商/模型已在队列中，不能重复添加')
      if (queue.length >= MAX_QUEUE_ENTRIES) throw new Error(`队列最多 ${MAX_QUEUE_ENTRIES} 项`)
      const providers = ctx.llm.listProviders()
      if (!providers.some(provider => provider.id === entry.provider)) {
        throw new Error(`供应商「${entry.provider}」当前未加载`)
      }
      let models
      try {
        models = await ctx.llm.listModels(entry.provider)
      } catch (error) {
        throw new Error(`无法读取供应商「${entry.provider}」的模型：${errorMessage(error)}`)
      }
      if (!models.some(model => model.id === entry.model)) {
        throw new Error(`供应商「${entry.provider}」未加载模型「${entry.model}」`)
      }
      queue = [...queue, entry]
      sessions.clear()
      notices.clear()
      saveConfig()
      refreshContextWindowSoon()
      notifyCatalogChanged()
      return statePayload()
    }
    if (action === 'remove') {
      const index = body?.index
      if (!Number.isInteger(index) || index < 0 || index >= queue.length) throw new Error('要删除的队列项不存在')
      queue = queue.filter((_, i) => i !== index)
      sessions.clear()
      notices.clear()
      saveConfig()
      refreshContextWindowSoon()
      notifyCatalogChanged()
      return statePayload()
    }
    if (action === 'move') {
      const from = body?.from
      const to = body?.to
      if (!Number.isInteger(from) || !Number.isInteger(to)
        || from < 0 || from >= queue.length || to < 0 || to >= queue.length) {
        throw new Error('移动位置无效')
      }
      if (from !== to) {
        const next = [...queue]
        const [item] = next.splice(from, 1)
        next.splice(to, 0, item)
        queue = next
        sessions.clear()
        notices.clear()
        saveConfig()
        refreshContextWindowSoon()
        notifyCatalogChanged()
      }
      return statePayload()
    }
    if (action === 'reset') {
      clearExhausted()
      sessions.clear()
      notices.clear()
      return statePayload()
    }
    throw new Error(`未知操作：${action}`)
  }

  // ── 读取持久化 ─────────────────────────────────────────────────────────────
  loadConfig()
  loadState()

  // ── 生命周期事件：按轮/步骤重置运行期状态 ─────────────────────────────────
  ctx.on('session/event', (session, event) => {
    const sessionId = session?.id
    if (sessionId === undefined || event === null || typeof event !== 'object') return
    if (event.type === 'turn/start') {
      resetTurnState(sessionId, event.data?.turn)
    } else if (event.type === 'step/start') {
      resetStepState(sessionId, event.data?.turn, event.data?.step)
    } else if (event.type === 'turn/end') {
      sessions.delete(String(sessionId))
    }
  })
  ctx.on('session/disposed', (session) => {
    if (session?.id !== undefined) {
      sessions.delete(String(session.id))
      notices.delete(String(session.id))
    }
  })
  ctx.on('agent/disposed', ({ agent }) => {
    if (agent?.id !== undefined) {
      sessions.delete(String(agent.id))
      notices.delete(String(agent.id))
    }
  })

  // ── 伪模型适配器 ───────────────────────────────────────────────────────────
  const providerRetryPolicy = Object.freeze({
    mode: 'normal',
    maxRetries: 0,
    retryableCodes: Object.freeze([...DEFAULT_RETRYABLE_CODES]),
    initialDelayMs: DEFAULT_INITIAL_DELAY_MS,
    maxDelayMs: DEFAULT_MAX_DELAY_MS,
    jitterRatio: DEFAULT_JITTER_RATIO,
  })

  function refreshContextWindow() {
    if (contextWindowRefreshing !== null) return contextWindowRefreshing
    const snapshot = [...queue]
    contextWindowRefreshing = (async () => {
      try {
        let minimum
        for (const entry of snapshot) {
          try {
            const info = await ctx.llm.resolveModelInfo(entry.provider, entry.model)
            const window = info?.context?.contextWindow
            if (Number.isInteger(window) && window > 0) {
              minimum = minimum === undefined ? window : Math.min(minimum, window)
            }
          } catch {
            // 当前不可用的队列项不影响伪模型自身的元数据解析。
          }
        }
        contextWindowCache = minimum ?? DEFAULT_CONTEXT_WINDOW
        contextWindowComputedAt = Date.now()
      } finally {
        contextWindowRefreshing = null
      }
    })()
    return contextWindowRefreshing
  }

  function refreshContextWindowSoon() {
    void refreshContextWindow().catch(() => {})
  }

  const adapter = {
    providerInfo(provider) {
      return { id: provider, name: PROVIDER_DISPLAY_NAME }
    },

    providerRetryPolicy() {
      // 真实重试由本插件在 agent/request-finish 中按真实供应商策略执行；
      // 这里把伪模型自身的原生重试设为 0，避免 DSH llm-retry 与队列状态互相干扰。
      return providerRetryPolicy
    },

    // 0.4.x 的 LlmAdapter 约定包含图片计价/目标默认方法；伪模型不声明额外图片计价，目标沿用图片自身尺寸与字节预算。
    imageRequestPricing() {
      return undefined
    },

    imageRequestTarget(_provider, _model, image) {
      return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
    },

    async listModels(provider) {
      // 队列为空时从所有“可选模型”目录中隐藏伪模型；设置页仍可正常打开配置。
      if (queue.length === 0) return []
      return [{
        provider,
        id: MODEL,
        name: MODEL_DISPLAY_NAME,
        description: '按队列顺序自动调用模型，失败重试耗尽后切换到下一个',
        badge: { text: { en: 'Auto failover', zh: '自动切换' }, tone: 'info' },
      }]
    },

    async resolveModel(provider, model) {
      if (Date.now() - contextWindowComputedAt > 60_000) refreshContextWindowSoon()
      return {
        provider,
        id: model,
        name: model === MODEL ? MODEL_DISPLAY_NAME : model,
        ...(model === MODEL ? { description: '按队列顺序自动调用模型，失败重试耗尽后切换到下一个' } : {}),
        context: { contextWindow: contextWindowCache },
      }
    },

    async prepareCall(provider, model, signal) {
      const info = await this.resolveModel(provider, model, signal)
      return {
        model: info,
        stream: options => this.stream(options),
      }
    },

    async *stream(options) {
      if (options.model !== MODEL) {
        yield failureChunk('MODEL_QUEUE_UNKNOWN_MODEL', `未知的模型队列标识「${options.model}」`, options.signal)
        return
      }
      const sessionId = options.sessionId === undefined || options.sessionId === null ? null : String(options.sessionId)
      if (sessionId === null) {
        // 非 agent-loop 的手工调用没有 request-finish 恢复通道：在适配器内缓冲后顺序尝试，避免流中混入两次尝试的片段。
        yield* streamDetached(options)
        return
      }

      if (exhausted !== null) {
        yield failureChunk('MODEL_QUEUE_EXHAUSTED', exhausted.message, options.signal)
        return
      }
      if (queue.length === 0) {
        yield failureChunk('MODEL_QUEUE_EMPTY', '模型队列为空，请先在「设置 → 模型队列」中添加模型', options.signal)
        return
      }
      const state = sessionState(sessionId)
      const index = ensureActiveIndex(state)
      if (index === null || index < 0 || index >= queue.length) {
        yield failureChunk('MODEL_QUEUE_EXHAUSTED', '模型队列中没有可用模型', options.signal)
        return
      }
      const entry = queue[index]
      state.updatedAt = Date.now()
      const actualOptions = { ...options, provider: entry.provider, model: entry.model }
      delete actualOptions.reasoningEffort
      for await (const chunk of ctx.llm.stream(actualOptions)) {
        yield chunk
      }
    },
  }

  async function* streamDetached(options) {
    if (exhausted !== null) {
      yield failureChunk('MODEL_QUEUE_EXHAUSTED', exhausted.message, options.signal)
      return
    }
    if (queue.length === 0) {
      markExhausted('empty', '模型队列为空，请先在「设置 → 模型队列」中添加模型，然后点击「重置队列状态」。', [])
      yield failureChunk('MODEL_QUEUE_EMPTY', '模型队列为空，请先在「设置 → 模型队列」中添加模型', options.signal)
      return
    }
    const failures = []
    for (const entry of queue) {
      if (options.signal?.aborted) {
        yield failureChunk('ABORTED', '用户已取消请求', options.signal)
        return
      }
      const chunks = []
      let failure = null
      try {
        const actualOptions = { ...options, provider: entry.provider, model: entry.model }
        delete actualOptions.reasoningEffort
        for await (const chunk of ctx.llm.stream(actualOptions)) {
          chunks.push(chunk)
          if (chunk?.type === 'finish') {
            const kind = chunk.reason?.kind
            if (kind === 'error' || kind === 'aborted') {
              if (options.signal?.aborted || kind === 'aborted') {
                for (const item of chunks) yield item
                return
              }
              failure = chunk.reason?.failure ?? { message: '模型调用失败', code: 'UNKNOWN' }
              break
            }
          }
        }
      } catch (error) {
        failure = { message: errorMessage(error), code: 'UNKNOWN' }
      }
      if (failure === null) {
        for (const chunk of chunks) yield chunk
        return
      }
      failures.push({ provider: entry.provider, model: entry.model, ...serializeFailure(failure) })
    }
    markExhausted('all-failed', `模型队列中全部 ${failures.length} 个模型均调用失败，请到「设置 → 模型队列」点击「重置队列状态」。`, failures)
    yield failureChunk('MODEL_QUEUE_EXHAUSTED', '模型队列中全部模型均调用失败，请先在「设置 → 模型队列」重置队列状态', options.signal)
  }

  ctx.effect(() => {
    adapterHandle = ctx.llm.registerAdapter([PROVIDER], adapter)
    refreshContextWindowSoon()
    return () => {
      const handle = adapterHandle
      adapterHandle = null
      try { handle?.() } catch { /* ignore */ }
    }
  }, 'dsh-model-queue: adapter')

  // ── 模型请求结束：仅处理失败原因 → 原生重试策略执行 → 失败转移 → 全失败耗尽 ──
  ctx.on('agent/request-finish', async (payload, next) => {
    const config = payload?.config
    if (config === undefined || config === null || config.provider !== PROVIDER) return next()
    const reason = payload.reason
    if (reason === undefined || reason === null || (reason.kind !== 'error' && reason.kind !== 'aborted')) {
      return next()
    }
    const signal = payload.signal
    if (signal?.aborted) return next()
    const agent = payload.agent
    if (agent === undefined || agent === null) return next()
    try {
      const sessionId = String(agent.id)
      if (exhausted !== null) return undefined
      const failure = reason.failure !== null && typeof reason.failure === 'object' ? reason.failure : {}

      if (queue.length === 0) {
        // 本轮调用因空队列失败：标记耗尽并给出可操作提示。
        markExhausted('empty', '模型队列为空，请先在「设置 → 模型队列」中添加模型，然后点击「重置队列状态」。', [])
        noticeEmptyQueue(agent)
        return undefined
      }

      const state = sessionState(sessionId)
      const index = ensureActiveIndex(state)
      if (index === null || index < 0 || index >= queue.length) {
        markExhausted('empty', '模型队列为空，请先在「设置 → 模型队列」中添加模型，然后点击「重置队列状态」。', [])
        noticeEmptyQueue(agent)
        return undefined
      }
      const entry = queue[index]
      const route = routeOf(entry)

      let policy
      try {
        policy = ctx.llm.providerRetryPolicy(entry.provider)
      } catch {
        policy = undefined
      }
      const retryCount = state.retryCounts.get(index) ?? 0
      const plan = computeRetryPlan({ policy, failure, retryCount, random: Math.random })
      if (plan.retry) {
        const nextRetry = retryCount + 1
        state.retryCounts.set(index, nextRetry)
        state.updatedAt = Date.now()
        let retryId = state.retryIds.get(index)
        if (retryId === undefined) {
          retryId = randomUUID()
          state.retryIds.set(index, retryId)
        }
        const failureForEvent = serializeFailure(failure)
        try {
          agent.session.append('llm/retry', {
            retryId,
            turn: payload.turn,
            step: payload.step,
            provider: entry.provider,
            mode: 'normal',
            policyKey: plan.policyKey,
            retry: nextRetry,
            maxRetries: plan.maxRetries,
            delayMs: plan.delayMs,
            failure: failureForEvent,
          })
        } catch (error) {
          ctx.logger?.warn?.(`dsh-model-queue: 写入重试记录失败：${errorMessage(error)}`)
        }
        const waited = await cancellableSleep(plan.delayMs, signal)
        if (!waited || signal?.aborted) return undefined
        try {
          agent.session.append('llm/retry-started', {
            retryId,
            turn: payload.turn,
            step: payload.step,
            retry: nextRetry,
          })
        } catch (error) {
          ctx.logger?.warn?.(`dsh-model-queue: 写入重试开始记录失败：${errorMessage(error)}`)
        }
        return { kind: 'retry' }
      }

      // 原生重试无果（或该错误不可重试）：本轮把当前模型标记为失败并切到下一项。
      state.failed.set(index, { provider: entry.provider, model: entry.model, failure })
      const nextIndex = nextAvailableIndex(queue, index, state.failed)
      if (nextIndex !== null) {
        state.activeIndex = nextIndex
        state.updatedAt = Date.now()
        noticeSwitch(agent, entry, failure, queue[nextIndex])
        return { kind: 'retry' }
      }

      // 队列全部模型都失败：保留耗尽状态，等用户在设置页手动重置。
      state.activeIndex = null
      state.updatedAt = Date.now()
      const failures = [...state.failed.entries()]
        .sort((left, right) => left[0] - right[0])
        .map(([, item]) => ({
          provider: item.provider,
          model: item.model,
          ...serializeFailure(item.failure),
        }))
      markExhausted(
        'all-failed',
        `模型队列中全部 ${failures.length} 个模型均调用失败，请到「设置 → 模型队列」点击「重置队列状态」。`,
        failures,
      )
      noticeAllFailed(agent, failures)
      ctx.logger?.warn?.(`dsh-model-queue: 队列全部模型失败（最后失败 ${route}：${describeFailure(failure)}）`)
      return undefined
    } catch (error) {
      ctx.logger?.warn?.(`dsh-model-queue: 故障转移处理异常：${errorMessage(error)}`)
      return next()
    }
  })

  // ── 耗尽后在模型调用前拦截：防止新轮次/新会话绕过客户端禁用状态 ─────────────
  ctx.on('agent/pre-step', async (payload, next) => {
    const selection = payload?.modelSelection
    if (selection === undefined || selection === null
      || selection.provider !== PROVIDER || selection.model !== MODEL) {
      return next()
    }
    if (queue.length === 0 && exhausted === null) {
      markExhausted('empty', '模型队列为空，请先在「设置 → 模型队列」中添加模型，然后点击「重置队列状态」。', [])
      noticeEmptyQueue(payload.agent)
      return { kind: 'reject' }
    }
    if (exhausted === null) return next()
    noticeExhaustedBlock(payload.agent)
    return { kind: 'reject' }
  }, { prepend: true })

  // ── 模型目录排序：设置页的子智能体/默认模型选择器从 catalog() 读取 ──────────
  ctx.inject(['modelController'], (scope) => {
    scope.effect(() => {
      const service = scope.modelController
      if (service === undefined || service === null || typeof service.catalog !== 'function') return
      const original = service.catalog
      const hadOwn = Object.prototype.hasOwnProperty.call(service, 'catalog')
      const wrapped = async function catalogWithQueueFirst(...args) {
        const catalog = await original.apply(this, args)
        return reorderCatalog(catalog, PROVIDER)
      }
      try {
        service.catalog = wrapped
      } catch (error) {
        ctx.logger?.warn?.(`dsh-model-queue: 无法调整模型目录顺序：${errorMessage(error)}`)
        return
      }
      return () => {
        if (service.catalog !== wrapped) return
        try {
          if (hadOwn) service.catalog = original
          else delete service.catalog
        } catch {
          // ignore
        }
      }
    }, 'dsh-model-queue: model catalog order')
  })

  // ── 设置页数据面（同源 JSON 路由） ─────────────────────────────────────────
  ctx.inject(['webServer'], (scope) => {
    scope.effect(() => scope.webServer.register({
      kind: 'exact',
      path: API_ROUTE,
      handler: async (req, res) => {
        const send = (status, value) => {
          const text = JSON.stringify(value)
          res.statusCode = status
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.setHeader('content-length', String(Buffer.byteLength(text)))
          res.end(text)
        }
        try {
          const origin = req.headers?.origin
          if (typeof origin === 'string' && origin !== '') {
            let expected = ''
            try {
              expected = scope.webServer.getOrigin()
            } catch { /* ignore */ }
            if (expected !== '' && !origin.startsWith(expected)) {
              send(403, { error: '跨源请求被拒绝' })
              return
            }
          }
          if (req.method !== 'POST') {
            send(405, { error: '仅支持 POST' })
            return
          }
          const contentType = String(req.headers?.['content-type'] ?? '')
          if (!/^application\/json\b/i.test(contentType)) {
            send(415, { error: '请求体必须是 application/json' })
            return
          }
          const body = await readRequestBody(req)
          const action = typeof body?.action === 'string' ? body.action : ''
          if (action === 'status') {
            send(200, statusPayload())
            return
          }
          if (action === 'state') {
            send(200, await statePayload())
            return
          }
          if (action === 'add' || action === 'remove' || action === 'move' || action === 'reset') {
            send(200, await handleMutation(body))
            return
          }
          send(400, { error: `未知操作：${action}` })
        } catch (error) {
          send(400, { error: errorMessage(error) })
        }
      },
    }), 'dsh-model-queue: settings api')
  })

  ctx.effect(() => () => {
    sessions.clear()
    notices.clear()
  }, 'dsh-model-queue: teardown')
}
