"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { HistoryPauseNotice } from "./history-pause-notice";
import {
    cacheDiagnosticsEvent, clearCacheDiagnostics, getCacheDiagnostics, getOpusLedger, clearOpusLedger, setCacheDiagnostics,
    describeCacheComparison, formatCacheRequestSource, selectCacheComparison, PREFIX_ROUND_LIMIT, OPUS_ROUND_LIMIT,
    type CacheSnapshot, type OpusEntry,
} from "@/lib/cache-diagnostics";
import { loadChatDiagnostics } from "@/lib/chat-diagnostic-trace";
import { exportOpusDiagnostics, exportPrefixDiagnostics } from "@/lib/cache-diagnostic-export";

const historyStatus = {
    built: "建窗", rebuilt: "重建", reused: "沿用", paused: "暂停",
    observing: "仅观察", unavailable: "未使用", disabled: "关闭",
};
const historyReason = {
    first: "首次建立", limit: "超过上限", settings: "设置变化",
    rewrite_pause: "连续重写", validation_pause: "连续校验失败", validation: "前缀未通过校验", not_enabled: "未启用",
};
const changeType = { same: "一致", tools: "工具定义变化", fields: "请求字段变化", text: "文本变化",
    structure: "消息结构变化", added: "新增消息", removed: "移除消息" };
const moduleLabels = {system:"系统提示", history:"历史", tools:"工具", other:"其他"};
const originLabel = { followup: "追发", idle_wake: "长时间未回复" };
const dollars = (value?: number) => value === undefined ? "未知" : "$" + value.toFixed(7);
const readRate = (read?: number, input?: number) => read !== undefined && input !== undefined && input > 0
    ? `${(100 * read / input).toFixed(1)}%` : "未知";
const viewRequests = (items: {entries: unknown[]}[]) => items.reduce((n, round) => n + round.entries.length, 0);
const timeLabel = (value: string | number) => new Date(value).toLocaleTimeString();

function prefixResult(item: CacheSnapshot) {
    const diff = item.difference;
    if (!diff) return item.previousRequestId ? "无法计算首处差异" : "暂无可比较的样本";
    if (diff.messageIndex !== undefined) return `首处差异 · 第 ${diff.messageIndex} 条消息 · ${changeType[diff.type]}`;
    if (diff.type === "same") return "未发现差异";
    return `首处差异 · ${changeType[diff.type]}`;
}

function cycleSummary(entries: OpusEntry[]) {
    // The window is a snapshot of the primary request, not a sum across tool calls.
    const item = entries.find(entry => !entry.continuation) ?? entries[0];
    const history = item.policy?.history;
    if (history?.windowSummary) return history.windowSummary;
    if (history && !["built", "rebuilt", "reused"].includes(history.state)) {
        return "周期余量不适用 · 历史缓存 B " + historyStatus[history.state];
    }
    return "周期余量未记录";
}

function opusSummary(entries: OpusEntry[]) {
    const total = (field: "write" | "output" | "estimate" | "input" | "read") => entries.some(item => item[field] === undefined)
        ? undefined : entries.reduce((sum, item) => sum + (item[field] ?? 0), 0);
    return `写入 ${total("write") ?? "未知"} · 输出 ${total("output") ?? "未知"} token · 缓存读取 ${readRate(total("read"), total("input"))} · 预估 ${dollars(total("estimate"))}`;
}

function downloadJson(category: string, data: unknown) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "float-" + category + "-" + new Date().toISOString().slice(0, 10) + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function PrefixSummary({ item, first = false }: { item: CacheSnapshot; first?: boolean }) {
    return <>
        <span className="block pl-4">{first && "首个样本 · "}{prefixResult(item)}</span>
        <span className="block pl-4">缓存读取 {item.response?.cachedTokens ?? "未知"} · 输入 {item.response?.inputTokens ?? "未知"} token</span>
    </>;
}

