import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { CircuitOpenError, UpstreamError } from '../failures.js'
import { backoffDelay, createBreaker, retry } from '../resilience.js'

const failing = (n, makeError = (i) => new UpstreamError(`gagal-${i}`, { service: 'svc', status: 503 })) => {
  let count = 0
  return {
    calls: () => count,
    task: async () => {
      count++
      throw makeError(count)
    },
  }
}

describe('backoffDelay', () => {
  it('memilih jeda acak di bawah batas yang naik dua kali lipat hingga capMs', () => {
    assert.equal(backoffDelay(0, { baseMs: 100, capMs: 1000 }, () => 0.5), 50)
    assert.equal(backoffDelay(1, { baseMs: 100, capMs: 1000 }, () => 0.5), 100)
    assert.equal(backoffDelay(2, { baseMs: 100, capMs: 1000 }, () => 0.5), 200)
    assert.equal(backoffDelay(10, { baseMs: 100, capMs: 1000 }, () => 0.5), 500)
  })
})

describe('retry', () => {
  const base = { retries: 2, baseMs: 100, capMs: 1000, random: () => 0.5 }

  it('berhasil setelah kegagalan sementara', async () => {
    let calls = 0
    const waits = []
    const res = await retry(
      async () => {
        calls++
        if (calls < 3) throw new UpstreamError('503', { service: 'svc', status: 503 })
        return 'ok'
      },
      { ...base, wait: async (ms) => waits.push(ms) },
    )
    assert.equal(res, 'ok')
    assert.equal(calls, 3)
    assert.deepEqual(waits, [50, 100])
  })

  it('tidak mengulang jika shouldRetry mengembalikan false', async () => {
    const { task, calls } = failing(5, () => new UpstreamError('404', { service: 'svc', status: 404 }))
    await assert.rejects(
      retry(task, { ...base, shouldRetry: (err) => err.status === 503, wait: async () => {} }),
    )
    assert.equal(calls(), 1)
  })

  it('menghormati retryAfterMs jika lebih lama dari backoff', async () => {
    const waits = []
    const { task } = failing(5, () => new UpstreamError('429', { service: 'svc', status: 429, retryAfterMs: 600 }))
    await assert.rejects(
      retry(task, { ...base, retries: 1, wait: async (ms) => waits.push(ms) }),
    )
    assert.deepEqual(waits, [600])
  })

  it('berhenti lebih awal kalau sisa anggaran tidak cukup untuk menunggu', async () => {
    let clock = 0
    const waits = []
    const { task, calls } = failing(10)
    await assert.rejects(
      retry(task, {
        ...base,
        budgetMs: 40,
        now: () => clock,
        wait: async (ms) => {
          waits.push(ms)
          clock += ms
        },
      }),
    )
    assert.equal(calls(), 1)
    assert.deepEqual(waits, [])
  })
})

describe('createBreaker', () => {
  it('terbuka setelah gagal berturut-turut, lalu half-open setelah resetMs, dan menutup saat sukses', async () => {
    let clock = 1000
    const breaker = createBreaker({ name: 'product-service', failureThreshold: 3, resetMs: 5000, now: () => clock })

    for (let i = 0; i < 3; i++) {
      await assert.rejects(breaker.execute(async () => { throw new Error('boom') }))
    }
    assert.equal(breaker.snapshot().state, 'open')

    await assert.rejects(breaker.execute(async () => 'ok'), CircuitOpenError)

    clock += 5000
    const res = await breaker.execute(async () => 'pulih')
    assert.equal(res, 'pulih')
    assert.equal(breaker.snapshot().state, 'closed')
    assert.equal(breaker.snapshot().failures, 0)
  })

  it('tidak menghitung error non-service sebagai kegagalan', async () => {
    const breaker = createBreaker({
      name: 'product-service',
      failureThreshold: 2,
      isFailure: (err) => err.status >= 500,
    })
    for (let i = 0; i < 5; i++) {
      await assert.rejects(breaker.execute(async () => { throw { status: 404 } }))
    }
    assert.equal(breaker.snapshot().state, 'closed')
  })
})
