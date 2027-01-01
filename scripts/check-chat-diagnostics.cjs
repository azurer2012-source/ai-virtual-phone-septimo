// Run with Node and a local Chromium executable. All API responses are synthetic.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawn } = require("node:child_process");
const { Script } = require("node:vm");
const ts = require(process.env.FLOAT_TYPESCRIPT_PATH || "typescript");

const chrome = process.argv[2];
assert(chrome, "Pass the path to a local Chromium executable");
const root = path.resolve(__dirname, "..");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "float-diagnostics-test-"));
const page = path.join(scratch, "index.html");
const modules = {};
for (const name of ["backup-diagnostics", "download-utils", "pwa-display-mode", "chat-diagnostic-trace", "diagnostic-issues", "diagnostic-round-buffer", "cache-diagnostics", "cache-diagnostic-export", "debug-store", "fixed-c", "llm-http", "image-diagnostics", "chat-reply-error", "proactive-diagnostics", "memory-service", "memory-diagnostics", "memory-injector"]) {
    modules["./" + name] = ts.transpileModule(fs.readFileSync(path.join(root, "lib", name + ".ts"), "utf8"), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
}
const harness = `
const sources = ${JSON.stringify(modules).replaceAll("</script", "<\\/script")};
const loaded = { "./history-window": { observeWrite() {} } };
function require(name) {
    if (!loaded[name]) {
        const exports = {};
        new Function("exports", "require", sources[name])(exports, require);
        loaded[name] = exports;
    }
    return loaded[name];
}
const check = (condition, message) => { if (!condition) throw new Error(message); };
const finish = message => { document.body.textContent = message; };
window.onerror = message => finish("FAIL " + message);
(async () => {
    const { startChatDiagnostic, loadChatDiagnostics, diagnosticsForMessage, onlineInputs, rememberToolResultStep,
        isUnreadProactiveFailure, markProactiveFailuresSeen } = require("./chat-diagnostic-trace");
    const { isToolAnomaly } = require("./chat-diagnostic-trace");
    const queued = {kind:"tool", result:"failed", ob:{state:"queued"}, mcpErrors:[401]};
    check(!isToolAnomaly(queued) && !isToolAnomaly({...queued,result:"queued"}), "queued write duplicated a background anomaly");
    for (const toolKind of ["rest","mcp","custom_app","composite"]) {
        check(isToolAnomaly({kind:"tool", toolKind, result:"failed"}), "missing ordinary tool failure");
    }
    const { startImageDiagnostic, loadImageDiagnostics } = require("./image-diagnostics");
    const { startOutboxProactiveDiagnostic } = require("./proactive-diagnostics");
    const reloadPhase = sessionStorage.getItem("check-after-reload");
    if (reloadPhase) {
        const cache = require("./cache-diagnostics");
        await cache.cacheDiagnosticsReady;
        const restored = cache.getCacheDiagnostics();
        check(!restored.storageError && !restored.loading, "cache storage failed");
        if (reloadPhase === "restore") {
            check(restored.groups.length === 20 && restored.snapshots.length === 40 &&
                restored.groups[0].diagnosticRoundId === "reload-21" && !restored.groups.some(g => g.inFlight),
                "prefix retention after reload "+[restored.groups.length,restored.snapshots.length,restored.groups[0]?.diagnosticRoundId]);
            const ledger = cache.getOpusLedger();
            check(ledger.length === 20 && ledger[0].total === 0.02 && !ledger.some(g=>g.inFlight),
                "Opus retention after reload");
            const previous = restored.groups[0].entries[0];
            const wire = {providerKind:"openai-compatible",url:"https://sentinel-private-url.invalid/key",
                messagesForLog:[],body:{...previous.body,messages:[{role:"user",content:"changed"}]}};
            cache.captureCacheRequest(wire,previous.session,"fresh-id",previous.source);
            const fresh = cache.getCacheDiagnostics().snapshots[0];
            check(fresh.previousRequestId === previous.id && fresh.difference?.type === "text", "refresh broke first difference");
            const exported = require("./cache-diagnostic-export").exportPrefixDiagnostics(restored.groups,"visible");
            check(!JSON.stringify(exported).includes("sentinel-"),"restored export leaked private data");
            // Two page instances share the database. Clear before the old page gets its storage event.
            delete loaded["./cache-diagnostics"];
            const peer = require("./cache-diagnostics");
            await peer.cacheDiagnosticsReady;
            peer.clearOpusLedger();
            cache.recordOpus(ledger[0].entries[0], "complete", {prompt_tokens:100,completion_tokens:5});
            await Promise.resolve();
            check(!cache.getOpusLedger().length, "late response revived cleared ledger");
            sessionStorage.setItem("check-after-reload","cleared-ledger");
            location.reload();
            return;
        }
        if (reloadPhase === "cleared-ledger") {
            check(!cache.getOpusLedger().length && restored.snapshots[0].id==="fresh-id","independent ledger clear failed");
            cache.startOpusCapture({id:"slow",round:"slow",status:"AB 1h"});
            const traceModule=require("./chat-diagnostic-trace");
            const shared=await traceModule.openDiagnosticDatabase();
            await new Promise(resolve=>{shared.transaction("opusLedger").oncomplete=resolve});
            traceModule.openDiagnosticDatabase=()=>new Promise(resolve=>setTimeout(()=>resolve(shared),2000));
            delete loaded["./cache-diagnostics"];
            const slow=require("./cache-diagnostics");
            check(slow.getCacheDiagnostics().loading,"database was not delayed");
            slow.setCacheDiagnostics(false);
            slow.clearOpusLedger();
            sessionStorage.setItem("check-after-reload","disabled");
            location.reload();
            return;
        }
        check(restored.enabled===(reloadPhase==="reopened") && !restored.groups.length && !cache.getOpusLedger().length,"disabled samples returned after reload");
        if(reloadPhase==="disabled"){
            cache.setCacheDiagnostics(true);
            sessionStorage.setItem("check-after-reload","reopened");
            location.reload();
            return;
        }
        const retryTasks = await require("./chat-diagnostic-trace").loadObRetryTasks();
        check(retryTasks.length===1 && retryTasks[0].state==="complete" && retryTasks[0].source.stepId==="ob-step",
            "OB retry lost its final result or source across refresh");
        const rows = await loadChatDiagnostics("chat-a");
        check(diagnosticsForMessage(rows, "online", "input-b").length === 2, "refresh lost round links");
        check(rows.find(row => row.id === "round-a").steps[1].artifactIds[0] === "artifact-a", "refresh lost specific tool link");
        const images = await loadImageDiagnostics({kind:"chat", sessionId:"chat-a", objectId:"reply-a"});
        check(images.length === 2 && images[0].retryOf === images[1].id && images[0].roundId === "round-a", "refresh lost image retry chain");
        const proactive = (await loadChatDiagnostics("proactive-chat"));
        const local = diagnosticsForMessage(proactive,"online","local-output")[0];
        const cloud = diagnosticsForMessage(proactive,"online","cloud-output")[0];
        check(local?.proactive.kind === "followup" && local.proactive.delivery === "local" && local.proactive.apiMode === "off", "refresh lost local proactive metadata");
        check(cloud?.id === "outbox:out_fixture" && cloud.proactive.kind === "idle_wake" && cloud.steps.length === 0, "cloud record fabricated request or lost provenance");
        check(diagnosticsForMessage(proactive,"online","cloud-extra")[0]?.id === cloud.id, "outbox replay lost output linkage");
        const failed = diagnosticsForMessage(proactive,"online","failure-notice")[0];
        check(failed?.outcome === "failed" && failed.outputIds.length === 0, "failure notice lost reverse lookup or appeared as an output");
        check(failed?.proactiveFailureSeen === true && !isUnreadProactiveFailure(failed), "read mark lost after refresh");
        check(proactive.filter(isUnreadProactiveFailure).length === 1, "viewing an older failure hid a new one");
        check(!(JSON.stringify(images).includes("sentinel-")), "image storage retained private content");
        const { imageDiagnosticWriteFailed } = require("./image-diagnostics");
        check(!imageDiagnosticWriteFailed(), "unexpected image diagnostic storage failure");
        const db = await require("./chat-diagnostic-trace").openDiagnosticDatabase();
        // Independent module instances share IndexedDB without receiving storage events.
        const readStore = async name => {
            await Promise.resolve();
            return new Promise((resolve,reject)=>{
                const tx=db.transaction(name);
                const rows=tx.objectStore(name).index("order").getAll();
                tx.oncomplete=()=>resolve(rows.result.flatMap(r=>r.entries));
                tx.onabort=()=>reject(tx.error);
            });
        };
        const reloadCache = () => {
            delete loaded["./cache-diagnostics"];
            return require("./cache-diagnostics");
        };
        const wire={url:"https://test.invalid",body:{messages:[]},messagesForLog:[]};
        const put=(page,id,extra={},defer=false)=>{
            const ticket={id,round:id,status:"AB 1h",time:Date.now()};
            const captured=page.captureCacheRequest({...wire,...extra},"shared",id,{kind:"initial"});
            page.startOpusCapture(ticket);
            const finish=()=>{ page.finishCacheRequest(id,"complete",200);page.recordOpus(ticket,"complete"); };
            if(!defer)finish();
            return {captured,finish};
        };
        cache.setCacheDiagnostics(true);
        const counts=async()=>{
            await Promise.resolve();
            const tx=db.transaction(["cachePrefixes","opusLedger","cachePending"]);
            const calls=["cachePrefixes","opusLedger","cachePending"].map(name=>tx.objectStore(name).count());
            await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=reject});
            return calls.map(q=>q.result).join();
        };
        check(await counts()==="0,0,0","interrupted loading clear left stored rows");
        for(const kind of ["prefix","opus"]){
            const owner=reloadCache(), old=reloadCache();
            await Promise.all([owner.cacheDiagnosticsReady,old.cacheDiagnosticsReady]);
            const late=put(old,"old-"+kind,{},true);
            check(await counts()==="1,1,0","missing old request");
            const set=Storage.prototype.setItem;
            try {
                Storage.prototype.setItem=function(k,v){
                    if(k==="float.cache."+kind+".cleared")throw Error("blocked clear signal");
                    return set.call(this,k,v);
                };
                if(kind==="prefix")owner.clearCacheDiagnostics();else owner.clearOpusLedger();
                check(owner.getCacheDiagnostics().storageError,"missing clear signal warning");
            } finally {Storage.prototype.setItem=set}
            const expected=kind==="prefix"?"0,1,0":"1,0,0";
            check(await counts()===expected,"clear did not isolate "+kind);
            late.finish();
            check(await counts()===expected,"late response revived "+kind);
            const next=reloadCache();
            await next.cacheDiagnosticsReady;
            put(next,"new-"+kind);
            check(await counts()===(kind==="prefix"?"1,2,0":"2,1,0"),"cannot save after failed signal");
            next.clearCacheDiagnostics();next.clearOpusLedger();
            check(await counts()==="0,0,0","failed cleanup");
        }
        // The database remains available when the browser blocks both settings APIs.
        for(const mode of ["prefix","opus","both","superseded","sameSignal"]){
            const owner=reloadCache(), old=reloadCache(), other=reloadCache();
            await Promise.all([owner.cacheDiagnosticsReady,old.cacheDiagnosticsReady,other.cacheDiagnosticsReady]);
            const stale=put(old,"blocked-"+mode,{},true);
            check(await counts()==="1,1,0","missing blocked fixture");
            const get=Storage.prototype.getItem,set=Storage.prototype.setItem;
            const both=mode!=="prefix" && mode!=="opus";
            const blocked=key=>both || key==="float.cache."+mode+".cleared";
            try {
                Storage.prototype.getItem=function(k){
                    if(blocked(k))throw new DOMException("blocked","SecurityError");
                    return get.call(this,k);
                };
                Storage.prototype.setItem=function(k,v){
                    if(blocked(k))throw new DOMException("blocked","SecurityError");
                    return set.call(this,k,v);
                };
                if(mode!=="opus")owner.clearCacheDiagnostics();
                if(mode!=="prefix")owner.clearOpusLedger();
                check(await counts()===(both?"1,1,2":"1,1,1"),"clear intent not staged "+mode);
                check(owner.getCacheDiagnostics().storageError,"missing blocked warning");
            } finally {Storage.prototype.getItem=get;Storage.prototype.setItem=set}
            const replaced=mode==="superseded" || mode==="sameSignal";
            if(replaced){
                try {
                    if(mode==="sameSignal") Storage.prototype.setItem=function(){throw Error("blocked write")};
                    other.clearCacheDiagnostics();other.clearOpusLedger();
                    put(other,"replacement");
                    check(await counts()==="1,1,0","new generation lost "+mode);
                } finally {Storage.prototype.setItem=set}
            }
            const expected={prefix:"0,1,0",opus:"1,0,0",both:"0,0,0",superseded:"1,1,0",sameSignal:"1,1,0"}[mode];
            for(let i=0;i<2;i++){
                const page=reloadCache();
                await page.cacheDiagnosticsReady;
                check(await counts()===expected,"blocked replay "+mode+" "+i+" "+await counts());
                check(!page.getCacheDiagnostics().storageError,"replay failed");
                const ids=[...page.getCacheDiagnostics().snapshots,...page.getOpusLedger().flatMap(r=>r.entries)].map(r=>r.id);
                if(replaced)check(ids.join()==="replacement,replacement","old clear erased replacement");
                if(!i){stale.finish();await counts()}
                else {page.clearCacheDiagnostics();page.clearOpusLedger();await counts()}
            }
        }
        const failedStage=reloadCache();
        await failedStage.cacheDiagnosticsReady;
        put(failedStage,"pre-stage");
        check(await counts()==="1,1,0","missing stage fixture");
        const originalTransaction=db.transaction;
        try {
            db.transaction=function(...args){
                const tx=originalTransaction.apply(this,args);
                if(args[1]==="readwrite")tx.abort();
                return tx;
            };
            failedStage.clearCacheDiagnostics();failedStage.clearOpusLedger();
            check(await counts()==="1,1,0","failed staging test did not abort");
        } finally { db.transaction=originalTransaction }
        const afterStage=reloadCache();
        await afterStage.cacheDiagnosticsReady;
        check(await counts()==="0,0,0","unconfirmed clear signal ignored");
        const interrupted=reloadCache();
        await interrupted.cacheDiagnosticsReady;
        put(interrupted,"pre-abort");
        check(await counts()==="1,1,0","missing abort fixture");
        const original=db.transaction;
        let writes=0;
        try {
            db.transaction=function(...args){
                const tx=original.apply(this,args);
                if(args[1]==="readwrite" && ++writes===2)tx.abort();
                return tx;
            };
            interrupted.clearCacheDiagnostics();interrupted.clearOpusLedger();
            check(await counts()==="1,1,2","clear was not interrupted");
        } finally {db.transaction=original}
        check(interrupted.getCacheDiagnostics().storageError,"missing abort warning");
        const recovered=reloadCache();
        await recovered.cacheDiagnosticsReady;
        check(!recovered.getCacheDiagnostics().groups.length && !recovered.getOpusLedger().length &&
            await counts()==="0,0,0","aborted clear resurrected data");
        put(recovered,"pre-clear");
        await counts();
        recovered.clearCacheDiagnostics();recovered.clearOpusLedger();
        put(recovered,"after-clear");
        check(await counts()==="1,1,0","clear dropped new generation");
        for(const name of ["cachePrefixes","opusLedger"])check((await readStore(name))[0].id==="after-clear","wrong generation");
        recovered.clearCacheDiagnostics();recovered.clearOpusLedger();
        await counts();
        const peer=reloadCache();
        await peer.cacheDiagnosticsReady;
        const late=put(peer,"before-off",{},true);
        await readStore("cachePrefixes");
        cache.setCacheDiagnostics(false);
        check(!(await readStore("cachePrefixes")).length,"disable failed to clear");
        check(!put(peer,"during-off",{body:{text:"sentinel-forbidden"}}).captured,"stale tab captured disabled text");
        late.finish();
        check(!(await readStore("cachePrefixes")).length && (await readStore("opusLedger")).length===2,"late response or disabled ledger");
        cache.setCacheDiagnostics(true);
        const restoredPeer=reloadCache();
        await restoredPeer.cacheDiagnosticsReady;
        check(!restoredPeer.getCacheDiagnostics().snapshots.length,"disabled text restored");
        cache.clearOpusLedger();
        await readStore("opusLedger");
        for(let i=0;i<20;i++)put(cache,"a"+i);
        await readStore("cachePrefixes");
        for(let i=0;i<20;i++)put(peer,"b"+i);
        const checkShared=async()=>{
            for(const name of ["cachePrefixes","opusLedger"]){
                const rows=await readStore(name);
                check(rows.length===20 && rows.every((r,i)=>r.id==="b"+i),"shared limit "+name+" "+rows.length);
            }
        };
        await checkShared();
        cache.finishCacheRequest("a0","complete",200);
        cache.recordOpus({id:"a0",round:"a0",status:"AB 1h"},"complete");
        await checkShared();
        cache.clearCacheDiagnostics();cache.clearOpusLedger();
        await readStore("cachePrefixes");
        for(const [page,id] of [[cache,"big1"],[peer,"big2"]]){
            put(page,id,{body:{text:"x".repeat(4000000)}});
            await readStore("cachePrefixes");
        }
        const bigRows=await readStore("cachePrefixes");
        check(bigRows.length===2 && bigRows[0].bodyReleased && !bigRows[0].body && bigRows[1].body,"shared body budget");
        cache.clearCacheDiagnostics();cache.clearOpusLedger();
        await readStore("cachePrefixes");
        const held=put(cache,"held",{},true);
        await readStore("cachePrefixes");
        for(let i=0;i<20;i++)put(peer,"live"+i);
        await readStore("cachePrefixes");
        check(cache.getCacheDiagnostics().groups.some(g=>g.inFlight),"lost live pending round");
        held.finish();
        for(const name of ["cachePrefixes","opusLedger"]){
            const rows=await readStore(name);
            check(rows.length===20 && !rows.some(r=>r.id==="held"),"pending response displaced newer round");
        }
        const getItem=Storage.prototype.getItem;
        try {
            Storage.prototype.getItem=function(key){
                if(key==="float.cache.prefix.enabled")throw Error("blocked");
                return getItem.call(this,key);
            };
            check(!peer.captureCacheRequest(wire,"shared","forbidden"),"capture despite unknown setting");
            peer.clearCacheDiagnostics();
            check(!(await readStore("cachePrefixes")).length,"clear blocked by unknown setting");
        } finally { Storage.prototype.getItem=getItem; }
        check(peer.captureCacheRequest(wire,"shared","queued"),"failed to queue before disable");
        cache.setCacheDiagnostics(false);
        await readStore("cachePrefixes");
        cache.setCacheDiagnostics(true);
        check(!(await readStore("cachePrefixes")).length,"disabled queued text persisted");
        loaded["./history-window"].verifyCoverage=()=>{};
        for(const mixed of [false,true]){
            cache.clearCacheDiagnostics();cache.clearOpusLedger();
            await readStore("cachePrefixes");
            const policy={opusCachePolicy:{history:{cycleId:"cycle",coverage:mixed?{mixedFixed:{}}:{fixed:{}}}}};
            const sourcePage=reloadCache();
            await sourcePage.cacheDiagnosticsReady;
            put(sourcePage,"first",policy);
            sourcePage.captureCacheRequest({...wire,...policy},"shared","failed",{kind:"initial"});
            sourcePage.finishCacheRequest("failed","error",429);
            sourcePage.captureCacheRequest({...wire,...policy},"shared","tool",{kind:"tool_result"});
            await readStore("cachePrefixes");
            const early=reloadCache();
            put(early,"next",policy);
            put(early,"other",{opusCachePolicy:{history:{cycleId:"different",coverage:{}}}});
            await early.cacheDiagnosticsReady;
            const verify=page=>{
                const items=page.getCacheDiagnostics().snapshots;
                check(items.find(i=>i.id==="next")?.previousCycleRequest==="failed","early cycle link skipped failed main "+mixed+JSON.stringify(items.map(i=>[i.id,i.previousCycleRequest])));
                check(!items.find(i=>i.id==="other")?.previousCycleRequest,"invented cycle evidence");
            };
            verify(early);
            const again=reloadCache();
            await again.cacheDiagnosticsReady;
            verify(again);
        }
        cache.setCacheDiagnostics(false);cache.clearOpusLedger();
        await readStore("cachePrefixes");
        const queue=db.transaction("cachePending").objectStore("cachePending").count();
        await new Promise((resolve,reject)=>{queue.onsuccess=resolve;queue.onerror=reject;});
        check(queue.result===0,"temporary writes survived drain or clear");
        const transaction = db.transaction;
        db.transaction = function (...args) {
            const tx = transaction.apply(this, args);
            if (args[1] === "readwrite") tx.abort();
            return tx;
        };
        try {
            cache.startOpusCapture({id:"storage-error",round:"blocked",time:Date.now(),status:"AB 1h"});
            await Promise.resolve();
            const snapshot=cache.getCacheDiagnostics();
            check(snapshot.storageError && cache.getOpusLedger().length===1,"storage failure lost in-memory diagnostics or warning");
        } finally { db.transaction = transaction; }
        db.transaction = function (...args) {
            const tx = transaction.apply(this, args);
            if (args[0] === "images" && args[1] === "readwrite") queueMicrotask(() => tx.abort());
            return tx;
        };
        try {
            const blocked = startImageDiagnostic({kind:"moment",sessionId:"",objectId:"blocked"},false);
            blocked.trace("准备配图");
            blocked.finish("complete");
            const chat = startImageDiagnostic({kind:"chat",sessionId:"scope-a",objectId:"photo"},false,"scope-round");
            chat.finish("failed");
            for (let i = 0; i < 50 && !imageDiagnosticWriteFailed({sessionId:"scope-a",messageId:"photo"}); i++) await new Promise(r => setTimeout(r, 20));
            check(imageDiagnosticWriteFailed(), "aborted image diagnostic transaction went unnoticed");
        } finally { db.transaction = transaction; }
        check((await loadImageDiagnostics({kind:"moment",sessionId:"",objectId:"blocked"})).length === 0, "aborted attempt persisted");
        const scoped = (sessionId,messageId) => imageDiagnosticWriteFailed({sessionId,messageId});
        check(scoped("scope-a","photo") && !scoped("scope-b","photo") && !scoped("scope-a","other"),"wrong chat image failure scope");
        check(imageDiagnosticWriteFailed({rounds:[{id:"scope-round",sessionId:"scope-a",outputIds:[]}]}),"failed write missing from origin round");
        check(!imageDiagnosticWriteFailed({rounds:[{id:"scope-round",sessionId:"scope-b",outputIds:["photo"]}]}),"failure crossed sessions");
        const post = objectId => imageDiagnosticWriteFailed({imageTarget:{kind:"moment",sessionId:"",objectId}});
        check(post("blocked") && !post("other") && !post("photo"),"wrong post failure scope");
        check(!(await loadImageDiagnostics({kind:"chat",sessionId:"scope-a",objectId:"photo"})).length,"aborted chat image persisted");
        return finish("PASS");
    }
    await new Promise((resolve, reject) => {
        const v1 = indexedDB.open("float-chat-diagnostics-v1", 1);
        v1.onupgradeneeded = () => {
            const store = v1.result.createObjectStore("rounds", {keyPath:"id"});
            store.createIndex("session","sessionId");
            store.createIndex("at","at");
            store.put({id:"existing-round",sessionId:"legacy",mode:"online",at:Date.now(),outcome:"complete",
                inputIds:["legacy-message"],outputIds:[],retries:[],steps:[]});
        };
        v1.onerror = () => reject(v1.error);
        v1.onsuccess = () => {v1.result.close();resolve();};
    });
    check((await loadChatDiagnostics("legacy"))[0]?.id === "existing-round", "database upgrade lost phase-one data");
    const { startBackupTask } = require("./backup-diagnostics");
    const { loadBackupTasks } = require("./chat-diagnostic-trace");
    require("./chat-diagnostic-trace").saveBackupTask({id:"expired",stage:"打包",state:"returned",at:Date.now()-4*86400_000});
    const attempt = startBackupTask("创建文件", 128 * 1048576, Date.now() - 1200);
    attempt.onShareStage("检查分享支持");
    attempt.onShareStage("系统分享");
    attempt.fail(new DOMException("Abort due to error while reading files. sentinel-private", "AbortError"));
    startBackupTask("系统分享", 42).fail(new DOMException("Abort due to cancellation of share.", "AbortError"));
    startBackupTask("系统分享", 43).timeout();
    startBackupTask("打包").complete(44);
    const backups = await loadBackupTasks();
    const failedBackup = backups.find(row => row.state === "failed");
    check(backups.length === 4 && failedBackup?.stage === "系统分享" && failedBackup.error.includes("读取文件失败")
        && failedBackup.waitMs >= 1200 && failedBackup.bytes === 128 * 1048576, "backup stage or size lost");
    check(["aborted", "timeout", "returned"].every(state => backups.some(row => row.state === state))
        && !JSON.stringify(backups).includes("sentinel-private"), "backup outcome or redaction failed");
    const { fetchLlmPayload, diagnosticRequestId } = require("./llm-http");
    const { setCacheDiagnostics, getCacheDiagnostics, getOpusLedger, captureCacheRequest, describeCacheComparison,
        selectCacheComparison, clearCacheDiagnostics, clearOpusLedger, finishCacheRequest, startOpusCapture, recordOpus } = require("./cache-diagnostics");
    const { exportPrefixDiagnostics, exportOpusDiagnostics } = require("./cache-diagnostic-export");
    const { getSentRequest, setDebugPromptSnapshot } = require("./debug-store");
    const { ChatEngineError, formatOfflineReplyFailure } = require("./chat-reply-error");
    check(formatOfflineReplyFailure(new ChatEngineError("sentinel-secret", {httpStatus:429})).includes("请求过于频繁（HTTP 429）"), "missing rate limit status");
    check(formatOfflineReplyFailure(new ChatEngineError("sentinel-secret", {httpStatus:403})).includes("请求被拒（HTTP 403）"), "missing refusal status");
    check(formatOfflineReplyFailure(new ChatEngineError("sentinel-secret", {httpStatus:503}), true).startsWith("线下重试失败 · 服务暂不可用（HTTP 503）"), "missing service failure status");
    check(formatOfflineReplyFailure(new ChatEngineError("sentinel-secret", {timedOut:true})).includes("等待回复超时"), "missing timeout");
    check(!formatOfflineReplyFailure(new Error("sentinel-secret HTTP 429")).includes("429"), "inferred status from private error text");
    const previousTime = Date.now;
    const time = Date.now();
    Date.now = () => time;
    const inputs = onlineInputs([{id:"old", role:"user"}, {id:"reply", role:"assistant"},
        {id:"input-a", role:"user"}, {id:"input-b", role:"user"}]);
    check(inputs.join(",") === "input-a,input-b", "wrong input boundary");
    const a = startChatDiagnostic("round-a", "chat-a", "online", inputs);
    const b = startChatDiagnostic("round-b", "chat-b", "online", ["input-b"]);
    const payload = {
        url:"https://example.invalid/synthetic", headers:{Authorization:"sentinel-key"},
        body:{model:"synthetic", messages:[{role:"user",content:"sentinel-private-text"}]},
        messagesForLog:[], opusRound:"billing-round", opusStatus:"AB 1h",
    };
    const originalBody = JSON.stringify(payload.body);
    const nativeFetch = window.fetch;
    const network = [];
    const fileMode = location.protocol === "file:";
    window.fetch = async (url, init) => {
        if (url !== payload.url) throw new Error("unexpected synthetic URL");
        check(init.body === originalBody && init.headers.Authorization === "sentinel-key", "request mutated");
        network.push(init);
        if (init.signal?.aborted) throw new DOMException("cancelled", "AbortError");
        if (network.length > 1) throw new TypeError("synthetic offline");
        return new Response(JSON.stringify({ id:"provider-generation", usage:{
            prompt_tokens:12, completion_tokens:4, prompt_tokens_details:{cached_tokens:8,cache_write_tokens:0}, cost:0.001
        }}), {headers:{"content-type":"application/json"}});
    };
    check(fileMode, "unexpected test origin");
    check(getCacheDiagnostics().enabled, "prefix collection must start enabled");
    setDebugPromptSnapshot({id:"assembled-a",origin:"request",messages:payload.messagesForLog});
    const response = await fetchLlmPayload(payload, {trace:a,diagnosticSessionId:"chat-a",promptSnapshotId:"assembled-a"});
    check((await response.json()).usage.prompt_tokens === 12, "response clone consumed original");
    const requestId = diagnosticRequestId(response);
    check(getSentRequest(requestId)?.body === originalBody && getSentRequest(requestId).messages === payload.messagesForLog, "exact request or prompt linkage lost");
    const tool1 = a.startStep("tool");
    tool1.identifyTool("internal", "发送文件");
    const otherRequest = b.startStep("request");
    const otherTool = b.startStep("tool");
    const tool2 = a.startStep("tool");
    tool2.identifyTool("mcp", "sentinel-private-tool-name");
    otherTool.finish("complete");
    b.returned(otherTool.id);
    tool2.mcpError(401);
    tool2.finish("failed");
    tool1.finish("complete", {resultLength:32});
    const toolResult = {data:"sentinel-tool-result"};
    rememberToolResultStep(toolResult,tool1.id);
    a.linkOutput("artifact-a",toolResult);
    a.returned(tool1.id);
    a.returned(tool2.id);
    await fetchLlmPayload(payload, {trace:a,diagnosticSessionId:"chat-a"}).then(
        () => { throw new Error("expected network failure"); }, () => {});
    const controller = new AbortController();
    controller.abort();
    await fetchLlmPayload(payload, {trace:b,signal:controller.signal}).then(
        () => { throw new Error("expected abort"); }, () => {});
    check(!getSentRequest(requestId), "latest request detail reused another request's prompt");
    a.linkOutput("reply-a");
    a.finish("complete");
    otherRequest.finish("complete");
    b.linkOutput("reply-b");
    b.finish("cancelled");
    window.fetch = nativeFetch;
    Date.now = previousTime;
    let rows = await loadChatDiagnostics("chat-a");
    for (let i = 0; i < 30 && rows[0]?.steps[0]?.usage?.cost === undefined; i++) {
        await new Promise(resolve => setTimeout(resolve, 25));
        rows = await loadChatDiagnostics("chat-a");
    }
    const round = diagnosticsForMessage(rows, "online", "input-b")[0];
    check(round && diagnosticsForMessage(rows, "online", "reply-a")[0].id === round.id, "bidirectional lookup failed");
    check(round.outcome === "partial" && round.steps[3].result === "network_error", "failure outcome missing");
    check(round.steps[3].consumes.join(",") === [tool1.id,tool2.id].join(","), "parallel tools attributed incorrectly");
    check(round.steps[2].sourceId === requestId && round.steps[2].mcpErrors[0] === 401, "MCP failure misattributed");
    check(round.steps[1].toolName === "发送文件" && round.steps[2].toolKind === "mcp" && !round.steps[2].toolName, "unsafe or missing tool labels");
    check(round.steps[0].usage.cost === 0.001 && round.steps[0].usage.read === 8, "usage missing");
    check(getCacheDiagnostics().snapshots[1].previousRequestId === requestId, "cache comparison missing stable ID");
    check(getCacheDiagnostics().snapshots[1].source.kind === "tool_result", "cache request missed tool continuation");
    captureCacheRequest(payload, "chat-a", "offline-cache-id", {mode:"offline",kind:"initial"});
    const crossMode = getCacheDiagnostics().snapshots.find(item => item.id === "offline-cache-id");
    check(!crossMode.previousRequestId, "default comparison crossed modes");
    selectCacheComparison(crossMode.id, round.steps[3].id);
    check(crossMode.previousSource.mode === "online" && describeCacheComparison(crossMode).includes("工具结果回传，跨聊天模式"), "cache comparison missed source and mode");
    check(getOpusLedger().find(group=>group.diagnosticRoundId===a.id).entries.some(entry => entry.id === requestId), "ledger ID mismatch");
    const other = (await loadChatDiagnostics("chat-b"))[0];
    check(other.at === round.at && other.steps[2].result === "cancelled", "same-time session crossover");
    check(other.steps[1].sourceId === otherRequest.id && other.steps[2].consumes[0] === otherTool.id, "second session tool chain crossed");
    check(diagnosticsForMessage(rows, "online", "reply-b").length === 0, "other session leaked into message lookup");
    const allRows = await loadChatDiagnostics();
    check(allRows.some(row => row.sessionId === "chat-a" && row.outputIds.includes("reply-a")) &&
        allRows.some(row => row.sessionId === "chat-b" && row.outputIds.includes("reply-b")), "global list lost session identity");
    const { recentIssues } = require("./diagnostic-issues");
    const cutoff = Date.now() - 5 * 86400_000;
    const inRange = recentIssues([{at:cutoff-1},{at:cutoff},{at:cutoff+1}], cutoff+5*86400_000);
    check(inRange.length===2 && inRange[0].at===cutoff+1 && inRange[1].at===cutoff, "wrong five-day issue boundary");
    const {roundIssues,linkedRetry,unresolvedImages}=require("./diagnostic-issues");
    const success={id:"q",kind:"request",http:200,result:"complete"};
    const incident={id:"m",kind:"tool",result:"complete",mcpErrors:[401]};
    const trigger={id:"f",kind:"request",result:"http_error",http:429};
    const issues=(steps,outcome="complete")=>roundIssues({steps,outcome,proactive:{kind:"followup"}});
    check(issues([success,incident,success]).length===1 && issues([success,incident])[0]===incident,"successful sibling shown");
    check(issues([trigger],"failed").length===1 && issues([trigger,{...trigger,id:"second"}]).length===2,"event identity");
    check(issues([],"failed").length===1 && !issues([trigger],"cancelled").length,"round fallback");
    for(const result of ["cancelled","skipped","pending","diagnostic_limit"])
        check(!issues([{...success,result}],"partial").length,"nonfailure counted");
    const obIssue={...incident,result:"failed",ob:{state:"queued",retryId:"retry"}};
    check(issues([obIssue])[0]===obIssue && !issues([{...obIssue,mcpErrors:[]}]).length,"initial error visibility");
    for(const state of ["waiting","complete","failed","unknown"]){
        const task={state,id:"retry",source:{roundId:"r",stepId:"m"}};
        check(linkedRetry("r",obIssue,[task])===task && !linkedRetry("r",obIssue,[]) &&
            !linkedRetry("other",obIssue,[task]) && !linkedRetry("r",{...obIssue,id:"other"},[task]) &&
            !linkedRetry("r",obIssue,[{...task,id:"other"}]),"retry identity "+state);
    }
    const original={kind:"moment",objectId:"p",attempt:1,id:"image-1",outcome:"failed"};
    const child={...original,attempt:2,id:"image-2",retryOf:original.id};
    const redraw={...original,attempt:4,id:"image-4"};
    const restored={...child,attempt:3,id:"image-3",retryOf:child.id,outcome:"complete"};
    check(unresolvedImages([original,child])[0]===child,"retry not grouped");
    check(unresolvedImages([original,child,restored,redraw]).map(row=>row.id).join()===redraw.id,"redraw or recovered chain");
    const imageTarget = {kind:"chat",sessionId:"chat-a",objectId:"reply-a"};
    const image = startImageDiagnostic(imageTarget,false,"round-a");
    image.trace("下载图片 URL",200);
    image.trace("sentinel-private-image-url",200);
    image.finish("failed");
    const imageRetry = startImageDiagnostic(imageTarget,true);
    imageRetry.trace("保存图片");
    imageRetry.finish("complete");
    const moment = startImageDiagnostic({kind:"moment",sessionId:"",objectId:"reply-a"},false);
    moment.trace("站点服务端提交");
    moment.finish("failed");
    for (let i = 0; i < 30; i++) {
        const imageRows = await loadImageDiagnostics(imageTarget);
        if (imageRows.length === 2 && imageRows[0].outcome === "complete") break;
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    check(!JSON.stringify([round,other]).includes("sentinel-"), "sensitive content persisted");
    const retry = startChatDiagnostic("round-retry", "chat-a", "online", [], "reply-a");
    retry.finish("failed");
    for (let i = 0; i < 30; i++) {
        rows = await loadChatDiagnostics("chat-a");
        if (rows.some(row => row.retries.includes("round-a"))) break;
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    check(diagnosticsForMessage(rows, "online", "input-b").length === 2, "retry lost original inputs");
    const local = startChatDiagnostic("local-proactive","proactive-chat","online",["anchor-a"],undefined,{
        proactive:{kind:"followup",delivery:"local",followUpNumber:1,silenceSeconds:360},
    });
    local.setProactiveApiMode("off");
    local.linkOutput("local-output");
    local.finish("complete");
    const cloud = await startOutboxProactiveDiagnostic({id:"out_fixture",triggerKey:"idle:rule:0+"},"proactive-chat","anchor-b");
    cloud.linkOutput("cloud-output");
    cloud.finish("complete");
    const resumed = await startOutboxProactiveDiagnostic({id:"out_fixture",triggerKey:"idle:rule:0+"},"proactive-chat");
    resumed.linkOutput("cloud-extra");
    resumed.finish("complete");
    check(await startOutboxProactiveDiagnostic({id:"out_other",triggerKey:"timedwake:different-kind"},"proactive-chat") === undefined, "unrelated outbox trigger was misclassified");
    const proactiveRows = await loadChatDiagnostics("proactive-chat");
    check(proactiveRows.length === 2 && proactiveRows.find(row => row.id === "outbox:out_fixture")?.outputIds.length === 2, "repeated outbox merge duplicated record or dropped messages");
    const failed = startChatDiagnostic("failed-proactive","proactive-chat","online",["anchor-a"],undefined,{
        proactive:{kind:"followup",delivery:"local"},
    });
    failed.linkFailure("failure-notice");
    failed.finish("failed");
    check(diagnosticsForMessage(await loadChatDiagnostics("proactive-chat"),"online","failure-notice")[0]?.id === failed.id, "missing failure notice link");
    const beforeRead = await loadChatDiagnostics("proactive-chat");
    check(beforeRead.filter(isUnreadProactiveFailure).map(row => row.id).join() === failed.id, "unread flag includes a non-failure");
    await markProactiveFailuresSeen([failed.id, local.id]);
    failed.linkFailure("second-failure-notice");
    const newFailure = startChatDiagnostic("new-proactive-failure","proactive-chat","online",[],undefined,{
        proactive:{kind:"idle_wake",delivery:"local"},
    });
    newFailure.finish("failed");
    const afterRead = await loadChatDiagnostics("proactive-chat");
    check(afterRead.find(row=>row.id===failed.id)?.proactiveFailureSeen === true, "late trace write lost read mark");
    check(afterRead.filter(isUnreadProactiveFailure).map(row=>row.id).join() === newFailure.id, "new failure did not notify after reading");

    clearCacheDiagnostics();
    clearOpusLedger();
    const { memorySelection, memoryCapture, getMemoryExcerpts, excerpt } = require("./memory-diagnostics");
    const entries = [
        { content:"sentinel-long", embedding:[1], createdAt:"2026-02-01" },
        { content:"b", embedding:[0.7], createdAt:"2026-01-01", metadata:{active:true} },
        { content:"c", createdAt:"2026-03-01" },
    ];
    let calls = 0;
    loaded["./memory-storage"] = { loadMemoryEntriesByType: async id => {
        if (id === "broken") throw Error("fixture");
        return id === "empty" ? [] : entries;
    }};
    loaded["./token-counter"] = { estimateTokens: text => text.length };
    loaded["./settings-storage"] = { resolveAuxiliaryApiConfig: () => ({}) };
    loaded["./memory-embedding"] = {
        resolveEmbeddingModel: () => "fixture",
        generateEmbedding: async text => {
            calls++;
            if (text === "throw") throw Error("fixture");
            return text === "missing" ? null : [1];
        },
        cosineSimilarity: (_, vector) => vector[0],
    };
    const { retrieveMemoriesForPrompt: recall, retrieveCoreMemoriesForPrompt: recallCore } = require("./memory-service");
    const config = { longTermTokenBudget:100, coreMemoryTokenBudget:5, vectorRecallEnabled:true };
    const all = memorySelection(100);
    const selected = await recall("A","query",config,all);
    all.excerpts = selected.map(excerpt);
    check(all.method==="all" && all.selected===3 && calls===0,"all-fit recall used vectors");
    const core = memorySelection(5);
    const chosen = await recallCore("A",config,core);
    check(chosen[0]===entries[1] && core.selected===1 && core.used===5, "independent core priority or budget");
    config.longTermTokenBudget=5;
    const ranked = memorySelection(5);
    await recall("B","query",config,ranked);
    check(ranked.method==="vector" && ranked.candidates===2 && ranked.selected===0 &&
        ranked.scores.join()==="1,0.7" && calls===1, "budget stop skipped the oversized first item");
    for (const [id,query,expected] of [["A","missing","no_query"],["A","throw","selection_error"],
        ["broken","query","read_error"],["empty","query","empty"],["A","","no_context"]]) {
        const report=memorySelection(5);
        await recall(id,query,config,report).catch(()=>null);
        check((report.fallback || report.method)===expected,"wrong memory reason "+expected);
    }
    entries.forEach(item=>delete item.embedding);
    const newest=memorySelection(5);
    check((await recall("B","query",config,newest))[0]===entries[2] && newest.fallback==="no_vectors","time fallback");
    const block="<memoryLongTerm>"+require("./memory-injector").formatLongTermMemories(selected)+"</memoryLongTerm>";
    all.blocks.add(block);
    all.blocks.add(block);
    const online=startChatDiagnostic("memory-online","A","online",[]);
    const offline=startChatDiagnostic("memory-offline","B","offline",[]);
    online.setHistoryPolicy("Argon 线上 · 沿用历史起点");
    online.setMemoryCapture(memoryCapture(all,core));
    offline.setMemoryCapture(memoryCapture(newest,core));
    const wireMemory={messages:[{role:"system",content:block},{role:"system",content:block}]};
    const originalMemory=JSON.stringify(wireMemory);
    const firstMemory=online.startStep("request");
    firstMemory.recordMemory(wireMemory,true);
    offline.startStep("request").recordMemory(wireMemory,true);
    const memoryTool=online.startStep("tool");
    online.returned(memoryTool.id);
    online.startStep("request").recordMemory({messages:[{role:"user",content:block}]},true);
    online.finish("complete");
    offline.finish("complete");
    const regenerated=startChatDiagnostic("memory-regenerated","A","online",[]);
    regenerated.setMemoryCapture(memoryCapture(ranked,core));
    regenerated.startStep("request").recordMemory(wireMemory,true);
    regenerated.finish("complete");
    const memoryRows=await loadChatDiagnostics("A");
    check(memoryRows.find(row=>row.id==="memory-regenerated").steps[0].memory.long.selected===0,"regeneration mixed memory selection");
    const saved=memoryRows.find(row=>row.id==="memory-online").steps;
    check(saved[0].cachePolicy==="Argon 线上 · 沿用历史起点" && saved[2].cachePolicy===saved[0].cachePolicy &&
        !saved[1].cachePolicy && !memoryRows.find(row=>row.id==="memory-regenerated").steps[0].cachePolicy,
        "Argon window label must stay with model requests in the same round");
    entries[0].content="edited";
    check(saved[0].memory.long.injection==="included" && saved[0].memory.long.selected===3 &&
        saved[0].memory.core.injection==="absent" && saved[2].memory.long.injection==="unknown" &&
        (await loadChatDiagnostics("B")).find(row=>row.id==="memory-offline").steps[0].memory.long.selected===1,
        "request-specific memory association");
    check(!JSON.stringify(saved).includes("sentinel-long") && getMemoryExcerpts(firstMemory.id).long.excerpts.join("|")==="b|sentinel-long|c" &&
        JSON.stringify(wireMemory)===originalMemory && calls===4,"memory privacy, mutation or extra vector calls");
    const formatLong = require("./memory-injector").formatLongTermMemories;
    check(block==="<memoryLongTerm>- b\\n- sentinel-long\\n- c</memoryLongTerm>","all-fit prompt order");
    const fixture=Array.from({length:19},(_,i)=>({
        id:String(i).padStart(2,"0"),content:String(i).padStart(2,"0"),
        createdAt:new Date(Date.UTC(2026,0,1+Math.floor(i/2))).toISOString(),
        embedding:i<13?[i]:undefined,
    }));
    entries.splice(0,entries.length,...fixture);
    loaded["./memory-embedding"].generateEmbedding=async text=>text==="missing"?null:[text==="reverse"?-1:1];
    loaded["./memory-embedding"].cosineSimilarity=([direction],[i])=>direction*i/20;
    const compareConfig={...config,longTermTokenBudget:17*6};
    const forward=await recall("A","forward",compareConfig);
    const reverse=await recall("A","reverse",compareConfig);
    check(forward.length===13 && formatLong(forward)===formatLong(reverse) &&
        formatLong(forward)===formatLong(fixture.slice(0,13)),"same set changed prompt prefix");
    const recent=await recall("A","missing",compareConfig);
    check(formatLong(recent)===formatLong(fixture.slice(2)),"recent fallback lost newest entries or order");
    fixture.forEach((e,i)=>e.embedding=[i]);
    const changed=memorySelection(102);
    const high=await recall("A","forward",compareConfig,changed);
    const low=await recall("A","reverse",compareConfig);
    check(formatLong(high)===formatLong(recent) && formatLong(low)===formatLong(fixture.slice(0,17)) &&
        changed.alternatives.join()==="01,00" && changed.scores.join()==="0.05,0","selection or alternate ranks changed");
    const billingUsage = {prompt_tokens:200,completion_tokens:10,prompt_tokens_details:{cached_tokens:100,cache_write_tokens:30},cost:0.01};
    function billStep(trace, index, stepIndex, defer = false) {
        const step = trace.startStep("request");
        const context = {trace, requestNumber:step.requestNumber, toolStepIds:step.toolStepIds, trigger:trace.proactiveKind};
        const wire = { ...payload, providerKind:"openai-compatible", url:"https://sentinel-private-url.invalid/key",
            messagesForLog:[{marker:"history sentinel-private-marker"}],
            body:{model:"sentinel-private-model",tools:[{name:"sentinel-private-tool"}],messages:[{role:"user",content:"sentinel-private-text "+index+" "+stepIndex}]} };
        captureCacheRequest(wire,"sentinel-private-session",step.id,step.requestSource,context);
        const ticket = { id:step.id, status:"sentinel-private-policy 1h", session:"sentinel-private-session", round:"sentinel-private-round-"+index,
            source:step.requestSource, requestNumber:step.requestNumber, toolStepIds:step.toolStepIds, time:Date.now(),
            policy:{fixed:"1h",history:{state:index===1?"built":"reused",cycleId:"sentinel-private-cycle"}} };
        startOpusCapture(ticket,trace);
        const finishStep = () => {
            finishCacheRequest(step.id,"complete",200,billingUsage);
            recordOpus(ticket,"complete",billingUsage,"sentinel-private-generation-"+index+"-"+stepIndex,"sentinel-private-provider","sentinel-private-model");
            step.finish("complete");
        };
        if (!defer) finishStep();
        return { step, finishStep };
    }
    const firstTrace = startChatDiagnostic("retention-1","sentinel-private-session","online",[]);
    const pending = billStep(firstTrace,1,1,true);
    for(let i=2;i<=21;i++) {
        const trace=startChatDiagnostic("retention-"+i,"sentinel-private-session","online",[]);
        const initial=billStep(trace,i,1);
        const tool=trace.startStep("tool");
        tool.finish("complete");
        trace.returned(tool.id);
        const tail=billStep(trace,i,2);
        const sample=getCacheDiagnostics().snapshots.find(item=>item.id===tail.step.id);
        check(sample.previousRequestId===initial.step.id && sample.basis==="round_initial", "tool result missed the same round's first request");
        const sharedText="sentinel-private-text "+i+" ";
        check(sample.difference?.messageIndex===1 && sample.difference?.messageOffset===sharedText.length &&
            sample.difference.sharedChars===sharedText.length &&
            sample.summary.includes("本条正文开头 "+sharedText.length+" 字符一致"), "first changed message or text offset was not reported");
        trace.finish("complete");
    }
    check(getCacheDiagnostics().groups.length===21 && getOpusLedger().length===21, "in-flight round was not protected");
    firstTrace.finish("complete");
    check(getOpusLedger().length===21,"pending reply was evicted before observation finished");
    pending.finishStep();
    const prefixes=getCacheDiagnostics().groups;
    const ledger=getOpusLedger();
    check(prefixes.map(group=>group.diagnosticRoundId).join()===Array.from({length:20},(_,i)=>"retention-"+(21-i)).join(), "wrong prefix round retention or ordering");
    check(ledger.map(group=>group.diagnosticRoundId).join()===Array.from({length:20},(_,i)=>"retention-"+(21-i)).join(), "wrong ledger round retention or ordering");
    check(prefixes.every(group=>group.entries.length===2) && ledger.every(group=>group.entries.length===2), "a retained round lost a request");
    const prefixJson=exportPrefixDiagnostics(prefixes,"visible");
    const compared = prefixes[0].entries[1];
    check(prefixJson.rounds[0].requests[1].difference.sharedChars === compared.difference.sharedChars &&
        compared.summary.includes("共同正文前缀 "+compared.difference.sharedChars+" 字符"), "summary and exported prefix lengths differ");
    const opusJson=exportOpusDiagnostics(ledger,"visible");
    check(prefixJson.roundCount===20 && prefixJson.requestCount===40 && opusJson.roundCount===20 && opusJson.requestCount===40, "export counts wrong");
    check(prefixJson.rounds[0].requests[1].baseline===prefixJson.rounds[0].requests[0].request &&
        prefixJson.rounds[0].requests[1].request===opusJson.rounds[0].requests[1].request, "export linkage or shared aliases broken");
    check(!JSON.stringify([prefixJson,opusJson]).includes("sentinel-") && !JSON.stringify(prefixJson).includes("retention-"), "cache export retained privacy sentinel or real IDs");
    check(opusJson.rounds[0].reportedTotal===0.02 && opusJson.rounds[0].requests[0].history.originIncluded===false, "missing cost or cycle provenance");
    const oldTrace=startChatDiagnostic("cleared-round","sentinel-private-session","online",[]);
    const late=billStep(oldTrace,99,1,true);
    clearOpusLedger();
    setCacheDiagnostics(false);
    check(!getCacheDiagnostics().enabled && !getCacheDiagnostics().groups.length, "disable must clear samples");
    setCacheDiagnostics(true);
    late.finishStep();
    billStep(oldTrace,99,2);
    oldTrace.finish("complete");
    check(getCacheDiagnostics().groups.length===0 && getOpusLedger().length===0, "clear allowed old records to reappear");
    const largeTrace=startChatDiagnostic("large-round","chat-a","online",[]);
    const bigStep=largeTrace.startStep("request");
    captureCacheRequest(payload,"chat-a",bigStep.id,bigStep.requestSource,{trace:largeTrace,bodyText:"x".repeat(8_000_001)});
    const big=getCacheDiagnostics().snapshots.find(item=>item.id===bigStep.id);
    check(big?.bodyReleased && !big.body && big.bodyChars===8_000_001,"oversized snapshot discarded metadata or retained text");
    const {trackCalendarTask,loadCalendarTasks}=require("./chat-diagnostic-trace");
    await trackCalendarTask("demo","weekly", async task=>{
        task.requestId="calendar-test"; task.state="added"; task.count=2;
    },"2026-12-21");
    await trackCalendarTask("demo","offline",async()=>{throw Error("未绑定日历 API，请检查");},undefined,"变更线索「改期」").catch(()=>{});
    const calendar=await loadCalendarTasks();
    check(calendar.length===2 && calendar.some(t=>t.state==="added" && t.count===2 && t.requestId==="calendar-test") &&
      calendar.some(t=>t.state==="missing_api" && t.reason==="变更线索「改期」"),"calendar diagnostics migration or update failed");
    const {saveMomentPostTask,loadMomentPostTasks}=require("./chat-diagnostic-trace");
    const atPost=Date.now();
    for(const id of ["one","two"]) saveMomentPostTask({id,at:atPost,characterId:"demo",trigger:"immediate",
        state:"published",postId:"post-"+id,requestId:"request-"+id});
    const publications=await loadMomentPostTasks();
    check(publications.length===2 && publications.every(row=>row.postId==="post-"+row.id &&
        row.requestId==="request-"+row.id),"same-time post linkage");
    const {saveObRetryTask,loadObRetryTasks}=require("./chat-diagnostic-trace");
    const retryTask={id:"ob-retry",due:Date.now(),source:{roundId:"ob-round",stepId:"ob-step"}};
    saveObRetryTask({...retryTask,state:"unknown"});
    saveObRetryTask({...retryTask,state:"complete"});
    check((await loadObRetryTasks())[0]?.state==="complete","OB retry did not update in place");
    ${require("./check-moment-replies.cjs")(ts, root)}
    clearCacheDiagnostics();
    clearOpusLedger();
    // Separate the preceding clear from the normal writes immediately before reload.
    const flushDb=await require("./chat-diagnostic-trace").openDiagnosticDatabase();
    await new Promise(resolve=>{flushDb.transaction("cachePrefixes").oncomplete=resolve;});
    for (let i=1; i<=21; i++) {
        const trace = startChatDiagnostic("reload-"+i,"sentinel-private-session","online",[]);
        billStep(trace,100+i,1);
        billStep(trace,100+i,2);
        trace.finish("complete");
    }
    sessionStorage.setItem("check-after-reload", "restore");
    location.reload();
})().catch(error => finish("FAIL " + error.message));
`;
new Script(harness);
fs.writeFileSync(page, "<!doctype html><body>RUNNING<script>" + harness + "</script>");
const profile = path.join(scratch, "profile");
const chromeProcess = spawn(chrome, [
    "--headless", "--disable-gpu", "--disable-background-networking", "--no-first-run",
    "--disable-extensions", "--no-default-browser-check", "--remote-debugging-port=0",
    "--user-data-dir=" + profile, pathToFileURL(page).href,
], { stdio: "ignore", windowsHide: true });
const pause = () => new Promise(resolve => setTimeout(resolve, 100));
async function checkBrowser() {
    const portFile = path.join(profile, "DevToolsActivePort");
    for (let i = 0; i < 100 && !fs.existsSync(portFile); i++) {
        assert.equal(chromeProcess.exitCode, null, "Headless Chromium failed to start");
        await pause();
    }
    assert(fs.existsSync(portFile), "Chromium did not provide its local test port");
    const port = Number(fs.readFileSync(portFile, "utf8").split("\n")[0]);
    assert(Number.isInteger(port) && port > 0 && port < 65536, "Invalid local test port");
    const pages = await fetch("http://127.0.0.1:" + port + "/json/list").then(response => response.json());
    const target = pages.find(item => item.url === pathToFileURL(page).href);
    assert(target, "Synthetic test page missing");
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    try {
        await Promise.race([
            new Promise((resolve, reject) => {
                ws.addEventListener("open", resolve, { once: true });
                ws.addEventListener("error", reject, { once: true });
            }),
            new Promise((_, reject) => setTimeout(() => reject(new Error("Browser connection timed out")), 5000).unref()),
        ]);
        let status;
        for (let id = 1; id <= 100; id++) {
            status = await new Promise((resolve, reject) => {
                const timeout = setTimeout(() => reject(new Error("Browser response timed out")), 3000);
                ws.addEventListener("message", event => {
                    clearTimeout(timeout);
                    const message = JSON.parse(event.data);
                    resolve(message.result?.result?.value);
                }, { once: true });
                ws.send(JSON.stringify({ id, method: "Runtime.evaluate",
                    params: { expression: "document.body?.firstChild?.textContent", returnByValue: true } }));
            });
            if (/^(PASS|FAIL)/.test(status)) break;
            await pause();
        }
        assert.equal(status, "PASS", status || "Browser check did not complete");
        console.log("PASS · NPC reply concurrency and replay, round linkage, parallel tools, cache, costs, image attempts, retries, refresh, privacy");
    } finally {
        ws.close();
    }
}
chromeProcess.on("error", error => { console.error(error.message); process.exitCode = 1; });
checkBrowser().catch(error => { console.error(error.message); process.exitCode = 1; }).finally(async () => {
    if (chromeProcess.exitCode === null && chromeProcess.pid) {
        const exit = new Promise(resolve => chromeProcess.once("exit", resolve));
        chromeProcess.kill();
        await Promise.race([exit, new Promise(resolve => setTimeout(resolve, 2000))]);
    }
    const resolved = fs.realpathSync(scratch);
    if (path.dirname(resolved) === fs.realpathSync(os.tmpdir()) && path.basename(resolved).startsWith("float-diagnostics-test-")) {
        try { fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Profile may still be closing. */ }
    }
});
