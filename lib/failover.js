/**
 * dsh-model-queue — 纯逻辑工具（可在 Node 测试中直接导入）。
 */

export const PROVIDER = 'model-queue'
export const MODEL = 'queue'
export const PROVIDER_DISPLAY_NAME = '模型队列'
export const MODEL_DISPLAY_NAME = '模型队列（自动切换）'
export const API_ROUTE = '/__dsh-model-queue/api'
export const NOTICE_SOURCE_KIND = 'model-queue'
export const MAX_QUEUE_ENTRIES = 50
export const MAX_ID_LENGTH = 200
export const CONTEXT_SUMMARY_MAX_CHARS = 120

/** DSH 默认普通重试策略的可重试错误码（见 @deepseek-ai/dsh-llm retry-policy）。 */
export const DEFAULT_RETRYABLE_CODES = Object.freeze([
  'EMPTY_RESPONSE',
  'INVALID_TOOL_ARGUMENTS',
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
])

/** provider 配置成 always 时，为避免队列永不轮转，改用有界重试次数。 */
export const ALWAYS_MODE_BOUNDED_RETRIES = 5
export const DEFAULT_INITIAL_DELAY_MS = 500
export const DEFAULT_MAX_DELAY_MS = 10000
export const DEFAULT_JITTER_RATIO = 0.1

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 规范化单个队列元素。非法元素返回 null。
 * @param raw
 * @returns {{provider: string, model: string} | null}
 */
export function normalizeEntry(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  const model = typeof raw.model === 'string' ? raw.model.trim() : ''
  if (!isNonEmptyString(provider) || !isNonEmptyString(model)) return null
  if (provider.length > MAX_ID_LENGTH || model.length > MAX_ID_LENGTH) return null
  // 防止把队列自身排进队列造成递归调用。
  if (provider === PROVIDER) return null
  return { provider, model }
}

/**
 * 去重并丢弃非法元素。
 * @param rawList
 * @returns {{provider: string, model: string}[]}
 */
export function normalizeQueue(rawList) {
  const list = Array.isArray(rawList) ? rawList : []
  const seen = new Set()
  const out = []
  for (const raw of list) {
    const entry = normalizeEntry(raw)
    if (entry === null) continue
    const key = queueKey(entry)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(entry)
    if (out.length >= MAX_QUEUE_ENTRIES) break
  }
  return out
}

export function queueKey(entry) {
  return `${entry.provider}\u0000${entry.model}`
}

/** 按 DSH 原生规则计算 retryState 的 key；仅用于记录 llm/retry 事件。 */
export function retryPolicyKey(policy) {
  if (policy === undefined || policy === null) return ''
  if (policy.mode === 'always') {
    return JSON.stringify([policy.mode, policy.initialDelayMs, policy.maxDelayMs, policy.jitterRatio])
  }
  return JSON.stringify([
    policy.mode,
    policy.maxRetries,
    [...policy.retryableCodes].sort(),
    policy.initialDelayMs,
    policy.maxDelayMs,
    policy.jitterRatio,
  ])
}

/**
 * 复刻 DSH dsh-llm-retry 的本地指数退避 + 对称抖动，并遵守 providerRetryAfterMs。
 * @param policy
 * @param retry 即将进行的第几次重试（从 1 开始）
 * @param random 0..1 随机源
 */
export function localRetryDelay(policy, retry, random = Math.random) {
  const exponent = Math.min(Math.max(retry - 1, 0), 1024)
  const exponential = Math.min(policy.initialDelayMs * 2 ** exponent, policy.maxDelayMs)
  const jitter = 1 - policy.jitterRatio + 2 * policy.jitterRatio * random()
  return Math.min(exponential * jitter, policy.maxDelayMs)
}

/**
 * 依据实际模型供应商的 DSH 重试策略，决定当前失败是继续同模型重试还是切换到下一模型。
 * mode=always 时使用有界重试，避免队列永远卡在某个模型上。
 * @param {{
 *   policy?: object,
 *   failure?: {code?: string, message?: string, providerRetryAfterMs?: number},
 *   retryCount: number,
 *   random?: () => number,
 * }} input
 * @returns {{retry: false} | {retry: true, delayMs: number, maxRetries: number, policyKey: string}}
 */
