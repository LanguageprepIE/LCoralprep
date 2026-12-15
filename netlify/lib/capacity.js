import {randomInt,randomUUID} from 'node:crypto';

// Site-wide strong reads + conditional writes. Twenty disjoint shares of all
// global ceilings keep unrelated requests from contending on one counter.
// Never change SHARDS in a live month. All amounts are integer nano-USD.
const SHARDS=20, MINUTE=60000, LEASE=65000;
const monthOf = time => new Date(time).toISOString().slice(0,7);
const share = (n,i) => Math.floor(n/SHARDS) + Number(i < n%SHARDS);
const keyFor = i => 'capacity/v1/partition/'+i;
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
const valid = n => Number.isSafeInteger(n) && n>=0;
const read = async (store,key) => {
    const row=await store.getWithMetadata(key,{type:'json',consistency:'strong'});
    if (row && (!row.etag || !row.data || !valid(row.data.revision))) throw Error('Invalid meter');
    return row;
};
async function write(store,key,row,value) {
    value.revision=(row?.data.revision??0)+1;
    const result=await store.setJSON(key,value,row?{onlyIfMatch:row.etag}:{onlyIfNew:true});
    if (typeof result.modified!=='boolean') throw Error('Unconfirmed meter write');
    return result.modified;
}

// Luna Standard text, including reasoning tokens in output. The cache field
// is a subset of input. Missing or inconsistent usage retains the reservation.
export function lunaCost(usage) {
    const input=usage?.input_tokens, cached=usage?.input_tokens_details?.cached_tokens??0;
    const output=usage?.output_tokens;
    if (![input,cached,output].every(valid) || !input || cached>input ||
        (usage.total_tokens!=null && usage.total_tokens!==input+output)) return null;
    return (input-cached)*100 + cached*10 + output*500;
}

async function sessionSlot(store,session,clock) {
    const key='capacity/v1/session/'+(session.permission||session.id);
    for(let n=0;n<16;n++) {
        const row=await read(store,key);
        const now=clock();
        const calls=(row?row.data.calls:[]).filter(t=>t>now-MINUTE);
        if(calls.length>=15) return false;
        if(await write(store,key,row,{calls:[...calls,now]})) return true;
        await pause(randomInt(3,18));
    }
    return false;
}

export async function reserve(store,config,session,bytes,clock=Date.now) {
    if(!await sessionSlot(store,session,clock)) return 'SESSION_LIMIT';
    const start=clock(), id=randomUUID();
    const gemini=config.provider==='gemini';
    // Conservative UTF-8 upper bound plus envelope and full output allowance.
    const tokens=bytes+512+3000;
    const hold=gemini?225000000:(bytes+512)*100+3000*500;
    const offset=randomInt(SHARDS), stride=[1,3,7,9,11,13,17,19][randomInt(8)];
    let reason='BUDGET_EXHAUSTED';
    for(let j=0;j<SHARDS && clock()-start<5500;j++) {
        const i=(offset+j*stride)%SHARDS, key=keyFor(i);
        const row=await read(store,key);
        const now=clock(), month=monthOf(now);
        if(now>=session.expiresAt) return 'SESSION_LIMIT';
        const state=row?row.data:{months:{},recent:[],active:[]};
        const spent=state.months[month]??0;
        if(!valid(spent)) throw Error('Invalid monthly total');
        if(spent+hold>share(config.budgetMicros*1000,i)) continue;
        state.active=state.active.filter(a=>a.until>now);
        state.recent=state.recent.filter(a=>a.at>now-MINUTE);
        if(state.active.length>=3) { reason='CAPACITY_BUSY'; continue; }
        if(state.recent.length>=share(config.minuteRequests,i) ||
            state.recent.reduce((sum,r)=>sum+r.tokens,tokens)>100000) {
            reason='LOCAL_RATE_LIMIT'; continue;
        }
        state.recent.push({id,at:now,tokens});
        state.active.push({id,until:now+LEASE});
        state.months[month]=spent+hold;
        if(await write(store,key,row,state)) return {id,key,month,hold,at:now,gemini};
        reason='CAPACITY_BUSY';
    }
    return clock()-start>=5500?'CAPACITY_BUSY':reason;
}

// A crashed instance leaves its upper bound charged. Only this reservation
// can be settled, once, and only against its original UTC month.
export async function settle(store,ticket,usage,notBilled=false) {
    const {id,key,month,hold,gemini}=ticket;
    const cost=notBilled?0:gemini?null:lunaCost(usage);
    for(let attempt=0;attempt<14;attempt++) {
        const row=await read(store,key), state=row?.data;
        if(!state || !state.active.some(a=>a.id===id)) return false;
        state.active=state.active.filter(a=>a.id!==id);
        const prior=state.months[month];
        if(!valid(prior)||prior<hold) throw Error('Invalid reservation');
        state.months[month]=prior-hold+(cost??hold);
        const call=state.recent.find(r=>r.id===id);
        if(call && cost!==null) call.tokens=notBilled?0:Math.max(3000,usage.input_tokens+usage.output_tokens);
        if(await write(store,key,row,state)) {
            if(cost===null) console.warn('LC_METER_RESERVATION_RETAINED');
            if(cost>hold) console.warn('LC_METER_PRICE_MISMATCH');
            return true;
        }
        await pause(randomInt(4,26));
    }
    throw Error('Meter settlement conflict');
}
