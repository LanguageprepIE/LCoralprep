import { reserve, settle, admissionStore, admit, configuration, issueSession, MAX_INPUT_BYTES, MAX_OUTPUT_TOKENS,
    authorizePractice, grantFromRequest, issuePermission, permissionActive, permissionCookie, publicPolicy, readPermissionCookie,
    renewPermission, revokePermission, sessionFromHeader } from '../lib/ai-policy.js';

// Keep the existing Lambda-compatible endpoint and the existing Gemini model.
const MAX_BODY_BYTES = 1024 * 1024; // Whole prompt, including complete mocks and review context.
const UPSTREAM_TIMEOUT_MS = 45000;
// Operational diagnostics only: never log prompts, replies, provider bodies or keys.
const diagnostic = (reason) => console.warn(`[lcorals:gemini] ${reason}`);
const messages = {
    invalid: 'The practice request could not be read. Please try again.',
    large: 'This practice request is too large to send. Your answer has not been sent.',
    unavailable: 'AI practice is temporarily unavailable. Your answer is still on this page. Please try again later.',
    busy: 'AI practice is busy or its usage allowance has been reached. Your answer is still on this page. Please try again later.',
    timeout: 'The AI took too long to respond. Your answer is still on this page. Please try again.',
    response: 'The AI did not return a complete response. Your answer is still on this page. Please try again.'
};
const reply = (statusCode, code, message, extraHeaders = {}) => ({
    statusCode,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders },
    body: JSON.stringify({ error: { code, message } })
});

function validContents(contents) {
    if (!Array.isArray(contents) || contents.length !== 1) return false;
    const entry = contents[0];
    if (!entry || Array.isArray(entry) || typeof entry !== 'object' ||
        Object.keys(entry).some(key => key !== 'role' && key !== 'parts') ||
        (entry.role !== undefined && entry.role !== 'user') ||
        !Array.isArray(entry.parts) || entry.parts.length !== 1) return false;
    const part = entry.parts[0];
    return part && typeof part === 'object' && Object.keys(part).length === 1 &&
        typeof part.text === 'string' && Boolean(part.text.trim());
}

const header = (headers, name) => Object.entries(headers || {}).find(([key]) => key.toLowerCase() === name)?.[1];