function PrefixEntry({ item, available, focused, heading, onOpenRequest, readOnly }: {
    readOnly: boolean; item: CacheSnapshot; available: CacheSnapshot[]; focused: boolean; heading?: ReactNode; onOpenRequest?: (round: string, request: string) => void;
}) {
    const candidate = available.find(entry => entry.id === item.previousRequestId);
    const alternatives = available.filter(entry => entry.id !== item.id && entry.session === item.session && entry.body);
    const difference = item.difference;
    return <details data-record={`prefix:${item.id}`} open={focused || undefined} className="chat-diagnostics-entry">
        <summary>{heading ?? `请求 ${item.requestNumber ?? "—"} · ${formatCacheRequestSource(item.source)}`}
            <PrefixSummary item={item} /></summary>
        {difference?.messageIndex !== undefined && <p className="whitespace-pre-wrap break-words">{item.summary}</p>}
        {difference?.messageIndex === undefined && item.summary && <p>{item.summary}</p>}
        {difference && difference.messageIndex !== undefined &&
            <p>{difference.module && `模块 ${moduleLabels[difference.module]} · `}前后正文长度 {difference.beforeChars} / {difference.afterChars} 字符</p>}
        {!item.previousRequestId && !item.bodyReleased && <p>同一会话再生成一次回复后即可比较。</p>}
        {candidate && <p>对照时间 {timeLabel(candidate.time)}</p>}
        {item.previousRequestId && !candidate && <p>对照样本已过期。仍可查看已保存的差异。</p>}
        {item.bodyReleased && <p>当前请求正文已因预算释放。</p>}
        {!readOnly && <label className="flex flex-wrap items-center gap-2">
            <span>比较依据</span>
            <select aria-label="比较依据" value={item.basis === "manual" ? item.previousRequestId : ""}
                onChange={event => selectCacheComparison(item.id, event.target.value || undefined)}>
                <option value="">默认对照</option>
                {item.basis === "manual" && item.previousRequestId && !alternatives.some(entry => entry.id === item.previousRequestId) &&
                    <option value={item.previousRequestId}>手选样本正文不可用</option>}
                {alternatives.map(entry => <option key={entry.id} value={entry.id}>{timeLabel(entry.time)} · {formatCacheRequestSource(entry.source)}
                    {entry.source && item.source && entry.source.mode !== item.source.mode ? "（跨聊天模式）" : ""}</option>)}
            </select>
        </label>}
        <details className="chat-diagnostics-entry">
            <summary>比较与请求详情</summary>
            <p>{formatCacheRequestSource(item.source)}{item.trigger && ` · ${originLabel[item.trigger]}`}{item.model && ` · ${item.model}`}</p>
            <p className="break-words">请求编号 {item.id}</p>
            {item.previousRequestId && <p className="break-words">{describeCacheComparison(item)} · {item.previousRequestId}</p>}
        </details>
        {onOpenRequest && item.diagnosticRoundId &&
            <button className="ui-btn" type="button" onClick={() => onOpenRequest(item.diagnosticRoundId!, item.id)}>查看该请求</button>}
    </details>;
}

function OpusRequest({ item, focused, single, diagnosticRoundId, onOpenRequest }: {
    item: OpusEntry; focused: boolean; single: boolean; diagnosticRoundId?: string; onOpenRequest?: (round: string, request: string) => void;
}) {
    const history = item.policy?.history;
    const windowSummary = history?.windowSummary;
    const body = <>
        <p>{item.outcome === "complete" ? "已完成" : item.outcome === "pending" ? "等待响应" : "响应未完整记录"}</p>
        <p>接口实报 {dollars(item.cost)} · 读取 {item.read ?? "未知"} / 输入 {item.input ?? "未知"} token</p>
        <details className="chat-diagnostics-entry">
            <summary>请求与缓存策略</summary>
            <p>{formatCacheRequestSource(item.source)} · {item.provider ?? "未知上游"} · {item.model ?? item.modelName ?? "未知模型"}</p>
            <p className="break-words">请求编号 {item.id}</p>
            <p>策略意图 · 固定缓存 A {item.policy?.fixed ?? "未知"}
                {history && " · 历史缓存 B " + historyStatus[history.state]}
                {history?.reason && " · " + historyReason[history.reason]}</p>
            <p>{windowSummary ? item.status.replace(" · " + windowSummary, "") : item.status}</p>
            <p>普通输入 {item.normal ?? "未知"} · 思考 {item.thinking ?? "未知"} token（计入输出）</p>
        </details>
        {onOpenRequest && diagnosticRoundId &&
            <button className="ui-btn" type="button" onClick={() => onOpenRequest(diagnosticRoundId, item.id)}>查看该请求</button>}
    </>;
    return single ? body : <details data-record={`opus:${item.id}`} open={focused || undefined} className="chat-diagnostics-entry">
        <summary>请求 {item.requestNumber ?? "—"} · {formatCacheRequestSource(item.source)}
            {item.continuation && item.source?.kind !== "tool_result" ? " · 回传" : ""}
            <span className="block pl-4">{opusSummary([item])}</span>
            <span className="block pl-4">{cycleSummary([item])}</span></summary>
        {body}
    </details>;
}

