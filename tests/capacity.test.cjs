const test=require('node:test');
const assert=require('node:assert/strict');
const lib=import('../netlify/lib/capacity.js');
const config={provider:'openai',budgetMicros:10000000,minuteRequests:500};
const usage={input_tokens:2069,input_tokens_details:{cached_tokens:2066},output_tokens:495,total_tokens:2564};
const student=i=>({id:'student-'+i,expiresAt:Infinity});
function cluster() {
    const rows=new Map();
    let version=0;
    const instance=()=>({
        async getWithMetadata(key,opts) {
            assert.equal(opts.consistency,'strong');
            return structuredClone(rows.get(key)??null);
        },
        async setJSON(key,value,opts) {
            const prev=rows.get(key);
            if(prev?opts.onlyIfMatch!==prev.etag:opts.onlyIfNew!==true) return {modified:false};
            rows.set(key,{data:structuredClone(value),etag:String(++version)});
            return {modified:true};
        }
    });
    const partitions=()=>Array.from(rows.values(),r=>r.data).filter(d=>d.months);
    const total=month=>partitions().reduce((s,d)=>s+(d.months[month]||0),0);
    return {instance,partitions,total};
}
const dec=Date.UTC(2026,11,15,12);
const wave=(count,fn)=>Promise.all(Array.from({length:count},(_,i)=>fn(i)));
for(const count of [30,90,180]) test('classroom peak '+count+' simultaneous, independent workers, bounded wait',async()=>{
    const {reserve,settle,lunaCost}=await lib;
    const {instance,partitions,total}=cluster();
    let waiting=Array.from({length:count},(_,i)=>i),served=0,peak=0;
    // Simulated six-second completions. A second wave waits once, never sends twice.
    for(const now of [dec,dec+7500]) {
        const responses=await Promise.all(waiting.map(i=>reserve(instance(),config,student(i),8100,()=>now)));
        waiting=waiting.filter((i,j)=>typeof responses[j]==='string');
        const active=responses.filter(t=>typeof t!=='string');
        assert.equal(active.length,partitions().reduce((n,d)=>n+d.active.length,0));
        peak=Math.max(peak,active.length);
        assert.ok(peak<=60);
        await Promise.all(active.map(async t=>assert.equal(await settle(instance(),t,usage),true)));
        served+=active.length;
        assert.equal(total('2026-12'),served*lunaCost(usage));
    }
    console.log({count,served,peak,busy:waiting.length});
    assert.ok(served>=Math.min(count,110));
    assert.equal(served+waiting.length,count);
});
test('atomic monthly USD ceiling, settlement once, cross-month closeout and lost response',async()=>{
    const {reserve,settle,lunaCost}=await lib;
    const {instance,total}=cluster();
    const cfg={...config,budgetMicros:40000};
    const now=Date.UTC(2026,11,31,23,59,59);
    const requests=await wave(80,i=>reserve(instance(),cfg,student(i),100,()=>now));
    const active=requests.filter(t=>typeof t==='object');
    assert.equal(active.length,20);
    assert.ok(total('2026-12')<=40000000);
    assert.equal(await reserve(instance(),cfg,student(99),100,()=>now),'BUDGET_EXHAUSTED');
    const next=await reserve(instance(),cfg,student(99),100,()=>now+2000);
    assert.equal(next.month,'2027-01');
    const once=await wave(8,()=>settle(instance(),active[0],usage));
    assert.equal(once.filter(Boolean).length,1);
    assert.equal(lunaCost(usage),268460);
    assert.equal(total('2026-12'),19*active[0].hold+lunaCost(usage));
    assert.equal(total('2027-01'),next.hold);
    await settle(instance(),next,null,true);
    assert.equal(total('2027-01'),0);
    await settle(instance(),active[1],null);
    assert.equal(total('2026-12'),19*active[0].hold+lunaCost(usage));
    assert.equal(lunaCost({...usage,total_tokens:1}),null);
    await assert.rejects(reserve({},config,student(0),100));
});
test('15 rolling requests per permission, renewable for 50 minutes, no IP or 32-call ceiling',async()=>{
    const {reserve,settle}=await lib;
    const {instance}=cluster();
    const call=async(i,t)=>{
        const ticket=await reserve(instance(),config,{...student(i),permission:'same-grant'},400,()=>t);
        if(typeof ticket==='string')return ticket;
        await settle(instance(),ticket,usage);
        return 'ok';
    };
    const burst=await wave(20,i=>call(i,dec));
    assert.equal(burst.filter(a=>a==='ok').length,15);
    assert.equal(await call(100,dec+59999),'SESSION_LIMIT');
    for(let i=1;i<=50;i++)assert.equal(await call(i,dec+i*60000),'ok');
});
test('500 requests per rolling minute even across a UTC minute boundary',async()=>{
    const {reserve,settle}=await lib;
    const {instance}=cluster();
    for(let i=0;i<500;i++){
        const ticket=await reserve(instance(),config,student(i),120,()=>dec+59000+i);
        assert.equal(typeof ticket,'object');
        await settle(instance(),ticket,usage);
    }
    assert.equal(await reserve(instance(),config,student(501),120,()=>dec+60001),'LOCAL_RATE_LIMIT');
    assert.equal(typeof await reserve(instance(),config,student(502),120,()=>dec+120000),'object');
});

