const assert=require("node:assert/strict")
const root=process.cwd()
const {run,base99,iso,turns,capture,ledger,exported,latest,tools,buildProviderRequest}=require(root+"/scripts/check-ab-coverage.cjs")
const {fetchLlmPayload}=require(root+"/lib/llm-http.ts")
const {estimateTokens}=require(root+"/lib/token-counter.ts")
const storage=require(root+"/lib/moments-storage.ts")
const realBodies=[]
let response=()=>new Response('{"usage":{"prompt_tokens":60000,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":40075,"cache_write_tokens":0}}}')
global.fetch=async (url,opts)=>{ realBodies.push(opts.body); return response() }
async function transport(r, respond=response) {
    const {req,ticket}=r
    const done=[]
    const trace={id:ticket.round,whenFinished:cb=>done.push(cb),startStep:()=>({id:ticket.id,requestSource:ticket.source,
        markRequestBody(){},recordMemory(){},finish(){}})}
    const previous=response
    response=respond
    try { await fetchLlmPayload(req,{diagnosticSessionId:ticket.session,trace}) } finally { response=previous }
    assert.equal(realBodies.at(-1),JSON.stringify(req.body))
    await new Promise(resolve=>setImmediate(resolve))
    done.forEach(cb=>cb())
}
async function check(){
for(const budget of [7800,9000]) for(const variant of ["same",270,150,60,"edit","id","assistant"]){
    const key=budget+"-"+variant
    for(let n=1;n<=5;n++){
        const events=structuredClone(base99), history=structuredClone(turns.slice(0,n))
        if(n>=3){
            if(typeof variant==="number") events.push({...base99[0],id:"late",content:"late",createdAt:iso(variant*1000)})
            if(variant==="edit") events[88].content=events[88].content.replace("文","字")
            if(variant==="id") events[88].id="different"
            if(variant==="assistant") history[1].id="another"
        }
        const r=run(key,n,{events,budget,turns:history})
        assert.equal(r.count,2)
        await transport(r)
        const c=latest(), f=c.opportunity
        assert.deepEqual([c.before,c.after,c.ambiguous],[34,events.length-34,0])
        assert.equal(!!r.d.alternative,budget===7800 && n>=3)
        assert.deepEqual(c.segments.map(s=>s.start),n>=3 && [150,270].includes(variant)?[1,4,variant===150?7:9]:[1,4])
        assert.equal(c.segments[0].startBlock,2)
        if(n<3) assert.deepEqual([c.segments[1].utf16,f.eventEstimatedTokens],[8741,4813])
        if(n===1) assert.equal(f.action,"observe")
        else if(n===2) {
            assert.equal(f.action,"first")
            assert.equal(f.samePrefix,undefined)
            assert.equal(f.reply,6)
        } else if(["same",150,270].includes(variant)){
            assert.equal(f.action,"reuse")
            assert.equal(f.samePrefix,true)
            assert.equal(f.laterSegmentsOnly,true)
            if(variant!=="same") assert.equal(c.equalThroughEvent,undefined)
        } else {
            assert.ok(["exit","skip"].includes(f.action))
            if(n===3){
                assert.equal(f.samePrefix,["id","assistant"].includes(variant))
                if(variant==="id") assert.equal(f.sameSource,false)
                if(variant==="assistant") assert.equal(f.sameReply,false)
            }
        }
        const serialized=JSON.stringify(exported())
        for(const secret of ["private-","https://","evt0","turn-","msg34","question-",r.c.fixed?.source,r.c.savedPair])
            if(secret) assert.ok(!serialized.includes(secret))
    }
}
const groups=ledger.getOpusLedger()
for(const selection of [[groups[0]],[groups[0],groups[2]]]){
    const f=exported(selection,"round").rounds[0].requests[0].history.coverage.opportunity
    assert.equal(f.samePrefix,undefined)
}
for(const [i,mutate] of [
    r=>r.body.messages[3].content="short",r=>r.body.messages[3].content=r.body.messages[3].content.replace("文","改"),
    r=>r.url+="?changed",r=>r.body.tools=[],r=>r.body.model="other",r=>r.body.reasoning.effort="high",
    r=>r.body.max_tokens=123,r=>r.body.messages[0].content[0].cache_control.ttl="5m",
    r=>r.body.messages[2].content[0].text="edited",r=>r.body.messages[4].role="system",
    r=>r.body.cache_control={type:"ephemeral"},r=>r.body.provider.only=["other"]
].entries()) for(let n=1;n<=2;n++){
    const r=run("wire"+i,n,{events:base99,afterBuild:mutate})
    await transport(r)
    const c=latest()
    assert.equal(c.verified,false)
    assert.equal(c.opportunity.action,"skip")
    if(i<2) {
        assert.equal(c.ambiguous,65)
        assert.equal(c.segments[1].estimatedTokens,estimateTokens(r.req.body.messages[3].content))
    }
}
for(const plugin of [list=>list[0].content=list[0].content.replace("文","改"),
    list=>list[0].marker+=" + shortTermMemory-open",list=>list[1].marker="bad"]){
    run("opening"+String(plugin),1,{...capture,events:base99,plugin})
    assert.equal(latest().ambiguous,34)
}
const post={id:"post",authorType:"character",authorId:"c",content:"post",visibility:[],likes:[],createdAt:iso(30000)}
storage.loadMomentPosts=()=>[post]
storage.loadMomentComments=()=>[]
run("mixed",1,{...capture,events:base99,batches:true})
assert.ok(latest().segments[1].categories.includes("moments"))
assert.equal(latest().skip,"mixed")
post.createdAt=iso(-5000)
for(let n=1;n<=3;n++){
    if(n===3) storage.loadMomentComments=()=>[{id:"comment",postId:"post",authorType:"user",authorId:"user",
        content:"late",createdAt:iso(149000),privateBatch:{id:"batch",at:Date.parse(iso(150000))}}]
    run("batch",n,{...capture,events:base99,batches:true})
}
assert.equal(latest().opportunity.action,"reuse")
assert.ok(latest().segments.at(-1).categories.includes("moments"))
storage.loadMomentPosts=()=>[]
for(let n=1;n<=3;n++) run("released",n,{...capture,events:base99})
ledger.getCacheDiagnostics().snapshots.find(s=>s.opusRound===ledger.getOpusLedger()[1].entries[0].round).body=undefined
assert.equal(latest().opportunity.samePrefix,undefined)
ledger.clearCacheDiagnostics()
assert.equal(latest().opportunity.action,"skip")
run("tool",1,{...capture,events:base99})
const main=run("tool",2,{...capture,events:base99,save:false})
const toolReq=buildProviderRequest(main.config,main.preset,[...main.messages,
    {role:"assistant",content:"",toolCalls:[{id:"x",name:"ob_search",args:{query:"private-query"}}]},
    {role:"tool",name:"ob_search",toolCallId:"x",content:"private-result"}],{tools})
const toolTicket={...main.ticket,id:"tool-request",continuation:true,policy:toolReq.opusCachePolicy,
    source:{mode:"offline",kind:"tool_result"}}
ledger.captureCacheRequest(toolReq,toolTicket.session,toolTicket.id,toolTicket.source,{bodyText:JSON.stringify(toolReq.body)})
ledger.startOpusCapture(toolTicket)
ledger.finishCacheRequest(toolTicket.id,"complete",200)
main.bill(0,toolTicket)
main.save()
const round=exported().rounds[0]
assert.deepEqual(round.requests.map(r=>r.history.coverage.opportunity.action),["first","reuse"])
const onlyTool={...ledger.getOpusLedger()[0],entries:[ledger.getOpusLedger()[0].entries[1]]}
assert.equal(exported([onlyTool],"round").rounds[0].requests[0].history.coverage.opportunity.action,"skip")
assert.ok(!JSON.stringify(round).includes("private-"))
// Run the same built-in notice insertion as offline chat, before plugins.
const normal=response
for(const budget of [7800,9000]) for(const stream of [false,true]){
    const key="ob-"+budget+stream
    if(stream) response=()=>new Response("data: {}\n\ndata: [DONE]\n\n",{headers:{"Content-Type":"text/event-stream"}})
    for(let n=1;n<=4;n++){
        const r=run(key,n,{budget,stream,ob:true,events:base99,save:false})
        assert.equal(!!r.req.body.stream,stream)
        assert.equal(r.count,2)
        assert.equal(r.c.b,4)
        await transport(r)
        r.save()
        assert.equal(latest().opportunity.action,["observe","first","reuse","reuse"][n-1])
        assert.equal(latest().opportunity.reply,n>1?7:undefined)
    }
    const calls="calls-"+key
    run(calls,1,{...capture,budget,stream,ob:true,events:base99})
    for(let n=2;n<=3;n++){
        const r=run(calls,n,{budget,stream,ob:true,events:base99,save:false})
        await transport(r)
        const req=buildProviderRequest(r.config,r.preset,[...r.messages,
            {role:"assistant",content:"",toolCalls:[{id:"x",name:"ob_search",args:{query:"private-query"}}]},
            {role:"tool",name:"ob_search",toolCallId:"x",content:"private-result"}],{tools,stream})
        assert.equal(req.opusContinuation,true)
        await transport({req,ticket:{...r.ticket,id:r.ticket.id+"-tool",source:{mode:"offline",kind:"tool_result"}}})
        r.save()
        assert.deepEqual(exported().rounds[0].requests.map(e=>e.history.coverage.opportunity.action),
            [n===2?"first":"reuse","reuse"])
    }
    response=normal
    for(const [index,plugin] of [m=>m[0].content=m[0].content.replace("线下","线上"),
        m=>m.unshift({role:"system",content:"extra"})].entries()){
        run(key+"bad"+index,1,{...capture,events:base99,budget,ob:true,stream,plugin})
        assert.equal(latest().opportunity.reason,"plugin")
    }
}
const early=base99.slice(0,34)
const shifted=early.concat(base99.slice(34).map((x,i)=>({...x,id:"new"+i,createdAt:iso(361000+i*1000)})))
for(let n=1;n<=6;n++){
    run("lost",n,{...capture,events:n<3?base99:n===3?early:shifted})
    if(n>=3) assert.ok(["exit","skip"].includes(latest().opportunity.action))
}
const tail=exported(ledger.getOpusLedger().slice(0,4))
assert.ok(tail.rounds.every(g=>["skip","exit"].includes(g.requests[0].history.coverage.opportunity.action)))
for(let n=1;n<=6;n++){
    run("empty",n,{...capture,events:n<4?early:shifted})
    if(n>=4) assert.equal(latest().opportunity.action,["observe","first","reuse"][n-4])
}
assert.equal(exported(ledger.getOpusLedger().slice(0,4)).rounds[0].requests[0].history.coverage.opportunity.action,"skip")
for(let n=1;n<=5;n++){
    run("new-cycle",n,{...capture,events:n<4?base99:shifted,version:n<4?1:2})
    if(n>=4) assert.equal(latest().opportunity.action,n===4?"observe":"first")
}
run("conflict",1,{...capture,events:base99})
run("conflict",2,{...capture,events:base99,save:false})
run("conflict",2,{...capture,events:base99})
assert.equal(latest().opportunity.action,"skip")
const [winner,,origin]=ledger.getOpusLedger()
assert.equal(exported([winner,origin]).rounds[0].requests[0].history.coverage.opportunity.action,"skip")
run("conflict",3,{...capture,events:base99})
assert.equal(latest().opportunity.action,"skip")
const released=ledger.getCacheDiagnostics().snapshots[0]
released.body=undefined
released.bodyReleased=true
assert.equal(latest().verified,true)
assert.equal(latest().segments[1].estimatedTokens,4813)
assert.equal(latest().opportunity.action,"skip")
const unverified=()=>{
    const c=latest()
    assert.equal(c.verified,false)
    assert.equal(c.state,"skip")
    assert.equal(c.skip,"unverified")
    assert.equal(c.segments,undefined)
    assert.equal(c.eventEstimatedTokens,undefined)
    assert.equal(c.eventUtf16,undefined)
}
run("oversize",1,{...capture,events:base99,afterBuild:req=>{req.body.messages[3].content="short";req.body.padding="x".repeat(8000001)}})
assert.equal(ledger.getCacheDiagnostics().snapshots[0].body,undefined)
unverified()
for(const [mode,expected] of [["429","http_error"],["stream","interrupted"],["cancel","aborted"],["no-trace","complete"]]){
    response=mode==="429"?()=>new Response('{"error":"limited"}',{status:429}):
        mode==="stream"?()=>new Response("data: {}\n\n",{headers:{"Content-Type":"text/event-stream"}}):
        mode==="cancel"?()=>{throw Error("cancelled")}:normal
    const r=run(mode,1,{events:base99,save:false})
    const opts={diagnosticSessionId:"synthetic",signal:mode==="cancel"?AbortSignal.abort():undefined}
    if(mode==="cancel") await assert.rejects(fetchLlmPayload(r.req,opts))
    else await fetchLlmPayload(r.req,opts)
    await new Promise(resolve=>setImmediate(resolve))
    const ticket=ledger.getOpusLedger()[0].entries[0]
    assert.equal(ticket.id,ledger.getCacheDiagnostics().snapshots[0].id)
    assert.equal(ticket.outcome,expected)
    assert.equal(latest().opportunity.action,"skip")
}
response=normal
ledger.setCacheDiagnostics(false)
await transport(run("off",1,{events:base99,afterBuild:req=>req.body.messages[3].content="short"}))
unverified()
assert.equal(ledger.getCacheDiagnostics().snapshots.length,0)
assert.equal(latest().opportunity.action,"skip")
console.log("PASS",realBodies.length,"intercepted requests, provenance, selected snapshots, moments, redaction")
}
if(require.main!==module) module.exports={transport,realBodies}
else check().catch(error=>{console.error(error);process.exitCode=1})
