// Node exercises the real transport with synthetic storage. See the browser test
// for the native cross-document IndexedDB transaction and reload checks.
const assert=require("node:assert/strict")
const {sample,continuation,reply}=require("./check-ab-mixed.cjs")
const {run,turns,base99,iso,ledger,exported,latest,tools,read,resumeHistory,buildProviderRequest}=require("./check-ab-coverage.cjs")
const {fetchLlmPayload}=require("../lib/llm-http.ts")
const {registerOfflineMain}=require("../lib/chat-engine.ts")
const {fixedCEpoch,setFixedC,noteOfflineObResult}=require("../lib/fixed-c.ts")
const story=require("../lib/story-storage.ts")
const moments=require("../lib/moments-storage.ts")
const receipts=new Map()
let failed=false
global.indexedDB={open(){
    const open={}
    open.result={close(){},transaction(){
        if(failed) throw Error("synthetic storage failure")
        const tx={objectStore(){return {
            get(key){const read={};queueMicrotask(()=>{read.result=receipts.get(key);read.onsuccess();tx.oncomplete()});return read},
            put(value,key){receipts.set(key,value)}
        }}}
        return tx
    }}
    queueMicrotask(()=>open.onsuccess())
    return open
}}
const narratives=Array.from({length:6},(_,i)=>({id:"story_projection_story_msg_1767225600000_abcde"+i,
    timestamp:iso(7000+i*9000),content:"synthetic-summary-"+i}))
const timeline=Array.from({length:191},(_,i)=>({...base99[i%80],id:"direct-"+i,createdAt:iso(350+i*420),
    content:"private-event-"+i+" "+"文".repeat(46)}))
const history=Array.from({length:15},(_,i)=>({...turns[0],id:"turn-"+(i-1),createdAt:iso((i-1)*120000),
    userContent:"question-"+(i-1),assistantContent:"answer-"+(i-1)}))
