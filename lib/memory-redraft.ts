import { loadFreshSummaryTimeline } from "./memory-summary-source";
import { filterTimelineByAllowedSources } from "./short-term-assembler";
import { loadMemoryConfig, loadSummaryProgress } from "./memory-storage";
import { requestSummary, summaryPromptFor, summaryTemplateError } from "./memory-summarizer";
import { resolveAuxiliaryApiConfig } from "./settings-storage";
import { estimateTokens } from "./token-counter";
import { keyOf, locked, recheck, sources, union } from "./memory-review";
import { type MemoryEntry } from "./memory-types";

export async function previewReview(id: string, rows: MemoryEntry[]) {
    await recheck(id,rows);
    const keys = new Set(union(rows));
    const config = loadMemoryConfig();
    const timeline = keys.size ? (await loadFreshSummaryTimeline(id)).filter(e=>keys.has(keyOf(e))) : [];
    const allowed = new Set(filterTimelineByAllowedSources(timeline,config.shortTermAllowedSources));
    const found = new Map<string,typeof timeline[number]>();
    const blocked = new Set<string>(), conflict = new Set<string>();
    for (const e of timeline) {
        const k = keyOf(e);
        if (!allowed.has(e)) blocked.add(k);
        else if (found.has(k) && JSON.stringify(found.get(k))!==JSON.stringify(e)) conflict.add(k);
        else found.set(k,e);
    }
    const entries = [...found.values()].filter(e=>!blocked.has(keyOf(e)) && !conflict.has(keyOf(e)))
        .sort((a,b)=>Date.parse(a.timestamp)-Date.parse(b.timestamp)||keyOf(a).localeCompare(keyOf(b)));
    const progress = await loadSummaryProgress(id);
    const changed = entries.filter(e=>e.sourceApp!=="chat" && e.timestamp > (progress.processedVersions?.[keyOf(e)] ?? "9999")).map(keyOf);
    const missing = [...keys].filter(k=>!found.has(k)&&!blocked.has(k));
    const unknown = rows.some(r=>!sources(r).length || r.metadata?.incompleteSources);
    return {entries,missing,changed,blocked:[...blocked],conflict:[...conflict],unknown,
        partial:!!(unknown||missing.length||changed.length||blocked.size||conflict.size),config};
}
export type Preview = Awaited<ReturnType<typeof previewReview>>;
export function reviewPrompt(view: Preview, name: string, correction: string, references: MemoryEntry[]) {
    if (!view.entries.length || summaryTemplateError(view.config)) return "";
    return summaryPromptFor(view.entries,name,view.config)
        + references.map(r=>"\n旧摘要参考（仅作核对）：\n"+r.content).join("")
        + (correction.trim()?"\n本次纠错要求："+correction:"");
}
export async function generateReview(id: string, rows: MemoryEntry[], view: Preview, name: string,
    correction: string, references: MemoryEntry[], partialOK: boolean, active: ()=>boolean) {
    return locked(id,async()=>{
        const fresh = await previewReview(id,rows);
        if (JSON.stringify(fresh)!==JSON.stringify(view)) throw Error("材料或设置已变化，请重新载入");
        if (!fresh.entries.length || (fresh.partial && !partialOK)) throw Error("请核对可用材料");
        const prompt = reviewPrompt(fresh,name,correction,references);
        if (!prompt.trim()) throw Error("总结提示词缺少 {{events}}，请先在记忆设置中补回材料变量");
        if (estimateTokens(prompt)>24000) throw Error("请减少条目或手工整理");
        const api = resolveAuxiliaryApiConfig("memorySummaryApiConfigId");
        if (!api) throw Error("请先绑定记忆总结 API");
        if (!active()) throw Error("已放弃");
        const result = await requestSummary(api,prompt,name);
        if (result.error || !result.content?.trim() || result.wasTruncated) throw Error("生成失败、内容为空或疑似截断，原文未改动");
        const snapshot = JSON.stringify(fresh);
        return {
            content: result.content.trim(),
            sent: fresh.entries.map(keyOf),
            async verify(characterId: string, selected: MemoryEntry[]) {
                const current = await previewReview(characterId,selected);
                if (JSON.stringify(current)!==snapshot)
                    throw Error("材料或来源设置已变化，未保存。请先复制草稿，再重新载入核对");
            },
        };
    });
}
