// test/observability.test.js
// Bab 7 Langkah 4. Disusun dari deskripsi dan potongan kode di panduan (hal. 34-35).
// BUKAN berkas asli paket referensi. Empat uji bertanda [panduan] memakai kode persis dari panduan.
// Kelompok: logger, context dan request ID, metrics, hook resilience, monitor, gateway sungguhan.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import http from 'node:http'
import { after, before, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import { getContext, propagationHeaders, requestContext } from '../context.js'
import { createLogger } from '../logger.js'
import { createRegistry, quantile, routeLabel } from '../metrics.js'
import { createBreaker, retry } from '../resilience.js'
import { evaluate, format, limits, windowOf } from '../tools/monitor.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------- logger

function capture(base = {}, level = 'debug') {
  const lines = []
  const logger = createLogger(base, { level, write: (line) => lines.push(line) })
  return { logger, lines, entries: () => lines.map((line) => JSON.parse(line)) }
}

describe('logger', () => {
  it('menulis satu baris JSON berisi time, level, msg, dan field tetap', () => {
    const { logger, lines, entries } = capture({ service: 'gateway' })
    logger.info('halo', { port: 8080 })
    assert.equal(lines.length, 1)
    const [entry] = entries()
    assert.equal(entry.level, 'info')
    assert.equal(entry.msg, 'halo')
    assert.equal(entry.service, 'gateway')
    assert.equal(entry.port, 8080)
    assert.ok(!Number.isNaN(Date.parse(entry.time)))
  })

  it('field dari pemanggil menang kalau namanya sama dengan field tetap', () => {
    const { logger, entries } = capture({ service: 'gateway' })
    logger.info('x', { service: 'lain' })
    assert.equal(entries()[0].service, 'lain')
  })

  it('tidak menulis catatan di bawah level batas', () => {
    const { logger, lines } = capture({}, 'warn')
    logger.debug('a')
    logger.info('b')
    assert.equal(lines.length, 0)
  })

  it('menulis catatan di level batas dan di atasnya', () => {
    const { logger, entries } = capture({}, 'warn')
    logger.warn('a')
    logger.error('b')
    assert.deepEqual(entries().map((entry) => entry.level), ['warn', 'error'])
  })

  it('menyembunyikan field rahasia, apa pun huruf besar-kecilnya', () => {
    const { logger, entries } = capture()
    logger.info('login', {
      password: 'rahasia123',
      Authorization: 'Bearer abc',
      accessToken: 'xyz',
      userId: 7,
    })
    const [entry] = entries()
    assert.equal(entry.password, '[disembunyikan]')
    assert.equal(entry.Authorization, '[disembunyikan]')
    assert.equal(entry.accessToken, '[disembunyikan]')
    assert.equal(entry.userId, 7)
  })

  it('membuat objek Error terbaca di log, tidak menjadi {}', () => {
    const { logger, entries } = capture()
    const error = Object.assign(new Error('gagal'), { code: 'ECONNRESET' })
    logger.error('proxy gagal', { error })
    assert.deepEqual(entries()[0].error, { name: 'Error', message: 'gagal', code: 'ECONNRESET' })
  })
})

// ------------------------------------------------- context dan request ID

function through(incomingId, callback) {
  const headers = {}
  const req = { get: (name) => (name === 'x-request-id' ? incomingId : undefined) }
  const res = { set: (name, value) => (headers[name] = value) }
  const done = new Promise((resolve) => {
    requestContext(req, res, async () => resolve(await callback(req)))
  })
  return { req, headers, done }
}

describe('context dan request ID', () => {
  it('memakai ID dari client kalau bentuknya wajar', async () => {
    const { req, headers, done } = through('katalog-retry-0001', async () => {})
    await done
    assert.equal(req.id, 'katalog-retry-0001')
    assert.equal(headers['X-Request-Id'], 'katalog-retry-0001')
  })

  it('membuat ID baru kalau client tidak mengirim', async () => {
    const { req, headers, done } = through(undefined, async () => {})
    await done
    assert.match(req.id, /^[0-9a-f-]{36}$/)
    assert.equal(headers['X-Request-Id'], req.id)
  })

  it('mengganti ID yang tidak wajar: terlalu pendek, terlalu panjang, atau berkarakter aneh', async () => {
    for (const bad of ['abc', 'a'.repeat(65), 'id\nbaris-palsu', 'id dengan spasi']) {
      const { req, done } = through(bad, async () => {})
      await done
      assert.notEqual(req.id, bad)
      assert.match(req.id, /^[0-9a-f-]{36}$/)
    }
  })

  it('ID tetap terbaca setelah await, dan ikut ke header untuk service', async () => {
    const { done } = through('request-lama-001', async () => {
      await sleep(10)
      await Promise.resolve()
      return { context: getContext(), headers: propagationHeaders() }
    })
    const result = await done
    assert.equal(result.context.requestId, 'request-lama-001')
    assert.deepEqual(result.headers, { 'X-Request-Id': 'request-lama-001' })
  })

  it('dua request yang berjalan bersamaan tidak saling tertukar', async () => {
    const a = through('request-aaaa-0001', async () => {
      await sleep(30)
      return getContext().requestId
    })
    const b = through('request-bbbb-0002', async () => {
      await sleep(5)
      return getContext().requestId
    })
    assert.deepEqual(await Promise.all([a.done, b.done]), ['request-aaaa-0001', 'request-bbbb-0002'])
    assert.deepEqual(propagationHeaders(), {})
  })
})

// ---------------------------------------------------------------- metrics

describe('metrics', () => {
  it('counter menghitung per kombinasi label, dan urutan label tidak berpengaruh', () => {
    const registry = createRegistry()
    const counter = registry.counter('uji_total', 'Uji.')
    counter.inc({ method: 'GET', route: '/catalog' })
    counter.inc({ route: '/catalog', method: 'GET' })
    counter.inc({ method: 'POST', route: '/catalog' })
    const rows = counter.entries()
    assert.equal(rows.length, 2)
    assert.equal(rows.find((row) => row.labels.method === 'GET').value, 2)
    assert.equal(rows.find((row) => row.labels.method === 'POST').value, 1)
  })

  it('counter bisa naik lebih dari satu sekaligus', () => {
    const counter = createRegistry().counter('uji_total', 'Uji.')
    counter.inc({}, 5)
    counter.inc()
    assert.equal(counter.entries()[0].value, 6)
  })

  it('gauge bisa naik, turun, dan diisi langsung', () => {
    const gauge = createRegistry().gauge('uji_gauge', 'Uji.')
    gauge.inc()
    gauge.inc()
    gauge.dec()
    assert.equal(gauge.entries()[0].value, 1)
    gauge.set(42)
    assert.equal(gauge.entries()[0].value, 42)
  })

  it('bucket histogram kumulatif: tidak pernah turun, dan yang terakhir sama dengan count', () => {
    const histogram = createRegistry().histogram('uji_seconds', 'Uji.', [0.1, 1])
    for (const value of [0.05, 0.05, 0.5, 3]) histogram.observe({}, value)
    const [row] = histogram.entries()
    assert.deepEqual(row.buckets.map((bucket) => bucket.count), [2, 3, 4])
    assert.equal(row.buckets.at(-1).le, Infinity)
    assert.equal(row.buckets.at(-1).count, row.count)
    assert.equal(row.count, 4)
    assert.ok(Math.abs(row.sum - 3.6) < 1e-9)
  })

  it('render menulis HELP, TYPE, bucket dengan le="+Inf", sum, dan count', () => {
    const registry = createRegistry()
    registry.histogram('uji_seconds', 'Uji histogram.', [0.1, 1]).observe({ route: '/a' }, 0.5)
    const text = registry.render()
    assert.match(text, /# HELP uji_seconds Uji histogram\./)
    assert.match(text, /# TYPE uji_seconds histogram/)
    assert.match(text, /uji_seconds_bucket\{route="\/a",le="0\.1"\} 0/)
    assert.match(text, /uji_seconds_bucket\{route="\/a",le="\+Inf"\} 1/)
    assert.match(text, /uji_seconds_sum\{route="\/a"\} 0\.5/)
    assert.match(text, /uji_seconds_count\{route="\/a"\} 1/)
    assert.ok(text.endsWith('\n'))
  })

  it('nilai label di-escape: kutip, garis miring terbalik, dan baris baru', () => {
    const registry = createRegistry()
    registry.counter('uji_total', 'Uji.').inc({ nilai: 'a"b\\c\nd' })
    assert.ok(registry.render().includes('uji_total{nilai="a\\"b\\\\c\\nd"} 1'))
  })

  it('quantile cocok dengan perhitungan tangan, dan routeLabel membatasi jumlah label', () => {
    // 10 pengamatan semuanya di bucket (0.1, 1]. Median: 0.1 + 0.9 * 5/10 = 0.55
    const buckets = [
      { le: 0.1, count: 0 },
      { le: 1, count: 10 },
      { le: Infinity, count: 10 },
    ]
    assert.ok(Math.abs(quantile(0.5, buckets) - 0.55) < 1e-9)
    assert.equal(quantile(0.95, [{ le: 1, count: 0 }, { le: Infinity, count: 5 }]), 1)
    assert.equal(quantile(0.95, [{ le: 1, count: 0 }, { le: Infinity, count: 0 }]), null)

    assert.equal(routeLabel('/products/12'), '/products/:id')
    assert.equal(routeLabel('/orders/7/pay'), '/orders/:id/pay')
    assert.equal(routeLabel('/tidak-ada'), 'other')
    assert.equal(routeLabel('/products/12/rahasia'), 'other')
  })
})

// -------------------------------------------------------- hook resilience

describe('hook resilience', () => {
  const options = { retries: 3, baseMs: 10, capMs: 100, random: () => 0.5, wait: async () => {} }

  it('onRetry dipanggil tiap pengulangan dengan nomor percobaan, jeda, dan errornya', async () => {
    const calls = []
    let attempts = 0
    const result = await retry(
      async () => {
        if (++attempts < 3) throw new Error(`gagal ${attempts}`)
        return 'ok'
      },
      { ...options, onRetry: (info) => calls.push(info) },
    )
    assert.equal(result, 'ok')
    assert.deepEqual(calls.map(({ attempt, delayMs }) => ({ attempt, delayMs })), [
      { attempt: 1, delayMs: 5 },
      { attempt: 2, delayMs: 10 },
    ])
    assert.equal(calls[0].error.message, 'gagal 1')
  })

  it('onRetry tidak dipanggil kalau berhasil pada percobaan pertama', async () => {
    let calls = 0
    await retry(async () => 'ok', { ...options, onRetry: () => calls++ })
    assert.equal(calls, 0)
  })

  it('onRetry tidak dipanggil kalau errornya tidak pantas diulang, atau percobaan habis', async () => {
    let calls = 0
    const onRetry = () => calls++
    await assert.rejects(
      retry(async () => { throw new Error('x') }, { ...options, shouldRetry: () => false, onRetry }),
    )
    await assert.rejects(retry(async () => { throw new Error('x') }, { ...options, retries: 2, onRetry }))
    assert.equal(calls, 2)
  })

  it('onStateChange melaporkan closed ke open, open ke half-open, lalu half-open ke closed', () => {
    let now = 0
    const changes = []
    const breaker = createBreaker({
      name: 'product-service',
      failureThreshold: 2,
      resetMs: 1000,
      now: () => now,
      onStateChange: ({ name, from, to }) => changes.push(`${name}: ${from} -> ${to}`),
    })
    assert.equal(breaker.tryAcquire(), true)
    breaker.recordFailure()
    assert.equal(breaker.tryAcquire(), true)
    breaker.recordFailure()
    assert.equal(breaker.tryAcquire(), false)
    now = 1000
    assert.equal(breaker.tryAcquire(), true)
    breaker.recordSuccess()
    assert.deepEqual(changes, [
      'product-service: closed -> open',
      'product-service: open -> half-open',
      'product-service: half-open -> closed',
    ])
  })

  it('onStateChange tidak dipanggil kalau keadaan tidak berubah', () => {
    const changes = []
    const breaker = createBreaker({
      name: 'review-service',
      failureThreshold: 3,
      onStateChange: (info) => changes.push(info),
    })
    breaker.recordSuccess()
    breaker.recordFailure()
    breaker.recordFailure()
    breaker.recordSuccess()
    assert.equal(changes.length, 0)
    assert.equal(breaker.snapshot().state, 'closed')
  })
})

// ---------------------------------------------------------------- monitor

const buckets = (a, b, c) => [
  { le: 0.1, count: a },
  { le: 1, count: b },
  { le: '+Inf', count: c },
]
const stats = (total, serverErrors, list) => ({ requests: { total, serverErrors }, latency: { buckets: list } })

// Pembantu untuk uji [panduan] di bawah: daftar lama request (detik) menjadi isi /health/stats.
const BOUNDS = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5]
const slow = (count, seconds) => Array.from({ length: count }, () => seconds)
const statsOf = (durations, serverErrors) => ({
  requests: { total: durations.length, serverErrors },
  latency: {
    buckets: [
      ...BOUNDS.map((le) => ({ le, count: durations.filter((value) => value <= le).length })),
      { le: '+Inf', count: durations.length },
    ],
  },
})

describe('monitor', () => {
  it('tanpa pembacaan sebelumnya memakai angka sejak gateway menyala', () => {
    const result = windowOf(null, stats(10, 2, buckets(8, 10, 10)), 3)
    assert.equal(result.requests, 10)
    assert.equal(result.serverErrors, 2)
    assert.equal(result.errorRate, 0.2)
    assert.equal(result.perSecond, null)
  })

  // [panduan] hal. 35
  it('dengan pembacaan sebelumnya, hanya menghitung selisihnya', () => {
    const before = statsOf(slow(100, 0.03), 0)
    const after = statsOf([...slow(100, 0.03), ...slow(10, 0.8)], 4)
    const window = windowOf(before, after, 5)
    assert.equal(window.requests, 10)
    assert.equal(window.serverErrors, 4)
    assert.equal(window.perSecond, 2)
    assert.ok(window.p95Ms > 500, `p95 ${window.p95Ms}`) // 100 request cepat tidak menutupi 10 yang lambat
  })

  it('p95 dihitung dari selisih bucket, jadi request lama yang lambat tidak ikut', () => {
    const before = stats(10, 0, buckets(0, 10, 10))
    const after = stats(30, 0, buckets(20, 30, 30))
    const result = windowOf(before, after, 3)
    assert.equal(result.requests, 20)
    assert.ok(result.p95Ms > 0 && result.p95Ms <= 100)
  })

  it('mendeteksi gateway dinyalakan ulang dari jumlah yang mengecil', () => {
    const result = windowOf(stats(500, 5, buckets(500, 500, 500)), stats(4, 0, buckets(4, 4, 4)), 3)
    assert.equal(result.requests, 4)
    assert.equal(result.serverErrors, 0)
    assert.equal(result.perSecond, null)
  })

  it('tidak ada request di rentang itu berarti p95 kosong, bukan nol', () => {
    const same = stats(10, 0, buckets(10, 10, 10))
    const result = windowOf(same, same, 3)
    assert.equal(result.requests, 0)
    assert.equal(result.p95Ms, null)
    assert.equal(result.errorRate, 0)
  })

  const healthy = () => ({
    time: new Date(2026, 11, 19, 13, 0, 0),
    gateway: {
      up: true,
      stats: { inflight: 0, uptimeSeconds: 75 },
      circuits: [{ name: 'product-service', state: 'closed', failures: 0, retryAfterMs: 0 }],
    },
    services: [{ name: 'product-service', up: true, ms: 12 }],
    window: { requests: 0, serverErrors: 0, perSecond: null, errorRate: 0, p95Ms: null },
  })

  it('evaluate: tiap jenis peringatan muncul pada keadaannya, dan persentase 5xx butuh cukup request', () => {
    assert.deepEqual(evaluate(healthy()), [])

    const down = healthy()
    down.gateway.up = false
    assert.equal(evaluate(down).length, 1)

    const broken = healthy()
    broken.services[0].up = false
    broken.gateway.circuits[0].state = 'open'
    const text = evaluate(broken).join(' | ')
    assert.match(text, /product-service tidak menjawab \/health/)
    assert.match(text, /circuit breaker product-service sedang open/)

    const few = healthy()
    few.window = { requests: limits.minRequests - 1, errorRate: 1, p95Ms: null }
    assert.deepEqual(evaluate(few), [])
    const many = healthy()
    many.window = { requests: limits.minRequests, errorRate: 1, p95Ms: null }
    assert.match(evaluate(many).join(' '), /100\.0% request berakhir 5xx/)

    const slowReading = healthy()
    slowReading.window = { requests: 3, errorRate: 0, p95Ms: limits.p95Ms + 1 }
    assert.match(evaluate(slowReading).join(' '), /p95/)
  })

  it('format mencetak ringkasan, tabel service, dan keterangan peringatan', () => {
    const calm = format(healthy())
    assert.match(calm, /gateway: up \| request 0/)
    assert.match(calm, /product-service\s+up \(12 ms\)\s+closed\s+0/)
    assert.match(calm, /jalan 1 m 15 d/)
    assert.match(calm, /Tidak ada peringatan\./)

    const broken = healthy()
    broken.services[0].up = false
    assert.match(format(broken), /PERINGATAN\n- product-service tidak menjawab \/health/)
  })
})

// ------------------------------------------------------ gateway sungguhan
// Gateway dijalankan sebagai proses terpisah. Service palsu merekam apa yang diterimanya,
// dan angka waktu diperkecil lewat environment variable supaya uji cepat selesai.

const root = fileURLToPath(new URL('..', import.meta.url))

async function waitFor(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const found = check()
    if (found) return found
    if (Date.now() > deadline) throw new Error('waitFor: waktu habis')
    await sleep(20)
  }
}

const sendJson = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

// Service palsu: merekam {url, requestId} untuk setiap request selain /health, dan bisa disuruh gagal.
function createStub(respond) {
  const stub = { seen: [], failNext: 0, failAll: false, port: 0 }
  stub.server = http.createServer((req, res) => {
    if (req.url === '/health') return sendJson(res, 200, { status: 'ok' })
    stub.seen.push({ url: req.url, requestId: req.headers['x-request-id'] })
    if (stub.failAll || stub.failNext > 0) {
      if (stub.failNext > 0) stub.failNext--
      return sendJson(res, 503, { message: 'sengaja gagal' })
    }
    return respond(req, res)
  })
  stub.start = () =>
    new Promise((resolve) =>
      stub.server.listen(0, '127.0.0.1', () => {
        stub.port = stub.server.address().port
        resolve()
      }),
    )
  stub.stop = () =>
    new Promise((resolve) => {
      stub.server.closeAllConnections()
      stub.server.close(resolve)
    })
  return stub
}

const PRODUCTS = [
  { id: 1, name: 'Kopi Arabika 250g', price: '45000.00', stock: 30 },
  { id: 2, name: 'Teh Hijau 100g', price: '25000.00', stock: 12 },
]

const productStub = () =>
  createStub((req, res) => {
    if (req.url === '/products') return sendJson(res, 200, { message: 'Berhasil', data: PRODUCTS })
    const found = /^\/products\/(\d+)$/.exec(req.url)
    const product = found && PRODUCTS.find((item) => item.id === Number(found[1]))
    return product
      ? sendJson(res, 200, { message: 'Berhasil', data: product })
      : sendJson(res, 404, { message: 'Tidak ada' })
  })

const reviewStub = () =>
  createStub((req, res) => {
    if (/^\/reviews\/product\/\d+$/.test(req.url)) {
      return sendJson(res, 200, {
        message: 'Berhasil',
        data: { summary: { average_rating: 4.5, total_reviews: 2 }, reviews: [] },
      })
    }
    return sendJson(res, 404, { message: 'Tidak ada' })
  })

const emptyStub = () => createStub((req, res) => sendJson(res, 404, { message: 'Tidak ada' }))

// Menguraikan teks Prometheus menjadi { samples: [{ name, labels, value }] }.
function parseMetrics(text) {
  const samples = []
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue
    const found = /^([A-Za-z_:][A-Za-z0-9_:]*)(?:\{(.*)\})? (\S+)$/.exec(line)
    if (!found) continue
    const labels = {}
    for (const [, key, value] of (found[2] ?? '').matchAll(/([A-Za-z_][A-Za-z0-9_]*)="((?:[^"\\]|\\.)*)"/g)) {
      labels[key] = value
    }
    samples.push({ name: found[1], labels, value: Number(found[3]) })
  }
  return { samples }
}