export function computeRetryPlan({ policy, failure, retryCount, random = Math.random }) {
  if (policy === undefined || policy === null) return { retry: false }
  const code = typeof failure?.code === 'string' ? failure.code : ''
  let maxRetries
  let retryable
  let effectivePolicy
  if (policy.mode === 'always') {
    maxRetries = ALWAYS_MODE_BOUNDED_RETRIES
    retryable = true
    effectivePolicy = {
      mode: 'normal',
      maxRetries,
      retryableCodes: [...new Set([code, ...DEFAULT_RETRYABLE_CODES].filter(Boolean))],
      initialDelayMs: policy.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS,
      maxDelayMs: policy.maxDelayMs ?? DEFAULT_MAX_DELAY_MS,
      jitterRatio: policy.jitterRatio ?? DEFAULT_JITTER_RATIO,
    }
  } else if (policy.mode === 'normal') {
    maxRetries = Number.isSafeInteger(policy.maxRetries) && policy.maxRetries >= 0 ? policy.maxRetries : 0
    retryable = Array.isArray(policy.retryableCodes) && policy.retryableCodes.includes(code)
    effectivePolicy = {
      mode: 'normal',
      maxRetries,
      retryableCodes: [...(policy.retryableCodes ?? [])],
      initialDelayMs: policy.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS,
      maxDelayMs: policy.maxDelayMs ?? DEFAULT_MAX_DELAY_MS,
      jitterRatio: policy.jitterRatio ?? DEFAULT_JITTER_RATIO,
      ...(policy.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: policy.providerRetryAfterMs }),
    }
  } else {
    return { retry: false }
  }
  if (!retryable) return { retry: false }
  if (retryCount >= maxRetries) return { retry: false }

  const nextRetry = retryCount + 1
  let delayMs
  const retryAfter = failure?.providerRetryAfterMs
  if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) {
    if (retryAfter > effectivePolicy.maxDelayMs) return { retry: false }
    delayMs = retryAfter
  } else {
    delayMs = localRetryDelay(effectivePolicy, nextRetry, random)
  }
  return {
    retry: true,
    delayMs,
    maxRetries,
    policyKey: retryPolicyKey(effectivePolicy),
  }
}

/**
 * 从 activeIndex 之后找队列中下一个尚未失败的模型。
 * @param queue
 * @param activeIndex 当前模型下标；-1 表示从队首开始
 * @param failed 已失败下标集合
 * @returns 下标或 null
 */
export function nextAvailableIndex(queue, activeIndex, failed) {
  const start = Number.isInteger(activeIndex) ? activeIndex + 1 : 0
  for (let index = Math.max(0, start); index < queue.length; index += 1) {
    if (!failed.has(index)) return index
  }
  return null
}

/** 第一个尚未失败的模型下标（新一轮从队首开始）。 */
export function firstAvailableIndex(queue, failed) {
  return nextAvailableIndex(queue, -1, failed)
}

/** 只保留 120 个字符以内的一行摘要。 */
export function boundSummary(text) {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (line.length <= CONTEXT_SUMMARY_MAX_CHARS) return line
  return `${line.slice(0, CONTEXT_SUMMARY_MAX_CHARS - 1)}…`
}

export function truncate(text, max) {
  const value = String(text ?? '')
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(0, max - 1))}…`
}

export function errorMessage(error) {
  if (error instanceof Error) return error.message
  if (typeof error === 'string') return error
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}

/**
 * 把伪模型供应商组在模型目录中置顶（Host 侧供设置页子智能体/默认模型选择器使用）。
 * 不修改入参。
 */
export function reorderCatalog(catalog, providerId = PROVIDER) {
  if (catalog === null || typeof catalog !== 'object' || !Array.isArray(catalog.groups)) return catalog
  const index = catalog.groups.findIndex(group => group?.id === providerId)
  if (index === -1) return catalog
  if (index === 0) return catalog
  const groups = [catalog.groups[index], ...catalog.groups.slice(0, index), ...catalog.groups.slice(index + 1)]
  return {
    ...catalog,
    groups,
    routableProviders: groups.map(group => group.id),
  }
}

/** 调试/状态展示用：把失败事实压成可序列化 JSON。 */
export function serializeFailure(failure) {
  if (failure === null || failure === undefined || typeof failure !== 'object') return {}
  const out = {}
  for (const key of ['message', 'code', 'status', 'requestId']) {
    const value = failure[key]
    if (typeof value === 'string' || typeof value === 'number') out[key] = value
  }
  return out
}
