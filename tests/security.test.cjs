const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {handler,env,policy} = require('./helpers/ai-policy-mock.cjs');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const valid = text => ({ httpMethod:'POST', headers:{'content-type':'application/json','x-lcorals-session':'synthetic'}, body:JSON.stringify({contents:[{parts:[{text}]}]}) });
function backend(fetch, key = 'test-only-dummy-key') {
  let timer, calls = 0, cleared = 0;
  const logs = [];
  const context = vm.createContext({ Buffer, AbortController, ...policy, process:{env:{...env('gemini'),GEMINI_API_KEY:key}},
    console:{warn:(line)=>logs.push(line)},
    fetch:async (...args) => { calls++; return fetch(...args); },
    setTimeout:callback => { timer=callback; return 1; }, clearTimeout:()=>cleared++ });
  vm.runInContext(handler+'\nglobalThis.handler=handler;', context);
  return { run:context.handler, timeout:()=>timer(), calls:()=>calls, cleared:()=>cleared, logs:()=>logs };
}
const generated = (text='Synthetic reply\nSecond line', extra={}) => ({ candidates:[{content:{parts:[{text}]},...extra}] });
const upstream = (data,status=200) => ({ok:status>=200&&status<300,status,json:async()=>data});

test('server rejects malformed/oversized/unsupported requests without calling Gemini', async () => {
  const b = backend(()=>{ throw Error('must not fetch'); });
  for(const event of [
    {...valid('text'),httpMethod:'GET'}, {...valid('text'),headers:{}}, {...valid('text'),body:'{'},
    {...valid('text'),body:'null'}, {...valid('text'),body:'[]'}, {...valid('text'),body:'{"contents":[]}'},
    {...valid('text'),body:JSON.stringify({contents:[{parts:[{text:42}]}]})},
    {...valid('text'),body:JSON.stringify({contents:[{role:'system',parts:[{text:'text'}]}]})},
    {...valid('text'),body:JSON.stringify({contents:[{parts:[{inlineData:'not a text request'}]}]})},
    {...valid('text'),body:JSON.stringify({contents:[{parts:[{text:' '}]}]})},
    {...valid('text'),body:JSON.stringify({contents:[{parts:[{text:'text'}]}],generationConfig:{model:'other'}})},
    {...valid('text'),isBase64Encoded:true},valid('x'.repeat(1024*1024))
  ]) assert.ok((await b.run(event)).statusCode>=400);
  assert.equal(b.calls(),0);
});

test('server accepts a long HL/mock prompt verbatim with the unchanged model and payload', async () => {
  const long='Higher Level mock\n'+('Respuesta extensa en español.\n'.repeat(950));
  const b=backend((url,options)=>{
    assert.match(url,/models\/gemini-3\.5-flash-lite:generateContent\?key=/);
    assert.deepEqual(JSON.parse(options.body),{...JSON.parse(valid(long).body),generationConfig:{maxOutputTokens:3000,thinkingConfig:{thinkingLevel:'MINIMAL'}}});
    return upstream(generated());
  });
  const result=await b.run(valid(long));assert.equal(result.statusCode,200);assert.equal(b.calls(),1);
  assert.equal(JSON.parse(result.body).candidates[0].content.parts[0].text,'Synthetic reply\nSecond line');
  assert.equal(result.headers['Cache-Control'],'no-store');assert.equal(b.cleared(),1);
});

test('server normalizes quota, billing/permissions, network and provider failures without leaking internals', async () => {
  for(const [status,expected] of [[429,429],[402,503],[403,503],[401,503],[400,502],[500,503],[503,503]]) {
    const b=backend(()=>upstream({error:{message:'INTERNAL test-only-dummy-key provider stack'}},status));
    const result=await b.run(valid('Legitimate answer'));
    assert.equal(result.statusCode,expected);assert.doesNotMatch(result.body,/INTERNAL|dummy-key|stack/);assert.equal(b.calls(),1);
  }
  const b=backend(()=>{throw Error('INTERNAL test-only-dummy-key stack');});
  assert.equal((await b.run(valid('answer'))).statusCode,503);
  assert.doesNotMatch((await b.run(valid('answer'))).body,/INTERNAL|dummy-key|stack/);
  const absent=backend(()=>{throw Error('no fetch');},'');assert.equal((await absent.run(valid('answer'))).statusCode,503);assert.equal(absent.calls(),0);
});

test('server rejects empty, blocked, incomplete and malformed provider replies', async () => {
  for(const data of [null,{}, {candidates:[]}, generated(' '), generated('partial',{finishReason:'MAX_TOKENS'}),
    generated('blocked',{finishReason:'SAFETY'}),{promptFeedback:{blockReason:'SAFETY'}},
    {candidates:[{content:{parts:[{text:3}]}}]}, {candidates:{0:{content:{parts:[{text:'wrong array'}]}}}},
    {error:{message:'private provider error'}}]) {
    const result=await backend(()=>upstream(data)).run(valid('answer'));assert.equal(result.statusCode,502);
  }
  const badJSON=backend(()=>({ok:true,status:200,json:async()=>{throw Error('private parse error');}}));
  assert.equal((await badJSON.run(valid('answer'))).statusCode,502);
  const multi=backend(()=>upstream({candidates:[{finishReason:'STOP',content:{parts:[{text:'one\n'},{text:'two'}]}}]}));
  assert.equal(JSON.parse((await multi.run(valid('answer'))).body).candidates[0].content.parts[0].text,'one\ntwo');
});

