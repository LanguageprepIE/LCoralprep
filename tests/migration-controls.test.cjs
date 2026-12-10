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
test('personal permission lasts 30 days while access expires, renews and can be withdrawn', async () => {
    const policy = await modules;
    const config = deployed(policy,configured());
    const now=Date.now();
    const body={action:'permission',age:'16-17',guardian:true,device:'personal',notice:policy.publicPolicy(config).notice};
    for (const denied of [{...body,age:'under-16'},{...body,guardian:false},{...body,name:'unused'},{...body,notice:'old'}])
        assert.equal(policy.issuePermission(config,denied,now),null);
    assert.equal(policy.issuePermission(deployed(policy,configured('openai','production'),'production'),body,now),null);
    assert.equal(policy.issuePermission(deployed(policy,configured('gemini')),body,now),null);
    assert.equal(grant(policy,config,{age:'16-17',guardian:true,notice:body.notice}),null);
    const issued=policy.issuePermission(config,body,now);
    assert.match(issued.cookie,/Secure; HttpOnly; SameSite=Strict; Max-Age=2592000/);
    const proof=policy.readPermissionCookie(issued.cookie);
    const parent=policy.grantFromRequest(config,proof,now);
    assert.equal(parent.expiresAt-now,30*86400_000);
    assert.equal(issued.details.expiresAt-now,600_000);
    assert.equal(policy.sessionFromHeader(config,issued.details.token,now+600_000),null);
    assert.equal(policy.grantFromRequest(config,proof,parent.expiresAt),null);
    const store=sharedStore();
    const later=await policy.renewPermission(store(),config,parent,null,parent.expiresAt-5000);
    assert.equal(later.expiresAt,parent.expiresAt);
    const session=policy.sessionFromHeader(config,later.token,parent.expiresAt-5000);
    assert.equal(await policy.authorizePractice(store(),session),true);
    await policy.revokePermission(store(),parent);
    assert.equal(await policy.authorizePractice(store(),session),false);
    assert.equal(await policy.renewPermission(store(),config,parent,null,now+600_000),null);
});

