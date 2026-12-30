const fs = require("node:fs"), assert = require("node:assert/strict"), ts = require("typescript");
const imports = {};
function load(name) {
    const source = fs.readFileSync("lib/" + name + ".ts", "utf8");
    const js = ts.transpileModule(source, {compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
    const exports = {};
    new Function("exports","require",js)(exports, id => imports[id] ?? {});
    return imports["./"+name] = exports;
}
const imageAttempts = [];
imports["./chat-diagnostic-trace"] = {openDiagnosticDatabase:async()=>{throw Error("blocked")}};
const diagnostics = load("image-diagnostics");
const realDiagnostic = diagnostics.startImageDiagnostic;
imports["./image-diagnostics"].startImageDiagnostic = (target, manual, roundId) => {
    const item = { ...target, manual, roundId, stages: [] };
    imageAttempts.push(item);
    return { trace: (name, http) => item.stages.push({ name, http }), finish: outcome => item.outcome = outcome };
};
global.window = new EventTarget();
const logs = new Map();
global.localStorage = {setItem:(k,v)=>logs.set(k,v),getItem:k=>logs.get(k),removeItem:k=>logs.delete(k)};
delete process.env.NEXT_PUBLIC_IMAGE_GEN_PROXY_URL;
const settings = {enabled:true,requestMode:"server",provider:"openai",baseUrl:"https://example.invalid/v1",model:"test",apiKey:"hidden-key",extraPrompt:"",characterReferences:{}};
imports["./settings-storage"] = {loadImageGenerationSettings:()=>settings};
imports["./media-cache-storage"] = {storeMediaBlob:async()=>"chat-ref"};
load("abort-utils");
const log = load("moment-photo-log");
let posts=[], failSave=false, failCommit=false, writes=0;
imports["./chat-asset-storage"] = {saveChatImageToIndexedDB:async()=>{writes++;if(failSave)throw Error("storage");return "asset"}};
const update=(id,patch)=>{const i=posts.findIndex(p=>p.id===id);if(i>=0)return posts[i]={...posts[i],...patch}};
imports["./moments-storage"] = {loadMomentPosts:()=>posts,updateMomentPost:update,persistMomentPhoto:async(id,p)=>{if(failCommit)throw Error("db");return update(id,p)}};
const api=load("image-generation-service");
const {runMomentPhoto}=load("moment-photo");
let chatMessage;
imports["./chat-storage"] = {
    updateChatMessage: (_id, patch) => chatMessage = { ...chatMessage, ...patch },
    syncChatGeneratedImagePromptText: () => {},
};
const {generateAndApplyChatGeneratedImage,retryChatGeneratedImage}=load("generated-image-retry");
const make=id=>{const p={id,authorType:"character",authorId:"c"};posts.push(p);return p};
const run=(p,manual=false)=>runMomentPhoto(p,"private-prompt",false,manual);
let requests=[], reply;
global.fetch=async(url,opts)=>{requests.push([url,opts.method||"GET"]);return reply(url,opts)};
const success=()=>new Response(' @@RESULT@@{"httpStatus":200,"b64":"YWJj","source":"base64","upstreamStatus":200}');
async function checkUnconfirmed() {
    const {readPhotoDiagnostics,photoUnconfirmed}=imports["./moment-photo"];
    const {unresolvedImages}=load("diagnostic-issues");
    const post=make("stale"), target={kind:"moment",sessionId:"",objectId:post.id};
    post.photoGenerationStatus="pending";
    const row={...target,id:"attempt",attempt:1,outcome:"pending",at:Date.now()-7200000,
        stages:[{name:"收到站点响应头",http:200,elapsed:100}]};
    let rows=[row];
    imports["./image-diagnostics"].loadImageDiagnostics=async()=>rows;
    const issues=async()=>unresolvedImages(await readPhotoDiagnostics(target));
    assert.equal((await issues())[0].outcome,"unconfirmed");
    assert.ok(photoUnconfirmed(post));
    assert.equal(row.outcome,"pending");
    assert.equal((await issues()).length,1);
    post.photoAttemptId="other";
    assert.equal((await issues()).length,0);
    post.photoAttemptId=row.id;
    row.stages.push({name:"保存图片",elapsed:Date.now()-row.at});
    assert.equal((await issues()).length,0);
    row.stages.pop();
    post.photoUrl="asset://late";
    assert.equal((await issues()).length,0);
    delete post.photoUrl;
    rows=[row,{...row,id:"success",attempt:2,retryOf:row.id,outcome:"complete"}];
    assert.equal((await issues()).length,0);
    rows=[row];
    assert.equal(requests.length,0);
    let release;
    reply=()=>new Promise(resolve=>{release=()=>resolve(success())});
    const running=run(post);
    for(let i=0;i<50&&!release;i++) await new Promise(resolve=>setTimeout(resolve,5));
    assert.ok(release);
    assert.equal((await issues()).length,0);
    assert.equal(requests.length,1);
    release();
    await running;
    assert.equal((await issues()).length,0);
    assert.equal(posts.find(p=>p.id===post.id).photoGenerationStatus,"generated");
    assert.equal(requests.length,1);
}
async function checkPostTasks() {
    const engine = fs.readFileSync("lib/moments-engine.ts","utf8");
    const source = ts.createSourceFile("moments-engine.ts", engine, ts.ScriptTarget.Latest);
    const extract = name => {
        const fn = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
        assert.ok(fn, name);
        return fn.getText(source).replace(/^export /, "");
    };
    const tasks=[], photos=[], dispatched=[];
    const {parseActionTags}=load("action-parser");
    const parseMomentPostResponse=new Function(ts.transpileModule(
        extract("parseMomentPostResponse"),
        {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText+";return parseMomentPostResponse")();
    let scenario="ok", calls=0, stored=0;
    const noop=()=>{};
    class ChatEngineError extends Error { details={httpStatus:429}; }
    const mocks={
        ChatEngineError, console:{warn:noop}, updateScheduleAfterPost:noop, scheduledCharacters:()=>new Set(),
        resolveAssemblerInput:async()=>scenario==="missing_character"?null:({input:{},apiConfig:scenario==="missing_api"?null:{},character:{name:"private-name"}}),
        assemblePromptPayload:()=>[], parseActionTags, parseMomentPostResponse, dispatchActions:async actions=>dispatched.push(...actions),
        sendLLMRequest:async(...args)=>{
            args.at(-1).backgroundTask.requestId="req-"+(++calls);
            if(scenario==="fail") throw new ChatEngineError("hidden-key");
            if(scenario==="tagged") return "[朋友圈]测试[照片：private-photo][/朋友圈][消息]hello[/消息]";
            return scenario==="invalid"?" ":"private-body[照片：private-photo]";
        },
        findRecentDuplicateMomentPost:()=>scenario==="duplicate",loadChatContacts:()=>[],
        addMomentPost:()=>({id:"p"+(++stored)}),attachMomentPhotoInBackground:id=>photos.push(id),
        incrementEventCounter:noop,maybeRunSummarization:async()=>{},dispatchMomentsUpdated:noop,
        generateNPCReactions:noop,saveMomentPostTask:task=>tasks.push(task),
    };
    const js=ts.transpileModule("let isGenerating=false;\n"+extract("triggerAIPost")+"\n"+extract("callLLM"),
        {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
    const trigger=new Function(...Object.keys(mocks),js+";return triggerAIPost")(...Object.values(mocks));
    await trigger("a");
    await trigger("b","immediate");
    for(scenario of ["duplicate","invalid","fail"]) await trigger("a");
    assert.deepEqual(tasks.map(t=>t.state),["published","published","duplicate","invalid","request_failed"]);
    assert.deepEqual(photos,["p1","p2"]);
    assert.equal(tasks[0].trigger,"scheduled");
    assert.equal(tasks[1].trigger,"immediate");
    assert.equal(tasks[1].postId,"p2");
    assert.equal(tasks[4].http,429);
    assert.equal(tasks[4].requestId,"req-5");
    for(scenario of ["tagged","missing_character","missing_api"]) await trigger("a");
    assert.equal(tasks[5].state,"published");
    assert.equal(tasks[5].postId,"p3");
    assert.equal(stored,3);
    assert.equal(calls,6);
    assert.deepEqual(photos,["p1","p2","p3"]);
    assert.deepEqual(dispatched.map(a=>a.type),["消息"]);
    assert.deepEqual(tasks.slice(6).map(t=>t.preparationReason),["missing_character","missing_api"]);
    assert.doesNotMatch(JSON.stringify(tasks),/private-|hidden-key/);
    const kv = new Map();
    imports["./kv-db"]={registerKvMigration:noop,kvGet:k=>kv.get(k),kvSet:(k,v)=>kv.set(k,v)};
    const schedules=load("moments-storage");
    const due=characterId=>({characterId,nextPostAfter:1,lastPostTime:0});
    const get=id=>schedules.loadAIMomentSchedule().find(s=>s.characterId===id);
    const cards=new Set(["off","former","a","b","new"]);
    let ready=false,broken=false;
    schedules.saveMomentsConfig({autoPostDisabledCharacterIds:["off"]});
    schedules.saveAIMomentSchedule(["missing","off","former","a","b"].map(due));
    const env={...mocks,...schedules,isKvHydrated:()=>ready,isChatStorageHydrated:()=>ready,
        loadCharacters:()=>[...cards].map(id=>({id})),
        loadChatContacts:()=>{if(broken)throw Error("read");return ["missing","off","a","b","new"].map(characterId=>({characterId}))},
        resolveAssemblerInput:async id=>cards.has(id)?{input:{},apiConfig:null,character:{name:id}}:null};
    const code=ts.transpileModule("let isGenerating=false;\n"+["scheduledCharacters","staggerOverduePosts","pollScheduledPosts","triggerAIPost"].map(extract).join("\n"),
        {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
    const api=new Function(...Object.keys(env),code+";return {staggerOverduePosts,pollScheduledPosts,triggerAIPost}")(...Object.values(env));
    const poll=async()=>{api.pollScheduledPosts();await new Promise(resolve=>setTimeout(resolve,0))};
    api.staggerOverduePosts();
    ready=true;broken=true;await poll();broken=false;
    const configKey="ai_phone_moments_config_v1", prior=kv.get(configKey);
    kv.set(configKey,"{");await poll();kv.set(configKey,prior);
    assert.ok(!get("new"));
    api.staggerOverduePosts(); api.staggerOverduePosts();
    assert.equal(schedules.loadAIMomentSchedule().length,6);
    for(const id of ["missing","off","former"])assert.deepEqual(get(id),due(id));
    for(const id of ["a","b","new"])assert.ok(get(id).nextPostAfter>Date.now());
    schedules.saveAIMomentSchedule(schedules.loadAIMomentSchedule().map(s=>s.characterId==="a"?due("a"):s));
    tasks.length=0;
    cards.delete("a");await poll();await poll();
    assert.equal(tasks.length,0);
    assert.deepEqual(get("a"),due("a"));
    cards.add("a");await poll();await poll();
    assert.deepEqual(tasks.map(t=>[t.characterId,t.preparationReason]),[["a","missing_api"]]);
    assert.ok(get("a").nextPostAfter>Date.now());
    await api.triggerAIPost("missing","immediate");
    assert.equal(tasks.at(-1).preparationReason,"missing_character");
    assert.deepEqual(get("missing"),due("missing"));
    assert.equal(calls,6);
    console.log("PASS schedule eligibility, stagger, restart, recovery, manual and missing API");

}
(async()=>{
    await checkPostTasks();
    reply=success;
    const a=make("a");
    const results=await Promise.allSettled([run(a),run(a,true)]);
    assert.equal(results[0].value.photoUrl,"asset://asset");
    assert.equal(results[1].status,"rejected");
    assert.deepEqual(requests,[["/api/image-generation","POST"]]);
    for(const failure of [()=>new Response("   "),()=>{throw TypeError("network")},()=>new Response('@@RESULT@@{"error":"private-prompt","source":"url","httpStatus":502}')]){
        requests=[];reply=failure;
        await assert.rejects(run(make("fail"+posts.length)));
        assert.deepEqual(requests,[["/api/image-generation","POST"]]);
    }
    requests=[];reply=success;
    for(const phase of ["save","commit"]){
        const p=make(phase);
        failSave=phase==="save";failCommit=!failSave;
        await assert.rejects(run(p));
        failSave=failCommit=false;
        const count=writes;
        await run(p,true);
        if(phase==="commit")assert.equal(writes,count);
    }
    assert.equal(requests.length,2);
    for (const id of ["save", "commit"]) {
        const [failed,retried] = imageAttempts.filter(row => row.objectId === id);
        assert.equal(failed.outcome,"failed");
        assert.equal(retried.outcome,"complete");
        assert(retried.stages.some(stage=>stage.name==="复用本页图片，不再生图"));
        assert(!retried.stages.some(stage=>stage.name==="站点服务端提交"));
    }
    imports["undici"]={ProxyAgent:class {}};
    const route=load("../app/api/image-generation/route");
    requests=[];
    reply=async(url,opts)=>{
        if(url==="/api/image-generation") return route.POST(new Request("https://local.invalid"+url,opts));
        if(opts.method==="POST") return Response.json({data:[{url:"https://example.invalid/result"}]});
        return new Response("expired",{status:403});
    };
    await assert.rejects(run(make("server-download")),/图片下载失败/);
    assert.deepEqual(requests.map(r=>r[1]),["POST","POST","GET"]);
    const steps=imageAttempts.at(-1).stages.map(s=>s.name+(s.http?" HTTP "+s.http:"")).join(" ");
    assert.match(steps,/站点响应头 HTTP 200.*上游响应 HTTP 200.*图片下载失败 HTTP 502/);
    settings.requestMode="direct";requests=[];
    reply=(_,o)=>o.method==="POST"?Response.json({data:[{url:"https://example.invalid/result"}]}):Promise.reject(new TypeError("cors"));
    await assert.rejects(run(make("download")));
    assert.deepEqual(requests.map(r=>r[1]),["POST","GET"]);
    assert.doesNotMatch(JSON.stringify(imageAttempts.map(item=>item.stages)),/private-prompt|hidden-key|example.invalid|YWJj/);
    settings.requestMode="server";reply=success;
    assert.equal((await api.generateImageFromConfiguredApi({description:"chat"})).mediaRef,"chat-ref");
    requests=[];reply=success;
    chatMessage = {id:"chat-image",sessionId:"chat-a",mediaType:"image",mediaData:{label:"private-prompt",imageGenerationStatus:"pending"}};
    const originalStore=imports["./media-cache-storage"].storeMediaBlob;
    imports["./media-cache-storage"].storeMediaBlob=async()=>{throw new DOMException("private-prompt","QuotaExceededError")};
    await assert.rejects(generateAndApplyChatGeneratedImage(chatMessage,"c",{roundId:"round-a"}));
    imports["./media-cache-storage"].storeMediaBlob=originalStore;
    await retryChatGeneratedImage(chatMessage,"c");
    const [chatFailed, chatRetried] = imageAttempts.filter(row => row.objectId === "chat-image");
    assert.equal(chatFailed.roundId,"round-a");
    assert.equal(chatFailed.outcome,"failed");
    assert(chatFailed.stages.some(stage=>stage.name==="保存图片"));
    assert(chatFailed.stages.some(stage=>stage.name==="存储空间不足"));
    assert.equal(chatRetried.manual,true);
    assert.equal(chatRetried.outcome,"complete");
    assert.equal(requests.length,2);
    assert.doesNotMatch(JSON.stringify(imageAttempts),/private-prompt|hidden-key|example.invalid|YWJj/);
    diagnostics.startImageDiagnostic = realDiagnostic;
    requests=[];
    chatMessage={id:"write-blocked",sessionId:"chat-b",mediaType:"image",mediaData:{label:"synthetic",imageGenerationStatus:"pending"}};
    await generateAndApplyChatGeneratedImage(chatMessage,"c");
    assert.equal(requests.length,1);
    assert(diagnostics.imageDiagnosticWriteFailed({sessionId:"chat-b",messageId:"write-blocked"}));
    process.env.NEXT_PUBLIC_IMAGE_GEN_PROXY_URL="https://proxy.invalid";
    requests=[];reply=()=>{throw TypeError("network")};
    await assert.rejects(load("image-generation-service").generateImageAsset({description:"test"}));
    assert.equal(requests.length,1);
    assert.match(requests[0][0],/^https:\/\/proxy\.invalid/);
    assert.equal(logs.has("float.moment.photo.log.v1"),false);
    logs.set("float.moment.photo.log.v1", JSON.stringify([{id:"old",time:1,steps:["完成"]}]));
    assert.equal(log.photoLogs().length,1);
    log.clearPhotoLogs(); assert.equal(log.photoLogs().length,0);
    requests=[]; settings.requestMode="server";
    await checkUnconfirmed();
    console.log("PASS stale pending, late success, no auto retry, tagged post and side actions, missing character/API, scheduled/immediate post linkage, duplicate, invalid, HTTP 429, single POST, proxy, direct download failure, broken stream, concurrent retry, asset reuse, chat compatibility and log privacy");
})().catch(e=>{console.error(e);process.exitCode=1});

