/* Shared transport and safe rendering. No prompts, scoring or task state. */
const LCSecurity = (() => {
  'use strict';
  const messages = {
    INVALID_REQUEST: 'The practice request could not be read. Please try again.',
    REQUEST_TOO_LARGE: 'This practice request is too large to send. Your answer has not been sent.',
    UNAVAILABLE: 'AI practice is temporarily unavailable. Your answer is still on this page. Please try again later.',
    BUDGET: 'AI practice has reached its spending limit. Your answer is still on this page. Please tell your teacher or try again later.',
    RATE: 'Please wait a minute before trying again. Your answer is still on this page.',
    BUSY: 'AI practice is busy or its usage allowance has been reached. Your answer is still on this page. Please try again later.',
    TIMEOUT: 'The AI took too long to respond. Your answer is still on this page. Please try again.',
    INVALID_RESPONSE: 'The AI did not return a complete response. Your answer is still on this page. Please try again.',
    NETWORK: 'The connection was interrupted. Your answer is still on this page. Check your connection and try again.',
    AGE_REQUIRED: 'Permission has ended. Your answer is still on this page. Ask a parent or guardian to confirm again.',
    PIN_INVALID: 'That code did not match. Your answer is still on this page.',
    PIN_RATE_LIMIT: 'Too many code attempts. Your answer is still on this page. Try again in a minute.',
    AGE_RESTRICTED: 'AI practice is not available for your age group. Your answer has not been sent.',
    SAFETY_SUPPORT: 'Practice paused. If this concerns a real person, please speak with a trusted adult or qualified professional. In immediate danger in Ireland, call 112 or 999. LCorals does not send alerts. Your answer was not graded. See Safety and reporting on the homepage.',
    SAFETY_BLOCKED: 'Practice paused because the automated safety check flagged this response. This may be a mistake. Try rephrasing an ordinary exam answer or see Safety and reporting on the homepage. Your answer was not graded.',
    SAFETY_UNAVAILABLE: 'AI safety checks are temporarily unavailable. Your answer was not graded. Please try again later.'
  };
  const error = code => Object.assign(new Error(messages[code] || messages.INVALID_RESPONSE), { code });
  const message = value => messages[value?.code] || messages.INVALID_RESPONSE;
  const escape = value => String(value ?? '').replace(/[&<>"']/g, character =>
    ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[character]));

  // Adult access stays in the tab. A personal permission uses a server-set
  // HttpOnly cookie. Shared proof and access never enter browser storage.
  const AGE_SESSION_KEY = 'lcorals-ai-session-v2';
  const endpoint = '/.netlify/functions/gemini';
  let ageDialogPending = null;
  let session;
  let sharedPermission;
  let permissionVersion = 0;
  let withdrawalBlocked = false;
  function activeSession() {
    try {
      session ??= JSON.parse(sessionStorage.getItem(AGE_SESSION_KEY));
    } catch {}
    return session?.expiresAt > Date.now() && typeof session?.token === 'string' ? session : null;
  }
  function storeSession(value) {
    session = value;
    try {
      if (value && !value.permissionExpiresAt) sessionStorage.setItem(AGE_SESSION_KEY, JSON.stringify(value));
      else sessionStorage.removeItem(AGE_SESSION_KEY);
    } catch {}
  }
  async function accessRequest(body, signal = AbortSignal.timeout(12000)) {
    const result = await fetch(endpoint, {
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(body),signal
    });
    const data = await result.json().catch(()=>null);
    if (!result.ok) throw error(messages[data?.error?.code] ? data.error.code : 'UNAVAILABLE');
    if (!data) throw error('UNAVAILABLE');
    return data;
  }
  function askAge(policy, sharedCode = null) {
    if (ageDialogPending) return ageDialogPending;
    ageDialogPending = new Promise(resolve => {
      const priorFocus = document.activeElement;
      const overlay=document.createElement('div');
      overlay.style.cssText='position:fixed;inset:0;background:rgba(15,23,42,.72);display:grid;place-items:center;padding:16px;z-index:2147483647';
      const dialog=document.createElement('section');
      dialog.setAttribute('role','dialog');
      dialog.setAttribute('aria-modal','true');
      dialog.setAttribute('aria-labelledby','lc-age-heading');
      dialog.setAttribute('aria-describedby','lc-age-explanation');
      dialog.style.cssText='background:white;color:#172033;border-radius:14px;max-width:440px;width:100%;max-height:90vh;overflow:auto;padding:24px;font:inherit';
      const heading=document.createElement('h2');
      heading.id='lc-age-heading';heading.textContent='Before you practise';heading.style.margin='0 0 8px';
      const desc=document.createElement('p');desc.id='lc-age-explanation';
      const provider = policy?.provider === 'openai' ? 'OpenAI' : 'Google Gemini';
      desc.textContent='LCorals sends practice text to '+provider+' through Netlify for questions and feedback. AI can make mistakes. Keep names and private details out of answers.';
      const actions=document.createElement('div');actions.style.cssText='display:grid;gap:9px';
      const note=document.createElement('p');note.setAttribute('role','status');note.style.cssText='font-size:.92rem;margin:10px 0';
      let finished=false;
      const onLeave = () => done(null);
      window.addEventListener('pagehide',onLeave,{once:true});
      function done(choice) {
        if(finished)return;
        finished=true;
        window.removeEventListener('pagehide',onLeave);
        overlay.remove();
        if(priorFocus?.focus) priorFocus.focus();
        resolve(choice);
      }
      function addButton(text,callback,primary=false) {
        const btn=document.createElement('button');btn.type='button';btn.textContent=text;
        btn.style.cssText='min-height:44px;padding:10px;border:1px solid #bac4d2;border-radius:9px;background:'+(primary?'#1d4ed8':'#f8fafc')+';color:'+(primary?'white':'#172033')+';font:inherit;cursor:pointer';
        btn.addEventListener('click',callback);actions.appendChild(btn);return btn;
      }
      function ageChoices() {
        actions.replaceChildren();note.textContent='';
        heading.textContent='Before you practise';
        const first=addButton('18 or over',()=>done({age:'adult'}),true);
        addButton('16 or 17',()=>{
          if (policy.minorAccess) permissionChoice();
          else note.textContent='AI practice for ages 16–17 is not available in this configuration.';
        });
        addButton('Under 16',()=>{note.textContent='AI practice is not available for under-16s.'});
        addButton('Cancel',()=>done(null));
        first.focus();
      }
      function permissionChoice() {
        actions.replaceChildren();
        heading.textContent='For a parent or legal guardian';
        note.textContent=policy.scope === 'preview' ? 'Test preview. Use invented answers only.' : '';
        const info=document.createElement('p');
        info.textContent='Netlify sends the written or dictated practice text to '+provider+' for feedback and safety checks. '+provider+' may retain data under its API policy. LCorals asks for no name, date of birth or ID.';
        actions.appendChild(info);
        const deviceLabel=document.createElement('label');
        deviceLabel.textContent='Where will the learner practise? ';
        const device=document.createElement('select');
        for (const [value,text] of [['shared','Shared device, up to 2 hours in this tab'],['personal','Personal device and private browser profile, 30 days']]) {
          const choice=document.createElement('option');choice.value=value;choice.textContent=text;device.appendChild(choice);
        }
        deviceLabel.appendChild(device);actions.appendChild(deviceLabel);
        const condition=document.createElement('p');
        const deviceInfo=()=>{
          condition.textContent=device.value === 'shared'
            ? 'Use the six-digit code privately before each AI request. End shared practice before handing over this device. Closing or leaving the page clears the permission from it.'
            : 'Choose this only if the learner alone uses this browser profile. Anyone using the same unlocked profile may use its permission. You can withdraw it on this device.';
          checkbox.checked=false;submit.disabled=true;
        };
        actions.appendChild(condition);
        const label=document.createElement('label');label.style.cssText='display:flex;gap:10px;align-items:start;line-height:1.5';
        const checkbox=document.createElement('input');checkbox.type='checkbox';checkbox.style.cssText='margin-top:5px;flex-shrink:0';
        const statement=document.createElement('span');
        statement.textContent='I am the parent or legal guardian of this 16–17-year-old. I have read this information and give permission to use AI practice on the selected device for the time shown.';
        label.append(checkbox,statement);actions.appendChild(label);
        const privacy=document.createElement('a');privacy.href='/privacy.html';privacy.target='_blank';privacy.rel='noopener noreferrer';privacy.textContent='Privacy & AI';actions.appendChild(privacy);
        const submit=addButton('Confirm and return to the learner',()=>{
          if(checkbox.checked)done({age:'16-17',guardian:true,notice:policy.notice,device:device.value});
        },true);
        submit.disabled=true;
        checkbox.addEventListener('change',()=>{submit.disabled=!checkbox.checked});
        device.addEventListener('change',deviceInfo);
        deviceInfo();
        addButton('Back',ageChoices);addButton('Cancel',()=>done(null));
        device.focus();
      }
      function pinChoice() {
        actions.replaceChildren();
        heading.textContent='Shared device practice';
        desc.textContent=sharedCode
          ? 'Your private practice code is ' + sharedCode + '. Memorise it with your parent or guardian and keep it private. It will be hidden when you continue.'
          : 'Enter your private practice code. It is required before each AI request on this device.';
        if (sharedCode) {
          addButton('Hide code and continue',()=>{
            sharedCode='';
            pinChoice();
          },true).focus();
        } else {
          const label=document.createElement('label');
          label.textContent='Six-digit practice code ';
          const pin=document.createElement('input');
          pin.type='password';pin.inputMode='numeric';pin.maxLength=6;pin.autocomplete='off';
          label.appendChild(pin);actions.appendChild(label);
          const submit=addButton('Unlock this request',()=>{if (/^\d{6}$/.test(pin.value))done(pin.value);},true);
          submit.disabled=true;
          pin.addEventListener('input',()=>{submit.disabled=!/^\d{6}$/.test(pin.value);});
          pin.addEventListener('keydown',event=>{if (event.key==='Enter' && !submit.disabled)submit.click();});
          pin.focus();
        }
        addButton('Cancel',()=>done(null));
      }
      dialog.append(heading,desc,actions,note);overlay.appendChild(dialog);document.body.appendChild(overlay);
      overlay.addEventListener('keydown',event=>{
        if(event.key==='Escape'){event.preventDefault();done(null)}
        if(event.key==='Tab'){
          const items=[...dialog.querySelectorAll('button:not([disabled]),input:not([disabled]),select:not([disabled]),a[href]')];
          if(!items.length)return;
          if(event.shiftKey&&document.activeElement===items[0]){event.preventDefault();items[items.length-1].focus()}
          else if(!event.shiftKey&&document.activeElement===items[items.length-1]){event.preventDefault();items[0].focus()}
        }
      });
      if (sharedCode !== null) pinChoice();
      else ageChoices();
    }).finally(()=>{ageDialogPending=null});
    return ageDialogPending;
  }

  // Optional support information lives outside exam scoring JSON and never
  // changes marks or the learner's answer. One unobtrusive notice per page.
  function updateWellbeingAdvice(show) {
    if (typeof document === 'undefined') return;
    let node=document.getElementById('lcorals-wellbeing-advice');
    if (!show) { if(node) node.remove(); return; }
    if(!node) {
      node=document.createElement('aside');
      node.id='lcorals-wellbeing-advice';
      node.setAttribute('aria-label','Optional wellbeing support');
      node.style.cssText='max-width:800px;margin:18px auto;padding:12px 16px;border:1px solid #cbd5e1;border-radius:9px;background:#f8fafc;color:#334155;font:inherit;font-size:.9rem;line-height:1.5';
      const text=document.createElement('span');
      text.textContent='If this topic relates to a real difficulty, consider talking to an adult you trust. For confidential support in Ireland: Childline 1800 66 66 66 or Samaritans 116 123. ';
      const link=document.createElement('a');link.href='/safety.html';link.textContent='More support and reporting information';
      node.append(text,link);
      document.body.appendChild(node);
    }
  }

  function showWithdrawControl() {
    if (!document.body || document.getElementById('lc-withdraw-permission')) return;
    const section=document.createElement('p');
    section.id='lc-withdraw-permission';
    section.style.cssText='text-align:center;padding:12px';
    const button=document.createElement('button');
    button.type='button';
    button.textContent=sharedPermission ? 'End shared practice' : 'Withdraw AI practice permission';
    const status=document.createElement('span');
    status.setAttribute('role','status');
    button.onclick=()=>withdrawPermission(status);
    section.append(button,status);
    document.body.appendChild(section);
  }

  async function withdrawPermission(status) {
    const grant=sharedPermission?.grant;
    const version=++permissionVersion;
    withdrawalBlocked=true;
    storeSession(null);
    try {
      const result=await accessRequest({action:'withdraw',...(grant ? {grant} : {})});
      if (version === permissionVersion) { sharedPermission=null; withdrawalBlocked=false; }
      status.textContent=result.withdrawn ? ' Permission withdrawn.' : ' No active permission on this device.';
    } catch {
      // Retain the shared proof for a retry, but disable access in this tab.
      if (sharedPermission) sharedPermission.ended=true;
      status.textContent=' Permission could not be withdrawn. Try again. On a shared device close this tab.';
    }
  }

  if (typeof window !== 'undefined') window.addEventListener('pagehide',()=>{
    permissionVersion++;
    if (sharedPermission) { sharedPermission=null; storeSession(null); }
  });

  let sessionPending;
  function confirmSession() {
    if (withdrawalBlocked) return Promise.reject(error('AGE_REQUIRED'));
    const current = activeSession();
    if (current && !sharedPermission) return Promise.resolve(current);
    sessionPending ??= (async () => {
      const version=permissionVersion;
      let renewed;
      if (!sharedPermission) {
        try { renewed=await accessRequest({action:'renew'}); }
        catch (failure) { if (failure.code !== 'AGE_REQUIRED') throw failure; }
        if (!renewed) {
          const policy = await accessRequest({action:'policy'});
          const decision = await askAge(policy);
          if (!decision || version !== permissionVersion) throw error('AGE_RESTRICTED');
          renewed=await accessRequest({action:decision.age === 'adult' ? 'session' : 'permission',...decision});
          if (version !== permissionVersion) throw error('AGE_RESTRICTED');
          if (renewed.mode === 'shared') {
            sharedPermission={grant:renewed.grant,expiresAt:renewed.permissionExpiresAt};
            showWithdrawControl();
            const pin=await askAge(null,renewed.pin);
            if (!pin || version !== permissionVersion) throw error('AGE_RESTRICTED');
            return accessRequest({action:'renew',grant:sharedPermission.grant,pin});
          }
        }
      } else {
        if (sharedPermission.ended || sharedPermission.expiresAt <= Date.now()) {
          sharedPermission=null;
          throw error('AGE_REQUIRED');
        }
        const pin=await askAge(null,'');
        if (!pin || version !== permissionVersion) throw error('AGE_RESTRICTED');
        try { return await accessRequest({action:'renew',grant:sharedPermission.grant,pin}); }
        catch (failure) {
          if (failure.code === 'AGE_REQUIRED') sharedPermission.ended=true;
          throw failure;
        }
      }
      if (version !== permissionVersion || typeof renewed?.token !== 'string' || !Number.isFinite(renewed.expiresAt)) throw error('UNAVAILABLE');
      storeSession(renewed);
      if (renewed.permissionExpiresAt) showWithdrawControl();
      return renewed;
    })().finally(()=>{sessionPending=null;});
    return sessionPending;
  }

  // A double tap shares only the in-flight response, never a completed answer.
  const pendingRequests = new Map();
  function request(prompt) {
    const key = permissionVersion + ':' + prompt;
    if (!pendingRequests.has(key)) {
      const result = sendPractice(prompt).finally(() => pendingRequests.delete(key));
      pendingRequests.set(key, result);
    }
    return pendingRequests.get(key);
  }

  async function sendPractice(prompt) {
    if (typeof prompt !== 'string' || !prompt.trim()) throw error('INVALID_REQUEST');
    let timer;
    const controller = new AbortController();
    try {
      const send = granted => fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-LCorals-Session': granted.token },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }), signal: controller.signal
      });
      let granted = await confirmSession();
      if (withdrawalBlocked) throw error('AGE_REQUIRED');
      timer = setTimeout(() => controller.abort(), 55000);
      let response = await send(granted);
      if (response.status === 403 && (await response.json().catch(()=>null))?.error?.code === 'AGE_REQUIRED') {
        clearTimeout(timer);
        if (session?.token === granted.token) storeSession(null);
        granted = await confirmSession();
        timer = setTimeout(() => controller.abort(), 55000);
        response = await send(granted);
      }
      if (!response.ok) {
        if (response.status === 422) {
          let code='SAFETY_BLOCKED';
          try { const data=await response.json(); if (data?.error?.code==='SAFETY_SUPPORT') code='SAFETY_SUPPORT'; } catch {}
          throw error(code);
        }
        if (response.status === 503) {
          try { const data=await response.json(); if (data?.error?.code==='SAFETY_UNAVAILABLE') throw error('SAFETY_UNAVAILABLE'); } catch (err) { if (err?.code==='SAFETY_UNAVAILABLE') throw err; }
        }
        if (response.status === 403) throw error('AGE_RESTRICTED');
        if (response.status === 429) {
          const code=(await response.json().catch(()=>null))?.error?.code;
          if (['BUDGET_EXHAUSTED','OPENAI_QUOTA'].includes(code)) throw error('BUDGET');
          if (['LOCAL_RATE_LIMIT','SESSION_LIMIT','OPENAI_RATE_LIMIT'].includes(code)) throw error('RATE');
          throw error('BUSY');
        }
        if (response.status === 413) throw error('REQUEST_TOO_LARGE');
        if (response.status === 504) throw error('TIMEOUT');
        throw error('UNAVAILABLE');
      }
      let data;
      try { data = await response.json(); } catch { throw error('INVALID_RESPONSE'); }
      const candidate = data?.candidates?.[0];
      if (!Array.isArray(data?.candidates) || data?.error || (candidate?.finishReason && candidate.finishReason !== 'STOP')) throw error('INVALID_RESPONSE');
      const parts = candidate?.content?.parts;
      if (!Array.isArray(parts) || !parts.length || parts.some(part => typeof part?.text !== 'string')) throw error('INVALID_RESPONSE');
      const text = parts.map(part => part.text).join('');
      if (!text.trim()) throw error('INVALID_RESPONSE');
      // A gentle information panel is separate from generated feedback and scores.
      updateWellbeingAdvice(data?.safety_advisory === 'wellbeing');
      return text;
    } catch (failure) {
      if (controller.signal.aborted) throw error('TIMEOUT');
      if (failure?.code && messages[failure.code]) throw error(failure.code);
      throw error('NETWORK');
    } finally { clearTimeout(timer); }
  }

  function object(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw error('INVALID_RESPONSE');
    for (const key of ['errors','corrections','strengths','next_steps','connectors','vocabulary_suggestions','examples','speaking_plan']) {
      if (data[key] !== undefined && !Array.isArray(data[key])) throw error('INVALID_RESPONSE');
      if (data[key]?.some(item => item === null || !['string','object'].includes(typeof item) || Array.isArray(item))) throw error('INVALID_RESPONSE');
    }
    for (const key of ['errors','corrections','vocabulary_suggestions','examples']) {
      if (data[key]?.some(item => typeof item !== 'object' ||
          Object.values(item).some(value => typeof value !== 'string'))) throw error('INVALID_RESPONSE');
    }
    for (const key of ['errors','corrections']) {
      if (data[key]?.some(item => typeof item.original !== 'string' || typeof item.correction !== 'string')) throw error('INVALID_RESPONSE');
    }
    for (const key of Object.keys(data)) {
      if (/^(feedback_|summary_)/.test(key) && typeof data[key] !== 'string') throw error('INVALID_RESPONSE');
    }
    return data;
  }
  function feedback(data, fields) {
    object(data);
    if (typeof data.score !== 'number' || !Number.isFinite(data.score) ||
        !Array.isArray(data.errors) || fields.some(field => typeof data[field] !== 'string')) throw error('INVALID_RESPONSE');
    return data;
  }

  // Gemini occasionally serializes an integer mark as a string. Accept only
  // canonical, in-range integer strings; malformed marks still fail validation.
  function normalizeSpanishScore(data, level) {
    if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.score !== 'string') return data;
    const limit = level === 'HL' ? 70 : 100;
    if (!/^(0|[1-9][0-9]{0,2})$/.test(data.score)) return data;
    const score = Number(data.score);
    if (score > limit) return data;
    return { ...data, score };
  }

  // Fail closed on objectively contradictory Spanish conversation grading.
  // Never silently change a learner's mark or rewrite the examiner's opinion.
  function spanishAssessment(data, level) {
    feedback(data, ['feedback_es', 'feedback_en']);
    const max = level === 'HL' ? 70 : 100;
    if (!Number.isInteger(data.score) || data.score < 0 || data.score > max) throw error('INVALID_RESPONSE');
    if (level === 'HL') {
      const ranges = { 1:[65,70], 2:[55,60], 3:[45,50], 4:[30,40], 5:[20,25], 6:[10,15], 7:[0,5] };
      const band = ranges[data.band];
      if (!Number.isInteger(data.band) || !band || data.score < band[0] || data.score > band[1]) throw error('INVALID_RESPONSE');
    }
    // Do not parse subjective feedback wording: language-dependent heuristics
    // can reject a legitimate mark and make students lose their evaluation.
    return data;
  }

  // Diagnostic categories contain only fixed schema names, never learner/AI content.
  // Mirrors feedback() rejection conditions without changing acceptance rules.
  function feedbackIssue(data, fields) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return 'root_type';
    for (const key of ['errors','corrections','strengths','next_steps','connectors','vocabulary_suggestions','examples','speaking_plan']) {
      if (data[key] !== undefined && !Array.isArray(data[key])) return `${key}_not_array`;
      if (data[key]?.some(item => item === null || !['string','object'].includes(typeof item) || Array.isArray(item))) return `${key}_item_type`;
    }
    for (const key of ['errors','corrections','vocabulary_suggestions','examples']) {
      if (data[key]?.some(item => typeof item !== 'object' || Object.values(item).some(value => typeof value !== 'string'))) return `${key}_item_field_type`;
    }
    for (const key of ['errors','corrections']) {
      if (data[key]?.some(item => typeof item.original !== 'string' || typeof item.correction !== 'string')) return `${key}_missing_correction_fields`;
    }
    for (const key of ['feedback_es','feedback_en','summary_es','summary_en']) {
      if (data[key] !== undefined && typeof data[key] !== 'string') return `${key}_type`;
    }
    if (Object.keys(data).some(key => /^(feedback_|summary_)/.test(key) && typeof data[key] !== 'string')) return 'text_field_type';
    if (typeof data.score !== 'number' || !Number.isFinite(data.score)) return 'score_type';
    if (!Array.isArray(data.errors)) return 'errors_required';
    for (const field of fields) if (typeof data[field] !== 'string') return field === 'feedback_es' ? 'feedback_es_required' : field === 'feedback_en' ? 'feedback_en_required' : 'feedback_required';
    return 'unknown';
  }

  function roleplay(data) {
    object(data);
    if (!Array.isArray(data.turns) || data.turns.length !== 5 ||
        typeof data.total_score !== 'number' || !Number.isFinite(data.total_score) ||
        data.turns.some(turn => !turn || typeof turn.score !== 'number' || !Number.isFinite(turn.score) ||
          typeof turn.feedback_es !== 'string' || (turn.errors !== undefined && !Array.isArray(turn.errors)))) throw error('INVALID_RESPONSE');
    for (const turn of data.turns) if (turn.errors !== undefined) object({ errors: turn.errors });
    return data;
  }

  function studyHTML(source) {
    // Parse into an inert template, then construct a NEW attribute-free HTML
    // tree. No untrusted element is adopted into the active document. This is
    // a DOM allow-list renderer, not a regex filter or an HTML string blacklist.
    const template = document.createElement('template');
    template.innerHTML = String(source ?? '');
    const output = document.createElement('div');
    const allowed = new Set(['P','B','STRONG','I','EM','UL','OL','LI','BR','HR','DIV','SPAN','H3','H4','BLOCKQUOTE','CODE','PRE','TABLE','THEAD','TBODY','TR','TD','TH']);
    function copy(node, parent) {
      if (node.nodeType === 3) { parent.appendChild(document.createTextNode(node.textContent)); return; }
      if (node.nodeType !== 1) return;
      if (node.namespaceURI !== 'http://www.w3.org/1999/xhtml' || !allowed.has(node.tagName)) {
        parent.appendChild(document.createTextNode(node.outerHTML)); return;
      }
      const clean = document.createElement(node.tagName.toLowerCase());
      for (const child of node.childNodes) copy(child, clean);
      parent.appendChild(clean);
    }
    for (const child of template.content.childNodes) copy(child, output);
    return output.innerHTML;
  }
  return { request, withdrawPermission, message, escape, object, feedback, feedbackIssue, normalizeSpanishScore, spanishAssessment, roleplay, studyHTML };
})();