test('shared permission requires a fresh PIN and permits only one use across instances', async () => {
    const policy=await modules, config=deployed(policy,configured()), now=Date.now();
    const body={action:'permission',age:'16-17',guardian:true,device:'shared',notice:policy.publicPolicy(config).notice};
    const issued=policy.issuePermission(config,body,now);
    assert.equal(issued.cookie,undefined);
    assert.equal(issued.details.token,undefined);
    assert.equal(issued.details.permissionExpiresAt-now,7200_000);
    const proof=issued.details.grant, pin=issued.details.pin;
    const parent=policy.grantFromRequest(config,proof,now);
    const store=sharedStore();
    assert.equal(await policy.renewPermission(store(),config,parent,null,now),null);
    const incorrect=pin==='000000'?'999999':'000000';
    assert.equal(await policy.renewPermission(store(),config,parent,incorrect,now),'PIN_INVALID');
    const renewed=await policy.renewPermission(store(),config,parent,pin,now);
    assert.equal(renewed.expiresAt-now,120_000);
    const session=policy.sessionFromHeader(config,renewed.token,now);
    const outcomes=await Promise.all([policy.authorizePractice(store(),session),policy.authorizePractice(store(),session)]);
    assert.equal(outcomes.filter(Boolean).length,1);
    for (let i=0;i<6;i++) assert.equal(await policy.renewPermission(store(),config,parent,incorrect,now),'PIN_INVALID');
    assert.equal(await policy.renewPermission(store(),config,parent,pin,now),'PIN_RATE_LIMIT');
    await policy.revokePermission(store(),parent);
    assert.equal(await policy.renewPermission(store(),config,parent,pin,now+60_000),null);
    assert.equal(policy.grantFromRequest(config,proof,parent.expiresAt),null);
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
test('shared browser approval prompts for a code and keeps it out of storage', {skip:!jsdomPath}, async () => {
    const {JSDOM}=require(jsdomPath);
    const dom=new JSDOM('<button>Start</button>',{url:'https://example.test',runScripts:'outside-only'});
    const win=dom.window,calls=[];
    win.fetch=async (_url,init)=>{
        const body=JSON.parse(init.body);
        calls.push(body);
        if (body.action==='policy') return Response.json({provider:'openai',scope:'preview',minorAccess:true,notice:'work08-v2'});
        if (body.action==='permission') return Response.json({mode:'shared',grant:'fictional-grant',pin:'123456',permissionExpiresAt:Date.now()+7200000});
        if (body.action==='renew') return body.grant
            ? Response.json({token:'fictional',expiresAt:Date.now()+60000})
            : Response.json({error:{code:'AGE_REQUIRED'}},{status:403});
        assert.equal(init.headers['X-LCorals-Session'],'fictional');
        return Response.json({candidates:[{content:{parts:[{text:'Fictional feedback'}]}}]});
    };
    win.eval(fs.readFileSync('security.js','utf8')+'\nwindow.security = LCSecurity;');
    const tick=()=>new Promise(setImmediate);
    const button=name=>[...win.document.querySelectorAll('[role=dialog] button')].find(b=>b.textContent===name);
    const unlock=()=>{
        const pin=win.document.querySelector('input[type=password]');
        pin.value='123456';pin.dispatchEvent(new win.Event('input'));
        button('Unlock this request').click();
    };
    try {
        const first=win.security.request('Fictional answer');
        await tick();button('Under 16').click();
        assert.equal(calls.some(call=>call.contents),false);
        button('16 or 17').click();
        assert.equal(win.document.querySelector('select').value,'shared');
        assert.ok(button('Confirm and return to the learner').disabled);
        win.document.querySelector('input[type=checkbox]').click();
        button('Confirm and return to the learner').click();
        await tick();button('Hide code and continue').click();
        assert.doesNotMatch(win.document.querySelector('[role=dialog]').textContent,/123456/);
        assert.equal(calls.some(call=>call.contents),false);
        unlock();
        assert.equal(await first,'Fictional feedback');
        assert.equal(win.sessionStorage.length,0);assert.equal(win.localStorage.length,0);
        const second=win.security.request('Second fictional answer');
        await tick();assert.ok(win.document.querySelector('input[type=password]'));unlock();
        await second;
        win.dispatchEvent(new win.Event('pagehide'));
        const reload=win.security.request('After leaving the page');
        await tick();
        assert.ok(button('Under 16'));
        button('Cancel').click();
        await assert.rejects(reload,{code:'AGE_RESTRICTED'});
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
    function post(body,token,context='deploy-preview',headers={}) {
        return handle(new Request('https://example.test/.netlify/functions/gemini',{
            method:'POST',headers:{'Content-Type':'application/json',...(token?{'X-LCorals-Session':token}:{}),...headers},
            body:JSON.stringify(body)
        }),{deploy:{context}});
    }
    const answer={contents:[{parts:[{text:'A fictional answer.'}]}]};
    try {
        assert.equal((await post({action:'policy'},null,'production')).status,503);
        assert.equal((await post(answer)).status,403);
        const permission={action:'permission',age:'16-17',device:'personal',guardian:true,notice:'work08-v2'};
        assert.equal((await post(permission,null,'deploy-preview',{origin:'https://wrong.fixture.invalid'})).status,403);
        const origin='https://example.test';
        const initial=await post(permission,null,'deploy-preview',{origin});
        assert.equal(initial.status,200);
        const cookie=initial.headers.get('set-cookie').split(';')[0];
        const access=(await initial.json()).token;
        assert.equal((await post({action:'renew'},null,'deploy-preview',{origin,cookie})).status,200);
        const removal=await post({action:'withdraw'},null,'deploy-preview',{origin,cookie});
        assert.equal(removal.status,200);
        assert.match(removal.headers.get('set-cookie'),/Max-Age=0/);
        assert.equal((await post({action:'renew'},null,'deploy-preview',{origin,cookie})).status,403);
        assert.equal((await post(answer,access)).status,403);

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