function two(key,n,o={}){
    story.loadStoryProjectionEntries=()=>o.stories??narratives
    return sample(key,n,{trial:true,budget:18000,turns:history.slice(0,n+1),events:timeline,...o})
}
function basic(key,n,o={}){
    story.loadStoryProjectionEntries=()=>[]
    moments.loadMomentPosts=()=>[]
    return run(key,n,{events:base99,trial:true,save:false,...o})
}
let count=0,marked=0
async function send(r,expected,o={}){
    const {req,ticket}=r, original=JSON.stringify(req.body)
    let wire,calls=0
    global.fetch=async(url,opts)=>{
        calls++
        assert.equal(url,req.url)
        wire=opts.body
        o.onDispatch?.()
        if(o.abort) throw Error("cancel")
        if(o.status) return new Response("{}",{status:o.status})
        if(o.interrupted) return new Response("data: {}\n\n",{headers:{"Content-Type":"text/event-stream"}})
        if(o.unknown) return new Response("{}")
        if(o.write!=null) return new Response(JSON.stringify({usage:{prompt_tokens:60000,completion_tokens:10,
            prompt_tokens_details:{cached_tokens:40075,cache_write_tokens:o.write}}}))
        return reply(!!req.body.stream)()
    }
    const done=[]
    const trace={id:ticket.round,whenFinished:fn=>done.push(fn),startStep:()=>({id:ticket.id,requestSource:ticket.source,
        markRequestBody(){},recordMemory(){},finish(){}})}
    const pending=fetchLlmPayload(req,{trace:o.noTrace?undefined:trace,diagnosticSessionId:ticket.session,
        signal:o.abort?AbortSignal.abort():undefined})
    if(o.abort) await assert.rejects(pending)
    else await pending
    await new Promise(resolve=>setImmediate(resolve))
    done.forEach(fn=>fn())
    assert.equal(calls,1)
    count++
    const c=req.opusCachePolicy?.history?.coverage
    assert.equal(c?.trial?.action,expected,JSON.stringify([ticket.id,c?.trial,c?.skip,c?.mixedFixed?.blocked]))
    assert.equal(JSON.stringify(req.body),original)
    if(expected==="first"||expected==="reuse"){
        marked++
        const restored=JSON.parse(wire)
        assert.equal(wire.match(/"cache_control":/g).length,3)
        const msg=restored.messages[c.trial.reply-1]
        assert.equal(msg.role,"assistant")
        assert.equal(msg.content.length,1)
        assert.deepEqual(msg.content[0].cache_control,{type:"ephemeral",ttl:"1h"})
        msg.content=msg.content[0].text
        assert.equal(JSON.stringify(restored),original)
        if(ledger.getCacheDiagnostics().enabled) assert.equal(c.verified,true)
    }else assert.equal(wire,original)
    if(ledger.getCacheDiagnostics().enabled){
        const snap=ledger.getCacheDiagnostics().snapshots.find(s=>s.opusRound===ticket.round &&
            (o.noTrace||s.id===ticket.id))
        assert.equal(JSON.stringify(snap?.body),wire)
    }
    if(!o.unsaved) r.save?.()
    return c
}
async function test(){
    assert.equal(fixedCEpoch(),"")
    await send(basic("off",1),undefined)
    setFixedC(true)
    await send(basic("off",2),"exit")
    for(const logs of [true,false]){
        ledger.setCacheDiagnostics(logs)
        for(const phase of [1,2]){
            const key="disableB"+logs+phase
            await send(basic(key,1),"observe")
            if(phase===2)await send(basic(key,2),"first")
            await send(basic(key,phase+1,{disabled:true}),undefined)
            await send(basic(key,phase+2),"exit")
            assert(fixedCEpoch())
        }
        const key="noDraft"+logs
        await send(basic(key,1),"observe")
        await send(basic(key,2),"first")
        const gap=basic(key,3,{disabled:true,config:{historyDraft:undefined}})
        const epoch=fixedCEpoch()
        assert.equal(registerOfflineMain(gap.config),undefined)
        assert.notEqual(fixedCEpoch(),epoch)
        await send(gap,undefined)
        await send(basic(key,3),"exit")
        await send(basic(key,1,{version:2}),"observe")
        await send(basic(key,2,{version:2}),"first")
    }
    ledger.setCacheDiagnostics(true)
    for(let n=1;n<=12;n++){
        const r=sample("one",n,{trial:true})
        const c=await send(r,n===1?"observe":n===2?"first":"reuse")
        assert.deepEqual([c.b,c.mixedFixed.end,c.trial.reply],[14,15,n===1?undefined:17])
        if(n>=10) assert.equal(c.segments.at(-1).message,34)
        assert.equal(latest().mixedOpportunity.action,c.trial.action)
    }
    for(let n=1;n<=12;n++){
        const r=two("two",n,{stream:true})
        const c=await send(r,n===1?"observe":n===2?"first":"reuse",{unsaved:true,write:n===2?6953:0})
        assert.deepEqual([c.b,c.mixedFixed.end,c.trial.reply],[6,7,n===1?undefined:9])
        const counts=latest().segments[0].counts
        assert.deepEqual([counts.direct,counts.moments,counts.story],[191,3,6])
        assert.equal(Object.values(counts).reduce((a,b)=>a+b),200)
        if(n===2)assert.equal(exported().rounds[0].requests[0].history.trial.combinedWrite,6953)
        if(n===11){
            const t=continuation(r,true)
            await send(t,"reuse")
            const bad=continuation(r,true)
            bad.ticket.id+="-choice"
            bad.req.body.tool_choice="auto"
            assert.equal((await send(bad,"skip")).trial.reason,"choice")
            const dropped=continuation(r,true)
            dropped.ticket.id+="-definition"
            delete dropped.req.body.tools
            assert.equal((await send(dropped,"skip")).trial.reason,"tools")
            noteOfflineObResult(r.d,true,"OB-E123 synthetic")
            assert.equal(r.d.toolFailed,true)
            assert(!r.d.toolAuthFailed)
            noteOfflineObResult(r.d,false,"HTTP 401 synthetic")
            const fallback=continuation(r,true)
            fallback.ticket.id+="-failed"
            fallback.req=buildProviderRequest(r.config,r.preset,[...r.messages,
                {role:"assistant",content:"",toolCalls:[{name:"ob_search",id:"x",args:{}}]},
                {role:"tool",toolCallId:"x",name:"ob_search",content:"synthetic auth failure"}],{stream:true})
            assert.equal((await send(fallback,"skip")).trial.reason,"tool_failed")
            assert.equal(fallback.req.body.tools,undefined)
            assert.equal(exported().rounds[0].requests.at(-1).history.toolCheck.auth,true)
        }
        r.save()
        assert.equal(read(r.d).writes,0)
    }
    for(const v of ["edit","delete","late","id","order","unknown","extra","plugin","duplicate"]){
        await send(two(v,1),"observe")
        await send(two(v,2),"first")
        const stories=structuredClone(narratives),o={stories}
        if(v==="edit")stories[0].content=stories[0].content.replace("summary","changed")
        if(v==="delete")stories.pop()
        if(v==="late")stories.push({...stories[0],id:"story_projection_story_msg_1767225600000_late01"})
        if(v==="id")stories[0].id="story_projection_story_msg_1767225600000_other1"
        if(v==="order")[stories[1].id,stories[0].id]=[stories[0].id,stories[1].id]
        if(v==="unknown")stories[0].id="temporary"
        if(v==="duplicate")stories[1].id=stories[0].id
        if(v==="extra")o.afterBuild=r=>r.body.cache_control={type:"ephemeral",ttl:"1h"}
        if(v==="plugin")o.plugin=msgs=>msgs[6].content="short"
        await send(two(v,3,o),"exit")
        await send(two(v,4),"exit")
    }
    for(const [i,o] of [{status:429},{interrupted:true}, {abort:true},{unsaved:true}].entries()){
        const key="failure"+i
        await send(basic(key,1),"observe")
        await send(basic(key,2),o.abort?"exit":"first",{...o,unsaved:true})
        await send(basic(key,3),"exit")
    }
    for(const [i,opt] of [{status:429},{interrupted:true}].entries()){
        const key="error-save"+i
        await send(basic(key,1),"observe")
        await send(basic(key,2),"first",opt)
        await send(basic(key,3),"exit")
    }
    await send(basic("missing",1),"observe")
    await send(basic("missing",2),"first",{unknown:true,noTrace:true})
    await send(basic("missing",3),"reuse")
    for(const ms of [-1,0,1]){
        const key="time"+ms
        await send(basic(key,1),"observe")
        await send(basic(key,2,{offset:58*60000+ms}),ms<0?"first":"exit")
    }
    for(const delta of [-1,0,1]){
        const key="cap"+delta,o={budget:7800,growth:33+delta}
        await send(basic(key,1,o),"observe")
        await send(basic(key,2,o),delta<0?"exit":"first")
    }
    await send(basic("disabled",1),"observe")
    setFixedC(false)
    await send(basic("disabled",2),undefined)
    setFixedC(true)
    await send(basic("disabled",3),"exit")
    await send(basic("storage",1),"observe")
    failed=true
    await send(basic("storage",2),"exit")
    failed=false
    await send(basic("storage",3),"exit")
    await send(basic("b",1),"observe")
    await send(basic("b",2),"first")
    await send(basic("b",3,{fixed:"bad"}),"exit")
    await send(basic("b",4),"exit")
    await send(basic("retry",1),"observe")
    for(let n=1;n<=2;n++){
        const r=basic("retry",2,{retry:true})
        await send(r,"exit",{write:1500})
        assert.equal(read(r.d).writes,n)
    }
    assert.equal(basic("retry",3).d.diagnostic.reason,"rewrite_pause")
    resumeHistory()
    await send(basic("late-bill",1,{events:[]}),"wait")
    const later={events:base99.slice(34).map((e,i)=>({...e,createdAt:iso(125000+i)}))}
    const old=basic("late-bill",2,later)
    await send(old,"observe",{unknown:true})
    const first=basic("late-bill",3,later)
    await send(first,"first",{write:6953,onDispatch(){
        old.bill(1500,{...old.ticket})
        first.bill(1500,{...first.ticket,id:"tool-early",continuation:true})
        first.bill(0,{...first.ticket,id:"summary-early",policy:undefined})
    }})
    first.bill(1500,{...first.ticket})
    first.bill(0,{...first.ticket,id:"summary-late",policy:undefined})
    assert.equal(read(first.d).writes,1)
    await send(basic("late-bill",4,later),"exit",{write:1500})
    assert.equal(basic("late-bill",5,later).d.diagnostic.reason,"rewrite_pause")
    resumeHistory()
    for(const mode of ["pause","clear","new","reverse","delayed-clear"]){
        const key="late-"+mode
        await send(basic(key,1,{events:[]}),"wait")
        const prior=basic(key,2,later)
        await send(prior,"observe",{unknown:true})
        const planned=basic(key,3,later)
        await send(planned,"first",{write:6953})
        const late=write=>prior.bill(write,{...prior.ticket})
        if(mode==="pause"){
            late(1500)
            late(1500)
            assert.equal(read(planned.d).writes,1)
            assert.equal(read(planned.d).round,planned.d.round)
            await send(basic(key,4,later),"exit",{write:1500})
        }else if(mode==="new"){
            const renewed=basic(key,1,{version:2})
            await send(renewed,"observe")
            late(1500)
            assert.deepEqual([read(renewed.d).writes,read(renewed.d).round],[0,renewed.d.round])
            continue
        }else{
            const laterMain=basic(key,4,later)
            await send(laterMain,"reuse",{write:mode==="clear"?0:1500})
            late(mode==="delayed-clear"?0:1500)
            assert.equal(read(laterMain.d).round,laterMain.d.round)
            if(mode==="clear"||mode==="delayed-clear"){
                assert.equal(read(laterMain.d).writes,mode==="clear"?0:1)
                continue
            }
        }
        assert.equal(read(planned.d).writes,2)
        assert.equal(basic(key,5,later).d.diagnostic.reason,"rewrite_pause")
        resumeHistory()
    }
    // Two different warm requests can both report late across a neutral first write.
    const double="two-unresolved"
    await send(basic(double,1,{events:[]}),"wait")
    const waiting=basic(double,2,{events:[]})
    await send(waiting,"wait",{unknown:true})
    const batch={events:base99.slice(34).map((e,i)=>({...e,createdAt:iso(245000+i)}))}
    const observed=basic(double,3,batch)
    await send(observed,"observe",{unknown:true})
    const locked=basic(double,4,batch)
    await send(locked,"first",{write:6953})
    observed.bill(1500,{...observed.ticket})
    assert.equal(read(locked.d).writes,1)
    waiting.bill(1500,{...waiting.ticket})
    assert.equal(read(locked.d).writes,2)
    assert.equal(basic(double,5,batch).d.diagnostic.reason,"rewrite_pause")
    resumeHistory()
    for(let n=1;n<=5;n++)await send(basic("long",n,{offset:(n-1)*1200000}),n===1?"observe":n===2?"first":"reuse")
    for(const target of [3999,4000,4001]){
        const events=structuredClone(base99.slice(34,80))
        const size=basic("probe",1,{events}).c.segments[0].tokens
        events.at(-1).content+="x".repeat((target-size)*4)
        const c=await send(basic("threshold"+target,1,{events}),"observe")
        assert.equal(c.segments[0].tokens,target)
        await send(basic("threshold"+target,2,{events}),target<4000?"exit":"first")
    }
    ledger.setCacheDiagnostics(false)
    await send(basic("no-logs",1),"observe")
    await send(basic("no-logs",2),"first",{noTrace:true,write:6953})
    await send(basic("no-logs",3),"reuse")
    assert.equal(ledger.getCacheDiagnostics().snapshots.length,0)
    ledger.setCacheDiagnostics(true)
    for(const secret of ["story_projection","private-event-","synthetic-summary","private-key","https://","ob_search",fixedCEpoch()])
        assert(!JSON.stringify(exported()).includes(secret))
    for(const n of [1,2,3,4,9,11,12]){
        const net=N=>N*(3.8*Math.max(n-2,0)-4*Number(n>=2))/1e6
        console.log("hypothetical",n,net(1800).toFixed(7),net(6953).toFixed(7))
    }
    console.log("PASS intercepted",count,"marked and reversed",marked)
}
test().catch(e=>{console.error(e);process.exitCode=1})
