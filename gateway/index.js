import cors from 'cors'
import express from 'express'
import { rateLimit } from 'express-rate-limit'
import { fixRequestBody } from 'http-proxy-middleware'
import { accessLog } from './accesslog.js'
import { authenticate, login, rejectUnauthenticated } from './auth.js'
import { catalog } from './catalog.js'
import { config } from './config.js'
import { requestContext } from './context.js'
import { sendFailure } from './failures.js'
import { log } from './logger.js'
import { registry, stats } from './metrics.js'
import { authorize } from './policy.js'
import { serviceProxy } from './proxy.js'
import { upstreams } from './upstream.js'

const app = express()

app.use(cors({ exposedHeaders: ['X-Request-Id'] }))
app.use(requestContext)
app.use(accessLog)

// Batas percobaan login
const loginLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: Number(process.env.LOGIN_LIMIT ?? 10),
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: {
        message: 'Terlalu banyak percobaan login, coba lagi sebentar lagi',
    },
})

// Login
app.post('/auth/login', loginLimiter, express.json(), login)

// Profil pengguna
app.get('/auth/me', authenticate, (req, res) => {
    if (!req.user) {
        return rejectUnauthenticated(req, res)
    }

    res.json({
        message: 'Berhasil mengambil profil',
        data: req.user,
    })
})

// Autentikasi dan otorisasi request lainnya
app.use(authenticate)
app.use(authorize)

app.get('/health/circuits', (req, res) => {
    res.json({
        message: 'Berhasil',
        data: Object.values(upstreams).map((upstream) => upstream.breaker.snapshot()),
    })
})

app.get('/health/stats', (req, res) => {
    res.json({ message: 'Berhasil', data: stats() })
})

app.get('/metrics', (req, res) => {
    res.type('text/plain; version=0.0.4; charset=utf-8')
    res.send(registry.render())
})

// Endpoint gabungan yang dikerjakan gateway sendiri.
app.use(catalog)

// Meneruskan identitas pengguna ke service
function forwardIdentity(proxyReq, req) {
    proxyReq.removeHeader('authorization')
    proxyReq.removeHeader('x-user-id')
    proxyReq.removeHeader('x-user-role')

    if (req.user) {
        proxyReq.setHeader('X-User-Id', String(req.user.id))
        proxyReq.setHeader('X-User-Role', req.user.role)
    }

        // ID request ikut ke service supaya satu request bisa ditelusuri di semua log.
    proxyReq.setHeader('X-Request-Id', req.id)

    // Kalau body sudah dibaca gateway, kirim ulang ke service.
    fixRequestBody(proxyReq, req)
}

// Path di sebelah kiri diteruskan ke service di sebelah kanan (lihat config.js).
const routes = {
    '/products': 'product',
    '/carts': 'cart',
    '/reviews': 'review',
    '/orders': 'order',
}

for (const [path, service] of Object.entries(routes)) {
    app.use(serviceProxy({ path, service, forwardIdentity }))
}

// Penanganan error
app.use((error, req, res, next) => {
    if (error.type === 'entity.parse.failed') {
        return res.status(400).json({
            message: 'Body request harus berupa JSON yang valid',
        })
    }

    if (sendFailure(res, error)) return

    log.error('kesalahan tak terduga di gateway', { error, stack: error.stack })

    res.status(500).json({
        message: 'Terjadi kesalahan di gateway',
    })
})

// Menjalankan gateway
app.listen(config.port, (error) => {
    if (error) {
        log.error('Gateway gagal berjalan', { error })
        process.exit(1)
    }

    log.info(`Gateway di http://localhost:${config.port}`, { port: config.port, logLevel: config.logLevel })
})