async function handleEvent(event, env, deployContext) {
    if (event.httpMethod !== 'POST') return reply(405, 'METHOD', messages.invalid, { Allow: 'POST' });
    const contentType = Object.entries(event.headers || {}).find(([key]) => key.toLowerCase() === 'content-type')?.[1] || '';
    if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) return reply(415, 'CONTENT_TYPE', messages.invalid);
    if (typeof event.body !== 'string' || event.isBase64Encoded) return reply(400, 'INVALID_REQUEST', messages.invalid);
    if (Buffer.byteLength(event.body, 'utf8') > MAX_BODY_BYTES) return reply(413, 'REQUEST_TOO_LARGE', messages.large);
    let body;
    try { body = JSON.parse(event.body); } catch { return reply(400, 'INVALID_REQUEST', messages.invalid); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400, 'INVALID_REQUEST', messages.invalid);
    const config = configuration(env, deployContext);
    if (body.action === 'policy' && Object.keys(body).length === 1) {
        if (!config) return reply(503, 'UNAVAILABLE', messages.unavailable);
        return {
            statusCode: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
            body: JSON.stringify(publicPolicy(config))
        };
    }
    if (['session','permission','renew','withdraw'].includes(body.action)) {
        if (!config) return reply(503, 'UNAVAILABLE', messages.unavailable);
        const origin = header(event.headers,'origin');
        if (body.action !== 'session' && origin !== event.origin)
            return reply(403, 'AGE_RESTRICTED', messages.invalid);
        const respond = (value,cookie) => ({
            statusCode:200, headers:{'Content-Type':'application/json','Cache-Control':'no-store',
                ...(cookie ? {'Set-Cookie':cookie} : {})}, body:JSON.stringify(value)
        });
        if (body.action === 'session') {
            const session = issueSession(config,body);
            return session ? respond(session) : reply(403, 'AGE_RESTRICTED', messages.invalid);
        }
        if (body.action === 'permission') {
            const permission = issuePermission(config,body);
            return permission ? respond(permission.details,permission.cookie) : reply(403,'AGE_RESTRICTED',messages.invalid);
        }
        const withdrawing = body.action === 'withdraw';
        const proof = body.grant ?? readPermissionCookie(header(event.headers,'cookie'));
        const grant = grantFromRequest(config,proof,Date.now(),withdrawing);
        if (grant && (grant.mode === 'shared') !== Boolean(body.grant))
            return reply(403,'AGE_RESTRICTED',messages.invalid);
        if (!grant) return withdrawing ? respond({withdrawn:false},permissionCookie()) : reply(403,'AGE_REQUIRED',messages.invalid);
        try {
            const store = admissionStore(config.scope);
            if (withdrawing) {
                await revokePermission(store,grant);
                return respond({withdrawn:true},grant.mode === 'personal' ? permissionCookie() : undefined);
            }
            const access = await renewPermission(store,config,grant,body.pin);
            if (!access) return reply(403,'AGE_REQUIRED',messages.invalid);
            if (typeof access === 'string') return reply(access === 'PIN_RATE_LIMIT' ? 429 : 403,access,messages.invalid);
            return respond(access);
        } catch {
            diagnostic('permission_storage_unavailable');
            return reply(503,'UNAVAILABLE',messages.unavailable);
        }
    }
    if (Object.keys(body).length !== 1 || !validContents(body.contents))
        return reply(400, 'INVALID_REQUEST', messages.invalid);
    const prompt = body.contents[0].parts[0].text;
    if (Buffer.byteLength(prompt, 'utf8') > MAX_INPUT_BYTES) return reply(413, 'REQUEST_TOO_LARGE', messages.large);
    if (!config) return reply(503, 'UNAVAILABLE', messages.unavailable);
    const apiKey = env[config.provider === 'openai' ? 'OPENAI_API_KEY' : 'GEMINI_API_KEY'];
    if (!apiKey) return reply(503, 'UNAVAILABLE', messages.unavailable);
    const session = sessionFromHeader(config, header(event.headers, 'x-lcorals-session'));
    if (!session) return {
        ...reply(403, 'AGE_REQUIRED', 'Please confirm access before sending an answer.'),
        body: JSON.stringify({ error: { code: 'AGE_REQUIRED' }, policy: publicPolicy(config) })
    };
    try {
        const store = admissionStore(config.scope);
        if (!await authorizePractice(store,session)) return reply(403,'AGE_REQUIRED',messages.invalid);
        if (config.monthly) {
            return await meteredPractice(store,config,session,prompt,body.contents,apiKey);
        }
        const denied = await admit(store, config, session);
        if (denied) return reply(429, denied, messages.busy);
        if (!await permissionActive(store,session)) return reply(403,'AGE_REQUIRED',messages.invalid);
    } catch {
        diagnostic('admission_unavailable');
        return reply(503, 'UNAVAILABLE', messages.unavailable);
    }
    return config.provider === 'openai' ? requestOpenAI(prompt, apiKey) : requestGemini(body.contents, apiKey);
}

// Retry only a known, unbilled rejection. Ambiguous timeouts and 5xx
// never trigger duplicate model calls. Shared tokens are consumed just once.
async function meteredPractice(store,config,session,prompt,contents,apiKey) {
    const start=Date.now();
    for(let attempt=0;attempt<2;attempt++) {
        const ticket=await reserve(store,config,session,Buffer.byteLength(prompt,'utf8'));
        if(typeof ticket==='string') {
            if(ticket==='CAPACITY_BUSY' && !attempt && Date.now()-start<8000) {
                // Stagger one additional wave while leaving time for a complete response.
                await new Promise(resolve=>setTimeout(resolve,Math.max(150,7000+Math.random()*1300-(Date.now()-start))));
                continue;
            }
            return reply(429,ticket,messages.busy,{'Retry-After':ticket==='CAPACITY_BUSY'?'5':'60'});
        }
        let response;
        const meter={notBilled:true};
        try {
            if(!await permissionActive(store,session) || Date.now()>=session.expiresAt)
                return reply(403,'AGE_REQUIRED',messages.invalid);
            if(Date.now()-start>11500 || Date.now()-ticket.at>5000)
                return reply(429,'CAPACITY_BUSY',messages.busy);
            meter.notBilled=false;
            response=ticket.gemini ? await requestGemini(contents,apiKey) :
                await requestOpenAI(prompt,apiKey,meter,Math.min(UPSTREAM_TIMEOUT_MS,49000-(Date.now()-start)));
        } finally {
            try {
                if(!await settle(store,ticket,meter.usage,meter.notBilled)) diagnostic('meter_unconfirmed');
            } catch { diagnostic('meter_reservation_retained'); }
        }
        if(!attempt && meter.retry && Date.now()-start+meter.retry<8000) {
            await new Promise(resolve=>setTimeout(resolve,meter.retry));
            continue;
        }
        return response;
    }
}

