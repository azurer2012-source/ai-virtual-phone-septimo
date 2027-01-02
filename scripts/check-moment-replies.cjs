// Run via check-chat-diagnostics.cjs in an isolated browser profile, never in the app.
const fs = require("node:fs");
const path = require("node:path");

module.exports = (ts, root) => {
    const sources = {};
    for (const name of ["moments-engine", "moments-storage", "moments-db", "action-parser", "character-world-storage", "moments-comment-threading"]) {
        let code = fs.readFileSync(path.join(root, "lib", name + ".ts"), "utf8");
        if (name === "moments-engine") code += `
            export { executeReactionTask, triggerCharacterReplyIfNeeded };
            resolveAssemblerInput = async () => ({ character:{name:"Char"}, input:{}, apiConfig:{} });
            callLLM = require("fixture").model;
            getUserName = () => "User";
        `;
        sources["./"+name] = ts.transpileModule(code, {
            compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}
        }).outputText;
    }
    const dexie = fs.readFileSync(require.resolve("dexie"),"utf8");
    return ("await ("+run.toString()+")("+JSON.stringify(sources)+","+JSON.stringify(dexie)+");").replaceAll("</script","<\\/script");
};

async function run(sources, dexie) {
    const assert = (value, label) => { if (!value) throw Error("MOM-01 "+label); };
    const frame = document.createElement("iframe");
    document.body.append(frame);
    let answer="", calls=0, beforeSave, sideEffects=0, notifications=0;
    const chars=[{id:"char",name:"Char"},{id:"other",name:"Other"}];
    const post={id:"post",authorType:"user",authorId:"user",content:"post",visibility:["char","other"],createdAt:"2026-01-01",likes:[]};
    const npc=id=>({postId:post.id,id,authorType:"npc",authorId:"n"+id,authorName:"Nick"+id,content:"text-"+id,createdAt:"2026-01-01"});
    const task=(...ids)=>({id:crypto.randomUUID(),postId:post.id,characterId:"char",type:"character_reply",triggeringCommentIds:ids});
    const tag=(id,text="yes")=>'[回复 "text-'+id+'"]'+text+'[/回复]';
    function page(win, locks=true) {
        const kv=new Map();
        const modules={
            "./kv-db":{kvGet:k=>kv.get(k),kvSet:(k,v)=>kv.set(k,v),registerKvMigration(){}},
            "./character-storage":{loadCharacters:()=>chars},
            "./chat-storage":{loadChatContacts:()=>[]},
            "./abort-utils":{throwIfAborted(){}},
            "./browser-notification":{sendBrowserNotification(){notifications++}},
            "./llm-prompt-assembler":{assemblePromptPayload:()=>[]},
            fixture:{model:async()=>{calls++;await new Promise(resolve=>setTimeout(resolve,10));if(beforeSave)await beforeSave();return answer;}}
        };
        const mocks={assemblePromptPayload:()=>[],recordProjectionEvent(){},maybeRunSummarization:async()=>{}};
        win.Function(dexie)();
        modules.dexie={default:win.Dexie};
        function load(id){
            if (modules[id]) return modules[id];
            if (!sources[id]) return mocks;
            const exports=modules[id]={};
            win.Function("exports","require","navigator",sources[id])(exports,load,locks?win.navigator:{});
            return exports;
        }
        const engine=load("./moments-engine"), storage=load("./moments-storage");
        load("./action-parser").dispatchActions=async(actions,ctx)=>{
            sideEffects+=actions.length;
            assert(actions.every(a=>a.type!=="回复" || a.actor==="Other"),"global reply leakage");
        };
        return {db:load("./moments-db").momentsDb,storage,fire:engine.executeReactionTask,queue:engine.triggerCharacterReplyIfNeeded};
    }
    const a=page(window), b=page(frame.contentWindow);
    const db=a.db;
    await db.posts.put(post);
    const A=npc("A"), B=npc("B"), C=npc("C");
    await db.comments.bulkAdd([A,B,C,{...A,id:"else",postId:"other"}]);
    await Promise.all([a.storage.hydrateMomentsStorage(),b.storage.hydrateMomentsStorage()]);
    const replies=async()=>(await db.comments.toArray()).filter(c=>c.authorType==="character");
    a.queue(post,[A,B].map(c=>({...c,replyToAuthorType:"character",replyToAuthorId:"char"})));
    const pending=a.storage.loadPendingReactions();
    assert(pending.length===1,"one batch");
    answer=tag("A")+tag("A","different")+tag("B");
    await Promise.all([a.fire(pending[0]),b.fire(task("A","B"))]);
    assert(calls===1 && (await replies()).length===2,"two pages requests="+calls+" writes="+(await replies()).length);
    await a.fire(pending[0]);
    assert(calls===1,"replay");
    answer=tag("A")+tag("B")+tag("C");
    await b.fire(task("B","C"));
    assert(calls===2 && (await replies()).length===3,"partial overlap");
    const fresh=page(window,false);
    await fresh.storage.hydrateMomentsStorage();
    await fresh.fire(task("A"));
    assert(calls===2,"rehydration");
    answer=tag("A");
    await a.fire({...task("A"),characterId:"other"});
    assert((await replies()).length===4,"other character");
    await db.comments.bulkAdd([{...npc("D"),authorName:"Twin"},{...npc("E"),authorName:"Twin"},
        {...npc("F"),replyToAuthorType:"character",replyToAuthorId:"hidden"},
        {...npc("U"),authorType:"user",authorId:"user"}]);
    await a.fire(task("deleted","F"));
    assert(calls===3,"hidden/deleted");
    answer="[回复 Twin]ambiguous[/回复]"+tag("A");
    await a.fire(task("D","E"));
    assert((await replies()).length===4,"ambiguous");
    answer="[不回复]";
    await a.fire(task("D"));
    assert((await replies()).length===4,"decline");
    answer=tag("D");
    beforeSave=()=>db.comments.delete("D");
    await a.fire(task("D"));
    beforeSave=undefined;
    assert((await replies()).length===4,"deleted during request");
    const add=db.comments.bulkAdd;
    db.comments.bulkAdd=async()=>{throw Error("injected")};
    answer=tag("E");
    let failed=false;
    try{await a.fire(task("E"))}catch(e){failed=e.message==="injected"}
    db.comments.bulkAdd=add;
    assert(failed && (await replies()).length===4,"rollback");
    answer="[回复 Twin]new[/回复]"+tag("U")+'[消息]side[/消息]["Other"回复 "text-A"]other[/回复]';
    await a.fire(task("E","U"));
    assert(sideEffects===2 && (await replies()).length===6,"mixed");
    const count=calls;
    await a.fire(task("U"));
    assert(calls===count,"cap");
    await db.comments.bulkAdd([npc("G"),npc("H")]);
    const without=page(frame.contentWindow,false);
    await without.storage.hydrateMomentsStorage();
    answer=tag("G");
    await Promise.all([fresh,without].map(p=>p.fire({...task("G"),characterId:"other"})));
    assert(calls===count+2 && (await replies()).length===7,"transaction without locks");
    answer=tag("H");
    await Promise.all([1,2].map(()=>fresh.fire({...task("H"),characterId:"other"})));
    assert(calls===count+3 && (await replies()).length===8,"local queue");
    // Waiting batches must re-read both the target set and remaining slots.
    await db.comments.bulkAdd(["I","J","K"].map(id=>({...npc(id),authorName:"Same"})));
    const start=calls;
    answer=tag("I")+tag("J")+tag("K");
    await Promise.all([["I","J"],["J","K"]].map(ids=>fresh.fire({...task(...ids),characterId:"other"})));
    const other=(await replies()).filter(c=>c.authorId==="other");
    assert(calls===start+1 && other.length===5,"cap after waiting");
    assert(new Set(other.map(c=>c.replyToCommentId)).size===5,"unique comment IDs");
    await db.comments.clear();
    await db.comments.bulkAdd([A,B,C]);
    const before=calls;
    answer=tag("A")+tag("B")+tag("C");
    await Promise.all([a.fire(task("A","B")),b.fire(task("B","C"))]);
    const ids=(await replies()).map(c=>c.replyToCommentId).sort();
    assert(calls===before+2 && ids.join(",")==="A,B,C","overlapping batches");
    const block="[NPC评论]\n甲：第一条\n乙: 第二条\n丙：【示例】第三条\n乙 回复 甲：第四条\n甲 回复 乙：第五条";
    const cases=[
        ["closed",block+"[/NPC评论]\n备注：忽略",5],
        ["open",block,5],
        ["boundary",block+"\n[消息]其他人：忽略[/消息]",5],
        ["cut-tag",block+"[/NPC评",5],
        ["inline",block.replace("乙 回复 甲：","乙：[回复 甲]"),5],
        ["partial",block+"\n丁：\n[/NPC评",5],
        ["empty","[NPC评论]\n",0],
        ["absent","甲：不是评论",0],
    ];
    for(const [id] of cases) await db.posts.put({...post,id,authorType:"character",authorId:"char",likes:[]});
    const reactions=page(window);
    await reactions.storage.hydrateMomentsStorage();
    for(const [id,text,count] of cases){
        answer="[NPC点赞]甲,乙,丙[/NPC点赞]\n"+text;
        await reactions.fire({...task(),type:"npc_reaction",postId:id});
        const rows=await db.comments.where("postId").equals(id).sortBy("createdAt");
        assert((await db.posts.get(id)).likes.length===3 && rows.length===count,id+" reaction counts");
        const queued=reactions.storage.loadPendingReactions().filter(t=>t.postId===id);
        assert(queued.length===(count?1:0),id+" batch");
        if(count){
            assert(rows[3].replyToCommentId===rows[0].id && rows[4].replyToCommentId===rows[3].id,id+" threads");
            assert(rows[4].content==="第五条",id+" trailing text");
        }
    }
    // MOM-02: use the real queue, parser and Dexie transaction in two pages.
    const owner="closed", ownerRows=()=>db.comments.where("postId").equals(owner).toArray()
    const worker=page(frame.contentWindow)
    await worker.storage.hydrateMomentsStorage()
    const initial=await ownerRows()
    const batchIds=initial.map(c=>c.id)
    const job=(...ids)=>({...task(...ids),postId:owner})
    const load=async id=>db.comments.get(id)
    const addUser=(text,extra={})=>reactions.storage.addMomentComment({
        postId:owner,authorId:"user",authorType:"user",content:text,...extra})
    assert(initial.every(c=>c.privateBatch?.pending && c.privateBatch.id===initial[0].privateBatch.id),"NPC deadline")
    const oldNotifications=notifications
    const candidate=initial.find(c=>c.content==="第一条")
    answer='[回复 "第一条"]only-npc[/回复]'
    let incoming
    beforeSave=async()=>{incoming=addUser("during-call");await load(incoming.id)}
    await reactions.fire(job(...batchIds))
    beforeSave=undefined
    const first=await ownerRows()
    const saved=first.find(c=>c.content==="only-npc")
    assert(saved && !saved.privateBatch.pending && notifications===oldNotifications,"NPC-only batch, no user notification")
    assert(first.filter(c=>batchIds.includes(c.id)).every(c=>c.privateBatch.id===saved.privateBatch.id),"include non-answered targets")
    assert((await load(incoming.id)).privateBatch.pending,"new arrival stays separate")
    assert((await db.posts.get(owner)).likes.every(l=>l.privateBatch.id===saved.privateBatch.id),"likes included")
    const snap=await worker.storage.privateMomentSnapshot("char")
    assert(snap.comments.get(owner).some(c=>c.id===saved.id),"other page sees committed facts")
    const beforeDecline=calls
    answer="[不回复]"
    await reactions.fire(job(incoming.id))
    assert(!(await load(incoming.id)).privateBatch.pending && calls===beforeDecline+1,"explicit decline")
    assert(notifications===oldNotifications,"decline is silent")
    const later=addUser("next-target")
    answer=""
    await reactions.fire(job(later.id))
    assert((await load(later.id)).privateBatch.pending,"empty result")
    answer="没有可识别的动作"
    await reactions.fire(job(later.id))
    assert((await load(later.id)).privateBatch.pending,"parse failure")
    answer='[回复 "next-target"]reply-next[/回复]'
    const localDb=reactions.db
    const bulk=localDb.comments.bulkAdd
    localDb.comments.bulkAdd=async()=>{throw Error("synthetic rollback")}
    let rolledBack=false
    try{await reactions.fire(job(later.id))}catch(e){rolledBack=e.message==="synthetic rollback"}
    localDb.comments.bulkAdd=bulk
    assert(rolledBack && (await load(later.id)).privateBatch.pending,"rollback includes batch")
    await reactions.fire(job(later.id,candidate.id))
    assert((await load(candidate.id)).privateBatch.id===saved.privateBatch.id,"overlap leaves previous batch alone")
    assert((await load(later.id)).privateBatch.id!==saved.privateBatch.id && notifications===oldNotifications+1,"new target and notification")
    await worker.fire(job(later.id))
    assert((await ownerRows()).filter(c=>c.replyToCommentId===later.id).length===1 &&
        notifications===oldNotifications+1,"replayed user task persists and notifies once")
    const toNpc=addUser("for-NPC",{replyToAuthorType:"npc",replyToAuthorId:candidate.authorId,
        replyToCommentId:candidate.id,replyToAuthorName:candidate.authorName})
    const targeted={...job(toNpc.id),type:"npc_reply",targetNpcName:candidate.authorName}
    const npcCalls=calls
    answer="NPC-actual"
    await reactions.fire(targeted)
    assert(calls===npcCalls+1 && notifications===oldNotifications+2,"direct NPC request only")
    const direct=await load(toNpc.id)
    assert(!direct.privateBatch.pending && (await ownerRows()).some(c=>c.content==="NPC-actual" &&
        c.privateBatch.id===direct.privateBatch.id),"direct NPC reply transaction")
    const noNpc=addUser("no-NPC",{replyToAuthorType:"npc",replyToAuthorId:candidate.authorId,
        replyToCommentId:candidate.id,replyToAuthorName:candidate.authorName})
    answer="[不回复]"
    await reactions.fire({...targeted,triggeringCommentIds:[noNpc.id]})
    assert(!(await load(noNpc.id)).privateBatch.pending && notifications===oldNotifications+2,"direct NPC decline")
    const expired=addUser("expired-target")
    await db.comments.update(expired.id,{privateBatch:{id:"expired",at:Date.now()-1,pending:true}})
    answer='[回复 "expired-target"]late-saved[/回复]'
    await reactions.fire(job(expired.id))
    const late=(await ownerRows()).find(c=>c.content==="late-saved")
    assert(late && late.privateBatch.id!=="expired" && (await load(expired.id)).privateBatch.id==="expired","late reply appends")
    for(const label of ["slot-four","slot-five"]){
        const user=addUser(label)
        answer='[回复 "'+label+'"]ok[/回复]'
        await reactions.fire(job(user.id))
    }
    worker.storage.toggleMomentLike(owner,"user","user")
    const over=addUser("at-cap")
    const atCap=calls
    await reactions.fire(job(over.id))
    assert(calls===atCap && !(await load(over.id)).privateBatch.pending,"cap without model")
    const capId=(await load(over.id)).privateBatch.id
    const likes=(await db.posts.get(owner)).likes
    assert(likes.some(l=>l.authorType==="user" && l.privateBatch.id===capId) &&
        likes.some(l=>l.privateBatch.id===saved.privateBatch.id),"cap groups likes without stale overwrite")
    const snapshot=await reactions.storage.privateMomentSnapshot("char")
    const afterRefresh=page(window)
    await afterRefresh.storage.hydrateMomentsStorage()
    assert(JSON.stringify((await afterRefresh.storage.privateMomentSnapshot("char")).comments.get(owner))===
        JSON.stringify(snapshot.comments.get(owner)),"rehydrated batch identity")
    const pair="pair"
    await db.posts.put({...post,id:pair,authorType:"character",authorId:"char",likes:[]})
    const userRow=id=>({...npc(id),postId:pair,authorType:"user",authorId:"user",
        privateBatch:{id,at:Date.now()+300000,pending:true}})
    await db.comments.bulkAdd(["alpha","beta","gone","race"].map(userRow))
    const left=page(window),right=page(frame.contentWindow),unlocked=page(window,false),second=page(frame.contentWindow,false)
    await Promise.all([left,right,unlocked,second].map(p=>p.storage.hydrateMomentsStorage()))
    const pairTask=(...ids)=>({...task(...ids),postId:pair})
    const pairReplies=async()=> (await db.comments.where("postId").equals(pair).toArray()).filter(c=>c.authorType==="character")
    const beginCalls=calls, beginNotifications=notifications
    answer=tag("beta")
    await left.fire(pairTask("alpha"))
    answer="[回复 User]ambiguous[/回复]"
    await right.fire(pairTask("alpha","beta"))
    assert(calls===beginCalls+2 && !(await pairReplies()).length && notifications===beginNotifications &&
        (await load("alpha")).privateBatch.pending && (await load("beta")).privateBatch.pending,"outside or ambiguous user")
    answer="[回复 User]one[/回复][回复 User]two[/回复]"
    await left.fire(pairTask("alpha"))
    await right.fire(pairTask("alpha"))
    const lines=await pairReplies()
    const alpha=await load("alpha")
    assert(calls===beginCalls+3 && notifications===beginNotifications+1 && lines.length===2 &&
        lines.every(r=>r.replyToCommentId==="alpha" && r.privateBatch.id===alpha.privateBatch.id) &&
        (await load("beta")).privateBatch.pending,"unique user, multiline and replay")
    assert(!(await b.storage.saveAutoReplies(pair,"char",["beta"],[{target:userRow("race"),content:"outside"}])).length,"out-of-task commit")
    answer="[回复 User]next[/回复]"
    await right.fire(pairTask("alpha","beta"))
    assert((await pairReplies()).length===3 && !(await load("beta")).privateBatch.pending &&
        calls===beginCalls+4 && notifications===beginNotifications+2,"user task overlap")
    beforeSave=()=>db.comments.delete("gone")
    await left.fire(pairTask("gone"))
    beforeSave=undefined
    assert((await pairReplies()).length===3 && notifications===beginNotifications+2,"deleted user while waiting")
    await Promise.all([unlocked.fire(pairTask("race")),second.fire(pairTask("race"))])
    assert(calls===beginCalls+7 && (await pairReplies()).length===4 && notifications===beginNotifications+3,"unlocked user race")
    const transaction=worker.db.transaction
    worker.db.transaction=()=>{throw Error("synthetic read failure")}
    try{assert((await worker.storage.privateMomentSnapshot("char")).unavailable,"distinct snapshot failure")}
    finally{worker.db.transaction=transaction}
    // MOM-02: both tabs hydrate before the first decision. Reuse exactly the
    // same task; a stale page must consult the committed row, even after expiry.
    const scenarios=["decline","partial","direct","late","late-no","race-no","race-direct","locked-no","locked-direct"]
    for(const id of scenarios){
        await db.posts.put({...post,id,authorType:"character",authorId:"char",likes:[]})
        const parent={...npc(id+"-parent"),postId:id}
        const rows=["A","B","C"].map(key=>({...userRow(id+key),postId:id,
            privateBatch:{id:id+key,pending:true,at:Date.now()+(id.startsWith("late")?-5000:300000)},
            ...(id.endsWith("direct")?{replyToAuthorType:"npc",replyToAuthorId:parent.authorId,
                replyToAuthorName:parent.authorName,replyToCommentId:parent.id}:{})}))
        await db.comments.bulkAdd([parent,...rows])
    }
    const firstTab=page(window),staleTab=page(frame.contentWindow)
    const noLock1=page(window,false),noLock2=page(frame.contentWindow,false)
    await Promise.all([firstTab,staleTab,noLock1,noLock2].map(p=>p.storage.hydrateMomentsStorage()))
    for(const id of scenarios){
        const direct=id.endsWith("direct")
        const job={...task(id+"A",...(id==="partial"?[id+"B"]:[])),postId:id,
            ...(direct?{type:"npc_reply",targetNpcName:npc(id+"-parent").authorName}:{})}
        const count=async()=>[calls,(await db.comments.where("postId").equals(id).toArray())
            .filter(c=>c.replyToCommentId && c.authorType!=="user").length,notifications]
        const initial=await count()
        const check=async expected=>{
            const delta=(await count()).map((n,i)=>n-initial[i])
            assert(delta.join()===expected.join(),id+" calls/writes/notifications "+delta.join())
        }
        const old=(await load(id+"A")).privateBatch
        if(id.startsWith("race-")){
            // Hold a valid reply in flight until the other page commits its decline.
            let resume,entered
            const ready=new Promise(resolve=>{entered=resolve})
            const gate=new Promise(resolve=>{resume=resolve})
            answer=direct?"too late":tag(id+"A")
            beforeSave=async()=>{beforeSave=undefined;entered();await gate;answer=direct?"too late":tag(id+"A")}
            const slower=noLock1.fire(job)
            await ready
            answer="[不回复]"
            await noLock2.fire(job)
            resume()
            await slower
            await check([2,0,0])
            continue
        }
        answer=id==="partial"?tag(id+"B"):id==="late"?tag(id+"A"):"[不回复]"
        if(id.startsWith("locked-"))await Promise.all([firstTab.fire(job),staleTab.fire(job)])
        else await firstTab.fire(job)
        const done=(await load(id+"A")).privateBatch
        assert(!done.pending,id+" decision persisted")
        if(id.startsWith("late"))assert(old.at===done.at && old.id===done.id,id+" stable expired segment")
        const saved=id==="partial"||id==="late"?1:0
        await check([1,saved,saved])
        answer=direct?"unexpected":tag(id+"A")
        await staleTab.fire(job)
        await check([1,saved,saved])
        if(id==="partial"){
            answer="[回复 User]only C[/回复]"
            await staleTab.fire({...job,triggeringCommentIds:[id+"A",id+"C"]})
            await check([2,2,2])
            assert((await load(id+"C")).privateBatch.id!==done.id &&
                (await db.comments.where("postId").equals(id).toArray()).some(c=>c.replyToCommentId===id+"C"),"overlap only C")
        }
        if(id==="decline"){
            assert(await staleTab.storage.loadAutoReplyContext(id,"other",[id+"A"]),"other character still eligible")
            const manual=staleTab.storage.addMomentComment({postId:id,authorType:"character",authorId:"char",
                replyToCommentId:id+"A",replyToAuthorType:"user",replyToAuthorId:"user",content:"manual"})
            assert((await load(manual.id))?.content==="manual","manual reply remains available")
        }
    }
    frame.remove();
}
