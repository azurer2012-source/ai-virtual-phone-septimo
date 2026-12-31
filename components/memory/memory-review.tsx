"use client";

import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import type { MemoryEntry as Row } from "@/lib/memory-types";
import { changeReview } from "@/lib/memory-storage";
import { keyOf, manual, reviewList, reviewLimit, revise, sources, undoReview, union } from "@/lib/memory-review";
import { generateReview, previewReview, reviewPrompt, type Preview } from "@/lib/memory-redraft";
import { estimateTokens } from "@/lib/token-counter";

type List = Awaited<ReturnType<typeof reviewList>>;
const date = (s:string)=>new Date(s).toLocaleString("zh-CN");
const label = (r:Row)=>date(r.createdAt)+(manual(r)?" · 手动新增或改过":"");
const tag = (i:number)=>(i<26?String.fromCharCode(65+i):String(i+1))+"版";
const day = (r:Row)=>new Date(r.createdAt).toLocaleDateString("sv-SE");

const MATERIAL_PAGE_SIZE = 30;

function ReviewMaterials({title, ids, view}: {title:string; ids:string[]; view:Preview}) {
    const [limit,setLimit] = useState(0);
    const position = useRef(0);
    const panel = useRef<HTMLDivElement>(null);
    const keys = new Set(ids);
    const items = view.entries.filter(e=>keys.has(keyOf(e)));
    const changed = new Set(view.changed);
    const more = () => setLimit(n=>Math.min(n+MATERIAL_PAGE_SIZE,items.length));

    return <details onToggle={event=>{
        if (!event.currentTarget.open) return;
        if (!limit) more();
        else if (panel.current) panel.current.scrollTop = position.current;
    }}>
        <summary>{title} {ids.length} 条{items.length!==ids.length?"（可读 "+items.length+"）":""}</summary>
        {limit>0&&<div ref={panel} role="region" aria-label={title} tabIndex={0}
            style={{maxHeight:"35dvh",overflowY:"auto",overscrollBehaviorY:"contain"}}
            onScroll={({currentTarget:el})=>{
                if (!el.clientHeight) return;
                position.current = el.scrollTop;
                if (limit<items.length && el.scrollHeight-el.scrollTop-el.clientHeight<120) more();
            }}>
            {items.slice(0,limit).map(e=><div className="mem-review-text" key={keyOf(e)}>
                <small>{date(e.timestamp)} · {e.sourceApp} {e.readingBookTitle} {changed.has(keyOf(e))?" · 比已处理版本新":""}</small>
                <p>{e.content}</p>
            </div>)}
            {limit<items.length&&<button type="button" className="mem-tl-load-more" onClick={more}>加载更多材料（还有 {items.length-limit} 条）</button>}
        </div>}
    </details>;
}

