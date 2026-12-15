import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
export { reserve, settle } from './capacity.js';
import { getStore } from '@netlify/blobs';

export const MAX_INPUT_BYTES = 48000;
export const MAX_OUTPUT_TOKENS = 3000;
// Every unit is USD 0.045. Reserve one for Luna and five for Gemini.
// Gemini's extra headroom covers the published model output ceiling even
// if hidden reasoning is accounted for separately from visible output.
export const RESERVATION_MICROS = 45000;
const SESSION_MS = 60 * 60_000;
const MINUTE_MS = 60_000;
const SESSION_REQUESTS = 32;
const CLAIM_ATTEMPTS = 10;
const NOTICE_VERSION = 'work08-v2';
const ACCESS_MS = 10 * MINUTE_MS;
const SHARED_ACCESS_MS = 2 * MINUTE_MS;
const PERSONAL_MS = 30 * 24 * 60 * MINUTE_MS;
const SHARED_MS = 120 * MINUTE_MS;
const PERMISSION_COOKIE = '__Host-lcorals-permission';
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
            !Number.isSafeInteger(minuteRequests) || minuteRequests < 1 || minuteRequests > 500 ||
            typeof secret !== 'string' || secret.length < 43) return null;
        return { provider, scope, budgetMicros, minuteRequests, monthly:scope==='production'||!configured||config.monthly===true, minorAccess: provider === 'openai' &&
            (scope === 'preview' ? minorAccess === 'synthetic' : minorAccess === 'approved'),
            secret };
    } catch {
        return null;
    }
}

const sign = (payload, secret) => createHmac('sha256', secret).update(payload).digest('base64url');

function signed(config, fields) {
    const payload = Buffer.from(JSON.stringify({ provider:config.provider, scope:config.scope, notice:NOTICE_VERSION, ...fields })).toString('base64url');
    return payload + '.' + sign(payload, config.secret);
}

function unpack(config, value, now, withdrawing = false) {
    if (typeof value !== 'string' || value.length > 768 || !/^[\w-]+\.[\w-]{43}$/.test(value)) return null;
    const [payload, signature] = value.split('.');
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(payload, config.secret)))) return null;
    try {
        const result = JSON.parse(Buffer.from(payload, 'base64url').toString());
        if (!Number.isSafeInteger(result.expiresAt) || result.expiresAt <= now || result.scope !== config.scope ||
            !/^[\w-]{22}$/.test(result.id) ||
            (!withdrawing && (result.provider !== config.provider || result.notice !== NOTICE_VERSION))) return null;
        return result;
    } catch {
        return null;
    }
}

const nonce = () => randomBytes(16).toString('base64url');

export function issueSession(config, body, now = Date.now()) {
    if (Object.keys(body).sort().join(',') !== 'action,age' || body.age !== 'adult') return null;
    const expiresAt = now + SESSION_MS;
    return { token:signed(config,{type:'access',age:'adult',id:nonce(),expiresAt}), expiresAt };
}

export function sessionFromHeader(config, value, now = Date.now()) {
    const session = unpack(config, value, now);
    if (session?.type !== 'access') return null;
    if (session.age === 'adult') return session;
    return session.age === '16-17' && config.minorAccess && session.permission ? session : null;
}

export function grantFromRequest(config, value, now = Date.now(), withdrawing = false) {
    const grant = unpack(config, value, now, withdrawing);
    if (grant?.type !== 'permission' || (!withdrawing && !config.minorAccess)) return null;
    return grant;
}

function minorAccess(config, grant, now) {
    const expiresAt = Math.min(grant.expiresAt, now + (grant.mode === 'shared' ? SHARED_ACCESS_MS : ACCESS_MS));
    return {
        token:signed(config,{type:'access',age:'16-17',id:nonce(),permission:grant.id,permissionExpiry:grant.expiresAt,mode:grant.mode,expiresAt}),
        expiresAt, permissionExpiresAt:grant.expiresAt
    };
}

function pinDigest(config, id, pin) {
    return sign('shared-pin:' + id + ':' + pin, config.secret);
}