test('diagnostics distinguish an incomplete Gemini reply without logging student text', async () => {
  const studentText='El fin de semana pasado salí con mis amigos. Me lo pasé fenomenal, fue un fin de semana muy divertido';
  const b=backend(()=>upstream(generated('partial private reply',{finishReason:'MAX_TOKENS'})));
  assert.equal((await b.run(valid(studentText))).statusCode,502);
  assert.deepEqual(b.logs(),['[lcorals:gemini] finish_max_tokens']);
  assert.doesNotMatch(b.logs().join(' '),/fin de semana|private reply|test-only-dummy-key/);
  const success=backend(()=>upstream(generated('valid synthetic reply',{finishReason:'STOP'})));
  assert.equal((await success.run(valid(studentText))).statusCode,200);
  assert.deepEqual(success.logs(),[]);
});

test('conversation diagnostic stages are distinct and log no response content', () => {
  const source=read('es/script.js');
  assert.match(source,/evaluationStage = 'json_parse'/);
  assert.match(source,/evaluationStage = 'schema_validation'/);
  assert.match(source,/evaluationStage = 'render'/);
  assert.match(source,/\[lcorals:conversation\] stage=\$\{evaluationStage\}/);
  const conversation=source.slice(source.indexOf('async function analyze()'),source.indexOf('async function askAIConcept('));
  assert.doesNotMatch(conversation,/console\.error\(e\)/);
});

test('server aborts a stalled request once; no automatic retry or trace exposure', async () => {
  const b=backend((url,options)=>new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(Error('private timeout detail')))));
  const pending=b.run(valid('answer'));await new Promise(setImmediate);b.timeout();const result=await pending;
  assert.equal(result.statusCode,504);assert.equal(b.calls(),1);assert.equal(b.cleared(),1);assert.doesNotMatch(result.body,/private/);
});

function client(fetch) {
  let timer, calls=0;
  const context=vm.createContext({AbortController,sessionStorage:{getItem:()=>JSON.stringify({token:'synthetic',expiresAt:Date.now()+10000})},fetch:async(...args)=>{calls++;return fetch(...args);},
    setTimeout:callback=>{timer=callback;return 1;},clearTimeout(){} });
  vm.runInContext(read('security.js')+'\nglobalThis.api=LCSecurity;',context);
  return {api:context.api,timeout:()=>timer(),calls:()=>calls};
}
test('client preserves text and turns transport/shape errors into safe actionable messages', async () => {
  const c=client(()=>upstream(generated()));assert.equal(await c.api.request('original prompt'),'Synthetic reply\nSecond line');
  for(const status of [429,403,402,500,503,504,413]) {
    const c=client(()=>upstream({error:{message:'private provider details'}},status));
    await assert.rejects(c.api.request('answer'),e=>/Your answer/.test(e.message)&&!e.message.includes('private'));
    assert.equal(c.calls(),1);
  }
  for(const data of [null,{},generated(''),generated('partial',{finishReason:'MAX_TOKENS'})]) {
    const c=client(()=>upstream(data));await assert.rejects(c.api.request('answer'),e=>e.code==='INVALID_RESPONSE');
  }
  const broken=client(()=>{throw Error('private network trace');});await assert.rejects(broken.api.request('answer'),e=>e.code==='NETWORK'&&!e.message.includes('private'));
  const slow=client((url,options)=>new Promise((resolve,reject)=>options.signal.addEventListener('abort',()=>reject(Error('private')))));
  const pending=slow.api.request('answer');await Promise.resolve();slow.timeout();await assert.rejects(pending,e=>e.code==='TIMEOUT');assert.equal(slow.calls(),1);
});

test('invalid structured feedback is rejected rather than displayed as a zero or broken result', () => {
  const {api}=client(()=>{});
  for(const data of [null,[],{errors:'bad'},{errors:[null]},{errors:[{}]},{corrections:[{original:42,correction:'text'}]},{feedback_en:{}},{corrections:[[]]}]) assert.throws(()=>api.object(data));
  for(const data of [{},{score:'90',errors:[],feedback_en:'Good'},{score:90,errors:[],feedback_en:null}]) assert.throws(()=>api.feedback(data,['feedback_en']));
  const good={score:90,errors:[],feedback_en:'Line one\nLine two'};assert.equal(api.feedback(good,['feedback_en']),good);
  assert.throws(()=>api.roleplay({total_score:30,turns:[]}));
});