const vm=require('node:vm');
const {handler,policy,env}=require('./helpers/ai-policy-mock.cjs');
async function server(statuses,delay=0) {
    const {reserve,settle}=await lib;
    const store=cluster();
    const calls=[], waits=[], stats={active:0,peak:0};
    const mod={type:'moderation_result',categories:{}};
    const ctx=vm.createContext({...policy,Buffer,AbortController,console:{warn(){}},
        reserve,settle,admissionStore:store.instance,
        configuration:()=>({...config,scope:'production',monthly:true}),
        process:{env:{...env('openai'),OPENAI_API_KEY:'synthetic'}},
        sessionFromHeader:(_,id)=>student(id),
        setTimeout:(fn,ms)=>{if(delay)return setTimeout(fn,ms);if(ms<15000){waits.push(ms);queueMicrotask(fn)}return 1},clearTimeout(timer){if(delay)clearTimeout(timer)},
        fetch:async()=>{
            const status=statuses[calls.length]??200;
            calls.push(status);
            if(delay){
                stats.peak=Math.max(stats.peak,++stats.active);
                await new Promise(resolve=>setTimeout(resolve,delay));
                stats.active--;
            }
            if(status==='lost')throw Error('offline');
            if(status!==200)return Response.json({error:{code:status===429?'rate_limit_exceeded':'insufficient_quota'}},{status:status==='quota'?429:status});
            return Response.json({status:'completed',usage,moderation:{input:mod,output:mod},output:[{type:'message',content:[{type:'output_text',text:'Hola'}]}]});
        }
    });
    vm.runInContext(handler+';globalThis.run=handler',ctx);
    return {calls,waits,store,stats,send:id=>ctx.run({httpMethod:'POST',headers:{'content-type':'application/json','x-lcorals-session':String(id)},body:JSON.stringify({contents:[{parts:[{text:'Fictional practice'}]}]})})};
}
test('real handler retries one explicit rate rejection, never uncertain responses, quota or server failures',async()=>{
    for(const [statuses,expected,count] of [[[429,200],200,2],[[429,429],429,2],[['quota'],429,1],[['lost'],503,1],[[503],503,1],[[401],503,1]]) {
        const app=await server(statuses);
        const result=await app.send(1);
        assert.equal(result.statusCode,expected);
        assert.equal(app.calls.length,count);
        assert.equal(app.waits.length,count-1);
        const spent=app.store.total(new Date().toISOString().slice(0,7));
        if(expected===200)assert.equal(spent,268460);
        if(expected===429 || statuses[0]===401)assert.equal(spent,0);
        if(statuses[0]==='lost'||statuses[0]===503)assert.ok(spent>0);
    }
});
test('parallel handler requests settle at actual token cost',async()=>{
    const app=await server([]);
    const results=await wave(30,i=>app.send(i));
    assert.ok(results.every(r=>r.statusCode===200));
    assert.equal(app.calls.length,30);
    assert.equal(app.store.total(new Date().toISOString().slice(0,7)),30*268460);
});
test('full handler: timed classroom bursts with simulated upstream', {skip:!process.env.LC_TIMED_LOAD},async()=>{
    await Promise.all([30,90,180].map(async size=>{
        const app=await server([],6000);
        const start=Date.now();
        const results=await wave(size,i=>app.send(i));
        const ok=results.filter(r=>r.statusCode===200).length;
        const busy=results.filter(r=>r.statusCode===429).length;
        console.log({size,ok,busy,peak:app.stats.peak,ms:Date.now()-start});
        assert.equal(ok,app.calls.length);
        assert.equal(ok+busy,size);
        assert.ok(app.stats.peak<=60 && ok>=Math.min(110,size));
        assert.equal(app.store.total(new Date().toISOString().slice(0,7)),ok*268460);
    }));
});
test('production policy permits 50-minute adult practice and protects PIN attempts separately',async()=>{
    const policy=await import('../netlify/lib/ai-policy.js');
    const cfg=policy.configuration({LCORALS_AI_CONFIG:JSON.stringify({...config,scope:'production',minorAccess:'approved'}),LCORALS_AI_SESSION_SECRET:'x'.repeat(50)},'production');
    assert.equal(cfg.monthly,true);
    const adult=policy.issueSession(cfg,{action:'session',age:'adult'},dec);
    assert.ok(policy.sessionFromHeader(cfg,adult.token,dec+50*60000));
    const {details}=policy.issuePermission(cfg,{action:'permission',age:'16-17',device:'shared',guardian:true,notice:'work08-v2'},dec);
    const grant=policy.grantFromRequest(cfg,details.grant,dec);
    const rows=new Set();
    const store={getMetadata:async k=>rows.has(k)?{}:null,set:async k=>{const modified=!rows.has(k);rows.add(k);return {modified}}};
    for(let i=0;i<15;i++)assert.ok((await policy.renewPermission(store,cfg,grant,details.pin,dec)).token);
    for(let i=0;i<8;i++)assert.equal(await policy.renewPermission(store,cfg,grant,details.pin==='000000'?'111111':'000000',dec),'PIN_INVALID');
    assert.equal(await policy.renewPermission(store,cfg,grant,details.pin,dec),'PIN_RATE_LIMIT');
    assert.ok((await policy.renewPermission(store,cfg,grant,details.pin,dec+60001)).token);
});
