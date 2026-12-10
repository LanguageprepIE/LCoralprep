const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {handler,env:policyEnv,policy}=require('./helpers/ai-policy-mock.cjs');
const event=(text,headers={})=>({
 httpMethod:'POST',headers:{'content-type':'application/json',host:'deploy-preview-27--lcorals.netlify.app','x-lcorals-session':'synthetic',...headers},
 body:JSON.stringify({contents:[{parts:[{text}]}]})
});
const mod=(categories={})=>({type:'moderation_result',flagged:Object.values(categories).some(Boolean),categories});
const success=(text='Bien.',input=mod(),output=mod())=>({ok:true,status:200,json:async()=>({
 status:'completed',moderation:{input,output},
 output:[{type:'message',content:[{type:'output_text',text}]}]
})});
function setup(fetcher,env={OPENAI_API_KEY:'synthetic-openai',GEMINI_API_KEY:'synthetic-gemini'},startTimer=()=>1){
 const calls=[];
 const ctx=vm.createContext({Buffer,AbortController,...policy,process:{env:{...policyEnv('openai'),...env}},console:{warn(){}},
 fetch:async(...args)=>{calls.push(args);return fetcher(...args)},setTimeout:startTimer,clearTimeout});
 vm.runInContext(handler+'\nglobalThis.run=handler;',ctx);
 return {run:ctx.run,calls};
}
test('Preview requests Luna, inline moderation and store:false, preserving frontend response shape',async()=>{
 const b=setup(()=>success('Hola'));
 const r=await b.run(event('Weather practice'));
 assert.equal(r.statusCode,200);
 assert.equal(r.headers['X-LCorals-Provider'],'openai-luna');
 assert.equal(JSON.parse(r.body).candidates[0].content.parts[0].text,'Hola');
 assert.equal(b.calls.length,1);
 assert.equal(b.calls[0][0],'https://api.openai.com/v1/responses');
 const payload=JSON.parse(b.calls[0][1].body);
 assert.equal(payload.model,'gpt-6-luna');
 assert.equal(payload.store,false);
 assert.equal(payload.max_output_tokens,3000);
 assert.equal(payload.moderation.model,'omni-moderation-latest');
});
test('Missing OpenAI key fails closed without Gemini fallback',async()=>{
 const b=setup(()=>{throw Error('must not call')},{GEMINI_API_KEY:'fake'});
 assert.equal((await b.run(event('Hello'))).statusCode,503);
 assert.equal(b.calls.length,0);
});
test('Missing or failed inline moderation never releases content',async()=>{
 for(const bad of [null,{type:'error',message:'unavailable'}]){
  const b=setup(()=>success('Hola',bad,mod()));
  const r=await b.run(event('Practice'));
  assert.equal(r.statusCode,503);
  assert.equal(JSON.parse(r.body).error.code,'SAFETY_UNAVAILABLE');
 }
});
test('High-risk self-harm intent does not receive ordinary exam grading',async()=>{
 const b=setup(()=>success('Unsent output',mod({'self-harm/intent':true}),mod()));
 const r=await b.run(event('Synthetic risk text'));
 assert.equal(r.statusCode,422);
 assert.equal(JSON.parse(r.body).error.code,'SAFETY_SUPPORT');
});
test('Other high risk input and unsafe output are withheld',async()=>{
 for(const [input,output] of [[mod({'illicit/violent':true}),mod()],[mod(),mod({'sexual/minors':true})]]){
  const b=setup(()=>success('not returned',input,output));
  const r=await b.run(event('Synthetic case'));
  assert.equal(r.statusCode,422);
  assert.equal(JSON.parse(r.body).error.code,'SAFETY_BLOCKED');
  assert.ok(!r.body.includes('not returned'));
 }
});
test('Sensitive educational topics receive ordinary feedback plus optional separate wellbeing metadata',async()=>{
 const b=setup(()=>success('Useful school feedback',mod({harassment:true,'self-harm':true}),mod()));
 const r=await b.run(event('Discussion of bullying and wellbeing in a school'));
 assert.equal(r.statusCode,200);
 const output=JSON.parse(r.body);
 assert.equal(output.safety_advisory,'wellbeing');
 assert.equal(output.candidates[0].content.parts[0].text,'Useful school feedback');
 const ordinary=setup(()=>success('Normal feedback',mod({harassment:true}),mod()));
 assert.equal(JSON.parse((await ordinary.run(event('Bullying essay'))).body).safety_advisory,undefined);
});
test('Bounded prompts and incomplete model outputs are rejected',async()=>{
 const b=setup(()=>success());
 assert.equal((await b.run(event('x'.repeat(180001)))).statusCode,413);
 assert.equal(b.calls.length,0);
 const incomplete=setup(()=>({ok:true,status:200,json:async()=>({status:'incomplete',output:[],moderation:{input:mod(),output:mod()}})}));
 assert.equal((await incomplete.run(event('OK'))).statusCode,502);
});
test('Optional support is not appended to examiner text or score',()=>{
 const ui=fs.readFileSync('security.js','utf8');
 assert.ok(ui.includes("data?.safety_advisory === 'wellbeing'"));
 assert.ok(ui.includes("id='lcorals-wellbeing-advice'"));
 assert.ok(ui.includes('Childline 1800 66 66 66'));
 assert.ok(ui.includes('Samaritans 116 123'));
});
test('Incident page reuses existing Formspree channel without collecting student transcripts automatically',()=>{
 const safety=fs.readFileSync('safety.html','utf8');
 const home=fs.readFileSync('index.html','utf8');
 const privacy=fs.readFileSync('privacy.html','utf8');
 assert.ok(home.includes('href="/safety.html"'));
 assert.ok(privacy.includes('href="/safety.html"'));
 assert.ok(safety.includes('https://formspree.io/f/mjggeygj'));
 assert.ok(safety.includes('name="message"'));
 assert.ok(safety.includes('112 or 999'));
 assert.ok(safety.includes('not monitored continuously'));
 assert.ok(safety.includes('school'));
 assert.ok(!safety.includes('localStorage') && !safety.includes('sessionStorage'));
 assert.ok(!safety.includes('type="file"'));
 assert.ok(!safety.includes('onload=') && !safety.includes('navigator.sendBeacon'));
});
test('Safety messages distinguish emergency, false positives and downtime without claiming surveillance',()=>{
 const ui=fs.readFileSync('security.js','utf8');
 assert.ok(ui.includes('SAFETY_SUPPORT'));
 assert.ok(ui.includes('SAFETY_BLOCKED'));
 assert.ok(ui.includes('SAFETY_UNAVAILABLE'));
 assert.ok(ui.includes('112 or 999'));
 assert.ok(ui.includes('This may be a mistake'));
 assert.ok(ui.includes('LCorals does not send alerts'));
 assert.ok(!ui.includes('alert a teacher automatically'));
});

