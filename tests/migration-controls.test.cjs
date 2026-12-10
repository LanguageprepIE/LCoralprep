const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const deployed = (policy, env, context = 'deploy-preview') => policy.configuration(env, context);
const modules = import('../netlify/lib/ai-policy.js');
const configured = (provider = 'openai', scope = 'preview', overrides = {}) => ({
    LCORALS_AI_SESSION_SECRET: 'x'.repeat(43),
    LCORALS_AI_CONFIG: JSON.stringify({
        provider, scope, budgetMicros: 90000, minuteRequests: 18, minorAccess: 'synthetic', ...overrides
    })
});
const grant = (policy, config, args = { age:'adult' }) => policy.issueSession(config, { action:'session', ...args });
function sharedStore() {
    const keys = new Set();
    // Independent store handles interleave reads and writes over the same
    // backing set, matching the documented atomic create contract.
    return () => ({
        async getMetadata(key) {
            await new Promise(setImmediate);
            return keys.has(key) ? {} : null;
        },
        async set(key, value, options) {
            assert.equal(value, '1');
            assert.deepEqual(options, {onlyIfNew:true});
            await new Promise(setImmediate);
            if (keys.has(key)) return {modified:false};
            keys.add(key);
            return {modified:true};
        }
    });
}
test('signed session requires active guardian confirmation and expires server-side', async () => {
    const policy = await modules;
    const config = deployed(policy,configured());
    const fine = {age:'16-17', guardian:true, notice:policy.publicPolicy(config).notice};
    for (const a of [{age:'under-16'}, {age:'16-17'}, {...fine,guardian:false}, {...fine,notice:'old'}, {...fine,name:'fictional'}])
        assert.equal(grant(policy,config,a),null);
    const issued = grant(policy,config,fine);
    assert.equal(policy.sessionFromHeader(config,issued.token).age,'16-17');
    assert.equal(policy.sessionFromHeader(config,issued.token,issued.expiresAt),null);
    assert.equal(policy.sessionFromHeader(config,issued.token.slice(0,-1)+(issued.token.endsWith('a')?'b':'a')),null);
    assert.equal(grant(policy,deployed(policy,configured('openai','production'),'production'),fine),null);
    assert.equal(grant(policy,deployed(policy,configured('gemini')),fine),null);
});
test('provider configuration is explicit, independent by scope and invalidates old grants on manual reversal', async () => {
    const policy = await modules;
    assert.equal(policy.configuration({}),null);
    assert.equal(deployed(policy,configured('other')),null);
    const openai = deployed(policy,configured());
    const gemini = deployed(policy,configured('gemini'));
    const production = deployed(policy,configured('openai','production'),'production');
    const token = grant(policy,openai).token;
    assert.equal(policy.sessionFromHeader(gemini,token),null);
    assert.equal(policy.sessionFromHeader(production,token),null);
    assert.equal(policy.sessionFromHeader(gemini,grant(policy,gemini).token).provider,'gemini');
});
test('independent instances reserve exactly two affordable calls and continue counting after provider reversal', async () => {
    const policy = await modules;
    const config = deployed(policy,configured());
    const store = sharedStore();
    const session = policy.sessionFromHeader(config,grant(policy,config).token);
    const outcomes = await Promise.all(Array.from({length:8},()=>policy.admit(store(),config,session)));
    assert.equal(outcomes.filter(value=>value===null).length,2);
    assert.equal(outcomes.filter(value=>value==='BUDGET_EXHAUSTED').length,6);
    const gemini = deployed(policy,configured('gemini'));
    const replacement = policy.sessionFromHeader(gemini,grant(policy,gemini).token);
    assert.equal(await policy.admit(store(),gemini,replacement),'BUDGET_EXHAUSTED');
});
test('a global burst cap wins across sessions, and storage failure admits no requests', async () => {
    const policy = await modules;
    const config = deployed(policy,configured('openai','preview',{budgetMicros:450000,minuteRequests:2}));
    const store = sharedStore();
    const sessions = Array.from({length:6},()=>policy.sessionFromHeader(config,grant(policy,config).token));
    const outcomes = await Promise.all(sessions.map(session=>policy.admit(store(),config,session)));
    assert.equal(outcomes.filter(value=>value===null).length,2);
    assert.equal(outcomes.filter(value=>value==='LOCAL_RATE_LIMIT').length,4);
    await assert.rejects(policy.admit({getMetadata:()=>{throw Error('store unavailable');}},config,sessions[0]),/store unavailable/);
});