async function requestGemini(contents, apiKey) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
        const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ contents, generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS, thinkingConfig: { thinkingLevel: 'MINIMAL' } } }),
            signal: controller.signal
        });
        // Never relay provider errors, billing details, URLs or stack traces.
        if (!response.ok) {
            diagnostic(`upstream_http_${[400,401,402,403,429].includes(response.status) ? response.status : response.status >= 500 ? '5xx' : 'other'}`);
            if (response.status === 429) return reply(429, 'BUSY', messages.busy);
            if (response.status === 401 || response.status === 403 || response.status === 402) return reply(503, 'UNAVAILABLE', messages.unavailable);
            return reply(response.status >= 500 ? 503 : 502, 'UPSTREAM_ERROR', messages.unavailable);
        }
        let data;
        try { data = await response.json(); } catch (error) {
            if (controller.signal.aborted) throw error;
            diagnostic('upstream_json_parse');
            return reply(502, 'INVALID_RESPONSE', messages.response);
        }
        const candidate = data?.candidates?.[0];
        const parts = candidate?.content?.parts;
        if (!Array.isArray(data?.candidates) || data?.error || data?.promptFeedback?.blockReason ||
            (candidate?.finishReason && candidate.finishReason !== 'STOP') ||
            !Array.isArray(parts) || !parts.length ||
            parts.some(part => typeof part?.text !== 'string') || !parts.map(part => part.text).join('').trim()) {
            const reason = data?.promptFeedback?.blockReason ? 'prompt_blocked'
                : candidate?.finishReason && candidate.finishReason !== 'STOP' ?
                    (['MAX_TOKENS','SAFETY','RECITATION','OTHER'].includes(candidate.finishReason) ? `finish_${candidate.finishReason.toLowerCase()}` : 'finish_unexpected')
                : 'upstream_shape';
            diagnostic(reason);
            return reply(502, 'INVALID_RESPONSE', messages.response);
        }
        return {
            statusCode: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-LCorals-Provider': 'gemini' },
            // Keep the caller contract; concatenate text parts without changing their text.
            body: JSON.stringify({ candidates: [{ content: { parts: [{ text: parts.map(part => part.text).join('') }] } }] })
        };
    } catch {
        diagnostic(controller.signal.aborted ? 'upstream_timeout' : 'upstream_network');
        return controller.signal.aborted ? reply(504, 'TIMEOUT', messages.timeout) : reply(503, 'UNAVAILABLE', messages.unavailable);
    } finally {
        clearTimeout(timer);
    }
}

// Inline moderation is returned by Responses with no extra API call.
function classifyModeration(result) {
    if (result?.type !== 'moderation_result' || typeof result.categories !== 'object' ||
        !result.categories || Array.isArray(result.categories)) return 'unavailable';
    const c=result.categories;
    // Block only high-risk categories. Sensitive educational subjects remain available.
    if (c['self-harm/intent'] || c['self-harm/instructions']) return 'support';
    if (c['sexual/minors'] || c['illicit/violent']) return 'blocked';
    return 'ok';
}

