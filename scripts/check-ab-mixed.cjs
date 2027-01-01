// Run from the application root. Optional --compare <clean baseline root> compares exact synthetic bodies.
const assert=require("node:assert/strict")
const {transport,realBodies}=require("./check-ab-segments.cjs")
const {run,base99,iso,turns,capture,ledger,exported,latest,tools,buildProviderRequest}=require(process.cwd()+"/scripts/check-ab-coverage.cjs")
const storage=require(process.cwd()+"/lib/moments-storage.ts")
const post={id:"private-post",authorType:"character",authorId:"c",content:"post",visibility:[],likes:[],createdAt:iso(20000)}
const comments=[40000,60000].map((t,i)=>({id:"comment"+i,postId:post.id,authorType:"user",authorId:"user",content:"late"+i,createdAt:iso(t-1000),privateBatch:{id:"private-batch"+i,at:Date.parse(iso(t))}}))
const hist=Array.from({length:34},(_,i)=>({...turns[0],id:"turn-"+(i-5),createdAt:iso((i-5)*120000),userContent:"question-"+(i-5),assistantContent:"answer-"+(i-5)+"文".repeat(250)}))
const direct=Array.from({length:139},(_,i)=>({...base99[i%99],id:"direct"+i,content:"m"+i+" "+"文".repeat(47),createdAt:iso(i<129?500+i*600:1080500+500*(i-129))}))
function sample(scope,n,o={}) {
    storage.loadMomentPosts=()=>o.posts??[post]
    storage.loadMomentComments=()=>o.comments??comments
    return run(scope,n,{budget:9000,ob:true,turns:hist.slice(0,5+n),batches:true,events:direct.slice(0,n<10?129:139),save:false,...o})
}
const usage={prompt_tokens:60000,completion_tokens:10,prompt_tokens_details:{cached_tokens:40075,cache_write_tokens:0},cost:0.125}
const reply=stream=>()=>new Response(stream?"data: "+JSON.stringify({usage})+"\n\ndata: [DONE]\n\n":JSON.stringify({usage}),{headers:{"Content-Type":stream?"text/event-stream":"application/json"}})
const rejected=()=>new Response('{"error":"limited"}',{status:429})
function continuation(r,stream) {
    const req=buildProviderRequest(r.config,r.preset,[...r.messages,
        {role:"assistant",content:"",toolCalls:[{id:"x",name:"ob_search",args:{query:"private-query"}}]},
        {role:"tool",name:"ob_search",toolCallId:"x",content:"private-result"}],{tools,stream})
    assert.equal(req.opusContinuation,true)
    return {req,ticket:{...r.ticket,id:r.ticket.id+"-tool",source:{mode:"offline",kind:"tool_result"}}}
}
const baseline=process.argv.includes("--baseline")
const bills=[]
async function send(r,respond){
    await transport(r,respond)
    const row=ledger.getOpusLedger()[0].entries.at(-1)
    bills.push([row.input,row.read,row.write,row.output,row.cost,row.estimate,row.outcome])
}
async function trajectories(){
    for(const mixed of [true,false]) for(const tool of [false,true]) {
        const scope="route-"+mixed+tool
        const count=mixed&&!tool?12:3
        let previous
        for(let n=1;n<=count;n++) {
            const r=sample(scope,n,{posts:mixed?[post]:[],tools:tool?tools:[]})
            assert.equal(r.count,2)
            await send(r,reply(false))
            if(tool&&n>1) await send(continuation(r,false),reply(false))
            r.save()
            const msgs=r.req.body.messages
            if(previous) assert.equal(JSON.stringify(previous.slice(0,n===2?15:17)),JSON.stringify(msgs.slice(0,n===2?15:17)))
            previous=msgs
            if(baseline)continue
            const c=latest(), f=mixed?c.mixedOpportunity:c.opportunity
            assert.equal(c.b,14)
            assert.equal(f?.action,n===1?"observe":n===2?"first":"reuse",scope+n+JSON.stringify(f))
            if(mixed){
                assert.deepEqual([c.skip,f.direct,f.moments,f.eventEnd,f.eventEstimatedTokens,c.after],[n<10?"mixed":"boundary",129,3,15,5445,n<10?129:139])
                assert.equal(!!r.d.alternative,n>=10)
                assert.equal(f.reply,n===1?undefined:17)
                assert.equal(f.samePrefix,n>=3?true:undefined)
                if(n>1) for(const field of ["sameSource","sameInput","sameReply","sameEvent"]) assert.equal(f[field],true)
                if(n>=10) assert.deepEqual([f.laterSegmentsOnly,c.segments.at(-1).start,c.segments.at(-1).estimatedTokens],[true,34,418])
                assert.equal(c.opportunity.action,"skip")
            } else assert.equal(c.mixedOpportunity,undefined)
            if(tool&&n>1) {
                const calls=exported().rounds[0].requests
                assert.equal(calls[1].history.coverage[mixed?"mixedOpportunity":"opportunity"].action,"reuse")
            }
        }
        if(!baseline && mixed&&!tool) costs()
    }
}
function costs(){
    const trajectory=ledger.getOpusLedger().slice(0,12).reverse()
    for(const [n,low,high] of [[1,0,0],[2,-.0072,-.027812],[3,-.00036,-.0013906],[4,.00648,.0250308],[9,.04068,.1571378],[12,.0612,.236402]]) {
        const actions=exported(trajectory.slice(0,n)).rounds.map(g=>g.requests[0].history.coverage.mixedOpportunity.action)
        const writes=actions.filter(a=>a==="first").length, reads=actions.filter(a=>a==="reuse").length
        const net=N=>Number((N*(3.8*reads-4*writes)/1e6).toFixed(7))
        assert.deepEqual([writes,reads,net(1800),net(6953)],[n>1?1:0,Math.max(n-2,0),low,high])
        console.log("hypothetical",n,writes,reads,net(1800),net(6953))
    }
    const json=JSON.stringify(exported(trajectory))
    for(const secret of ["private-","turn-","direct0","question-","https://","moment-batch:",ledger.getCacheDiagnostics().snapshots[0].history.coverage.mixedFixed.source])
        assert(!json.includes(secret))
}
async function main(){
    await trajectories()
    if(baseline) { process.stdout.write(JSON.stringify({realBodies,bills}));return }
    if(process.argv[2]==="--compare"){
        const child=require("node:child_process").spawnSync(process.execPath,[__filename,"--baseline"],{cwd:process.argv[3],env:{...process.env,NODE_PATH:process.cwd()+"/node_modules"},encoding:"utf8",maxBuffer:32000000})
        assert.equal(child.status,0,child.stderr)
        const prior=JSON.parse(child.stdout)
        assert.equal(prior.realBodies.length,realBodies.length)
        realBodies.forEach((body,i)=>assert(body===prior.realBodies[i],"changed request "+i))
        assert.deepEqual(bills,prior.bills)
        console.log("PASS baseline bodies + usage + fees",bills.length)
    }
    await negatives()
    console.log("PASS mixed",realBodies.length)
}
module.exports={sample,continuation,reply,post,comments}
if(require.main===module) main().catch(e=>{console.error(e);process.exitCode=1})
async function negatives(){
    const ok=f=>["observe","first","reuse"].includes(f?.action)
    const skip=c=>assert(!ok(c?.mixedOpportunity)&&!ok(c?.opportunity),"unexpected opportunity "+JSON.stringify(c?.mixedOpportunity))
    const step=(key,n,o={})=>{const r=sample(key,n,{...capture,save:true,...o});return r.c?latest():undefined}
    const start=(key,o={})=>{step(key,1,o);step(key,2,o)}
    const altered=(list,i,delta)=>list.map((m,k)=>k===i?{...m,...delta}:m)
    const event=direct.slice(0,129)
    const late={...event[0],id:"late",createdAt:iso(150000)}
    const extra={...comments[0],id:"more",privateBatch:{id:"added",at:Date.parse(iso(150000))}}
    for (const [key,options] of Object.entries({
        batch:{comments:altered(comments,0,{privateBatch:{...comments[0].privateBatch,id:"changed"}})},
        post:{posts:[{...post,content:"edit"}]},
        shifted:{events:event.map((m,i)=>i<2?{...m,id:event[1-i].id}:m)},
        change:{events:altered(event,20,{content:event[20].content.replace("文","改")})},
        removed:{events:event.slice(1)},retracted:{events:altered(event,15,{isRetracted:true})},
        inserted:{events:event.concat({...late,createdAt:iso(3000)})},
        assistant:{turns:altered(hist.slice(0,8),6,{id:"other"})},
        input:{turns:altered(hist.slice(0,8),6,{userContent:"new"})},
        answer:{turns:altered(hist.slice(0,8),6,{assistantContent:"new"})},
        noId:{events:altered(event,2,{id:""})},
        duplicate:{events:altered(event,2,{id:event[0].id})},
        missingBatch:{comments:altered(comments,0,{privateBatch:{...comments[0].privateBatch,id:""}})},
        reading:{events:altered(event,15,{origin:"reading_discuss"})},
        pure:{posts:[]},moments:{events:[]},gone:{posts:[],events:[]},
        unclosed:{history:h=>{h.at(-2).nativeToolCalls=[{id:"open",name:"synthetic",args:{}}]}},
        retry:{retry:true},unsaved:{save:false},badRoute:{afterBuild:req=>req.url+="?different"},
    })){
        start(key)
        const c=step(key,3,options)
        try{skip(c)}catch(e){throw Error(key+" "+e.message)}
        if(["batch","shifted"].includes(key)) assert.deepEqual([c.mixedOpportunity.sameSource,c.mixedOpportunity.samePrefix],[false,true])
        if(["pure","moments","gone"].includes(key))assert.equal(c.mixedOpportunity.action,"exit")
        if(["gone","batch","reading","unsaved","pure"].includes(key))skip(step(key,4))
    }
    for(const [k,o] of Object.entries({onlyMoments:{events:[]},onlyReading:{events:event.map(m=>({...m,origin:"reading_discuss"}))},
        firstNotEligible:{events:[late]},thirdSource:{events:altered(event,3,{origin:"reading_discuss"})}})){
        for(let n=1;n<=3;n++)skip(step(k,n,o))
    }
    for(const [key,o] of [["second-direct",{events:event.concat(late)}],["second-moment",{comments:comments.concat(extra)}]]){
        step(key,1)
        for(let n=2;n<=3;n++){
            const c=step(key,n,o)
            assert.equal(c.segments[1].start,18)
            assert.equal(c.mixedOpportunity.action,n===2?"first":"reuse")
            assert.equal(c.mixedOpportunity.reply,17)
        }
    }
    for(let n=1;n<=12;n++){
        const c=step("post-wire",n,{afterBuild:req=>{if(n>=10)req.body.messages[33].content="short"}})
        if(n>=10)assert.deepEqual([c.segments[1].reason,c.mixedOpportunity.action,c.mixedOpportunity.samePrefix],["wire","reuse",true])
    }
    for(const index of [14,15,16])for(let n=1;n<=4;n++){
        const mutate=n>=2||index!==16
        const c=step("tamper-"+index,n,{afterBuild:req=>{if(mutate)req.body.messages[index].content="short"}})
        if(mutate){assert.equal(c.verified,false);skip(c)}
    }
    for(const [minutes,expected] of [[59,"first"],[60,"exit"],[61,"exit"]]){
        step("interval"+minutes,1)
        const c=step("interval"+minutes,2,{offset:(minutes-2)*60000})
        assert.equal(c.mixedOpportunity?.action,expected)
    }
    for(const ob of [true,false])for(const stream of [true,false]){
        for(let n=1;n<=10;n++){
            const r=sample("mix-"+ob+stream,n,{ob,stream})
            await send(r,reply(stream));r.save()
            assert.equal(latest().mixedOpportunity.action,n===1?"observe":n===2?"first":"reuse")
        }
    }
    for(let n=1;n<=3;n++){
        const r=sample("tool-failure",n)
        await send(r,reply(false))
        if(n===2)await send(continuation(r,false),rejected)
        r.save()
        if(n===2)skip(exported().rounds[0].requests[1].history.coverage)
        if(n===3)assert.equal(latest().mixedOpportunity.action,"reuse")
    }
    const chat=require(process.cwd()+"/lib/chat-storage.ts")
    const sessions=chat.loadChatSessions, messages=chat.loadChatMessages
    try{
        chat.loadChatSessions=()=>[...sessions(),{id:"group",isGroup:true,participantIds:["c"]}]
        chat.loadChatMessages=id=>id==="group"?[{...event[1],id:"group-msg",role:"user"}]:messages(id)
        const group=step("group",1)
        assert(group.segments.some(g=>g.categories.includes("group")));skip(group)
    }finally{chat.loadChatSessions=sessions;chat.loadChatMessages=messages}
    const old={batches:false}
    start("legacy",old)
    const legacy=step("legacy",3,{...old,comments:altered(comments,0,{content:"edit0"})})
    assert.equal(legacy.mixedOpportunity.sameEvent,false)
    assert.equal(legacy.mixedOpportunity.action,"exit")
    start("manual")
    const changed=step("manual",3,{events:altered(event,7,{content:"edited"})})
    const records=ledger.getCacheDiagnostics().snapshots
    ledger.selectCacheComparison(records[0].id,records[2].id)
    assert.deepEqual(latest().mixedOpportunity,changed.mixedOpportunity)
    assert.equal(changed.mixedOpportunity.action,"exit")
    start("capacity",{events:event.slice(0,30)})
    assert.equal(latest().mixedOpportunity.reason,"capacity")
    assert.equal(latest().mixedOpportunity.sameEvent,true)
    start("param")
    skip(step("param",3,{tools:[{...tools[0],description:"another"}]}))
    start("no-save")
    const invalid=step("no-save",3,{savedId:"offline_pending_dummy"})
    assert.equal(invalid.mixedOpportunity.reason,"unsaved")
    for(const kind of ["follow_up","tool_result","online","proactive"]){
        const r=sample("exclusion-"+kind,1,{save:true})
        const source={mode:kind==="online"?"online":"offline",kind:kind==="proactive"||kind==="online"?"initial":kind}
        ledger.captureCacheRequest(r.req,r.ticket.session,r.ticket.id,source,{trigger:kind==="proactive"?"followup":undefined})
        ledger.startOpusCapture({...r.ticket,source})
        ledger.finishCacheRequest(r.ticket.id,"complete",200)
        r.bill(0)
        skip(latest())
    }
    for(const index of [0,14,15,16]){
        const key="wire-real-"+index
        for(let n=1;n<=3;n++){
            const r=sample(key,n,{afterBuild:req=>{if(n>=2)req.body.messages[index].content="short"}})
            await send(r,reply(false));r.save()
            if(n>=2){skip(latest());assert.equal(latest().verified,false)}
        }
    }
    start("refresh")
    // Simulate the independent structured clones used by the two browser stores.
    for(const s of ledger.getCacheDiagnostics().snapshots) s.history=structuredClone(s.history)
    assert.equal(step("refresh",3).mixedOpportunity.action,"reuse")
    const replaced=step("refresh",4,{version:2})
    assert.notEqual(replaced?.mixedOpportunity?.action,"reuse")
    start("invalidate")
    const bad=sample("invalidate",3,{...capture,save:true,turns:altered(hist.slice(0,8),3,{assistantContent:"edited"})})
    assert.equal(bad.d.diagnostic.reason,"validation")
    skip(latest())
    skip(step("invalidate",4))
    start("overflow",{growth:100})
    const rebuilt=sample("overflow",10,{...capture,save:true,growth:100})
    assert.equal(rebuilt.d.diagnostic.reason,"limit")
    assert(!ok(latest().mixedOpportunity))
    assert.equal(latest().opportunity.action,"observe")
    start("pause",{write:1500})
    skip(step("pause",3,{write:1500}))
    const paused=sample("pause",4)
    assert.equal(paused.d.diagnostic.reason,"rewrite_pause")
    const over=step("oversize",1,{afterBuild:req=>{req.body.padding="z".repeat(8000001)}})
    assert(!over.segments&&!over.eventEstimatedTokens)
    skip(over)
    step("main-failure",1)
    const fail=sample("main-failure",2)
    await send(fail,rejected)
    skip(latest());skip(step("main-failure",2))
    step("competition",1)
    const loser=sample("competition",2,capture)
    const winner=sample("competition",2,capture)
    loser.save();winner.save()
    skip(latest())
    start("partial")
    step("partial",3)
    const groups=ledger.getOpusLedger()
    for(const selected of [[groups[0]],[groups[0],groups[2]]])skip(exported(selected,"round").rounds[0].requests[0].history.coverage)
    ledger.getCacheDiagnostics().snapshots[1].body=undefined
    skip(latest())
    ledger.setCacheDiagnostics(false)
    skip(latest())
    const off=step("disabled",1)
    assert(!off.segments&&!off.eventEstimatedTokens);skip(off)
    ledger.setCacheDiagnostics(true)
    for(let i=1;i<=21;i++)step("trim",i,{budget:9000,growth:30000})
    assert.equal(ledger.getOpusLedger().length,20)
    skip(latest())
}
