import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { getStore } from '@netlify/blobs';

export const MAX_INPUT_BYTES = 48000;
export const MAX_OUTPUT_TOKENS = 3000;
// Every unit is USD 0.045. Reserve one for Luna and five for Gemini.
// Gemini's extra headroom covers the published model output ceiling even
// if hidden reasoning is accounted for separately from visible output.
export const RESERVATION_MICROS = 45000;
const SESSION_MS = 30 * 60_000;
const MINUTE_MS = 60_000;
const SESSION_REQUESTS = 32;
const CLAIM_ATTEMPTS = 10;
const NOTICE_VERSION = 'work08-v1';
const previewPolicy = { provider:'openai', scope:'preview', budgetMicros:945000, minuteRequests:18, minorAccess:'synthetic' };

export function configuration(env, deployContext) {
    try {
        const scopeForDeploy = { 'deploy-preview':'preview', production:'production' }[deployContext];
        if (!scopeForDeploy) return null;
        const configured = Boolean(env.LCORALS_AI_CONFIG?.trim());
        const config = configured ? JSON.parse(env.LCORALS_AI_CONFIG) : (scopeForDeploy === 'preview' ? previewPolicy : null);
        if (!config) return null;
        // A synthetic-only preview can derive a domain-separated signer from
        // its existing key. A managed deployment requires a separate secret.
        const secret = env.LCORALS_AI_SESSION_SECRET || (!configured && config.scope === 'preview' && env.OPENAI_API_KEY
            ? createHmac('sha256', env.OPENAI_API_KEY).update('lcorals/work08/preview/session-signing/v1').digest('base64url')
            : null);
        const { provider, scope, budgetMicros, minuteRequests, minorAccess } = config;
        if (!['openai','gemini'].includes(provider) || !['preview','production'].includes(scope) ||
            scope !== scopeForDeploy ||
            !Number.isSafeInteger(budgetMicros) || budgetMicros < 0 ||
            budgetMicros > RESERVATION_MICROS * 10000 ||
            !Number.isSafeInteger(minuteRequests) || minuteRequests < 1 || minuteRequests > 120 ||
            typeof secret !== 'string' || secret.length < 43) return null;
        return { provider, scope, budgetMicros, minuteRequests, minorAccess: provider === 'openai' &&
            (scope === 'preview' ? minorAccess === 'synthetic' : minorAccess === 'approved'),
            secret };
    } catch {
        return null;
    }
}

const sign = (payload, secret) => createHmac('sha256', secret).update(payload).digest('base64url');

export function issueSession(config, body, now = Date.now()) {
    const keys = Object.keys(body).sort().join(',');
    const adult = keys === 'action,age' && body.age === 'adult';
    const guardian = keys === 'action,age,guardian,notice' && body.age === '16-17' &&
        body.guardian === true && body.notice === NOTICE_VERSION && config.minorAccess;
    if (!adult && !guardian) return null;
    const expiresAt = now + SESSION_MS;
    const id = randomBytes(16).toString('base64url');
    const payload = Buffer.from(JSON.stringify({
        id, age: adult ? 'adult' : '16-17', expiresAt, provider: config.provider, scope: config.scope, notice: NOTICE_VERSION
    })).toString('base64url');
    return { token: payload + '.' + sign(payload, config.secret), expiresAt };
}

export function sessionFromHeader(config, value, now = Date.now()) {
    if (typeof value !== 'string' || value.length > 512 || !/^[\w-]+\.[\w-]{43}$/.test(value)) return null;
    const [payload, signature] = value.split('.');
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(payload, config.secret)))) return null;
    try {
        const session = JSON.parse(Buffer.from(payload, 'base64url').toString());
        if (!Number.isSafeInteger(session.expiresAt) || session.expiresAt <= now ||
            session.provider !== config.provider || session.scope !== config.scope || session.notice !== NOTICE_VERSION ||
            !/^[\w-]{22}$/.test(session.id) ||
            !(session.age === 'adult' || (session.age === '16-17' && config.minorAccess))) return null;
        return session;
    } catch {
        return null;
    }
}

export const publicPolicy = config => ({
    provider: config.provider, scope: config.scope, minorAccess: config.minorAccess, notice: NOTICE_VERSION
});

export function admissionStore(scope) {
    // Scope separation persists across redeploys and provider switches.
    return getStore({ name: 'lcorals-ai-admission-v1-' + scope, consistency: 'strong' });
}

async function claim(store, prefix, capacity) {
    // Slots form an immutable contiguous prefix. A strongly consistent read
    // locates the boundary; onlyIfNew assigns that slot to at most one caller.
    let lower = 0;
    for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt++) {
        let upper = capacity;
        while (lower < upper) {
            const index = Math.floor((lower + upper) / 2);
            const entry = await store.getMetadata(prefix + '/' + index, { consistency: 'strong' });
            if (entry === null) upper = index;
            else lower = index + 1;
        }
        if (lower >= capacity) return false;
        const { modified } = await store.set(prefix + '/' + lower, '1', { onlyIfNew: true });
        if (modified === true) return true;
        if (modified !== false) throw Error('Unknown claim result');
        lower++;
    }
    throw Error('Admission claim contended');
}

export async function admit(store, config, session, now = Date.now()) {
    const units = Math.floor(config.budgetMicros / RESERVATION_MICROS);
    const required = config.provider === 'gemini' ? 5 : 1;
    if (units < required) return 'BUDGET_EXHAUSTED';
    // The namespace is constant. Changing a budget never clears past slots.
    // Per-window limits remain fixed while a deployment is serving requests.
    const minute = Math.floor(now / MINUTE_MS);
    if (!await claim(store, 'rate/' + minute, config.minuteRequests)) return 'LOCAL_RATE_LIMIT';
    const expiry = Math.floor(session.expiresAt / MINUTE_MS);
    if (!await claim(store, 'session/' + expiry + '/' + session.id, SESSION_REQUESTS)) return 'SESSION_LIMIT';
    for (let slot = 0; slot < required; slot++) {
        if (!await claim(store, 'budget', units)) return 'BUDGET_EXHAUSTED';
    }
    // Never start an upstream call after the reservation window or session expires.
    // Partial and uncertain reservations are deliberately spent and never reused.
    const admittedAt = Date.now();
    if (admittedAt >= session.expiresAt || Math.floor(admittedAt / MINUTE_MS) !== minute) return 'LOCAL_RATE_LIMIT';
    return null;
}