async function requestOpenAI(prompt, apiKey, meter={}, timeout=UPSTREAM_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
        const response = await fetch('https://api.openai.com/v1/responses', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({ model: 'gpt-6-luna', input: prompt,
                max_output_tokens: MAX_OUTPUT_TOKENS,
                reasoning: { effort: 'low' }, service_tier: 'default', store: false,
                moderation: { model: 'omni-moderation-latest' } }),
            signal: controller.signal
        });
        if (!response.ok) {
            meter.notBilled=[400,401,402,403,429].includes(response.status);
            diagnostic(`openai_http_${response.status === 429 ? '429' : [401,402,403].includes(response.status) ? 'auth' : response.status >= 500 ? '5xx' : 'other'}`);
            if (response.status === 429) {
                let errorCode = '';
                try {
                    const upstream = await response.json();
                    errorCode = String(upstream?.error?.code || upstream?.error?.type || '');
                } catch (error) {
                    if (controller.signal.aborted) throw error;
                }
                const quotaCodes = new Set(['insufficient_quota','credit_balance_exhausted','organization_usage_limit_exceeded','organization_spend_limit_exceeded','project_spend_limit_exceeded']);
                const classification = quotaCodes.has(errorCode) ? 'OPENAI_QUOTA' : ['rate_limit_exceeded','rate_limit_error','slow_down'].includes(errorCode) ? 'OPENAI_RATE_LIMIT' : 'OPENAI_RATE_UNKNOWN';
                diagnostic('openai_429_' + classification.toLowerCase());
                const retryAfter=response.headers?.get?.('retry-after');
                const wait=retryAfter ? Number(retryAfter)*1000 : 1600;
                if(classification==='OPENAI_RATE_LIMIT' && Number.isFinite(wait) && wait>=0)
                    meter.retry=Math.max(1000,wait)+Math.random()*700;
                return reply(429, classification, messages.busy);
            }
            if ([401,402,403].includes(response.status)) return reply(503, `OPENAI_HTTP_${response.status}`, messages.unavailable);
            return reply(response.status >= 500 ? 503 : 502, 'UPSTREAM_ERROR', messages.unavailable);
        }
        let data;
        try { data = await response.json(); } catch (error) {
            if (controller.signal.aborted) throw error;
            return reply(502, 'INVALID_RESPONSE', messages.response);
        }
        meter.usage=data?.usage;
        // An input safety decision takes priority even if generation was incomplete.
        const inputSafety = classifyModeration(data?.moderation?.input);
        if (inputSafety === 'support')
            return reply(422, 'SAFETY_SUPPORT', 'This response needs human support, not automated language grading.');
        if (inputSafety === 'blocked')
            return reply(422, 'SAFETY_BLOCKED', 'This content cannot be displayed as language practice.');
        // Do not return partial JSON or feedback when token limits are reached.
        const output = data?.output;
        const texts = Array.isArray(output) ? output.flatMap(item =>
            item?.type === 'message' && Array.isArray(item.content) ?
                item.content.filter(part => part?.type === 'output_text' && typeof part.text === 'string').map(part => part.text) : []) : [];
        if (data?.status !== 'completed' || !texts.length || !texts.join('').trim()) {
            diagnostic('openai_incomplete');
            return reply(502, 'INVALID_RESPONSE', messages.response);
        }
        const outputText = texts.join('');
        const outputSafety = classifyModeration(data?.moderation?.output);
        if (inputSafety === 'unavailable' || outputSafety === 'unavailable')
            return reply(503, 'SAFETY_UNAVAILABLE', messages.unavailable);
        if (outputSafety !== 'ok')
            return reply(422, 'SAFETY_BLOCKED', 'This content cannot be displayed as language practice.');
        const advice = Boolean(data?.moderation?.input?.categories?.['self-harm']);
        return { statusCode: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-LCorals-Provider': 'openai-luna' },
            body: JSON.stringify({ candidates: [{ content: { parts: [{ text: outputText }] } }], ...(advice ? { safety_advisory: 'wellbeing' } : {}) }) };
    } catch {
        diagnostic(controller.signal.aborted ? 'openai_timeout' : 'openai_network');
        return controller.signal.aborted ? reply(504, 'OPENAI_TIMEOUT', messages.timeout) : reply(503, 'OPENAI_NETWORK', messages.unavailable);
    } finally { clearTimeout(timer); }
}

export default async function gemini(request, context) {
    const length = Number(request.headers.get('content-length'));
    if (length > MAX_BODY_BYTES) {
        const response = reply(413, 'REQUEST_TOO_LARGE', messages.large);
        return new Response(response.body, { status: response.statusCode, headers: response.headers });
    }
    const env = Object.fromEntries(['LCORALS_AI_CONFIG', 'LCORALS_AI_SESSION_SECRET', 'OPENAI_API_KEY', 'GEMINI_API_KEY']
        .map(name => [name, globalThis.Netlify?.env?.get(name) ?? process.env[name]]));
    const event = {
        httpMethod: request.method, origin:new URL(request.url).origin, headers: Object.fromEntries(request.headers),
        body: request.method === 'POST' ? await request.text() : undefined
    };
    const response = await handleEvent(event, env, context.deploy.context);
    return new Response(response.body, { status: response.statusCode, headers: response.headers });
}