test('feedback schema diagnostics use only fixed codes and reveal no AI content', () => {
  const {api}=client(()=>{});
  const learner='El fin de semana pasado salí con mis amigos';
  const baseline={score:30,errors:[],feedback_es:'Correcto',feedback_en:'Good'};
  assert.equal(api.feedbackIssue({...baseline,score:'30',student:learner},['feedback_es','feedback_en']),'score_type');
  assert.equal(api.feedbackIssue({...baseline,errors:[{original:learner,correction:17}]},['feedback_es','feedback_en']),'errors_item_field_type');
  assert.equal(api.feedbackIssue({...baseline,feedback_en:null},['feedback_es','feedback_en']),'feedback_en_type');
  assert.equal(api.feedbackIssue(baseline,['feedback_es','feedback_en']),'unknown');
  for (const issue of [
    api.feedbackIssue({...baseline,score:learner},['feedback_es','feedback_en']),
    api.feedbackIssue({...baseline,errors:[{original:learner,correction:17}]},['feedback_es','feedback_en'])
  ]) assert.doesNotMatch(issue,/fin de semana|amigos/);
});

test('Spanish Conversation safely normalizes only in-range integer score strings', () => {
  const {api}=client(()=>{});
  const base={score:'38',errors:[],feedback_es:'Bien',feedback_en:'Good'};
  const fixed=api.normalizeSpanishScore(base,'HL');
  assert.equal(fixed.score,38);
  assert.equal(base.score,'38');
  assert.equal(api.feedback(fixed,['feedback_es','feedback_en']),fixed);
  for(const bad of ['38.5','-1','7x',' 38','038','Infinity','NaN','71','1000','']) {
    const candidate=api.normalizeSpanishScore({...base,score:bad},'HL');
    assert.equal(candidate.score,bad);
    assert.throws(()=>api.feedback(candidate,['feedback_es','feedback_en']));
  }
  assert.equal(api.normalizeSpanishScore({...base,score:'100'},'OL').score,100);
  assert.equal(api.normalizeSpanishScore({...base,score:'100'},'HL').score,'100');
});

const {hash,protectedContent}=require('./helpers/protected-content.cjs');
const protectedBaseline=JSON.parse(read('tests/fixtures/work03-protected-content.json'));
test('unchanged shared scoring/rubrics and accessibility remain byte-identical to baseline',()=>{
 // Privacy notice was intentionally amended in Work 06 to disclose the preview provider and incident reporting.
 for(const [file,expected]of Object.entries(protectedBaseline.files)){
  if(file==='privacy.html' || file==='oral-scoring.js')continue; // Work 06 intentionally calibrates shared assessment guidance.
  assert.equal(hash(read(file)),expected,file);
 }
 const scoring=read('oral-scoring.js');
 assert.match(scoring,/broadly aligned to A2\/B1/);
 assert.match(scoring,/not an official CEFR certificate/);
 assert.match(scoring,/Reserve deductions for observable limitations/);
 assert.match(scoring,/Pronunciation \/20 is NOT assessed/);
 const privacy=read('privacy.html');
 assert.match(privacy,/Google Gemini/);
 assert.match(privacy,/OpenAI/);
 assert.match(privacy,/safety\.html/);
 assert.match(privacy,/Formspree/);
});
test('unchanged language prompt builders retain baseline content; Spanish scoring change is intentional', {skip:!process.env.LCORALS_ACORN_PATH},()=>{
 const acorn=require(process.env.LCORALS_ACORN_PATH);
 for(const [lang,expected]of Object.entries(protectedBaseline.modules)){
  if(lang==='es')continue; // Work 06 deliberately adds Spanish scoring consistency instructions.
  if(lang==='pl') {
   // The old Work 03 AST fixture predates the unchanged current main version of Polish.
   // GitHub blob SHA is identical on main and this preview: e384ce6287d08737d88733d9ed7f3368bac8510c.
   assert.deepEqual(protectedContent(read('pl/script.js'),acorn),{count:9,hash:'9140a1b5ebcbc6149af63eeb2e8de6c7ee2f72d58cc33614cb11d7c716533053'});
   continue;
  }
  assert.deepEqual(protectedContent(read(`${lang}/script.js`),acorn),expected,lang);
 }
 const es=read('es/script.js');
 assert.match(es,/CONSISTENCY GATE:/);
 assert.match(es,/spanishAssessment\(normalized, currentLevel\)/);
 assert.match(es,/OL SCORING CALIBRATION:/);
 assert.match(es,/LEVEL REFERENCE \(not a formal exam-to-CEFR equivalence\)/);
 assert.match(es,/Give full marks when Band 1 criteria are fully met/);
});

test('double taps share only pending practice and an exhausted budget is not retried',async()=>{
  const c=client(()=>upstream(generated()));
  await Promise.all([c.api.request('same practice'),c.api.request('same practice')]);
  assert.equal(c.calls(),1);
  await c.api.request('same practice');
  assert.equal(c.calls(),2);
  const closed=client(()=>upstream({error:{code:'BUDGET_EXHAUSTED'}},429));
  await assert.rejects(closed.api.request('same practice'),e=>e.code==='BUDGET');
  assert.equal(closed.calls(),1);
});