export function CacheDiagnosticsPanel({ roundIds, roundOnly = false, focusRequestId, onOpenRequest, sessionLabel, ordinaryUsage, showPauseNotice = true, onShowAll }: {
    roundIds?: Set<string>;
    roundOnly?: boolean;
    focusRequestId?: string;
    onOpenRequest?: (round: string, request: string) => void;
    sessionLabel?: (id: string) => string;
    ordinaryUsage?: (billedRequestIds: ReadonlySet<string>) => ReactNode;
    showPauseNotice?: boolean;
    onShowAll?: () => void;
} = {}) {
    const [state, setState] = useState(getCacheDiagnostics);
    const [ledger, setLedger] = useState(getOpusLedger);
    useEffect(() => {
        const refresh = () => { setState(getCacheDiagnostics()); setLedger(getOpusLedger()); };
        window.addEventListener(cacheDiagnosticsEvent, refresh);
        refresh();
        return () => window.removeEventListener(cacheDiagnosticsEvent, refresh);
    }, []);
    const readOnly = !!roundIds || roundOnly || !!focusRequestId;
    const panel = useRef<HTMLElement>(null);
    const filter = (group: {diagnosticRoundId?: string}) =>
        !roundIds || (group.diagnosticRoundId !== undefined && roundIds.has(group.diagnosticRoundId));
    const prefixView = (groups: typeof state.groups) => groups.filter(filter).flatMap(group => {
        if (!focusRequestId) return [group];
        const entries = group.entries.filter(entry => entry.id === focusRequestId);
        return entries.length ? [{ ...group, entries }] : [];
    });
    const opusView = (groups: typeof ledger) => groups.filter(filter).flatMap(group => {
        if (!focusRequestId) return [group];
        const entry = group.entries.find(item => item.id === focusRequestId);
        return entry ? [{ ...group, entries: [entry], total: entry.outcome === "complete" ? entry.cost : undefined }] : [];
    });
    const prefix = prefixView(state.groups);
    const opus = opusView(ledger);
    const confirmClear = (name: string, groups: { entries: { session?: string }[] }[]) => {
        const entries = groups.flatMap(group => group.entries);
        const sessions = new Set(entries.map(entry => entry.session).filter(Boolean));
        const unknown = entries.some(entry => !entry.session) ? "，另含未关联请求" : "";
        return !entries.length || window.confirm("将清除本页所有会话的" + name + "，涉及 " + sessions.size +
            " 个已知会话、共 " + groups.length + " 轮" + unknown + "。确认继续？");
    };
    const focusedInPrefix = !!focusRequestId && prefix.some(group => group.entries.some(item => item.id === focusRequestId));
    const focusedInOpus = !!focusRequestId && opus.some(group => group.entries.some(item => item.id === focusRequestId));
    useEffect(() => {
        if (!focusRequestId) return;
        const target = panel.current?.querySelector<HTMLElement>("details[open] > details[open] > summary");
        target?.focus({ preventScroll: true });
        target?.scrollIntoView({ block: "nearest" });
    }, [focusRequestId, focusedInPrefix, focusedInOpus]);
    const scope = roundOnly ? "round" : "visible";
    const groupLabel = (item: { session?: string; source?: { mode: "online" | "offline" } }) =>
        [item.session && sessionLabel?.(item.session), item.source?.mode === "online" ? "线上" : item.source?.mode === "offline" ? "线下" : undefined]
            .filter(Boolean).map(label => label + " · ").join("");
    const save = async (category: "prefix" | "opus") => {
        const diagnostics = await loadChatDiagnostics().catch(() => []);
        if (category === "prefix") {
            const current = prefixView(getCacheDiagnostics().groups);
            if (current.length) downloadJson("cache-prefix", exportPrefixDiagnostics(current, scope, diagnostics));
        } else {
            const current = opusView(getOpusLedger());
            if (current.length) downloadJson("opus-billing", exportOpusDiagnostics(current, scope, diagnostics));
        }
    };
    const cycleStarts = new Map<string, number | undefined>();
    const cycles = new Map<string, {number: number; count: number; input: number; read: number; reported: number; costCount: number; usageCount: number}>();
    for (const { entries } of [...opus].reverse()) for (const item of entries) {
        const history = item.policy?.history;
        if (!history?.cycleId) continue;
        const key = history.cycleId;
        if (history.state === "built" || history.state === "rebuilt") cycleStarts.set(key, history.cycleStartedAt);
        const totals = cycles.get(key) ?? { number: cycles.size + 1, count: 0, input: 0, read: 0, reported: 0, costCount: 0, usageCount: 0 };
        totals.count++;
        if (item.cost !== undefined) { totals.costCount++; totals.reported += item.cost; }
        if (item.input !== undefined && item.read !== undefined) { totals.usageCount++; totals.input += item.input; totals.read += item.read; }
        cycles.set(key, totals);
    }
    return <section ref={panel} className="space-y-3" aria-label="缓存与费用">
        {showPauseNotice && <HistoryPauseNotice />}
        {focusRequestId && !focusedInOpus && !focusedInPrefix && <p role="status">该请求的缓存记录已过期或已清除。</p>}
        <details open={focusedInOpus || undefined} className="chat-diagnostics-entry">
            <summary>Opus 缓存账单</summary>
            <p>费用按标准价预估。自动保留最近 {OPUS_ROUND_LIMIT} 轮账单，刷新页面后清除。</p>
            <p>当前范围 {opus.length} 轮 · {viewRequests(opus)} 次请求</p>
            <div className="flex flex-wrap gap-2">
                <button type="button" className="ui-btn" disabled={!opus.length} onClick={() => void save("opus")}>导出脱敏 JSON</button>
                {!readOnly && <button type="button" className="ui-btn" disabled={!opus.length} onClick={() => {
                    if (confirmClear("账单", getOpusLedger())) clearOpusLedger();
                }}>清除全页账单</button>}
            </div>
            {!opus.length && <p>当前范围没有 Opus 专项账单。</p>}
            {opus.some(group => group.entries.some(item => !item.policy?.history?.windowSummary)) &&
                <p>周期余量需开启「历史诊断」且该次请求使用历史缓存 B。旧记录无法补算。</p>}
            {opus.map(group => {
                const costs = group.entries.filter(item => item.cost !== undefined);
                const cost = costs.reduce((sum, item) => sum + (item.cost ?? 0), 0);
                const focus = group.entries.some(item => item.id === focusRequestId);
                const cycleId = group.entries.find(item => item.policy?.history?.cycleId)?.policy?.history?.cycleId;
                return <details key={group.round} data-record={`opus-round:${group.round}`} open={focus || undefined} className="chat-diagnostics-entry">
                    <summary>{groupLabel(group.entries[0])}{timeLabel(group.entries[0].time)} · {group.entries.length} 次请求
                        {!group.diagnosticRoundId && " · 未关联"}{group.inFlight && " · 进行中"}
                        <span className="block pl-4">{opusSummary(group.entries)}</span>
                        <span className="block pl-4">{cycleSummary(group.entries)}</span></summary>
                    {group.entries.length > 1 && <p>{group.total !== undefined ? "接口实报 " + dollars(group.total)
                        : costs.length ? "接口已知小计 " + dollars(cost) : "接口费用未知"}</p>}
                    {cycleId && cycles.has(cycleId) && (() => {
                        const cycle = cycles.get(cycleId)!;
                        const starts = cycleStarts.get(cycleId);
                        return <p>B 周期 {cycle.number} · {starts !== undefined ? "起点 " + timeLabel(starts) : "周期起点未收录"}
                            {" · "}可见 {cycle.count} 个请求
                            {cycle.input > 0 ? " · 已知读取比例 " + (cycle.read / cycle.input * 100).toFixed(1) + "%" : " · 读取比例未知"}
                            {" · 用量 " + cycle.usageCount + "/" + cycle.count}
                            {" · 接口" + (cycle.costCount === cycle.count ? "费用 " : "已知小计 ") + dollars(cycle.costCount ? cycle.reported : undefined)}。</p>;
                    })()}
                    {group.entries.map(item => <OpusRequest key={item.id} item={item} focused={item.id === focusRequestId} single={group.entries.length === 1}
                        diagnosticRoundId={group.diagnosticRoundId} onOpenRequest={onOpenRequest} />)}
                </details>;
            })}
        </details>
        <details open={focusedInPrefix || undefined} className="chat-diagnostics-entry">
            <summary>前缀差异诊断</summary>
            {!readOnly && <label className="flex items-center gap-2">
                <input type="checkbox" checked={state.enabled} onChange={event => {
                    if (event.target.checked || confirmClear("前缀样本", getCacheDiagnostics().groups)) setCacheDiagnostics(event.target.checked);
                }} />
                <span>临时采集前缀差异</span>
            </label>}
            <p>仅在本地保留最近 {PREFIX_ROUND_LIMIT} 轮样本。关闭采集或清除样本将清空所有会话的前缀记录，不影响模型请求详情和底层调用日志。</p>
            <p>当前范围 {prefix.filter(group => group.diagnosticRoundId).length} 轮 · {viewRequests(prefix)} 次请求
                {prefix.some(group => !group.diagnosticRoundId) && "（含未关联样本）"}</p>
            <div className="flex flex-wrap gap-2">
                <button type="button" className="ui-btn" disabled={!prefix.length} onClick={() => void save("prefix")}>导出脱敏 JSON</button>
                {!readOnly && <button type="button" className="ui-btn" disabled={!prefix.length} onClick={() => {
                    if (confirmClear("前缀样本", getCacheDiagnostics().groups)) clearCacheDiagnostics();
                }}>清除本页前缀样本</button>}
            </div>
            {!prefix.length && (!state.enabled ? <p>采集已关闭。</p>
                : !state.groups.length ? <p>本页尚未采到请求。发送消息后，请触发一次 AI 回复以生成新样本。</p>
                : onShowAll ? <div>
                    <p>已采到样本，当前「最近异常」筛选未显示这些记录。</p>
                    <button type="button" className="ui-btn" onClick={onShowAll}>查看全部记录</button>
                </div> : <p>当前范围没有保留的样本。</p>)}
            {prefix.map(group => {
                const [first] = group.entries;
                const heading = <>{groupLabel(first)}{timeLabel(first.time)} · {group.entries.length} 次请求
                    {!group.diagnosticRoundId && " · 未关联"}{group.inFlight && " · 进行中"}</>;
                if (group.entries.length === 1) return <PrefixEntry readOnly={readOnly} key={first.id} item={first} available={state.snapshots}
                    focused={first.id === focusRequestId} heading={heading} onOpenRequest={onOpenRequest} />;
                return <details key={group.round} className="chat-diagnostics-entry"
                    open={group.entries.some(item => item.id === focusRequestId) || undefined}>
                    <summary>{heading}<PrefixSummary item={first} first /></summary>
                    {group.entries.map(item => <PrefixEntry readOnly={readOnly} key={item.id} item={item} available={state.snapshots}
                        focused={item.id === focusRequestId} onOpenRequest={onOpenRequest} />)}
                </details>;
            })}
        </details>
        {ordinaryUsage?.(new Set(opus.flatMap(group => group.entries.map(item => item.id))))}
    </section>;
}
