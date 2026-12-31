import type { MemoryEntry as Row } from "./memory-types";
import { changeReview, loadMemoryEntries, readReview, sameMemory, withoutVector, type LocalReview } from "./memory-storage";
import { isMemoryChatBusyAcrossTabs } from "./memory-summary-activity";

export function sources(row: Row) {
    const keys = row.metadata?.summaryMaterialIds;
    return Array.isArray(keys) ? [...new Set(keys.filter((k): k is string => typeof k === "string" && !!k.trim()))].sort() : [];
}
export const manual = (row: Row) => !!row.metadata?.editedByUser || ["user_manual","user_edited"].includes(String(row.metadata?.origin)) || row.id.includes("_manual_");
export const union = (rows: Row[]) => [...new Set(rows.flatMap(sources))];
export const keyOf = (e: { sourceApp: string; id: string }) => e.sourceApp + ":" + e.id;
const text = (r: Row) => r.content.trim().replace(/\r\n?/g, "\n");

async function fingerprint(row: Row) {
    const bytes = new TextEncoder().encode(JSON.stringify(withoutVector(row)));
    return btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))));
}

// The home screen only needs exact groups. Never expand partial overlaps there.
export async function candidates(id: string, input: Row[], ignored: string[], home = false) {
    const rows = input.filter(r => r.characterId === id && r.type === "long_term");
    const keys = rows.map(sources);
    const index = new Map<string, number[]>();
    const hashes = new Map<number,Promise<string>>();
    const hash = (i: number) => {
        if (!hashes.has(i)) hashes.set(i, fingerprint(rows[i]));
        return hashes.get(i)!;
    };
    const pairs: { rows: Row[]; exact: boolean; reason: string; key: string; hidden: boolean }[] = [];
    for (const [i,row] of rows.entries()) {
        const hits = new Map<number,number>();
        const add = (k: string, weight: number) => {
            const list = index.get(k) ?? [];
            for (const j of list) hits.set(j,(hits.get(j) ?? 0) + weight);
            list.push(i);
            index.set(k,list);
        };
        if (text(row)) add("body:"+text(row),0);
        if (home && keys[i].length) add("set:"+JSON.stringify(keys[i]),keys[i].length);
        if (!home) for (const k of keys[i]) add("id:"+k,1);
        for (const [j,n] of hits) {
            if (rows[j].id === row.id) continue;
            const exact = n > 0 && n === keys[i].length && n === keys[j].length;
            const ratio = n / Math.min(keys[i].length,keys[j].length);
            const reasons = [];
            if (exact) reasons.push("材料编号相同");
            else if (n >= 3 && ratio >= .6) reasons.push("共同 "+n+" 条，占较短一方 "+Math.round(ratio*100)+"%");
            if (text(row) && text(row) === text(rows[j])) reasons.push("正文相同");
            if (!reasons.length) continue;
            const key = (await Promise.all([hash(j),hash(i)])).sort().join(".");
            const hidden = ignored.includes(key);
            if (home && hidden) continue;
            pairs.push({rows:[rows[j],row],exact,reason:reasons.join(" · "),key,hidden});
            if (home) return pairs;
        }
    }
    return pairs.sort((a,b)=>Number(b.exact)-Number(a.exact));
}
export async function reviewList(id: string) {
    const rows = (await loadMemoryEntries(id,true)).filter(r=>r.type==="long_term").reverse();
    const state = await readReview(id);
    return {rows,state,pairs:await candidates(id,rows,state.ignored)};
}

export async function locked<T>(id: string, action: ()=>Promise<T>) {
    if (!navigator.locks) throw Error("浏览器不支持记忆锁");
    return navigator.locks.request("float-memory-summary:"+id,{ifAvailable:true},async lock=>{
        if (!lock || await isMemoryChatBusyAcrossTabs(id)) throw Error("请等待回复或整理完成后重试");
        return action();
    });
}
function validate(id: string, rows: Row[], actual: (Row|undefined)[]) {
    if (!rows.length || new Set(rows.map(r=>r.id)).size !== rows.length ||
        rows.some((r,i)=>r.type!=="long_term" || r.characterId!==id || !sameMemory(actual[i],r)))
        throw Error("所选记忆已变化，请重新载入");
}
export async function recheck(id: string, rows: Row[]) {
    const fresh = await loadMemoryEntries(id,true);
    validate(id,rows,rows.map(r=>fresh.find(f=>f.id===r.id)));
}
export const reviewLimit = 3000;
export async function revise(id: string, state: LocalReview, rows: Row[], keep: string, content: string, generation: {sent:string[]; verify:(id:string,rows:Row[])=>Promise<void>} | undefined, active: ()=>boolean) {
    const sent = generation?.sent ?? [];
    const main = rows.find(r=>r.id===keep);
    if (!main || !content.trim() || content.length>reviewLimit || (rows.length===1 && !sent.length && content===main.content)) throw Error("请核对保留条目和正文");
    const history = await Promise.all(rows.map(async r=>({
        id:r.id, version:await fingerprint(r), batch:r.metadata?.batchId, materials:sources(r),
        hash:r.metadata?.summaryMaterialHash, sessions:r.metadata?.sourceSessionIds, sent:r.metadata?.reviewSentIds, previous:r.metadata?.reviewHistory,
    })));
    const sourceSessionIds = [...new Set(rows.flatMap(r=>Array.isArray(r.metadata?.sourceSessionIds) ? r.metadata.sourceSessionIds.map(String) : []))];
    const hashes = [...new Set(rows.flatMap(r=>[r.metadata?.summaryMaterialHash,...(Array.isArray(r.metadata?.priorHashes)?r.metadata.priorHashes:[])]).filter(h=>typeof h==="string"))];
    return locked(id,async()=>{
        await generation?.verify(id,rows);
        return changeReview(id,state,rows.map(r=>r.id),(actual,store)=>{
        validate(id,rows,actual);
        if (!active()) throw Error();
        const current = actual[rows.indexOf(main)]!;
        const after: Row = {...current,content,updatedAt:new Date().toISOString(),
            embedding:current.content===content ? current.embedding : undefined,
            metadata:{...current.metadata,origin:"user_edited",editedByUser:true,revisionId:crypto.randomUUID(),
                reviewMethod:sent.length?"regenerated":"manual",reviewHistory:history,priorHashes:hashes,
                sourceSessionIds,summaryMaterialIds:union(rows),summaryMaterialHash:undefined,reviewSentIds:sent,
                incompleteSources:rows.some(r=>!sources(r).length || r.metadata?.incompleteSources)}};
        store.put(after);
        for (const r of rows) if (r.id!==keep) store.delete(r.id);
        return {ignored:state.ignored,undo:{before:rows.map(withoutVector),after:withoutVector(after)}};
        });
    });
}
export async function undoReview(id: string,state: LocalReview) {
    const undo = state.undo;
    if (!undo) throw Error("没有可撤销的整理");
    return locked(id,()=>changeReview(id,state,undo.before.map(r=>r.id),(actual,store)=>{
        for (const [i,r] of undo.before.entries()) {
            const current = actual[i];
            if (r.characterId!==id || r.type!=="long_term" || (r.id===undo.after.id ? !sameMemory(current,undo.after) : !!current)) throw Error();
            store.put({...r,embedding:current?.content===r.content?current.embedding:undefined,
                metadata:{...r.metadata,undoOf:undo.after.metadata?.revisionId,revisionId:crypto.randomUUID()}});
        }
        return {ignored:state.ignored};
    }));
}