export function issuePermission(config, body, now = Date.now()) {
    if (!config.minorAccess || Object.keys(body).sort().join(',') !== 'action,age,device,guardian,notice' ||
        body.age !== '16-17' || body.guardian !== true || body.notice !== NOTICE_VERSION ||
        !['personal','shared'].includes(body.device)) return null;
    const mode = body.device;
    const id = nonce();
    const expiresAt = now + (mode === 'shared' ? SHARED_MS : PERSONAL_MS);
    const pin = mode === 'shared' ? String(randomInt(1_000_000)).padStart(6,'0') : null;
    const grant = {type:'permission',id,mode,expiresAt,...(pin ? {pinDigest:pinDigest(config,id,pin)} : {})};
    const proof = signed(config, grant);
    const details = { mode, permissionExpiresAt:expiresAt };
    return mode === 'shared' ? {
        details:{...details, grant:proof, pin}
    } : {
        details:{...details, ...minorAccess(config,grant,now)}, cookie:permissionCookie(proof)
    };
}

export function readPermissionCookie(cookies) {
    const prefix = PERMISSION_COOKIE + '=';
    return cookies?.split(';').map(field=>field.trim()).find(field=>field.startsWith(prefix))?.slice(prefix.length);
}

export function permissionCookie(value = '') {
    return PERMISSION_COOKIE + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=' + (value ? PERSONAL_MS / 1000 : 0);
}

const expiryBucket = expiresAt => Math.floor(expiresAt / MINUTE_MS);
const revokedKey = (id,expiresAt) => 'revoked/' + expiryBucket(expiresAt) + '/' + id;

export async function revokePermission(store, grant) {
    const {modified} = await store.set(revokedKey(grant.id,grant.expiresAt), '1', {onlyIfNew:true});
    if (typeof modified !== 'boolean') throw Error('Unknown revocation result');
}

export async function renewPermission(store, config, grant, pin, now = Date.now()) {
    if (await store.getMetadata(revokedKey(grant.id,grant.expiresAt)) !== null) return null;
    if (grant.mode === 'shared') {
        if (typeof pin !== 'string' || !/^\d{6}$/.test(pin)) return null;
        const bucket='unlock/' + Math.floor(now / MINUTE_MS) + '/' + grant.id;
        const correct=timingSafeEqual(Buffer.from(grant.pinDigest),Buffer.from(pinDigest(config,grant.id,pin)));
        if (!correct || !config.monthly) {
            if (!await claim(store,bucket,8)) return 'PIN_RATE_LIMIT';
            if (!correct) return 'PIN_INVALID';
        } else if (await store.getMetadata(bucket+'/7')!==null) return 'PIN_RATE_LIMIT';
    }
    return minorAccess(config,grant,now);
}

export async function permissionActive(store, session) {
    return session.age === 'adult' || await store.getMetadata(revokedKey(session.permission,session.permissionExpiry)) === null;
}

export async function authorizePractice(store, session) {
    if (!await permissionActive(store,session)) return false;
    if (session.mode !== 'shared') return true;
    const {modified} = await store.set('used/' + expiryBucket(session.expiresAt) + '/' + session.id, '1', {onlyIfNew:true});
    return modified === true;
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
    const quota = session.permission ? 'session/' + (Math.floor(now / SESSION_MS) * (SESSION_MS / MINUTE_MS)) + '/' + session.permission
        : 'session/' + expiry + '/' + session.id;
    if (!await claim(store, quota, SESSION_REQUESTS)) return 'SESSION_LIMIT';
    for (let slot = 0; slot < required; slot++) {
        if (!await claim(store, 'budget', units)) return 'BUDGET_EXHAUSTED';
    }
    // Never start an upstream call after the reservation window or session expires.
    // Partial and uncertain reservations are deliberately spent and never reused.
    const admittedAt = Date.now();
    if (admittedAt >= session.expiresAt || Math.floor(admittedAt / MINUTE_MS) !== minute) return 'LOCAL_RATE_LIMIT';
    return null;
}
