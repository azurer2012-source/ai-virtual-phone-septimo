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
for (const name of ["chat-db","chat-storage","kv-db"]) modules["./"+name] = ts.transpileModule(
    fs.readFileSync(path.join(root,"lib",name+".ts"),"utf8").replaceAll("AiPhoneChatDB","EditChatDB").replaceAll("AiPhoneKvDB","EditKvDB"),
    {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
const harness = String.raw`
const sources=MODULES;
async function testEdits(check,mem,summary,calls){
    const real={'./character-storage':{loadCharacters:()=>[{id:'editor'},{id:'retry'},{id:'member'}]},'./text-tool-protocol':{extractTextToolDirectiveText:()=>''},dexie:{default:window.Dexie},'./memory-storage':mem,'./memory-summary-activity':require('./memory-summary-activity'),
        './llm-prompt-assembler':{formatChatTimestamp:t=>t},'./short-term-assembler':loaded['./short-term-assembler']};
    function load(n){
        if(real[n])return real[n];
        const out=real[n]={};
        if(sources[n]&& !['./settings-storage'].includes(n))new Function('exports','require',sources[n])(out,load);
        return out;
    }
    const db=load('./chat-db').chatDb,chat=load('./chat-storage'),kv=load('./kv-db'),off=load('./chat-offline-storage'),src=load('./memory-summary-source');
    const tick=()=>new Promise(r=>setTimeout(r,30));
    const row={sessionId:'edit',createdAt:'2027-01-01T00:00:00Z',status:'sent',content:'test'};
    await db.sessions.bulkPut([{id:'edit',contactId:'editor'},{id:'retry-session',contactId:'retry'},{id:'room',contactId:'group_room',isGroup:true,participantIds:['member']}]);
    await db.messages.bulkPut([{...row,id:'u',role:'user',order:0},{...row,id:'a',role:'assistant',responseBatchId:'batch',order:1}]);
    await db.messages.bulkPut(['x','y','z'].map((id,i)=>({...row,id,sessionId:'room',role:'assistant',responseRoundId:'round',responseBatchId:id,senderCharacterId:i===1?'other':'member',order:i})));
    await kv.hydrateKvDb();await chat.hydrateChatStorage();
    const read=async id=>{
        const p=await mem.loadSummaryProgress(id);
        const pending=summary.pendingSummaryEntries(id,p,await src.loadFreshSummaryTimeline(id));
        return [summary.eventBalance(p,pending),pending.length];
    };
    const legacyKey='ai_phone_chat_offline_turns:retry-session';
    const oldTurn={id:'historic',sessionId:'retry-session',createdAt:row.createdAt,summary:'old',summaryTag:'summary',userContent:'u',assistantContent:'a'};
    await kv.kvSetAsync(legacyKey,JSON.stringify([oldTurn]));
    off.saveChatOfflineTurns('retry-session',off.loadChatOfflineTurns('retry-session'));await tick();
    check((await read('retry')).join()==='0,1','historical summary backfilled');
    off.deleteChatOfflineTurn('retry-session','historic');await tick();
    await src.settlePrivateEvents('editor','run',['u'],['a'],()=>true);
    const before=await read('editor');
    chat.replaceResponseBatchWithParts('edit','batch','edited',[{content:'edited'}]);await tick();
    const after=await read('editor');
    const put=IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put=function(...args){
        const result=put.apply(this,args);
        if(this.transaction.db.name==='EditKvDB'){IDBObjectStore.prototype.put=put;this.transaction.abort()}
        return result;
    };
    const append=()=>off.appendChatOfflineTurn({sessionId:'retry-session',userContent:'u',assistantContent:'a',summary:'ok',summaryTag:'summary'});
    append();await tick();const failed=await read('retry');
    check(load('./memory-summary-activity').hasMemoryPersistenceFailure('retry'),'missing offline guard');
    append();await tick();const recovered=await read('retry');
    check(!load('./memory-summary-activity').hasMemoryPersistenceFailure('retry'),'offline guard stuck');
    const report=JSON.stringify([before,after,failed,recovered]);
    check(report==='[[2,2],[2,2],[0,0],[2,2]]','edit/retry '+report);
    const activity=load('./memory-summary-activity');
    async function expect(id,n,pending=n){
        for(let i=0;i<100&&activity.isMemoryChatBusy(id);i++)await tick();
        const actual=await read(id);
        check(!activity.isMemoryChatBusy(id)&&actual.join()===[n,pending].join(),id+' expected '+[n,pending]+' got '+actual);
    }
    const edit=(parts,options)=>chat.replaceResponseBatchWithParts('edit','batch','edit',parts.map(content=>({content})),options);
    const split=edit(['x','y'],{toolCallContent:'hidden'});
    await expect('editor',2,3);
    check((await mem.loadSummaryProgress('editor')).eventGroups['reply:run'].length===2,'tool counted');
    chat.replaceMessageWithParts(split[0].id,[{content:'1'},{content:'2'}]);
    await expect('editor',2,4);
    edit(['merged']);edit(['again']);await expect('editor',2);
    await src.settleGroupEvents(['member'],undefined,new Map(['x','y','z'].map(id=>[id,[id]])),()=>true);
    chat.replaceGroupResponseRound('room','round','edit',['m','n','o'].map((id,i)=>({content:id,responseBatchId:id,senderCharacterId:i===1?'other':'member'})));
    await expect('member',3);
    check(Object.values((await mem.loadSummaryProgress('member')).eventGroups).every(ids=>ids.length===1),'group batches merged');
    function abortOnce(name,store,skip=0){
        IDBObjectStore.prototype.put=function(...args){
            const result=put.apply(this,args);
            if(this.transaction.db.name===name&&this.name===store&&skip--===0){IDBObjectStore.prototype.put=put;this.transaction.abort()}
            return result;
        };
    }
    const failures=[],commits=[];
    window.addEventListener(chat.CHAT_EDIT_FAILED_EVENT,e=>failures.push(e.detail.sessionId));
    window.addEventListener(chat.CHAT_RESPONSE_BATCH_REPLACED_EVENT,e=>commits.push(e.detail.messages[0].content));
    abortOnce('EditChatDB','messages');edit(['failed']);await expect('editor',2);
    check((await db.messages.toArray()).some(m=>m.content==='again'),'edit not rolled back');
    const snapshot=async (session='edit')=>{
        const rows=messages=>messages.filter(m=>m.sessionId===session&&m.role==='assistant').sort(chat.compareChatMessages).map(m=>[m.content,m.id,m.order]);
        return [rows(chat.loadChatMessages(session)),rows(await db.messages.toArray())];
    };
    const verify=async(session,text)=>{
        const [cached,stored]=await snapshot(session);
        check(JSON.stringify(cached)===JSON.stringify(stored)&&cached.at(-1)[0]===text,'mismatch '+JSON.stringify([cached,stored]));
        const sess=chat.loadChatSessions().find(s=>s.id===session),disk=await db.sessions.get(session);
        check(sess.lastMessageId===cached.at(-1)[1]&&disk.lastMessageId===sess.lastMessageId&&disk.lastMessagePreview===text,'preview '+JSON.stringify([sess,disk]));
    };
    await verify('edit','again');
    edit(['saved']);await expect('editor',2);
    abortOnce('EditChatDB','messages');edit(['failed-one']);edit(['rapid-two']);await expect('editor',2);
    await verify('edit','saved');const rapid=await snapshot();
    edit(['third']);await expect('editor',2);
    const third=await snapshot();
    check(JSON.stringify(rapid[0])===JSON.stringify(rapid[1])&&third.every(rows=>rows[0][0]==='third'),'rapid '+JSON.stringify([rapid,third]));
    await verify('edit','third');
    abortOnce('EditChatDB','messages',1);edit(['first-ok']);edit(['last-failed']);await expect('editor',2);
    await verify('edit','first-ok');
    abortOnce('EditChatDB','messages');edit(['split','two']);edit(['merged']);await expect('editor',2);
    await verify('edit','first-ok');
    check(commits.join()==='saved,third,first-ok'&&failures.length===4,'edit notifications '+[commits,failures]);
    const groupEdit=text=>chat.replaceGroupResponseRound('room','round',text,['m','n',text].map((content,i)=>({content,responseBatchId:text+i,senderCharacterId:i===1?'other':'member'})));
    abortOnce('EditChatDB','messages');groupEdit('fail');groupEdit('dependent');await expect('member',3);
    await verify('room','o');groupEdit('group-retry');await expect('member',3);await verify('room','group-retry');
    check(failures.at(-1)==='room','group failure event');
    abortOnce('ai_phone_memory_db_v1','summary_progress');edit(['registration failure']);await tick();
    check(activity.hasMemoryPersistenceFailure('editor'),'edit registration failure');
    edit(['retry']);await expect('editor',2);
    const retry=()=>off.saveChatOfflineTurns('retry-session',off.loadChatOfflineTurns('retry-session'));
    abortOnce('EditKvDB','entries');append();await tick();retry();await expect('retry',3);
    abortOnce('EditKvDB','entries');const lost=append();await tick();
    off.deleteChatOfflineTurn('retry-session',lost.id);await expect('retry',3);
    abortOnce('ai_phone_memory_db_v1','summary_progress');append();await tick();
    check(activity.hasMemoryPersistenceFailure('retry')&&(await read('retry')).join()==='3,4','registration abort');
    retry();await expect('retry',4);
    const empty=off.appendChatOfflineTurn({sessionId:'retry-session',userContent:'u',assistantContent:'a',summary:'',summaryTag:'summary'});
    await expect('retry',4);
    off.updateChatOfflineTurn('retry-session',empty.id,{summary:'filled'});await expect('retry',5);
    const save=kv.kvSetAsync;
    let release;
    const delay=new Promise(r=>release=r);
    kv.kvSetAsync=async(...args)=>{await save(...args);await delay};
    append();kv.kvSetAsync=save;append();await tick();release();await expect('retry',7);
    append();append();append();await expect('retry',10);
    for(let i=0;i<4;i++){
        const u='user'+i,a='reply'+i;
        await db.messages.bulkPut([{...row,id:u,role:'user'},{...row,id:a,role:'assistant'}]);
        await src.settlePrivateEvents('editor','extra'+i,[u],[a],()=>true);
    }
    await expect('editor',10);
    const timeline=loaded['./memory-summary-source'],original=timeline.loadFreshSummaryTimeline;
    timeline.loadFreshSummaryTimeline=src.loadFreshSummaryTimeline;
    try{
        for(const id of ['editor','retry']){
            const start=calls();
            await summary.maybeRunSummarization(id,id);await summary.maybeRunSummarization(id,id);
            check(calls()===start+1,'threshold '+id+' '+JSON.stringify(await mem.loadSummaryProgress(id)));
            await expect(id,0);
        }
        edit(['already','covered']);await expect('editor',0);
        retry();await expect('retry',0);
        sessionStorage.setItem('edited-rows',JSON.stringify(await db.messages.toArray()));
    }finally{timeline.loadFreshSummaryTimeline=original}

}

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
loaded['./short-term-assembler']={loadNativeTimeline:(id,options)=>options?.chatSnapshot?[...options.chatSnapshot.messages.filter(m=>m.mediaType!=="tool_call").map(m=>({id:m.id,sourceApp:'chat',sourceDetail:'direct',timestamp:m.createdAt,content:m.content})),...options.chatSnapshot.offlineEntries.map(e=>({...e,sourceApp:'chat',sourceDetail:'chat_offline'}))].sort((a,b)=>a.timestamp.localeCompare(b.timestamp)):[],filterTimelineByAllowedSources:entries=>entries,formatTimelineForSummarization:entries=>({eventsText:entries.map(e=>e.content).join('\n'),earliest:entries[0].timestamp,latest:entries.at(-1).timestamp})};
let modelCalls=0;loaded['./api-helpers']={simpleLLMCall:async()=>{modelCalls++;return {content:'synthetic summary'}}};
loaded['./settings-storage']={resolveAuxiliaryApiConfig:()=>({id:'mock'})};loaded['./memory-embedding']={};loaded['./core-memory-builder']={maybeRunCoreMemoryPipeline:async()=>{}};
cache.set('ai_phone_memory_config_v1',JSON.stringify({autoSummarizeEnabled:false,autoBuildCoreEnabled:false,vectorRecallEnabled:false}));
if(sessionStorage.getItem('memory-reload')){
check(JSON.stringify(await readRows('EditChatDB','messages'))===sessionStorage.getItem('edited-rows'),'edits changed on refresh');
for(const id of ['editor','retry']){const progress=await mem.loadSummaryProgress(id);check(progress.coreCount===1&&!Object.keys(progress.eventGroups||{}).length,'edit refresh '+id)}
check((await mem.loadSummaryProgress('offline')).coreCount===1,'offline refresh');const p=await mem.loadSummaryProgress('a');check(p.batchId==='batch1'&&p.coreCount===1,'lost checkpoint after refresh');check((await mem.loadMemoryEntries('a')).length===2,'lost old/new memories after refresh');finish('PASS '+sessionStorage.getItem('scan'));return;}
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
// Same-origin writes use real IDB commits and the application's summary lock.
const put=(name,store,rows,context=window)=>new Promise((resolve,reject)=>{
 const r=context.indexedDB.open(name);r.onsuccess=()=>{const db=r.result,tx=db.transaction(store,'readwrite');
 for(const row of rows)tx.objectStore(store).put(row);
 tx.oncomplete=()=>{db.close();resolve()};tx.onabort=reject};r.onerror=reject});
const balance=async id=>{const s=await summary.inspectTimeSummary(id);return summary.eventBalance(s.progress,s.entries)};
const offline=require('./chat-offline-storage');
loaded['./chat-storage'].loadChatSessions=()=>[{id:'off',contactId:'offline'}];
await put('AiPhoneChatDB','sessions',[{id:'off',contactId:'offline'}]);
let release;
loaded['./kv-db'].kvSetAsync=async(key,value)=>{
 cache.set(key,value);await new Promise(resolve=>release=resolve);
 await put('AiPhoneKvDB','entries',[{key,value}])};
const flush=async()=>{release();while(activity.isMemoryChatBusy('offline'))await new Promise(r=>setTimeout(r,5))};
mem.saveMemoryConfig({...mem.loadMemoryConfig(),autoSummarizeEnabled:true,summarizationEventInterval:10});
const initialCalls=modelCalls;
for(let i=0;i<10;i++){
 const turn=offline.appendChatOfflineTurn({sessionId:'off',userContent:'u',assistantContent:'a',summary:i?'valid':'',summaryTag:'summary'});
 check(await balance('offline')===i,'early count');
 await flush();
 if(!i){check(await balance('offline')===0,'empty');offline.updateChatOfflineTurn('off',turn.id,{summary:'filled'});await flush()}
 check(await balance('offline')===i+1,'offline count '+i);
 await Promise.all([summary.maybeRunSummarization('offline','O'),summary.maybeRunSummarization('offline','O')]);
 check(modelCalls===initialCalls+Number(i===9),'threshold');
}
check(await balance('offline')===0,'offline consumption');
loaded['./chat-storage'].confirmedChatWrites=async()=>true;
loaded['./chat-db'].chatDb.messages.bulkGet=async ids=>{const rows=await readRows('AiPhoneChatDB','messages');return ids.map(id=>rows.find(m=>m.id===id))};
for(const id of ['ordinary','native']){
 await put('AiPhoneChatDB','sessions',[{id,contactId:id}]);
 for(let i=0;i<5;i++){
 const ids=['u','a','b'].map(k=>id+i+k);
 await put('AiPhoneChatDB','messages',ids.map((key,j)=>({id:key,sessionId:id,content:key,role:j?'assistant':'user',createdAt:new Date().toISOString()})),frame.contentWindow);
 const settle=()=>timelineModule.settlePrivateEvents(id,String(i),ids.slice(0,1),ids.slice(1),()=>true);
 await Promise.all([settle(),settle()]);
 check(await balance(id)===2*(i+1),'split bubbles '+id);
 await summary.maybeRunSummarization(id,id);
 check(await balance(id)===(i===4?0:2*i+2),'online consumption');
 }}
check(modelCalls===initialCalls+3,'online threshold');
for(const id of ['mixed','legacy']){
 await put('AiPhoneChatDB','sessions',[{id,contactId:id}]);
 loaded['./chat-storage'].loadChatSessions=()=>[{id,contactId:id}];
 const rows=Array.from({length:6},(_,i)=>({id:id+i,sessionId:id,content:'ok',role:i%2?'assistant':'user',createdAt:new Date().toISOString()}));
 await put('AiPhoneChatDB','messages',rows);
 if(id==='mixed'){
  for(let i=0;i<6;i+=2)await timelineModule.settlePrivateEvents(id,String(i),[id+i],[id+(i+1)],()=>true);
 }else cache.set('ai_phone_mem_evt_count_'+id,'9');
 const beforeCalls=modelCalls;
 for(let i=0;i<(id==='mixed'?4:1);i++){
  offline.appendChatOfflineTurn({sessionId:id,userContent:'u',assistantContent:'a',summary:'ok',summaryTag:'summary'});
  release();while(activity.isMemoryChatBusy(id))await new Promise(r=>setTimeout(r,5));
 }
 check(await balance(id)===10,'mixed or legacy count '+id);
 await summary.maybeRunSummarization(id,id);await summary.maybeRunSummarization(id,id);
 check(await balance(id)===0&&modelCalls===beforeCalls+1,'mixed or legacy trigger');
}
cache.set('ai_phone_mem_evt_count_legacy','9');
check(await balance('legacy')===0,'stale KV reused');
await Promise.all([mem.incrementEventCounter('legacy',2),mem.incrementEventCounter('legacy',3)]);
check(await balance('legacy')===5,'lost unassigned increments');
const other={};
frame.contentWindow.Function('exports','require',sources['./memory-storage'])(other,require);
await Promise.all([mem.incrementEventCounter('parallel',2),other.incrementEventCounter('parallel',4)]);
check(await balance('parallel')===6,'two context unassigned increments');
{
const sourceId='source-guard';
const direct=Array.from({length:4},(_,i)=>({id:'d'+i,sourceApp:'chat',sourceDetail:'direct',timestamp:new Date().toISOString(),content:'private'+i}));
const grouped=Array.from({length:10},(_,i)=>({...direct[0],sourceDetail:'group',id:'g'+i,content:'group'+i}));
const originalFilter=loaded['./short-term-assembler'].filterTimelineByAllowedSources;
loaded['./short-term-assembler'].filterTimelineByAllowedSources=(rows,allowed)=>rows.filter(e=>e.sourceDetail!=='group'||allowed.group_chat!==false);
timelineModule.loadFreshSummaryTimeline=async()=>[...direct,...grouped];
mem.saveMemoryConfig({...mem.loadMemoryConfig(),shortTermAllowedSources:{group_chat:false}});
await mem.incrementEventCounter(sourceId,10,'group_chat');
const startCalls=modelCalls;
await summary.maybeRunSummarization(sourceId,'group');
check(modelCalls===startCalls&&await balance(sourceId)===0,'closed group triggered');
check((await summary.runSummarizationPipeline(sourceId,'group')).success,'private manual');
check((await mem.loadSummaryProgress(sourceId)).sourceCounts.group_chat===10,'group consumed by private');
mem.saveMemoryConfig({...mem.loadMemoryConfig(),shortTermAllowedSources:{group_chat:true}});
check(await balance(sourceId)===10,'missing after reenable');
await summary.maybeRunSummarization(sourceId,'group');
await summary.maybeRunSummarization(sourceId,'group');
check(modelCalls===startCalls+2&&await balance(sourceId)===0,'group not settled once');
timelineModule.loadFreshSummaryTimeline=originalTimeline;
loaded['./short-term-assembler'].filterTimelineByAllowedSources=originalFilter;
}
const material='moments:post';
await Promise.all([mem.recordProjectionEvent('weighted',material),mem.recordProjectionEvent('weighted',material)]);
const frozen=await mem.loadSummaryProgress('weighted');
check(summary.eventBalance(frozen,[{sourceApp:'moments',id:'post'}])===2,'aggregate weight');
await other.recordProjectionEvent('weighted',material);
await mem.saveSummaryProgress({...frozen,processedIds:[material]}, {...entry,id:'weighted-entry',characterId:'weighted',metadata:{summaryMaterialIds:[material]}});
check(summary.eventBalance(await mem.loadSummaryProgress('weighted'),[{sourceApp:'moments',id:'post'}])===1,'new interaction lost');
await refused(mem.saveSummaryProgress(frozen));
check(Object.keys((await mem.loadSummaryProgress('weighted')).eventGroups).length===1,'stale write');
await testEdits(check,mem,summary,()=>modelCalls);
sessionStorage.setItem('memory-reload','1');location.reload();
})().catch(e=>finish('FAIL '+e.message));
`.replace("MODULES",JSON.stringify(modules));
new Script(harness);
fs.writeFileSync(page, "<!doctype html><body>RUNNING<script>" + fs.readFileSync(require.resolve("dexie"),"utf8") + "</script><script>" + harness + "</script>");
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
