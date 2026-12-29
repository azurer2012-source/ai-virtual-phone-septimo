"use client";

import { useState } from "react";
import { getApiLogs } from "@/lib/api-log-store";
import { getSentRequest } from "@/lib/debug-store";
import type { CacheSnapshot } from "@/lib/cache-diagnostics";
import type { DiagnosticStep } from "@/lib/chat-diagnostic-trace";
import { getMemoryExcerpts, type RequestMemory } from "@/lib/memory-diagnostics";

const methods = {
    read_error: "读取失败。", selection_error: "选取过程出错，未完成检索。",
    empty: "当时没有可用记忆。", no_context: "没有检索上下文，未选取。",
    all: "全部放得下，没有调用向量接口。", vector: "按相关性选取。",
    recent: "按最新优先选取。", core: "激活条目优先，再按日期从新到旧选取。",
};
const fallbackReasons = {
    disabled: "未开启向量召回。", unconfigured: "未配置可用的向量模型。",
    no_query: "查询向量没有返回结果。", no_vectors: "没有可用于排序的条目向量。",
};

export function MemoryDetail({ step }: { step: DiagnosticStep }) {
    const memory = step.memory;
    if (!memory) return null;
    const excerpts = getMemoryExcerpts(step.id);
    const groups = [memory.long, memory.core];
    const included = groups.reduce((sum, group) => sum + (group.injection === "included" ? group.selected : 0), 0);
    const selectedTotal = groups.reduce((sum, group) => sum + group.selected, 0);
    const uncertain = groups.some(group => group.injection === "unknown" || group.method.endsWith("_error"));
    function section(key: keyof RequestMemory, label: string) {
        const group = memory![key];
        const snippets = excerpts?.[key];
        const { selected, total, candidates, method } = group;
        const remaining = (candidates ?? 0) - selected;
        return <section key={key} className="space-y-1">
            <strong>{label}{total !== undefined && ` · 当时共 ${total} 条`}</strong>
            {selected > 0 && <p>{group.injection === "included" ? `本次带入 ${selected} 条。`
                : group.injection === "absent" ? `选中 ${selected} 条，组装时未包含${label}模块。`
                : `选中 ${selected} 条，未确认是否带入请求。`}</p>}
            <p>{group.fallback && fallbackReasons[group.fallback]}{methods[method]}</p>
            {method === "vector" && total !== undefined && candidates !== undefined && total > candidates &&
                <p>{total - candidates} 条缺少向量，未参与排序。</p>}
            {remaining > 0 && <p>排到第 {selected + 1} 条时剩余篇幅不够，选取停止。
                {remaining > 1 && `后面还有 ${remaining - 1} 条未选取。`}</p>}
            {snippets && selected > 0 && <ol className="list-decimal pl-5 break-words">{snippets.excerpts.map((text, i) =>
                <li key={i}>{text}</li>)}</ol>}
            {!!group.scores?.length && <div>
                <p>候补 · 余弦相似度</p>
                {group.scores.map((score, i) => <p key={i}>{snippets?.alternatives[i] ?? "候补 " + (i + 1)} · {score.toFixed(2)}</p>)}
            </div>}
            {candidates !== undefined && <details><summary>选取详情</summary>
                <p>候选 {candidates} 条 · 预计使用 {group.used} / {group.budget} token</p>
            </details>}
        </section>;
    }
    return <details>
        <summary>记忆 · {uncertain ? `已选 ${selectedTotal} 条，提交情况未确认` :
            !included ? "带入 0 条" : `带入 ${included} 条 · 长期 ${memory.long.injection === "included" ? memory.long.selected : 0}、核心 ${memory.core.injection === "included" ? memory.core.selected : 0}`}
            {memory.long.method === "vector" ? " · 相关性选取" : memory.long.method === "recent" ? " · 最新优先" : memory.long.method === "all" ? " · 全选" : ""}
        </summary>
        <div className="space-y-2">
            {!excerpts && (selectedTotal > 0 || !!memory.long.scores?.length) && <p>当时的临时短摘已过期。</p>}
            {section("long", "长期记忆")}
            {section("core", "核心记忆")}
        </div>
    </details>;
}

export function RequestDiagnosticDetail({ step, snapshot, initial, onOpenLog }: {
    step: DiagnosticStep;
    snapshot?: CacheSnapshot;
    initial: boolean;
    onOpenLog: (trigger: HTMLElement) => void;
}) {
    const requestId = step.id;
    const [open, setOpen] = useState(false);
    const sent = open ? getSentRequest(requestId) : undefined;
    const log = open ? getApiLogs().find(item => item.diagnosticRequestId === requestId) : undefined;
    const messages = !log && sent?.messages;
    const body = open ? sent?.body ?? (snapshot?.body ? JSON.stringify(snapshot.body, null, 2) : undefined) : undefined;
    return <details onToggle={event => {
        if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
    }}>
        <summary>{step.consumes?.length ? "工具结果回传" : initial ? "首次请求" : "后续请求"} · 查看请求与响应</summary>
        {open && <div className="space-y-2">
            {log ? <button type="button" className="ui-btn" onClick={event => onOpenLog(event.currentTarget)}>
                查看底层日志（提示词与响应）
            </button> : null}
            {body ? <details>
                <summary>技术详情 · 原始请求 JSON</summary>
                <p>请求编号 {requestId}</p>
                <pre className="whitespace-pre-wrap break-all">{body}</pre>
            </details> : log || messages ? null : <p>{snapshot?.bodyReleased || step.bodyRetention === "over_budget"
                ? "完整请求体超过保留预算。"
                : step.bodyRetention === "temporary" ? "临时请求体已过期或被清除。" : "这次请求的正文与响应未采集或已过期。"}</p>}
            {messages && <details>
                <summary>临时提示词快照</summary>
                    {messages.map((item, index) => <div key={index}>
                        <p>{index + 1}. {item.role}{item.marker && " · " + item.marker}</p>
                        <pre className="whitespace-pre-wrap break-all">{typeof item.content === "string" ? item.content : JSON.stringify(item.content, null, 2)}</pre>
                    </div>)}
            </details>}
        </div>}
    </details>;
}
