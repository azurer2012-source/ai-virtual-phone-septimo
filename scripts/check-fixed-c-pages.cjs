// Two isolated, same-origin Chrome documents. Real IndexedDB and HTTP dispatch,
// synthetic sealed provider bodies, no connection to an existing Float origin.
const assert=require("node:assert/strict"),http=require("node:http"),os=require("node:os")
const path=require("node:path"),fs=require("node:fs"),ts=require("typescript")
const {spawn}=require("node:child_process")
const chrome=process.argv[2]
assert(chrome,"Pass a local Chrome executable")
const {run,base99}=require("./check-ab-coverage.cjs")
const fixtures=[]
for(let n=1;n<=3;n++){
    const {req,d,save}=run("page",n,{trial:true,events:base99,save:false})
    fixtures.push(JSON.parse(JSON.stringify({req,end:d.end,size:d.size,proposed:d.proposed})))
    save()
}
const sources={}
for(const name of ["history-window","token-counter","fixed-c","llm-http"]){
    sources["./"+name]=ts.transpileModule(fs.readFileSync("lib/"+name+".ts","utf8"),
        {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText
}
async function browser(fixtures,sources){
    const loaded={"./debug-store":{},"./chat-diagnostic-trace":{},"./cache-diagnostics":{
        captureCacheRequest(){throw Error("disabled")},startOpusCapture(){throw Error("disabled")}}}
    function require(k){
        if(!loaded[k])new Function("exports","require",sources[k])(loaded[k]={},require)
        return loaded[k]
    }
    const H=require("./history-window"),T=require("./fixed-c"),{fetchLlmPayload}=require("./llm-http")
    const check=(v,msg)=>{if(!v)throw Error(msg)}
    const sleep=()=>new Promise(resolve=>setTimeout(resolve,40))
    let wire
    window.fetch=async(url,opts)=>{wire=JSON.parse(opts.body);return new Response("{}")}
    window.prepare=(scope,n)=>{
        const {req,end,size,proposed}=structuredClone(fixtures[n-1])
        const job={}, round=crypto.randomUUID()
        const d=H.beginWindow(job,[scope],1,"线下",9000,6000,true,true,round)
        const history=req.opusCachePolicy.history
        req.opusRound=round
        proposed.round=round
        proposed.at=Date.now()
        proposed.cycleId=history.cycleId=d.old?.cycleId??round
        history.coverage.previousRound=d.old?.round
        Object.assign(d,{diagnostic:history,ordinaryOffline:true,rendered:["synthetic"],end,proposed,size,keep:n>1})
        H.sealCoverage(history.coverage,req.url,req.body,d)
        return async(save=true)=>{
            await fetchLlmPayload(req)
            if(save) job.saved("turn-"+n)
            const count=JSON.stringify(wire).match(/"cache_control":/g)?.length
            return {count,action:history.coverage.trial?.action}
        }
    }
    window.setTrial=T.setFixedC
    window.disableB=T.invalidateFixedC
    if(location.search)return
    const peer=window.open("/?peer","peer")
    async function ready(){
        for(let i=0;i<100&&!peer.prepare;i++)await sleep()
        check(peer.prepare,"peer not ready")
    }
    await ready()
    T.setFixedC(true)
    const attempt=(s,n)=>window.prepare(s,n)()
    check((await attempt("positive",1)).action==="observe","observation")
    check((await attempt("positive",2)).action==="first","first")
    check((await attempt("positive",3)).action==="reuse","reuse")
    let total=0
    for(let i=0;i<6;i++){
        const key="race"+i
        await attempt(key,1)
        const a=window.prepare(key,2),b=peer.prepare(key,2)
        const both=await Promise.all(i%2?[a(),b()]:[b(),a()])
        const first=both.filter(r=>r.count===3).length
        check(first<=1,"double claim")
        total+=first
        check((await peer.prepare(key,2)()).count===2,"late competitor")
    }
    await peer.prepare("reload",1)()
    check((await peer.prepare("reload",2)(false)).count===3,"reserved")
    peer.prepare=null
    peer.location.reload()
    await ready()
    check((await peer.prepare("reload",2)()).count===2,"reload reissued")
    await attempt("toggle",1)
    peer.setTrial(false)
    peer.setTrial(true)
    check((await attempt("toggle",2)).count===2,"off-on resumed")
    for(const phase of [1,2]){
        const key="peerB"+phase
        await attempt(key,1)
        if(phase===2)await attempt(key,2)
        const previous=T.fixedCEpoch()
        peer.disableB()
        check(T.fixedCEpoch() && previous!==T.fixedCEpoch(),"B off must rotate the trial token")
        check((await attempt(key,phase+1)).count===2,"B off resumed old C")
    }
    await attempt("stale",1)
    const stale=window.prepare("stale",2),winner=window.prepare("stale",2)
    check((await stale()).count===2 && (await winner()).count===2,"stale claim")
    const db=await new Promise((resolve,reject)=>{
        const open=indexedDB.open("FloatOfflineFixedC")
        open.onsuccess=()=>resolve(open.result)
        open.onerror=reject
    })
    const rows=await new Promise(resolve=>{
        const read=db.transaction("receipts").objectStore("receipts").getAll()
        read.onsuccess=()=>resolve(read.result)
    })
    check(rows.length && rows.every(r=>Object.keys(r).sort().join()==="cycle,owner,round"),"receipt fields")
    db.close()
    T.setFixedC(false)
    peer.close()
    return "PASS native IndexedDB, diagnostics throwing, refresh after claim, off/on, stale main, 6 races with "+total+" first writes"
}
const html='<meta charset=utf-8><script>('+browser.toString()+')('+JSON.stringify(fixtures)+','+
    JSON.stringify(sources).replaceAll("</script","<\\/script")+').then(result=>{if(result)navigator.sendBeacon("/done",result)},e=>navigator.sendBeacon("/done","FAIL "+e.stack))</script>'
const profile=fs.mkdtempSync(path.join(os.tmpdir(),"float-trial-pages-"))
let child
const server=http.createServer((req,res)=>{
    if(req.url==="/done"){
        let result=""
        req.on("data",chunk=>result+=chunk)
        req.on("end",()=>{res.end();finish(result)})
    }else{res.setHeader("Content-Type","text/html; charset=utf-8");res.end(html)}
})
const timeout=setTimeout(()=>finish("FAIL browser timeout"),25000)
function finish(message){
    clearTimeout(timeout)
    console.log(message)
    if(!message.startsWith("PASS"))process.exitCode=1
    child?.kill()
    server.close()
    server.closeAllConnections()
}
server.listen(0,"127.0.0.1",()=>{
    child=spawn(chrome,["--headless","--no-first-run","--disable-background-networking","--disable-popup-blocking",
        "--disable-extensions","--disable-gpu","--user-data-dir="+profile,"http://127.0.0.1:"+server.address().port+"/"],
        {windowsHide:true,stdio:"ignore"})
    child.once("error",e=>finish(String(e)))
    child.once("exit",()=>{
        const dir=fs.realpathSync(profile)
        if(path.dirname(dir)===fs.realpathSync(os.tmpdir())&&path.basename(dir).startsWith("float-trial-pages-"))
            try{fs.rmSync(dir,{recursive:true,maxRetries:3})}catch{}
    })
})