const jsdomPath = process.env.LCORALS_JSDOM_PATH;
test('guardian dialogue blocks under 16 and only sends practice after confirmation', {skip:!jsdomPath}, async () => {
    const {JSDOM} = require(jsdomPath);
    const dom = new JSDOM('<button>Start</button>',{url:'https://example.test',runScripts:'outside-only'});
    const win = dom.window;
    const calls = [];
    win.fetch = async (_url,init)=>{
        const body = JSON.parse(init.body);
        calls.push(body);
        if (body.action === 'policy') return {ok:true,json:async()=>({provider:'openai',scope:'preview',minorAccess:true,notice:'work08-v1'})};
        if (body.action === 'session') return {ok:true,json:async()=>({token:'fictional',expiresAt:Date.now()+60000})};
        assert.equal(init.headers['X-LCorals-Session'],'fictional');
        return {ok:true,json:async()=>({candidates:[{content:{parts:[{text:'Fictional feedback'}]}}]})};
    };
    win.eval(fs.readFileSync('security.js','utf8')+'\nwindow.security = LCSecurity;');
    try {
        const pending = win.security.request('Fictional learner answer');
        await new Promise(setImmediate);
        const byLabel = name=>[...win.document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent===name);
        byLabel('Under 16').click();
        assert.equal(calls.length,1);
        byLabel('16 or 17').click();
        assert.match(win.document.querySelector('h2').textContent,/parent or legal guardian/);
        const submit = byLabel('Confirm and return to the learner');
        assert.ok(submit.disabled);
        const checkbox = win.document.querySelector('[role=dialog] input');
        checkbox.click();
        submit.click();
        assert.equal(await pending,'Fictional feedback');
        assert.deepEqual(calls[1],{action:'session',age:'16-17',guardian:true,notice:'work08-v1'});
        assert.ok(calls[2].contents);
        assert.equal(await win.security.request('Second fictional answer'),'Fictional feedback');
        assert.equal(calls.length,4);
    } finally {win.close();}
});

test('deployed handler contract switches providers and closes on a shared budget with the real Blobs SDK', async () => {
    const {setEnvironmentContext} = await import('@netlify/blobs');
    const {default:handle} = await import('../netlify/functions/gemini.js');
    const keys = new Set();
    const suppliers = [];
    let config = configured('openai','preview',{budgetMicros:270000});
    const priorFetch = global.fetch;
    const priorNetlify = global.Netlify;
    const runtime = new Map();
    global.Netlify = {env:{set:(name,value)=>runtime.set(name,value),get:name=>runtime.get(name) ?? ({
        ...config,OPENAI_API_KEY:'synthetic-test-openai',GEMINI_API_KEY:'synthetic-test-gemini'
    })[name]}};
    setEnvironmentContext({
        siteID:'fictional-site', token:'fictional-storage-token',
        edgeURL:'https://edge.fixture.invalid', uncachedEdgeURL:'https://strong.fixture.invalid'
    });
    global.fetch = async (url,init) => {
        const target = new URL(url);
        if (target.hostname.endsWith('.fixture.invalid')) {
            assert.equal(target.hostname,'strong.fixture.invalid');
            if (init.method.toUpperCase()==='HEAD') return new Response(null,{status:keys.has(target.pathname)?200:404});
            assert.equal(init.method.toUpperCase(),'PUT');
            assert.equal(new Headers(init.headers).get('if-none-match'),'*');
            if (keys.has(target.pathname)) return new Response(null,{status:412});
            keys.add(target.pathname);
            return new Response(null,{status:200});
        }
        suppliers.push(target.hostname);
        if(target.hostname==='api.openai.com') {
            const mod={type:'moderation_result',categories:{}};
            return Response.json({status:'completed',moderation:{input:mod,output:mod},
                output:[{type:'message',content:[{type:'output_text',text:'Test Luna'}]}]});
        }
        return Response.json({candidates:[{content:{parts:[{text:'Test Gemini'}]}}]});
    };
    function post(body,token,context='deploy-preview') {
        return handle(new Request('https://example.test/.netlify/functions/gemini',{
            method:'POST',headers:{'Content-Type':'application/json',...(token?{'X-LCorals-Session':token}:{})},
            body:JSON.stringify(body)
        }),{deploy:{context}});
    }
    const answer={contents:[{parts:[{text:'A fictional answer.'}]}]};
    try {
        assert.equal((await post({action:'policy'},null,'production')).status,503);
        assert.equal((await post(answer)).status,403);
        const adult={action:'session',age:'adult'};
        const luna=(await (await post(adult)).json()).token;
        assert.equal((await post(answer,luna)).headers.get('X-LCorals-Provider'),'openai-luna');
        config=configured('gemini','preview',{budgetMicros:270000});
        assert.equal((await post(answer,luna)).status,403);
        const gemini=(await (await post(adult)).json()).token;
        assert.equal((await post(answer,gemini)).headers.get('X-LCorals-Provider'),'gemini');
        const closed=await post(answer,gemini);
        assert.equal(closed.status,429);
        assert.equal((await closed.json()).error.code,'BUDGET_EXHAUSTED');
        assert.deepEqual(suppliers,['api.openai.com','generativelanguage.googleapis.com']);
    } finally {
        global.fetch=priorFetch;
        global.Netlify=priorNetlify;
    }
});
