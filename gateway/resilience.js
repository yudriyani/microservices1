// resilience.js
import { CircuitOpenError } from './failures.js'

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function backoffDelay(attempt, { baseMs, capMs }, random = Math.random) {
    const ceiling = Math.min(capMs, baseMs * 2 ** attempt)
    return Math.floor(random() * ceiling)
}

export async function retry(
    task,
    {
        retries,
        baseMs,
        capMs,
        budgetMs = Infinity,
        shouldRetry = () => true,
        random = Math.random,
        wait = sleep,
        now = Date.now,
        onRetry = () => {},
    },
) {
    const deadline = now() + budgetMs
    for (let attempt = 0; ; attempt++) {
        try {
            return await task({ attempt, remainingMs: deadline - now() })
        } catch (error) {
            if (attempt >= retries || !shouldRetry(error)) throw error
            let delay = backoffDelay(attempt, { baseMs, capMs }, random)
            if (error.retryAfterMs !== undefined) delay = Math.max(delay, error.retryAfterMs)
            if (delay >= deadline - now()) throw error
            onRetry({ attempt: attempt + 1, delayMs: delay, error })
            await wait(delay)
        }
    }
}

export function createBreaker({
    name,
    failureThreshold = 5,
    resetMs = 10_000,
    isFailure = () => true,
    now = Date.now,
    onStateChange = () => {},
}) {
    let state = 'closed'
    let failures = 0
    let openedAt = 0
    let probing = false

    const retryAfterMs = () => Math.max(0, openedAt + resetMs - now())

    function setState(next) {
        if (next === state) return
        const from = state
        state = next
        onStateChange({ name, from, to: next })
    }

    function open() {
        openedAt = now()
        probing = false
        setState('open')
    }

    function tryAcquire() {
        if (state === 'open') {
            if (retryAfterMs() > 0) return false
            setState('half-open')
            probing = false
        }
        if (state === 'half-open') {
            if (probing) return false
            probing = true
            return true
        }
        return true
    }

    function recordSuccess() {
        if (state === 'open') return
        failures = 0
        probing = false
        setState('closed')
    }

    function recordFailure() {
        if (state === 'half-open') return open()
        if (state === 'closed' && ++failures >= failureThreshold) open()
    }

    function release() {
        if (state === 'half-open') probing = false
    }

    async function execute(task) {
        if (!tryAcquire()) throw new CircuitOpenError(name, retryAfterMs())
        try {
            const result = await task()
            recordSuccess()
            return result
        } catch (error) {
            if (isFailure(error)) recordFailure()
            else recordSuccess()
            throw error
        }
    }

    const snapshot = () => ({
        name,
        state,
        failures,
        retryAfterMs: state === 'open' ? retryAfterMs() : 0,
    })

    return { name, tryAcquire, recordSuccess, recordFailure, release, execute, snapshot }
}