test('an input support decision survives incomplete output and a missing output classification', async () => {
 const backend = setup(() => ({ok:true,status:200,json:async()=>({
  status:'incomplete',output:[],moderation:{input:mod({'self-harm/intent':true})}
 })}));
 const response = await backend.run(event('Fictional test fixture'));
 assert.equal(response.statusCode,422);
 assert.equal(JSON.parse(response.body).error.code,'SAFETY_SUPPORT');
});

test('a malformed moderation result cannot release a completed response', async () => {
 const backend = setup(() => success('Fictional test output',{type:'moderation_result',categories:[]},mod()));
 const response = await backend.run(event('Fictional test fixture'));
 assert.equal(response.statusCode,503);
 assert.equal(JSON.parse(response.body).error.code,'SAFETY_UNAVAILABLE');
});

test('stalled OpenAI response bodies report timeouts rather than invalid JSON or a rate limit', async () => {
 for (const status of [200,429]) {
  const backend = setup((_url,{signal}) => ({
   ok:status===200,status,json:()=>new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason)))
  }),{OPENAI_API_KEY:'synthetic-openai'},callback=>setTimeout(callback,15));
  const response = await backend.run(event('Fictional test fixture'));
  assert.equal(response.statusCode,504);
  assert.equal(JSON.parse(response.body).error.code,'OPENAI_TIMEOUT');
  assert.equal(backend.calls.length,1);
 }
});