export function MemoryReview({id,name,single,close,changed,core}:{
    id:string;name:string;single?:string;close:()=>void;changed:()=>void;core:()=>void;
}) {
    const [list,setList]=useState<List>();
    const [mode,setMode]=useState("候选");
    const [query,setQuery]=useState("");
    const [when,setWhen]=useState("");
    const [selected,setSelected]=useState<Row[]>([]);
    const [rows,setRows]=useState<Row[]>([]);
    const [view,setView]=useState<Preview>();
    const [keep,setKeep]=useState("");
    const [draft,setDraft]=useState("");
    type Draft = { text:string; result?:Awaited<ReturnType<typeof generateReview>> };
    const [generation,setGeneration]=useState<Draft["result"]>();
    const drafts=useRef(new Map<string,Draft>());
    const [page,setPage]=useState(0);
    const [partial,setPartial]=useState(false);
    const [confirm,setConfirm]=useState<"undo">();
    const [error,setError]=useState("");
    const [notice,setNotice]=useState("");
    const [busy,setBusy]=useState("");
    const epoch=useRef(0);
    const body=useRef<HTMLDivElement>(null);
    const scroll=useRef(0);
    const editorScroll=useRef(0);
    const restore=(top=0)=>requestAnimationFrame(()=>body.current?.scrollTo(0,top));
    async function run(status:string,fn:(active:()=>boolean)=>Promise<void>){
        const token=++epoch.current;
        const active=()=>token===epoch.current;
        setBusy(status);setError("");
        try {await fn(active);}
        catch(e){if(active()){setError(e instanceof Error?e.message:"读取失败，请重新载入"); requestAnimationFrame(()=>body.current?.querySelector("[role=alert]")?.scrollIntoView({block:"nearest"}));}}
        finally {if(active()) setBusy("");}
    }
    function reset(){
        setRows([]);setView(undefined);setSelected([]);setConfirm(undefined);setGeneration(undefined);setDraft("");
    }
    async function open(items:Row[],active:()=>boolean){
        scroll.current=body.current?.scrollTop||0;
        const edited=items.filter(manual);
        const primary=items.length===1?items[0]:edited.length===1?edited[0]:undefined;
        setRows(items);setKeep(primary?.id||"");setDraft(primary?.content||"");
        setPartial(false);drafts.current.clear();setGeneration(undefined);setNotice("");setView(undefined);restore();
        const preview=await previewReview(id,items);
        if(active()) setView(preview);
    }
    function reload(target?:string){
        reset();setList(undefined);
        void run("读取中…",async active=>{
            const data=await reviewList(id);
            if(!active()) return;
            setList(data);
            if(target){
                const row=data.rows.find(r=>r.id===target);
                if(!row) throw Error("该记忆已变化，请返回列表");
                await open([row],active);
            }
        });
    }
    useEffect(()=>{reload(single);return ()=>{epoch.current++;};},[id,single]);
    function back(){
        if(busy==="保存中…") return;
        epoch.current++;setBusy("");setError("");
        if(confirm){setConfirm(undefined);restore(editorScroll.current);return;}
        if(!rows.length||single){close();return;}
        setRows([]);setView(undefined);restore(scroll.current);
    }
    const matches=(r:Row)=>(!when||day(r)===when)&&r.content.includes(query);
    const pairs=list?.pairs.filter(p=>p.hidden===(mode==="已忽略")&&p.rows.some(matches))??[];
    const toggle=(all:Row[],r:Row)=>all.includes(r)?all.filter(x=>x!==r):[...all,r];
    const lastPage=Math.max(0,Math.ceil(pairs.length/20)-1);
    const currentPage=Math.min(page,lastPage);
    useEffect(()=>setPage(0),[mode,query,when]);
    const primary=rows.find(r=>r.id===keep);
    const refs=primary?[{...primary,content:draft}]:[];
    const prompt=view?reviewPrompt(view,name,"",refs):"";
    const tokens=estimateTokens(prompt);
    const keys=rows.map(sources);
    const shared=new Set(keys[1]);
    const common=keys[0]?.filter(k=>shared.has(k))??[];
    const detail=(title:string,ids:string[])=>view&&<ReviewMaterials title={title} ids={ids} view={view}/>;
    const save=()=>run("保存中…",async active=>{
        if(!list)return;
        if(confirm==="undo") await undoReview(id,list.state);
        else await revise(id,list.state,rows,keep,draft,generation,active);
        changed();
        if(!active())return;
        setNotice(confirm==="undo"?"已撤销上次整理":"已保存");
        reset();setList(undefined);setMode("候选");restore();
        const next=await reviewList(id);
        if(active())setList(next);
    });
    return createPortal(<div className="modal-overlay modal-overlay-bottom" data-ui="modal">
      <div className="modal-sheet mem-review" role="dialog" aria-label={confirm?"确认撤销":rows.length===1?"重新整理":rows.length?"对照记忆":"核对重复"} data-ui="modal-sheet">
        <div className="modal-header" data-ui="modal-header">
          <button className="modal-header-btn modal-header-btn-muted" onClick={back}>{rows.length||confirm?"返回":"关闭"}</button>
          {(confirm||rows.length>1)&&<h3 className="modal-title" style={{fontSize:"inherit"}}>{confirm?"确认撤销":"对照记忆"}</h3>}
        </div>
        <div className="modal-body" data-ui="modal-body" ref={body}>
          {!confirm&&<p className="menu-desc">{name} · 仅整理本机，旧备份可能恢复旧版本。</p>}
          {list&&!confirm&&!rows.length&&(notice||list.state.undo)&&<div className="mem-review-result" role="status">
            <p>{notice}{list.state.undo&&<>{notice?"，可":""}<button className="mem-review-link" disabled={!!busy} onClick={()=>{editorScroll.current=body.current?.scrollTop||0;setConfirm("undo");restore();}}>撤销上次整理</button>。</>}</p>
            {notice&&<p>{list.rows.some(r=>!r.embedding?.length)&&"请到角色记忆设置手动补齐缺失的向量。"}若核心记忆也有误，请单独<button className="mem-review-link" onClick={core}>核对核心记忆</button>。</p>}
          </div>}
          {list&&<fieldset disabled={!!busy}>
          {confirm ? <>
            {list.state.undo?.before.map(r=><div className="mem-review-text" key={r.id}>恢复 {label(r)}<p>{r.content}</p></div>)}

            <button className="ui-btn ui-btn-primary" onClick={save}>确认撤销</button>
          </>:!rows.length?<div>
            <div className="flex flex-wrap gap-2">{["候选","全部手选","已忽略"].map(m=><button className="ui-chip" data-selected={mode===m?"":undefined} key={m} onClick={()=>setMode(m)}>{m}</button>)}</div>
            <input className="ui-input" placeholder="搜索正文" value={query} onChange={e=>setQuery(e.target.value)}/>
            <label className="mem-review-secondary">创建日 <input aria-label="创建日" type="date" value={when} onChange={e=>setWhen(e.target.value)}/></label>
            {mode==="全部手选"?<>
              <button className="ui-btn ui-btn-primary sticky top-0" disabled={selected.length<2} onClick={()=>run("读取材料…",a=>open(selected,a))}>对照已选 {selected.length} 条</button>
              {!list.rows.some(matches)&&<p className="mem-review-secondary">没有符合条件的长期记忆</p>}
              {list.rows.filter(matches).map(r=><label className="mem-review-text" key={r.id}><input type="checkbox" checked={selected.includes(r)} onChange={()=>setSelected(toggle(selected,r))}/> {label(r)}<p>{r.content}</p></label>)}
            </>:<>
              {!pairs.length&&<p className="mem-review-secondary">{mode==="候选"?"没有符合条件的候选，可从全部手选。":"暂无符合条件的忽略记录。"}</p>}
              {lastPage>0&&<div><button className="ui-chip" disabled={!currentPage} onClick={()=>setPage(currentPage-1)}>上一页</button> {currentPage+1} / {lastPage+1} · 共 {pairs.length} 对 <button className="ui-chip" disabled={currentPage===lastPage} onClick={()=>setPage(currentPage+1)}>下一页</button></div>}
              {pairs.slice(currentPage*20,currentPage*20+20).map(p=><section key={p.key}><strong>{p.reason}</strong>
                {p.rows.map((r,i)=><div key={r.id} className="mem-review-text"><small>{tag(i)} · {label(r)}{typeof r.metadata?.timeSpan==="string"?" · 原材料 "+r.metadata.timeSpan:""}</small><p>{r.content}</p></div>)}
                <button className="ui-chip" onClick={()=>run("读取材料…",a=>open(p.rows,a))}>对照材料</button>
                <button className="ui-chip" onClick={()=>run("保存中…",async active=>{
                    const ignored=p.hidden?list.state.ignored.filter(k=>k!==p.key):[...list.state.ignored,p.key];
                    await changeReview(id,list.state,[],()=>({...list.state,ignored}));
                    changed();const next=await reviewList(id);if(active()){setSelected([]);setList(next);}
                })}>{p.hidden?"恢复核对":"两条都留"}</button>
              </section>)}
            </>}
          </div>:<>
            {rows.length>1&&<p>选择要保留的版本，在下方编辑。</p>}
            <div className="mem-review-grid">{rows.map((r,i)=><div key={r.id} className="mem-review-text">
              {rows.length>1&&<label><input type="radio" name="keep" checked={keep===r.id} onChange={()=>{
                if(keep) drafts.current.set(keep,{text:draft,result:generation});
                const saved=drafts.current.get(r.id);
                setDraft(saved?.text??r.content);
                setGeneration(saved?.result);
                setKeep(r.id);
              }}/> {tag(i)} · {label(r)}</label>}
              <p className={rows.length===1?"mem-review-original":undefined} style={{fontFamily:"inherit",fontSize:"calc(12.6px * var(--app-text-scale, 1))",lineHeight:1.5}}>{r.content}</p>
              {(rows.length !== 2 || view?.unknown) && (view && keys[i].length
                  ? detail(rows.length===1?"原始材料":tag(i)+"材料",keys[i])
                  : <small>{keys[i].length?"正在核对":"来源未知"}</small>)}
            </div>)}</div>
            {view&&<>
              {rows.length===2&&!view.unknown?<>
                {detail("共同材料",common)}
                {keys.map((ks,i)=><div key={i}>{detail(tag(i)+"独有",ks.filter(k=>!common.includes(k)))}</div>)}
              </>:rows.length>1&&<p>已知材料并集 {union(rows).length} 条{view.unknown?"，共同与独有数量不详":""}</p>}
              {view.partial&&<p>可用 {view.entries.length} 条 · 缺失 {view.missing.length} · 已关闭 {view.blocked.length} · 冲突 {view.conflict.length} · 更新 {view.changed.length}{view.unknown?" · 部分来源未知":""}</p>}
              {primary&&<>
                <label>{rows.length>1?tag(rows.indexOf(primary))+" · ":""}整理稿 · {draft.length}/{reviewLimit}
                  <textarea className={rows.length===1?"ui-textarea mem-review-draft":"ui-textarea"} rows={rows.length===1?12:6} value={draft} onChange={e=>setDraft(e.target.value)}/></label>
                {draft.length>reviewLimit&&<p>超出长度，请修改后保存。</p>}
                {view.entries.length===0?<p>没有可用材料，无法重新生成。</p>:<>
                  {view.partial&&<label><input type="checkbox" checked={partial} onChange={e=>setPartial(e.target.checked)}/> 已核对差异，只用可用材料</label>}
                  {!prompt?<p>请在记忆设置中补回 {"{{events}}"}</p>:tokens>24000&&<p>材料过长，请减少条目或手动编辑。</p>}
                </>}
                {rows.length>1&&<p className="menu-desc" style={{color:"var(--c-danger)"}}>合并后将删除{rows.map((r,i)=>r===primary?"":tag(i)).filter(Boolean).join("、")}，仅保留{tag(rows.indexOf(primary))}。</p>}
                {list.state.undo&&<p className="menu-desc">保存会覆盖上次撤销记录。</p>}
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:10}}>
                  <button className="ui-btn" style={{paddingInline:4,background:"var(--c-input-bg, #eee)",color:"var(--c-text-title)"}} title="将当前正文和可用材料发送给模型，可能计费" disabled={!prompt||!draft.trim()||tokens>24000||(view.partial&&!partial)} onClick={()=>run("生成中，返回将放弃结果…",async active=>{
                    const result=await generateReview(id,rows,view,name,"",refs,partial,active);
                    if(active()){
                        setDraft(result.content);setGeneration(result);
                    }
                  })}>{rows.length===1?"重新生成":"根据此版重新生成"}</button>
                  <button className="ui-btn ui-btn-primary" disabled={!draft.trim()||draft.length>reviewLimit||(rows.length===1&&!generation&&draft===primary.content)} onClick={save}>保存</button>
                </div>
              </>}
            </>}
          </>}
          </fieldset>}
          {error&&<div role="alert">{error} <button className="ui-chip" onClick={()=>reload(single)}>重新载入</button></div>}
          {busy&&<p role="status">{busy}</p>}
        </div>
      </div>
    </div>,document.body);
}
