import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { after, before, beforeEach, describe, it } from 'node:test'
import { createChaos } from '../tools/chaos.js'
import { startStubs } from '../tools/stubs.js'

const GATEWAY_PORT = 18080
const PRODUCT_PORT = 4000
const REVIEW_PORT = 4002
const PRODUCT_CHAOS_PORT = 4100
const REVIEW_CHAOS_PORT = 4102
const BASE_URL = `http://localhost:${GATEWAY_PORT}`

let stubs
let productChaos
let reviewChaos

async function waitForServer(url, timeoutMs = 5000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      await fetch(url)
      return
    } catch {
      await new Promise((r) => setTimeout(r, 50))
    }
  }
  throw new Error(`Server di ${url} tidak siap dalam ${timeoutMs}ms`)
}

async function withGateway(fn) {
  const child = spawn(process.execPath, ['index.js'], {
    env: {
      ...process.env,
      PORT: String(GATEWAY_PORT),
      JWT_SECRET: 'test-secret-key',
      PRODUCT_URL: `http://localhost:${PRODUCT_CHAOS_PORT}`,
      REVIEW_URL: `http://localhost:${REVIEW_CHAOS_PORT}`,
      CART_URL: 'http://localhost:4999',
      ORDER_URL: 'http://localhost:4998',
      PROXY_TIMEOUT_MS: '500',
      UPSTREAM_TIMEOUT_MS: '250',
      UPSTREAM_RETRIES: '2',
      RETRY_BASE_MS: '20',
      RETRY_CAP_MS: '80',
      REQUEST_BUDGET_MS: '700',
      BREAKER_THRESHOLD: '3',
      BREAKER_RESET_MS: '700',
      STALE_MAX_MS: '60000',
    },
    stdio: 'ignore',
  })

  await waitForServer(`${BASE_URL}/products/1`)

  const api = {
    async get(path, headers = {}) {
      const res = await fetch(`${BASE_URL}${path}`, { headers })
      const body = await res.json().catch(() => null)
      return { status: res.status, headers: res.headers, body }
    },
    async post(path, payload, headers = {}) {
      const res = await fetch(`${BASE_URL}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(payload),
      })
      const body = await res.json().catch(() => null)
      return { status: res.status, headers: res.headers, body }
    },
  }

  try {
    await fn(api)
  } finally {
    child.kill('SIGTERM')
    await new Promise((r) => child.once('exit', r))
  }
}

before(async () => {
  stubs = startStubs({ productPort: PRODUCT_PORT, reviewPort: REVIEW_PORT })
  productChaos = createChaos({ target: `http://localhost:${PRODUCT_PORT}`, port: PRODUCT_CHAOS_PORT })
  reviewChaos = createChaos({ target: `http://localhost:${REVIEW_PORT}`, port: REVIEW_CHAOS_PORT })
  await productChaos.start()
  await reviewChaos.start()
})

beforeEach(() => {
  productChaos.set({ mode: 'ok' })
  reviewChaos.set({ mode: 'ok' })
})

after(async () => {
  await productChaos.stop()
  await reviewChaos.stop()
  await stubs.stop()
})

describe('Skenario Resilience Gateway', () => {
  it('menjawab 504 saat service melewati proxyTimeoutMs', () =>
    withGateway(async (api) => {
      productChaos.set({ mode: 'slow', delayMs: 1500 })
      const res = await api.get('/products/1')
      assert.equal(res.status, 504)
      assert.match(res.body.message, /terlalu lama menjawab/)
    }))

  it('memulihkan gangguan sementara di /catalog lewat retry', () =>
    withGateway(async (api) => {
      reviewChaos.set({ mode: 'failFirst', count: 2, status: 503 })
      const res = await api.get('/catalog')
      assert.equal(res.status, 200)
      assert.equal(res.body.data.length, 3)
      assert.equal(reviewChaos.hits(), 5)
    }))

  it('terbuka setelah gagal berturut-turut, lalu menolak tanpa menyentuh service', () =>
    withGateway(async (api) => {
      productChaos.set({ mode: 'drop' })
      for (let i = 0; i < 3; i++) assert.equal((await api.get('/products/1')).status, 502)
      assert.equal(productChaos.hits(), 3)

      const res = await api.get('/products/1')
      assert.equal(res.status, 503)
      assert.ok(Number(res.headers.get('retry-after')) >= 1)
      assert.match(res.body.message, /sedang tidak tersedia/)

      for (let i = 0; i < 5; i++) await api.get('/products/1')
      assert.equal(productChaos.hits(), 3)
    }))

  it('menampilkan status circuit breaker di /health/circuits untuk admin', () =>
    withGateway(async (api) => {
      const loginRes = await api.post('/auth/login', { username: 'admin', password: 'rahasia123' })
      const token = loginRes.body.data.token
      const res = await api.get('/health/circuits', { Authorization: `Bearer ${token}` })
      assert.equal(res.status, 200)
      assert.equal(res.body.data.length, 4)
    }))

  it('degradasi anggun: tampilkan produk tanpa rating saat review-service bermasalah', () =>
    withGateway(async (api) => {
      reviewChaos.set({ mode: 'fail', status: 503 })
      const res = await api.get('/catalog')
      assert.equal(res.status, 200)
      assert.deepEqual(res.body.meta.degraded, ['review-service'])
      assert.ok(res.body.data.every((p) => p.rating === null))
    }))

  it('stale-while-error: memakai data cadangan saat product-service mati', () =>
    withGateway(async (api) => {
      const first = await api.get('/catalog')
      assert.equal(first.status, 200)
      assert.equal(first.body.meta.stale, false)

      productChaos.set({ mode: 'drop' })
      const second = await api.get('/catalog')
      assert.equal(second.status, 200)
      assert.equal(second.body.meta.stale, true)
      assert.equal(second.headers.get('x-cache'), 'stale')
    }))
})