// Nilai sample pertama yang namanya dan label-labelnya cocok. 0 kalau belum ada.
function valueOf(parsed, name, labels = {}) {
  const sample = parsed.samples.find(
    (item) => item.name === name && Object.entries(labels).every(([key, value]) => item.labels[key] === value),
  )
  return sample ? sample.value : 0
}

describe('gateway sungguhan', () => {
  const services = {}
  const tokens = {}
  const logs = []
  let rawOutput = ''
  let child
  let base

  async function get(path, { id, as, method = 'GET', body } = {}) {
    const headers = {}
    if (id) headers['X-Request-Id'] = id
    if (as) headers.Authorization = `Bearer ${tokens[as]}`
    if (body) headers['Content-Type'] = 'application/json'
    const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined })
    return { status: res.status, headers: res.headers, text: await res.text() }
  }

  // Mengembalikan token kalau berhasil, undefined kalau ditolak.
  async function login(username, password = 'rahasia123') {
    const res = await get('/auth/login', { method: 'POST', body: { username, password } })
    return res.status === 200 ? JSON.parse(res.text).data.token : undefined
  }

  const logsOf = (id) => waitFor(() => {
    const found = logs.filter((entry) => entry.requestId === id)
    return found.some((entry) => entry.msg === 'request selesai') ? found : null
  })
  const metricsNow = async () => parseMetrics((await get('/metrics', { as: 'admin' })).text)
  const upstreamDelta = (after, earlier, name, labels) =>
    valueOf(after, name, labels) - valueOf(earlier, name, labels)

  before(async () => {
    services.product = productStub()
    services.review = reviewStub()
    services.cart = emptyStub()
    services.order = emptyStub()
    await Promise.all(Object.values(services).map((service) => service.start()))

    const PORT = 20000 + Math.floor(Math.random() * 20000)
    const PORTS = {
      product: services.product.port,
      review: services.review.port,
      cart: services.cart.port,
      order: services.order.port,
    }
    base = `http://127.0.0.1:${PORT}`

    const env = {
      PORT: String(PORT),
      JWT_SECRET: 'rahasia-khusus-untuk-pengujian-saja-1234567890',
      PRODUCT_URL: `http://127.0.0.1:${PORTS.product}`,
      REVIEW_URL: `http://127.0.0.1:${PORTS.review}`,
      CART_URL: `http://127.0.0.1:${PORTS.cart}`,
      ORDER_URL: `http://127.0.0.1:${PORTS.order}`,
      UPSTREAM_TIMEOUT_MS: '300',
      RETRY_BASE_MS: '20',
      RETRY_CAP_MS: '100',
      BREAKER_THRESHOLD: '3',
      BREAKER_RESET_MS: '600',
      LOG_LEVEL: 'debug',
    }
    const childEnv = { ...process.env, ...env }
    delete childEnv.NODE_TEST_CONTEXT
    child = spawn(process.execPath, ['index.js'], { cwd: root, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] })

    let buffer = ''
    child.stdout.on('data', (chunk) => {
      rawOutput += chunk
      buffer += chunk
      let newline
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        try {
          logs.push(JSON.parse(line))
        } catch {
          // baris yang bukan JSON diabaikan
        }
      }
    })
    child.stderr.on('data', (chunk) => {
      rawOutput += chunk
    })
    await waitFor(() => logs.some((entry) => String(entry.msg).startsWith('Gateway di')), 8000)

    tokens.admin = await login('admin')
    tokens.budi = await login('budi')
  })

  after(async () => {
    if (child && child.exitCode === null) {
      await new Promise((resolve) => {
        child.once('exit', resolve)
        child.kill()
      })
    }
    await Promise.all(Object.values(services).map((service) => service.stop?.()))
  })

  // [panduan] hal. 34. Harus jadi uji pertama: services.product.seen hanya boleh berisi satu catatan.
  it('ID dari client dikembalikan, dicatat di log, dan sampai ke service lewat proxy', async () => {
    const res = await get('/products/1', { id: 'uji-proxy-0001' })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-request-id'), 'uji-proxy-0001')
    assert.deepEqual(services.product.seen, [{ url: '/products/1', requestId: 'uji-proxy-0001' }])

    const entries = await logsOf('uji-proxy-0001')
    const access = entries.find((entry) => entry.msg === 'request selesai')
    assert.equal(access.path, '/products/1')
    assert.equal(access.status, 200)
    assert.equal(access.service, 'gateway')
    assert.equal(typeof access.ms, 'number')
  })

  // [panduan] hal. 34-35
  it('log tidak memuat password maupun token', async () => {
    const wrong = await login('budi', 'password-yang-salah-123')
    assert.equal(wrong, undefined)
    const token = await login('budi')
    await get('/auth/me', { as: 'budi' })
    await sleep(60)

    assert.ok(logs.some((entry) => entry.msg === 'login gagal'))
    assert.ok(logs.some((entry) => entry.msg === 'login berhasil' && entry.userId === 1))
    assert.ok(!rawOutput.includes('rahasia123'))
    assert.ok(!rawOutput.includes('password-yang-salah-123'))
    assert.ok(!rawOutput.includes(token))
  })

  it('ID yang tidak wajar diganti, dan ID penggantinya yang diteruskan ke service', async () => {
    const res = await get('/products/2', { id: 'abc' })
    const issued = res.headers.get('x-request-id')
    assert.notEqual(issued, 'abc')
    assert.match(issued, /^[0-9a-f-]{36}$/)
    const seen = services.product.seen.filter((item) => item.url === '/products/2').at(-1)
    assert.equal(seen.requestId, issued)
  })

  it('ID ikut ke product-service dan review-service lewat /catalog', async () => {
    const res = await get('/catalog', { id: 'uji-katalog-0001' })
    assert.equal(res.status, 200)
    const toProduct = services.product.seen.find((item) => item.url === '/products' && item.requestId === 'uji-katalog-0001')
    const toReview = services.review.seen.find((item) => item.url.startsWith('/reviews/product/'))
    assert.ok(toProduct)
    assert.equal(toReview.requestId, 'uji-katalog-0001')
  })

  it('/metrics, /health/stats, dan /health/circuits menolak tanpa token (401) dan user biasa (403)', async () => {
    for (const path of ['/metrics', '/health/stats', '/health/circuits']) {
      assert.equal((await get(path)).status, 401, `${path} tanpa token`)
      assert.equal((await get(path, { as: 'budi' })).status, 403, `${path} user biasa`)
      assert.equal((await get(path, { as: 'admin' })).status, 200, `${path} admin`)
    }
  })

  it('/metrics memakai format teks Prometheus dan memuat semua metric', async () => {
    const response = await fetch(`${base}/metrics`, { headers: { Authorization: `Bearer ${tokens.admin}` } })
    assert.match(response.headers.get('content-type'), /^text\/plain; version=0\.0\.4/)
    const text = await response.text()
    for (const [name, type] of [
      ['gateway_http_requests_total', 'counter'],
      ['gateway_http_request_duration_seconds', 'histogram'],
      ['gateway_http_requests_in_flight', 'gauge'],
      ['gateway_upstream_requests_total', 'counter'],
      ['gateway_upstream_request_duration_seconds', 'histogram'],
      ['gateway_upstream_retries_total', 'counter'],
      ['gateway_breaker_transitions_total', 'counter'],
      ['gateway_uptime_seconds', 'gauge'],
      ['gateway_breaker_state', 'gauge'],
    ]) {
      assert.ok(text.includes(`# TYPE ${name} ${type}`), `${name} tidak ada`)
    }
    assert.equal(valueOf(parseMetrics(text), 'gateway_breaker_state', { upstream: 'review-service' }), 0)
  })

  it('request dihitung per route, path tak dikenal masuk "other", dan /metrics tidak ikut dihitung', async () => {
    const earlier = await metricsNow()
    for (let i = 0; i < 3; i++) await get('/products/1')
    await get('/tidak-ada')
    const after = await metricsNow()
    const delta = (labels) => upstreamDelta(after, earlier, 'gateway_http_requests_total', labels)
    assert.equal(delta({ method: 'GET', route: '/products/:id', status: '200' }), 3)
    assert.equal(delta({ method: 'GET', route: 'other', status: '404' }), 1)
    const routes = new Set(after.samples.filter((s) => s.labels.route).map((s) => s.labels.route))
    assert.ok(!routes.has('/metrics'))
    assert.ok([...routes].every((route) => !route.startsWith('/health')))
  })

  it('histogram durasi: bucket le="+Inf" sama dengan _count untuk setiap route', async () => {
    const parsed = await metricsNow()
    const inf = parsed.samples.filter(
      (s) => s.name === 'gateway_http_request_duration_seconds_bucket' && s.labels.le === '+Inf',
    )
    assert.ok(inf.length >= 2)
    for (const sample of inf) {
      const count = valueOf(parsed, 'gateway_http_request_duration_seconds_count', { route: sample.labels.route })
      assert.equal(count, sample.value, sample.labels.route)
    }
  })

  // [panduan] hal. 35
  it('path karangan tidak menambah deret baru di metrics', async () => {
    for (let i = 0; i < 25; i++) await get(`/acak-${i}-${Math.random()}`)
    await sleep(60)
    const parsed = parseMetrics((await get('/metrics', { as: 'admin' })).text)
    const routes = new Set(parsed.samples.filter((s) => s.labels.route).map((s) => s.labels.route))
    assert.ok(routes.has('other'))
    assert.ok([...routes].every((route) => !route.includes('acak')))
    const other = parsed.samples.find((s) => s.name === 'gateway_http_requests_total' && s.labels.route === 'other' && s.labels.status === '404')
    assert.ok(other.value >= 25)
  })

  it('/health/stats memuat ringkasan yang cocok dengan hitungan request', async () => {
    const res = await get('/health/stats', { as: 'admin' })
    const { data } = JSON.parse(res.text)
    assert.ok(data.requests.total >= 30)
    assert.equal(data.requests.serverErrors, 0)
    assert.ok(data.routes.some((row) => row.route === '/products/:id' && row.requests >= 5))
    assert.equal(typeof data.latency.p95Ms, 'number')
    assert.equal(data.latency.buckets.at(-1).le, '+Inf')
    assert.equal(data.latency.buckets.at(-1).count, data.requests.total)
    assert.ok(data.uptimeSeconds >= 0)
  })

  it('/metrics dan /health/* dicatat di level debug, request biasa di level info', () => {
    const done = logs.filter((entry) => entry.msg === 'request selesai')
    const internal = done.filter((entry) => /^\/(metrics$|health\/)/.test(entry.path))
    assert.ok(internal.length >= 3)
    assert.ok(internal.every((entry) => entry.level === 'debug'))
    const normal = done.filter((entry) => entry.path === '/products/1')
    assert.ok(normal.length >= 1)
    assert.ok(normal.every((entry) => entry.level === 'info'))
  })

  it('retry: dua kegagalan sementara dipulihkan, dan tercatat di metrics dan log dengan ID yang sama', async () => {
    const earlier = await metricsNow()
    services.product.failNext = 2
    const res = await get('/catalog', { id: 'uji-retry-0001' })
    assert.equal(res.status, 200)
    const after = await metricsNow()
    assert.equal(upstreamDelta(after, earlier, 'gateway_upstream_requests_total', { upstream: 'product-service', outcome: 'error' }), 2)
    assert.equal(upstreamDelta(after, earlier, 'gateway_upstream_retries_total', { upstream: 'product-service' }), 2)

    const retries = () => logs.filter((entry) => entry.msg === 'mengulang panggilan ke service' && entry.requestId === 'uji-retry-0001')
    await waitFor(() => retries().length === 2)
    assert.deepEqual(retries().map((entry) => entry.attempt), [1, 2])
    assert.ok(retries().every((entry) => entry.upstream === 'product-service' && entry.level === 'warn'))
  })

  it('breaker terbuka setelah 3 kegagalan, menolak tanpa menyentuh service, dan terlihat di semua tempat', async () => {
    const earlier = await metricsNow()
    services.product.failAll = true
    for (let i = 0; i < 3; i++) assert.equal((await get('/products/1')).status, 503)
    const reached = services.product.seen.length
    for (let i = 0; i < 3; i++) assert.equal((await get('/products/1')).status, 503)
    assert.equal(services.product.seen.length, reached, 'request yang ditolak breaker tidak boleh sampai ke service')

    const circuits = JSON.parse((await get('/health/circuits', { as: 'admin' })).text).data
    assert.equal(circuits.find((item) => item.name === 'product-service').state, 'open')

    const after = await metricsNow()
    assert.equal(valueOf(after, 'gateway_breaker_state', { upstream: 'product-service' }), 2)
    assert.equal(upstreamDelta(after, earlier, 'gateway_upstream_requests_total', { upstream: 'product-service', outcome: 'rejected' }), 3)
    assert.equal(upstreamDelta(after, earlier, 'gateway_breaker_transitions_total', { upstream: 'product-service', to: 'open' }), 1)

    const opened = await waitFor(() => logs.find((entry) => entry.msg === 'circuit breaker berpindah keadaan' && entry.to === 'open'))
    assert.equal(opened.upstream, 'product-service')
    assert.equal(opened.from, 'closed')
    assert.equal(opened.level, 'warn')
  })

  it('pulih: setelah resetMs breaker mencoba lagi, menutup, dan perpindahannya tercatat', async () => {
    services.product.failAll = false
    await sleep(700)
    assert.equal((await get('/products/1')).status, 200)

    const circuits = JSON.parse((await get('/health/circuits', { as: 'admin' })).text).data
    assert.equal(circuits.find((item) => item.name === 'product-service').state, 'closed')

    const parsed = await metricsNow()
    assert.equal(valueOf(parsed, 'gateway_breaker_state', { upstream: 'product-service' }), 0)
    assert.ok(valueOf(parsed, 'gateway_breaker_transitions_total', { upstream: 'product-service', to: 'closed' }) >= 1)

    const moved = (to) => logs.some((entry) => entry.msg === 'circuit breaker berpindah keadaan' && entry.to === to && entry.level === 'info')
    await waitFor(() => moved('half-open') && moved('closed'))
  })
})