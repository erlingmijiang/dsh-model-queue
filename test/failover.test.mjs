import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ALWAYS_MODE_BOUNDED_RETRIES,
  DEFAULT_MAX_DELAY_MS,
  PROVIDER,
  boundSummary,
  computeRetryPlan,
  firstAvailableIndex,
  nextAvailableIndex,
  normalizeQueue,
  queueKey,
  reorderCatalog,
  retryPolicyKey,
} from '../lib/failover.js'

const normalPolicy = {
  mode: 'normal',
  maxRetries: 2,
  retryableCodes: ['RATE_LIMIT', 'SERVER'],
  initialDelayMs: 100,
  maxDelayMs: 1000,
  jitterRatio: 0,
}

test('normalizeQueue drops invalid, self-referential and duplicate entries', () => {
  const queue = normalizeQueue([
    { provider: 'a', model: 'm1' },
    { provider: 'a', model: 'm1' },
    { provider: PROVIDER, model: 'queue' },
    { provider: '', model: 'm2' },
    null,
    { provider: 'b', model: 'm2' },
  ])
  assert.deepEqual(queue, [
    { provider: 'a', model: 'm1' },
    { provider: 'b', model: 'm2' },
  ])
  assert.notEqual(queueKey(queue[0]), queueKey(queue[1]))
})

test('computeRetryPlan follows DSH normal retry policy', () => {
  const failure = { code: 'RATE_LIMIT', message: 'slow down' }
  const first = computeRetryPlan({ policy: normalPolicy, failure, retryCount: 0, random: () => 0.5 })
  assert.equal(first.retry, true)
  assert.equal(first.maxRetries, 2)
  assert.equal(first.delayMs, 100)
  assert.equal(first.policyKey, retryPolicyKey(normalPolicy))

  const second = computeRetryPlan({ policy: normalPolicy, failure, retryCount: 1, random: () => 0.5 })
  assert.equal(second.retry, true)
  assert.equal(second.delayMs, 200)

  const exhausted = computeRetryPlan({ policy: normalPolicy, failure, retryCount: 2, random: () => 0.5 })
  assert.deepEqual(exhausted, { retry: false })

  const nonRetryable = computeRetryPlan({
    policy: normalPolicy,
    failure: { code: 'AUTH', message: 'bad key' },
    retryCount: 0,
  })
  assert.deepEqual(nonRetryable, { retry: false })
  assert.deepEqual(computeRetryPlan({ policy: undefined, failure, retryCount: 0 }), { retry: false })
})

test('computeRetryPlan honors providerRetryAfterMs and caps delays', () => {
  const base = { ...normalPolicy, maxRetries: 5 }
  const after = computeRetryPlan({
    policy: base,
    failure: { code: 'RATE_LIMIT', providerRetryAfterMs: 750 },
    retryCount: 0,
    random: () => 0.5,
  })
  assert.equal(after.retry, true)
  assert.equal(after.delayMs, 750)

  const tooLong = computeRetryPlan({
    policy: base,
    failure: { code: 'RATE_LIMIT', providerRetryAfterMs: DEFAULT_MAX_DELAY_MS + 1 },
    retryCount: 0,
    random: () => 0.5,
  })
  assert.deepEqual(tooLong, { retry: false })

  const capped = computeRetryPlan({
    policy: { ...normalPolicy, maxRetries: 20 },
    failure: { code: 'SERVER' },
    retryCount: 10,
    random: () => 1,
  })
  assert.equal(capped.retry, true)
  assert.ok(capped.delayMs <= 1000)
})

test('always mode is bounded so the queue can still rotate', () => {
  const always = { mode: 'always', initialDelayMs: 10, maxDelayMs: 20, jitterRatio: 0 }
  const retry = computeRetryPlan({ policy: always, failure: { code: 'ANYTHING' }, retryCount: 0, random: () => 0.5 })
  assert.equal(retry.retry, true)
  assert.equal(retry.maxRetries, ALWAYS_MODE_BOUNDED_RETRIES)
  const exhausted = computeRetryPlan({
    policy: always,
    failure: { code: 'ANYTHING' },
    retryCount: ALWAYS_MODE_BOUNDED_RETRIES,
    random: () => 0.5,
  })
  assert.deepEqual(exhausted, { retry: false })
})

test('nextAvailableIndex moves forward and skips failed entries', () => {
  const queue = [{}, {}, {}, {}]
  assert.equal(firstAvailableIndex(queue, new Set()), 0)
  assert.equal(nextAvailableIndex(queue, 0, new Set()), 1)
  assert.equal(nextAvailableIndex(queue, 1, new Set([2])), 3)
  assert.equal(nextAvailableIndex(queue, 2, new Set()), 3)
  assert.equal(nextAvailableIndex(queue, 3, new Set()), null)
  assert.equal(firstAvailableIndex(queue, new Set([0, 1, 2, 3])), null)
})

test('reorderCatalog pins the queue provider group first', () => {
  const catalog = {
    default: { provider: 'deepseek-account', model: 'deepseek-flash' },
    routableProviders: ['deepseek-account', 'aliyun', PROVIDER],
    groups: [
      { id: 'deepseek-account', name: 'DeepSeek Account', models: [] },
      { id: 'aliyun', name: 'Aliyun', models: [] },
      { id: PROVIDER, name: '模型队列', models: [] },
    ],
    failures: [],
  }
  const next = reorderCatalog(catalog, PROVIDER)
  assert.deepEqual(next.groups.map(group => group.id), [PROVIDER, 'deepseek-account', 'aliyun'])
  assert.deepEqual(next.routableProviders, [PROVIDER, 'deepseek-account', 'aliyun'])
  assert.deepEqual(catalog.groups.map(group => group.id), ['deepseek-account', 'aliyun', PROVIDER])
  assert.equal(reorderCatalog(catalog, 'missing'), catalog)
})

test('boundSummary bounds notices to 120 characters', () => {
  const summary = boundSummary('a'.repeat(300))
  assert.equal(summary.length, 120)
  assert.ok(summary.endsWith('…'))
  assert.equal(boundSummary('  hello \n world  '), 'hello world')
})
