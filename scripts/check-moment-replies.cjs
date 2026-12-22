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
    let answer="", calls=0, beforeSave, sideEffects=0;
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
            "./browser-notification":{sendBrowserNotification(){}},
            "./llm-prompt-assembler":{assemblePromptPayload:()=>[]},
            fixture:{model:async()=>{calls++;await new Promise(resolve=>setTimeout(resolve,10));if(beforeSave)await beforeSave();return answer;}}
        };
        const mocks={assemblePromptPayload:()=>[],incrementEventCounter(){},maybeRunSummarization:async()=>{}};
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
    frame.remove();
}
