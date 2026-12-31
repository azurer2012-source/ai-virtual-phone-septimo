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
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "float-memory-storage-test-"));
const page = path.join(scratch, "index.html");
const modules = {};
for (const name of ["core-memory-builder","memory-redraft", "memory-review", "memory-vector-repair", "memory-service", "memory-diagnostics", "memory-types", "memory-storage", "idb-open", "memory-summary-activity", "memory-summary-source", "memory-summarizer", "token-counter", "chat-offline-storage"]) modules["./"+name] = ts.transpileModule(fs.readFileSync(path.join(root,"lib",name+".ts"),"utf8"), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
for (const name of ["idb","serializers"]) modules["./"+name] = ts.transpileModule(fs.readFileSync(path.join(root,"lib/data-management",name+".ts"),"utf8"), {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const tools = fs.readFileSync(path.join(root, "lib/tool-executor.ts"), "utf8");
modules.toolWrite = ts.transpileModule(
    tools.slice(tools.indexOf("function normalizeMemoryContent("), tools.indexOf("export async function approveMemoryWriteRequest("))
    + "\nexports.write = persistMemoryWriteRequest;",
    {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}
).outputText;
const harness = String.raw`
const sources=MODULES;
const cache=new Map();const loaded={'./kv-db':{kvGet:k=>cache.get(k)||null,kvSet:(k,v)=>cache.set(k,v),registerKvMigration(){},registerDynamicPrefix(){}}};
function require(n){if(!loaded[n]){const exports={};new Function('exports','require',sources[n])(exports,require);loaded[n]=exports}return loaded[n]}
const check=(v,m)=>{if(!v)throw Error(m)};const finish=m=>document.body.textContent=m;
(async()=>{
loaded['../kv-db']=loaded['./kv-db'];loaded['../sha256-stream']={};
const mem=require('./memory-storage');
loaded['./llm-prompt-assembler']={formatChatTimestamp:ts=>ts};
loaded['./chat-storage']={hydrateChatStorage:async()=>{},loadChatSessions:()=>[]};
const readRows=(name,store)=>new Promise((resolve,reject)=>{const r=indexedDB.open(name);r.onsuccess=()=>{const db=r.result,q=db.transaction(store).objectStore(store).getAll();q.onsuccess=()=>{resolve(q.result);db.close()};q.onerror=()=>reject(q.error)};r.onerror=()=>reject(r.error)});
loaded['./kv-db'].kvReadPersisted=async key=>(await readRows('AiPhoneKvDB','entries')).find(row=>row.key===key)?.value||null;
loaded['./chat-db']={chatDb:{sessions:{toArray:()=>readRows('AiPhoneChatDB','sessions')},messages:{where:()=>({anyOf:ids=>({toArray:async()=>(await readRows('AiPhoneChatDB','messages')).filter(m=>ids.includes(m.sessionId))})})}}};
loaded['./short-term-assembler']={loadNativeTimeline:(id,options)=>options?.chatSnapshot?[...options.chatSnapshot.messages.map(m=>({id:m.id,sourceApp:'chat',sourceDetail:'direct',timestamp:m.createdAt,content:m.content})),...options.chatSnapshot.offlineEntries].sort((a,b)=>a.timestamp.localeCompare(b.timestamp)):[],filterTimelineByAllowedSources:entries=>entries,formatTimelineForSummarization:entries=>({eventsText:entries.map(e=>e.content).join('\n'),earliest:entries[0].timestamp,latest:entries.at(-1).timestamp})};
let modelCalls=0;loaded['./api-helpers']={simpleLLMCall:async()=>{modelCalls++;return {content:'synthetic summary'}}};
loaded['./settings-storage']={resolveAuxiliaryApiConfig:()=>({id:'mock'})};loaded['./memory-embedding']={};loaded['./core-memory-builder']={maybeRunCoreMemoryPipeline:async()=>{}};
cache.set('ai_phone_memory_config_v1',JSON.stringify({autoSummarizeEnabled:false,autoBuildCoreEnabled:false,vectorRecallEnabled:false}));
if(sessionStorage.getItem('memory-reload')){const p=await mem.loadSummaryProgress('a');check(p.batchId==='batch1'&&p.coreCount===1,'lost checkpoint after refresh');check((await mem.loadMemoryEntries('a')).length===2,'lost old/new memories after refresh');finish('PASS '+sessionStorage.getItem('scan'));return;}
// Seed old v3 schema and a core record before running the upgraded implementation.
await new Promise((resolve,reject)=>{const r=indexedDB.open('ai_phone_memory_db_v1',3);r.onupgradeneeded=()=>r.result.createObjectStore('memories',{keyPath:'id'});r.onsuccess=()=>{const db=r.result,tx=db.transaction('memories','readwrite');tx.objectStore('memories').put({id:'old-core',characterId:'a',type:'core',createdAt:'2000',content:'old core'});tx.oncomplete=()=>{db.close();resolve()};tx.onerror=reject};r.onerror=reject});
const old=await mem.loadMemoryEntries('a');check(old.length===1&&old[0].id==='old-core','upgrade changed old data');
// Simulate a pre-feature backup restored with an inflated schema version.
await new Promise((resolve,reject)=>{const r=indexedDB.open('ai_phone_memory_db_v1',10);r.onupgradeneeded=()=>r.result.deleteObjectStore('summary_progress');r.onsuccess=()=>{r.result.close();resolve()};r.onerror=reject});
check(!(await mem.loadSummaryProgress('a')).coveredAt,'unexpected restored cursor');check((await mem.loadMemoryEntries('a')).length===1,'repair changed old memory');
await mem.ensureSummaryCycleStart('a','2026-12-17');await mem.ensureSummaryCycleStart('a','2026-12-18');check((await mem.loadSummaryProgress('a')).cycleStartedAt==='2026-12-17','first cycle was overwritten');
const p={characterId:'a',batchId:'batch1',coveredAt:'2026-12-18T01:00:00.000Z',coveredIds:['chat:same-time-1'],completedAt:'2026-12-18T02:00:00.000Z',coreCount:1};
const entry={id:'batch1',characterId:'a',type:'long_term',createdAt:'2026-12-18',content:'summary'};
await mem.saveSummaryProgress(p,entry);
const {fillMissingEmbedding}=require('./memory-vector-repair');
const api={id:'mock',apiKey:'test',defaultModel:'bge-m3'};
const settings=loaded['./settings-storage'], embeddings=loaded['./memory-embedding'];
const previous=settings.resolveAuxiliaryApiConfig;
settings.resolveAuxiliaryApiConfig=()=>api;
let calls=0;
embeddings.resolveEmbeddingModel=()=>api.defaultModel;
embeddings.generateEmbedding=async()=>{calls++;return [1,2]};
embeddings.cosineSimilarity=()=>1;
check(await fillMissingEmbedding(entry)==='skipped'&&!calls,'disabled requested vector');
const key='ai_phone_memory_config_v1',originalConfig=cache.get(key);
cache.set(key,JSON.stringify({vectorRecallEnabled:true}));
for(const changed of [{characterId:'b'},{content:'edited'},{createdAt:'changed'},{id:'old-core'},{id:'deleted'}])
    check(await fillMissingEmbedding({...entry,...changed})==='skipped'&&!calls,'stale preview sent');
embeddings.generateEmbedding=async()=>{throw Error('mock failure')};
check(await fillMissingEmbedding(entry)==='failed','failed generation');
embeddings.generateEmbedding=async()=>{await mem.saveMemoryEntry({...entry,content:'changed'});return [1,2]};
check(await fillMissingEmbedding(entry)==='skipped','overwrote edit');
await mem.saveMemoryEntry(entry);
embeddings.generateEmbedding=async()=>{calls++;return [1,2]};
check(await fillMissingEmbedding(entry)==='saved','retry failed');
check(await fillMissingEmbedding(entry)==='skipped'&&calls===1,'recomputed vector');
check(JSON.stringify((await mem.loadMemoryEntriesByType('a','long_term'))[0])===JSON.stringify({...entry,embedding:[1,2]}),'changed other fields');
const report={};
await require('./memory-service').retrieveMemoriesForPrompt('a','test',{vectorRecallEnabled:true,longTermTokenBudget:1},report);
check(report.method==='vector'&&report.candidates===1,'repaired entry missing from recall');
const tool={};
new Function('exports','loadMemoryEntriesByType','saveMemoryEntry','fillMissingEmbedding',sources.toolWrite)(
    tool,mem.loadMemoryEntriesByType,mem.saveMemoryEntry,fillMissingEmbedding);
const req={characterId:'tool',content:'new memory',importance:0.8};
const before=calls;
await tool.write(req);
await tool.write(req);
check(calls===before+1&&(await mem.loadMemoryEntries('tool'))[0].embedding.length===2,'tool duplicate or missing vector');
embeddings.generateEmbedding=async()=>{throw Error('offline')};
check((await tool.write({...req,content:'another memory'},{approvedByUser:true})).success,'tool failed on embedding error');
check((await mem.loadMemoryEntries('tool')).some(e=>e.content==='another memory'&&!e.embedding),'lost unembedded memory');
cache.set(key,originalConfig);settings.resolveAuxiliaryApiConfig=previous;
let failed=false;try{await mem.saveSummaryProgress({...p,batchId:'must-rollback',coreCount:2},entry)}catch{failed=true}check(failed,'duplicate add did not reject');check((await mem.loadSummaryProgress('a')).batchId==='batch1','checkpoint survived aborted transaction');
check((await mem.loadMemoryEntriesByType('a','core')).length===1,'core disappeared');check((await mem.loadMemoryEntries('b')).length===0,'cross-character leak');
const frame=document.createElement('iframe');document.body.appendChild(frame);
const activity=require('./memory-summary-activity');const end=activity.beginMemoryChatActivity('busy');await new Promise(r=>setTimeout(r,20));check((await frame.contentWindow.navigator.locks.query()).held.some(lock=>lock.name==='float-memory-chat:busy'),'busy lock missing across contexts');end();await new Promise(r=>setTimeout(r,20));check(!await activity.isMemoryChatBusyAcrossTabs('busy'),'activity lock not released');
const hold=navigator.locks.request('float-memory-summary:a',async()=>{await frame.contentWindow.navigator.locks.request('float-memory-summary:a',{ifAvailable:true},lock=>check(lock===null,'lock incorrectly granted'));});await hold;
const original=window.indexedDB;Object.defineProperty(window,'indexedDB',{value:undefined,configurable:true});failed=false;try{await mem.saveMemoryEntry({...entry,id:'unavailable'})}catch{failed=true}check(failed,'save silently succeeded without DB');Object.defineProperty(window,'indexedDB',{value:original,configurable:true});
// Two browsing contexts alternate writes. The summary reads persisted data, not stale caches.
await new Promise((resolve,reject)=>{const r=indexedDB.open('AiPhoneChatDB',1);r.onupgradeneeded=()=>{r.result.createObjectStore('sessions',{keyPath:'id'});r.result.createObjectStore('messages',{keyPath:'id'})};r.onsuccess=()=>{const db=r.result,tx=db.transaction(['sessions','messages'],'readwrite');tx.objectStore('sessions').put({id:'fresh-session',contactId:'fresh-char'});for(let i=0;i<4;i++)tx.objectStore('messages').put({id:'fresh-'+i,sessionId:'fresh-session',role:'user',content:'initial persisted '+i,createdAt:'2026-12-18T0'+i+':00:00.000Z'});tx.oncomplete=()=>{db.close();resolve()};tx.onerror=reject};r.onerror=reject});
await new Promise((resolve,reject)=>{const r=indexedDB.open('AiPhoneKvDB',1);r.onupgradeneeded=()=>r.result.createObjectStore('entries',{keyPath:'key'});r.onsuccess=()=>{const db=r.result,tx=db.transaction('entries','readwrite');tx.objectStore('entries').put({key:'ai_phone_chat_offline_turns:fresh-session',value:'[]'});tx.oncomplete=()=>{db.close();resolve()};tx.onerror=reject};r.onerror=reject});
const summary=require('./memory-summarizer');check((await summary.runSummarizationPipeline('fresh-char','A')).success,'initial fresh summary failed');
await new Promise((resolve,reject)=>{const r=frame.contentWindow.indexedDB.open('AiPhoneChatDB');r.onsuccess=()=>{const db=r.result,tx=db.transaction('messages','readwrite');tx.objectStore('messages').put({id:'late-earlier',sessionId:'fresh-session',role:'user',content:'arrived from second context',createdAt:'2026-12-18T00:30:00.000Z'});tx.oncomplete=()=>{db.close();resolve()};tx.onerror=reject};r.onerror=reject});
const plan=await summary.previewOldestSummary('fresh-char','A');check(plan.count===1,'late earlier message was skipped by timestamp');check((await summary.runSummarizationPipeline('fresh-char','A',{oldestFirst:true,expectedOldestIds:plan.ids})).success,'late message not saved');check(modelCalls===2,'unexpected request count');check((await mem.loadMemoryEntriesByType('fresh-char','long_term')).length===2,'cross-context summary duplicate/missing');
check(loaded['./short-term-assembler'].loadNativeTimeline('fresh-char').length===0,'fresh reads overwrote live cache');

const rev=require('./memory-review');
const make=(id,keys=[],content=id)=>({...entry,id,characterId:'review',content,metadata:{summaryMaterialIds:keys.map(k=>'chat:'+k)}});
const trio=[make('ra',[1,2,3]),make('rb',[1,2,3,4,5,6]),make('rc',[4,5,6])];
check((await rev.candidates('review',trio,[])).length===2,'transitive match');
check(!(await rev.candidates('review',trio,[],true)).length,'partial badge');
check((await rev.candidates('review',[...trio,make('rd',[3,1,2,2]),make('re',[],' ra '),entry],[])).length===5,'exact and body');
const exact=[trio[0],make('exact',[1,2,3])];
const ignored=(await rev.candidates('review',exact,[]))[0].key;
check(!(await rev.candidates('review',exact,[ignored],true)).length,'ignore badge');
exact[0]={...exact[0],content:'new'};
check((await rev.candidates('review',exact,[ignored],true)).length===1,'changed pair remained ignored');
const t=performance.now();await rev.candidates('review',Array.from({length:1000},(_,i)=>make('large'+i,[i,i+1,i+2,i+3])),[]);
sessionStorage.setItem('scan',(performance.now()-t).toFixed(1));
for(const row of trio)await mem.saveMemoryEntry(row);
const initial=await mem.readReview('review');
const refused=async p=>{let failed=false;try{await p}catch{failed=true}check(failed,'unsafe write')};
await refused(mem.changeReview('review',initial,[],(_,store)=>{store.delete('ra');throw Error()}));
check((await mem.loadMemoryEntries('review')).length===3,'rollback');
await rev.revise('review',initial,trio,'rb','merged',undefined,()=>true);
await refused(mem.deleteMemoryEntry(trio[1]));
await refused(mem.deleteCharacterMemoriesByType('review','long_term',trio));
check(!!(await mem.readReview('review')).undo,'lost undo after stale delete');
const backup=await require('./idb').exportSource({dbName:'ai_phone_memory_db_v1',type:'indexeddb'});
check(backup.stores.some(s=>s.name==='memories')&&backup.stores.some(s=>s.name==='summary_progress')&&!backup.stores.some(s=>s.name==='local_memory_review'),'undo leaked to backup');
const merged=await mem.loadMemoryEntries('review');
check(merged.length===1&&merged[0].id==='rb'&&rev.sources(merged[0]).length===6,'merge');
const recalled=await require('./memory-service').retrieveMemoriesForPrompt('review','test',{longTermTokenBudget:10000,vectorRecallEnabled:false});
check(recalled.length===1&&recalled[0].id==='rb','merged recall');
const mockApi=loaded['./api-helpers'].simpleLLMCall;
let coreRequest='';
loaded['./api-helpers'].simpleLLMCall=async(_,msgs)=>{coreRequest=msgs[0].content;return {error:'stop before write'}};
delete loaded['./core-memory-builder'];
await require('./core-memory-builder').runCoreMemoryPipeline('review','A',{force:true});
loaded['./api-helpers'].simpleLLMCall=mockApi;
check(coreRequest.includes('- merged')&&!coreRequest.includes('- ra')&&!coreRequest.includes('- rc'),'merged core request');
await refused(mem.saveMemoryEntry(trio[0],trio[0]));
check(!await mem.checkMissingEmbedding(trio[0],[1]),'late vector');
await rev.undoReview('review',await mem.readReview('review'));
await refused(mem.deleteMemoryEntry(merged[0]));
await refused(mem.deleteMemoryEntry(trio[1]));
check((await mem.loadMemoryEntries('review')).length===3&&modelCalls===2,'undo');

const draft=require('./memory-redraft'),cid='fresh-char';
await new Promise((resolve,reject)=>{
    const r=indexedDB.open('AiPhoneChatDB');
    r.onsuccess=()=>{const db=r.result,tx=db.transaction('messages','readwrite');
        tx.objectStore('messages').put({id:'next',sessionId:'fresh-session',role:'user',content:'still pending',createdAt:'2026-12-19T00:00:00.000Z'});
        tx.oncomplete=()=>{db.close();resolve()};tx.onerror=reject};
});
const prior=JSON.stringify(await mem.loadSummaryProgress(cid));
const early=(await mem.loadMemoryEntries(cid)).find(r=>rev.sources(r).length===4);
const preview=await draft.previewReview(cid,[early]);
check(preview.entries.length===4&&!preview.partial,'early materials');
const timelineModule=loaded['./memory-summary-source'],originalTimeline=timelineModule.loadFreshSummaryTimeline;
const assembler=loaded['./short-term-assembler'],originalFilter=assembler.filterTimelineByAllowedSources;
const [one,two,three]=preview.entries;
timelineModule.loadFreshSummaryTimeline=async()=>[three,two,one,{...one,content:'conflict'},three];
assembler.filterTimelineByAllowedSources=items=>items.filter(e=>e.id!==two.id);
const partial=await draft.previewReview(cid,[early]);
check(partial.entries.length===1&&partial.entries[0].id===three.id&&partial.conflict.length===1&&partial.missing.length===1&&partial.blocked.length===1,'conflict, missing or blocked');
await refused(draft.generateReview(cid,[early],partial,'A','',[],false,()=>true));
timelineModule.loadFreshSummaryTimeline=originalTimeline;
assembler.filterTimelineByAllowedSources=originalFilter;
await refused(draft.generateReview(cid,[early],partial,'A','',[],true,()=>true));
check(!draft.reviewPrompt(preview,'A','',[]).includes(early.content)&&draft.reviewPrompt(preview,'A','',[early]).includes(early.content),'reference opt-in');
const generate=(text,active=()=>true)=>draft.generateReview(cid,[early],preview,'A',text,[],false,active);
await refused(generate('超'.repeat(100000)));await refused(generate('',()=>false));
check(modelCalls===2,'unexpected paid call');
const realCall=loaded['./api-helpers'].simpleLLMCall;
for(const bad of [{content:''},{content:'half',wasTruncated:true},{error:'offline'}]){
    loaded['./api-helpers'].simpleLLMCall=async()=>bad;
    await refused(generate('fault'));
}
loaded['./api-helpers'].simpleLLMCall=realCall;
const configKey='ai_phone_memory_config_v1',savedConfig=cache.get(configKey);
for(const mode of ['time','events']){
 cache.set(configKey,JSON.stringify({summarizationMode:mode,timeSummarizationPrompt:'no data',summarizationPrompt:'no data'}));
 const badView=await draft.previewReview(cid,[early]);
 await refused(draft.generateReview(cid,[early],badView,'A','{{events}}',[early],true,()=>true));
}
cache.set(configKey,savedConfig);
const special='literal '+String.fromCharCode(36)+'& {{char}}';
check(draft.reviewPrompt({...preview,entries:[{...one,content:special}]},'A','',[]).includes(special),'replacement mangled');
let sentText='';
loaded['./api-helpers'].simpleLLMCall=async(a,m)=>{sentText=m[0].content;return realCall(a,m)};
const output=await generate('correction');
check(preview.entries.every(e=>sentText.includes(e.content))&&JSON.stringify(output.sent)===JSON.stringify(preview.entries.map(rev.keyOf)),'sent mismatch');
check(modelCalls===3&&output.content==='synthetic summary'&&(await mem.loadMemoryEntries(cid)).length===2,'draft write');
const saveDraft=async()=>rev.revise(cid,await mem.readReview(cid),[early],early.id,'corrected',output,()=>true);
for(const changed of [[],[{...one,content:'replacement'},...preview.entries.slice(1)],[...preview.entries,{...one,content:'conflict'}]]){
 timelineModule.loadFreshSummaryTimeline=async()=>changed;
 await refused(saveDraft());
}
timelineModule.loadFreshSummaryTimeline=originalTimeline;
assembler.filterTimelineByAllowedSources=()=>[];
await refused(saveDraft());
assembler.filterTimelineByAllowedSources=originalFilter;
check(!(await mem.readReview(cid)).undo&&modelCalls===3,'stale draft side effect');
await saveDraft();
await refused(mem.deleteMemoryEntry(early));
const revised=(await mem.loadMemoryEntries(cid)).find(r=>r.id===early.id);
check(revised.content==='corrected'&&revised.createdAt===early.createdAt&&JSON.stringify(await mem.loadSummaryProgress(cid))===prior,'progress changed');
check(JSON.stringify((await summary.previewOldestSummary(cid,'A')).ids)==='["chat:next"]','incremental drift');
await refused(generate('stale'));
await mem.deleteMemoryEntry(revised);
check(!(await mem.readReview(cid)).undo,'current delete left undo');
await refused(rev.undoReview(cid,await mem.readReview(cid)));
check(modelCalls===3,'late request');
check((await summary.runSummarizationPipeline(cid,'A',{oldestFirst:true,expectedOldestIds:['chat:next']})).success,'resume failed');
check((await summary.previewOldestSummary(cid,'A')).count===0,'pending after resume');
sessionStorage.setItem('memory-reload','1');location.reload();
})().catch(e=>finish('FAIL '+e.message));
`.replace("MODULES",JSON.stringify(modules));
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
                const timeout = setTimeout(() => reject(new Error("Browser response timed out")), 10000);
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
        assert.match(status || "", /^PASS /);
        console.log("PASS · review merge, undo, export, redraft, 1000-row candidate scan",status.slice(5),"ms");
        console.log("PASS · actual IndexedDB upgrade, atomic rollback, refresh, memory data preservation, locks and DB failure");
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
    if (path.dirname(resolved) === fs.realpathSync(os.tmpdir()) && path.basename(resolved).startsWith("float-memory-storage-test-")) {
        try { fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Profile may still be closing. */ }
    }
});
