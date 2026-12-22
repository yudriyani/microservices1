const Redis = require('ioredis');
const { randomUUID } = require('node:crypto');
const { log } = require('./logger');

const STREAM = process.env.EVENT_STREAM || 'events:product';
const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

function createPublisher({
    url = process.env.REDIS_URL || 'redis://localhost:6379',
    maxLen = 10000,
} = {}) {
    const redis = new Redis(url, {
        lazyConnect: true,
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
        connectTimeout: 1000,
        commandTimeout: 1000,
        retryStrategy: (times) => Math.min(times * 200, 2000),
    });
    redis.on('error', (err) => log('warn', 'redis_error', { error: err.message }));
    redis.on('ready', () => log('info', 'redis_ready'));

    async function connect() {
        try {
            await redis.connect();
        } catch (err) {
            log('warn', 'redis_connect_failed', { error: err.message });
        }
    }

    async function publish(type, data, { requestId } = {}) {
        const event = {
            id: randomUUID(),
            type,
            occurred_at: new Date().toISOString(),
            request_id: REQUEST_ID.test(requestId || '') ? requestId : '',
            data: JSON.stringify(data),
        };
        const entryId = await redis.xadd(
            STREAM, 'MAXLEN', '~', maxLen, '*',
            ...Object.entries(event).flat(),
        );
        return { entryId, eventId: event.id };
    }

    function close() {
        redis.disconnect();
    }

    return { publish, connect, close, redis };
}

// satu penerbit untuk seluruh service
const publisher = createPublisher();

module.exports = { publisher, createPublisher, STREAM };