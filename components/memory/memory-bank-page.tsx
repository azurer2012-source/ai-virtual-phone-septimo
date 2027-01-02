"use client";

import { HistoryPauseNotice } from "@/components/chat/history-pause-notice";
import { obReviews } from "@/lib/ob-write-guard";
import { invalidateFixedC, fixedCEpoch, fixedCSetting, setFixedC } from "@/lib/fixed-c";
import { Component, useState, useEffect, useCallback, useRef, useLayoutEffect, type CSSProperties, type ReactNode } from "react";
import { RefreshCw, Trash2, Zap, Clock, Users, Archive, AlertCircle, Search, Brain, FileText, MoreHorizontal, Plus, Edit3, X, Check, ChevronRight, Filter, type LucideIcon } from "lucide-react";
import { ConfirmDialog } from "@/components/ui/modal";
import { describeMemorySummary, type MemorySummaryStatus } from "./memory-summary-status";
import { MemoryReview } from "./memory-review";
import { reviewLimit } from "@/lib/memory-review";
import { MemoryTimeline } from "./memory-timeline";
import { Toggle } from "@/components/ui/form";
import { loadCharacters } from "@/lib/character-storage";
import type { Character } from "@/lib/character-types";
import type { MemoryEntry, MemoryConfig } from "@/lib/memory-types";
import { DEFAULT_CORE_MEMORY_PROMPT, DEFAULT_SUMMARIZATION_PROMPT, activeSummarizationPrompt } from "@/lib/memory-types";
import {
    loadMemoryConfig,
    saveMemoryConfig,
    loadMemoryEntriesByType,
    loadMemoryEntries,
    saveMemoryEntry,
    deleteMemoryEntry,
    deleteCharacterMemoriesByType,
    getAllCharacterIdsWithMemories,
    getLastSummarizedTimestamp,
    getLastCoreSummarizedTimestamp,
} from "@/lib/memory-storage";
import { hydrateChatStorage } from "@/lib/chat-storage";
import { loadNativeTimeline, type NativeTimelineEntry } from "@/lib/short-term-assembler";
import { eventBalance, inspectTimeSummary, previewOldestSummary, runSummarizationPipeline } from "@/lib/memory-summarizer";
import { runCoreMemoryPipeline } from "@/lib/core-memory-builder";
import { resolveAuxiliaryApiConfig, resolveUserIdentity } from "@/lib/settings-storage";
import { generateEmbedding, resolveEmbeddingModel } from "@/lib/memory-embedding";
import { fillMissingEmbedding, vectorBinding } from "@/lib/memory-vector-repair";
import { BINDING_ACCENTS } from "@/lib/ui-accent-colors";

type MemoryView = "list" | "detail" | "settings";
type MemoryTab = "short" | "shared" | "core" | "long";
type MemoryBudgetKey = "shortTermOfflineTokenBudget" | "shortTermTokenBudget" | "coreMemoryTokenBudget" | "longTermTokenBudget";

const MEMORY_TOKEN_BUDGET_MAX = 100000;
const MEMORY_TOKEN_BUDGET_MIN: Record<MemoryBudgetKey, number> = {
    shortTermTokenBudget: 1000,
    shortTermOfflineTokenBudget: 1000,
    coreMemoryTokenBudget: 100,
    longTermTokenBudget: 200,
};
const MEMORY_TOKEN_BUDGET_STEP: Record<MemoryBudgetKey, number> = {
    shortTermTokenBudget: 1000,
    shortTermOfflineTokenBudget: 1000,
    coreMemoryTokenBudget: 1000,
    longTermTokenBudget: 1000,
};
const MANUAL_MEMORY_CONTENT_LIMIT = reviewLimit;
// 详情页时间线最多解析渲染的条数：全量历史可能有几万条，
// 一次性解析+渲染会把 iOS Safari 的单页内存顶爆（灰屏杀页）
const MEMORY_TIMELINE_ENTRY_CAP = 2000;

/** 详情页兜底：时间线渲染抛错时显示提示，而不是整页白屏 */
class MemoryDetailBoundary extends Component<{ children?: ReactNode }, { failed: boolean }> {
    state = { failed: false };
    static getDerivedStateFromError() { return { failed: true }; }
    render() {
        if (this.state.failed) {
            return <p className="text-center ts-14 mt-10 text-secondary">这一页加载出错了，返回上一页再试一次。</p>;
        }
        return this.props.children;
    }
}

type SummarizeRange = "auto" | "all" | "oldest" | number;

const SUMMARIZE_RANGE_OPTIONS: Array<{ value: SummarizeRange; label: string; desc?: string }> = [
    { value: "auto", label: "接着上次总结", desc: "默认方式，从上次进度继续" },
    { value: "oldest", label: "从最早待处理开始", desc: "先查看本批范围与剩余量；每批新增一条长期记忆" },
    { value: 1, label: "最近 1 天" },
    { value: 3, label: "最近 3 天" },
    { value: 7, label: "最近 7 天" },
    { value: 14, label: "最近 14 天" },
    { value: 30, label: "最近 30 天" },
    { value: "all", label: "全部历史" },
];

type MemorySourceKey = keyof NonNullable<MemoryConfig["shortTermAllowedSources"]>;

/** 记忆来源开关：同时作用于短期上下文与长期总结 */
const MEMORY_SOURCE_OPTIONS: Array<{ key: MemorySourceKey; label: string }> = [
    { key: "chat", label: "私聊上下文" },
    { key: "group_chat", label: "群聊上下文" },
    { key: "moments", label: "朋友圈" },
    { key: "checkphone", label: "查手机" },
    { key: "diary", label: "手记便签" },
    { key: "xiaohongshu", label: "小红书" },
    { key: "interview_magazine", label: "在场访谈" },
    { key: "cocreate", label: "共创" },
    { key: "game", label: "内置小游戏" },
    { key: "story", label: "剧情小剧场" },
    { key: "vn", label: "漫卷" },
    { key: "adventure", label: "地图冒险" },
    { key: "custom_app", label: "自定义应用" },
];

type MemoryEditorState = {
    type: MemoryEntry["type"];
    entry?: MemoryEntry;
    content: string;
};

const memorySettingsIconStyle = (color: string): CSSProperties => ({
    "--icon-color": color,
} as CSSProperties);

function MemorySettingsIcon({ icon: Icon, color }: { icon: LucideIcon; color: string }) {
    return (
        <span className="card-icon" style={memorySettingsIconStyle(color)}>
            <Icon size={22} strokeWidth={1.75} />
        </span>
    );
}

function MemorySettingsSliderItem({
    icon,
    color,
    label,
    desc,
    value,
    min,
    max,
    step,
    onChange,
}: {
    icon: LucideIcon;
    color: string;
    label: string;
    desc: string;
    value: number;
    min: number;
    max: number;
    step: number;
    onChange: (value: number) => void;
}) {
    return (
        <div className="menu-item memory-slider-item">
            <div className="memory-slider-header">
                <MemorySettingsIcon icon={icon} color={color} />
                <div className="menu-label-group">
                    <span className="menu-label">{label}</span>
                    <span className="menu-desc">{desc}</span>
                </div>
                <input
                    key={value}
                    type="number"
                    min={min}
                    max={max}
                    step={1}
                    defaultValue={value}
                    className="ui-slider-value memory-slider-current"
                    style={{ width: "7ch", textAlign: "right" }}
                    aria-label={label + " token 数值"}
                    onBlur={e => {
                        const entered = e.currentTarget.value.trim();
                        const next = Number(entered);
                        if (!entered || !Number.isFinite(next)) { e.currentTarget.value = String(value); return; }
                        const clamped = Math.min(max, Math.max(min, Math.round(next)));
                        e.currentTarget.value = String(clamped);
                        onChange(clamped);
                    }}
                    onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
                />
            </div>
            <input
                type="range"
                min={min}
                max={max}
                step={step}
                value={value}
                onChange={e => onChange(Number(e.target.value))}
                className="ui-slider memory-settings-slider"
                aria-label={label}
            />
        </div>
    );
}

function VectorCoverage({ characterId, name, enabled, entries }: {
    characterId: string; name: string; enabled: boolean; entries: MemoryEntry[];
}) {
    const [rows, setRows] = useState<MemoryEntry[] | null>(null);
    const [error, setError] = useState(false);
    const [open, setOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [status, setStatus] = useState("");
    const [failed, setFailed] = useState<string[]>([]);
    const active = useRef(false);
    const refresh = useCallback(async () => {
        setError(false);
        try {
            const entries = await loadMemoryEntries(characterId, true);
            const longTerm = entries.filter(e => e.type === "long_term");
            setRows(longTerm);
            if (longTerm.every(e => e.embedding?.length)) setOpen(false);
        } catch {
            setRows(null);
            setError(true);
        }
    }, [characterId]);
    useEffect(() => {
        active.current = true;
        return () => { active.current = false; };
    }, []);
    useEffect(() => {
        if (!open) void refresh();
    }, [entries, open, refresh]);

    const missing = rows?.filter(e => !e.embedding?.length) ?? [];
    const count = (rows?.length ?? 0) - missing.length;
    const binding = enabled && open ? vectorBinding() : null;
    const repair = async (batch: MemoryEntry[]) => {
        if (busy || !binding) return;
        setBusy(true);
        let saved = 0, skipped = 0;
        const errors: string[] = [];
        for (const entry of batch) {
            if (!active.current) return;
            setStatus(`正在补齐 ${saved + skipped + errors.length + 1} / ${batch.length}`);
            const result = await fillMissingEmbedding(entry, binding);
            if (result === "failed") errors.push(entry.id);
            else if (result === "saved") saved++;
            else skipped++;
        }
        setFailed(prev => [...prev.filter(id => !batch.some(e => e.id === id)), ...errors]);
        await refresh();
        setStatus(`已补齐 ${saved} 条` + (errors.length ? `，失败 ${errors.length} 条，请检查向量配置或重试` : "")
            + (skipped ? `，跳过 ${skipped} 条，请核对记忆或配置变化` : ""));
        setBusy(false);
    };
    const button = "ui-btn ui-btn-outline py-1 px-3 ts-12";
    return <>
        <div className="menu-item">
            <MemorySettingsIcon icon={Archive} color={BINDING_ACCENTS.embedding} />
            <div className="menu-label-group">
                <span className="menu-label">长期记忆向量覆盖</span>
                <span className="menu-desc">{error ? "记忆读取失败" : !rows ? "正在读取…" : !rows.length ? "暂无长期记忆" :
                    `已生成 ${count} / ${rows.length} 条（${(100 * count / rows.length).toFixed(1)}%）`}</span>
                {status && <span className="menu-desc" role="status">{status}</span>}
            </div>
            <div className="menu-right">
                {error ? <button className={button} onClick={refresh}>重试</button> :
                    enabled && missing.length > 0 && <button className={button} disabled={busy} aria-expanded={open}
                        onClick={() => { setStatus(""); setOpen(!open); }}>{open ? "收起" : "补齐缺失"}</button>}
            </div>
        </div>
        {enabled && open && missing.length > 0 && <div className="px-6 py-3 text-sm" style={{ overflowWrap: "anywhere" }}>
            <p className="font-medium">{name} · 缺少向量 {missing.length} 条</p>
            <p className="menu-desc mt-2">{binding
                ? `仅将下列缺失项正文发给 ${binding.provider} 的 ${resolveEmbeddingModel(binding)}，每条一次，可能产生费用。保留原文和整理进度。离开设置将停止后续请求。`
                : "请先在绑定管理中配置向量召回 API 和密钥。"}</p>
            <div className="my-2 overflow-y-auto" style={{ maxHeight: "35vh" }}>
                {missing.map(entry => <div key={entry.id} className="py-2">
                    <div className="flex items-center justify-between">
                        <span className="menu-desc">创建于 {new Date(entry.createdAt).toLocaleDateString()}</span>
                        {failed.includes(entry.id) && <button className={button + " shrink-0 whitespace-nowrap"} disabled={busy || !binding}
                            onClick={() => repair([entry])}>失败 · 重试</button>}
                    </div>
                    <p className="whitespace-pre-wrap select-text">{entry.content}</p>
                </div>)}
            </div>
            <button className={button} disabled={busy || !binding} onClick={() => repair(missing)}>确认补齐 {missing.length} 条</button>
        </div>}
    </>;
}

function ObReviewList({ characters }: { characters: CharacterMemoryInfo[] }) {
    const [rows, setRows] = useState<ReturnType<typeof obReviews>>([]);
    useEffect(() => { setRows(obReviews().reverse()) }, []);
    if (!rows.length) return null;
    return <details className="px-3 py-3 text-sm">
        <summary className="cursor-pointer font-medium">OB 重复写入核对（{rows.length}）</summary>
        <p className="menu-desc mt-2">以下内容已拦截，未再次提交。仅显示本机最近 24 小时内的 20 条，供核对新增细节。</p>
        {rows.map((r, i) => <div key={i} className="mt-3 break-words">
            <div className="menu-desc">{characters.find(c => c.character.id === r.characterId)?.character.name || "角色"} · {r.name} · {new Date(r.at).toLocaleString()}</div>
            <div>{r.reason}</div><p className="whitespace-pre-wrap select-text">{r.text}</p>
        </div>)}
    </details>;
}

function HistoryOptions({ config, save }: { config: MemoryConfig; save: (c: MemoryConfig) => void }) {
    const [trial,setTrial] = useState(() => !!fixedCEpoch());
    const [trialError,setTrialError] = useState(false);
    useEffect(() => {
        const sync = (e: StorageEvent) => { if (!e.key || e.key === fixedCSetting) setTrial(!!fixedCEpoch()); };
        window.addEventListener("storage",sync);
        return () => window.removeEventListener("storage",sync);
    }, []);
    const changeTrial = (value: boolean) => {
        try {
            setFixedC(value);
            const enabled = !!fixedCEpoch();
            setTrial(enabled);
            setTrialError(enabled !== value);
        } catch { setTrialError(true); }
    };
    return <div className="menu-group">
        <details className="group">
            <summary className="menu-item list-none [&::-webkit-details-marker]:hidden">
                <MemorySettingsIcon icon={Zap} color={BINDING_ACCENTS.voice} />
                <span className="menu-label-group">
                    <span className="menu-label">历史缓存优化</span>
                    <span className="menu-desc">Claude B {config.historyCache ? "已开启" : "已关闭"}{trial && " · 线下 C 试用开启"} · Argon {config.argonHistoryWindow ? "已开启" : "已关闭"} · 诊断{config.historyObserve ? "已开启" : "已关闭"}</span>
                </span>
                <ChevronRight size={18} className="menu-right shrink-0 transition-transform group-open:rotate-90" />
            </summary>
            <label className="menu-item">
                <MemorySettingsIcon icon={Archive} color={BINDING_ACCENTS.memory} />
                <span className="menu-label-group">
                    <span className="menu-label">Claude 历史缓存 B</span>
                    <span className="menu-desc">（仅在 OpenRouter 固定 Anthropic 官渠的 Opus 5.5 私聊中生效）需开启 1 小时固定缓存。首次建立和重建历史缓存 B 会产生写入费。</span>
                </span>
                <Toggle checked={!!config.historyCache} onChange={historyCache => {
                    if (!historyCache) invalidateFixedC();
                    save({ ...config, historyCache });
                }} />
            </label>
            <label className="menu-item">
                <MemorySettingsIcon icon={Archive} color={BINDING_ACCENTS.memory} />
                <span className="menu-label-group">
                    <span className="menu-label">线下固定 C（试用）</span>
                    <span className="menu-desc">仅本机。需开启 Claude B，从新缓存周期生效。短聊可能增加写入费，关闭后下次发送即停用。</span>
                    {trialError && <span role="alert" className="menu-desc">无法保存，请检查浏览器存储权限。</span>}
                </span>
                <Toggle checked={trial} onChange={changeTrial} />
            </label>
            <label className="menu-item">
                <MemorySettingsIcon icon={Zap} color={BINDING_ACCENTS.voice} />
                <span className="menu-label-group">
                    <span className="menu-label">Argon 阶梯窗口（试用）</span>
                    <span className="menu-desc">仅 Vertex Argon 私聊。实时资料放到末尾，历史超限再裁剪。与 Claude 共用下方额外空间，未命中时输入费可能增加。</span>
                </span>
                <Toggle checked={!!config.argonHistoryWindow} onChange={argonHistoryWindow => save({ ...config, argonHistoryWindow })} />
            </label>
            {(["historyOnlineGrowth", "historyOfflineGrowth"] as const).map(key => {
                const offline = key === "historyOfflineGrowth";
                const h = offline ? config.shortTermOfflineTokenBudget ?? config.shortTermTokenBudget : config.shortTermTokenBudget;
                const g = config[key] ?? (offline ? 2500 : 1500);
                return <MemorySettingsSliderItem key={key} icon={Users} color={BINDING_ACCENTS.voice}
                    label={(offline ? "线下" : "线上") + "额外空间"} value={g} min={0} max={MEMORY_TOKEN_BUDGET_MAX} step={500}
                    desc={h > 0 && g > 0 ? "预计 " + h + " – " + (h + g) + "，设为 0 关闭" : "沿用原滚动截断"}
                    onChange={value => save({ ...config, [key]: value })} />;
            })}
            <label className="menu-item">
                <MemorySettingsIcon icon={Search} color={BINDING_ACCENTS.embedding} />
                <span className="menu-label-group">
                    <span className="menu-label">历史诊断</span>
                    <span className="menu-desc">在后台记录查看 Claude 缓存周期和内容长度。Argon 窗口状态见本轮诊断中的模型请求。</span>
                </span>
                <Toggle checked={!!config.historyObserve} onChange={historyObserve => save({ ...config, historyObserve })} />
            </label>
        </details>
        <HistoryPauseNotice settings />
    </div>;
}

function relativeTime(isoStr: string): string {
    const diff = Date.now() - new Date(isoStr).getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return "刚刚";
    if (mins < 60) return `${mins}分钟前`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}小时前`;
    const days = Math.floor(hours / 24);
    if (days < 7) return `${days}天前`;
    const weeks = Math.floor(days / 7);
    if (weeks < 4) return `${weeks}周前`;
    return `${Math.floor(days / 30)}个月前`;
}

type CharacterMemoryInfo = {
    character: Character;
    longTermCount: number;
    coreCount: number;
    shortTermCount: number;
};

type Props = {
    view: MemoryView;
    selectedCharId?: string;
    onSelectChar: (charId: string) => void;
    onNotice?: (msg: string) => void;
};

export function MemoryBankPage({ view, selectedCharId, onSelectChar, onNotice }: Props) {
    const [config, setConfig] = useState<MemoryConfig>(loadMemoryConfig);
    const [characters, setCharacters] = useState<CharacterMemoryInfo[]>([]);
    const [review,setReview] = useState<{id:string;single?:string}>();
    useEffect(()=>setReview(undefined),[view,selectedCharId]);
    const [activeTab, setActiveTab] = useState<MemoryTab>("short");
    const [coreEntries, setCoreEntries] = useState<MemoryEntry[]>([]);
    const [longTermEntries, setLongTermEntries] = useState<MemoryEntry[]>([]);
    const [shortTermEvents, setShortTermEvents] = useState<NativeTimelineEntry[]>([]);
    const [sharedEvents, setSharedEvents] = useState<NativeTimelineEntry[]>([]);
    const [expandedId, setExpandedId] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const [summarizing, setSummarizing] = useState(false);
    const [rebuildingCore, setRebuildingCore] = useState(false);
    const [editingPrompt, setEditingPrompt] = useState<string | null>(null);
    const [editingCorePrompt, setEditingCorePrompt] = useState<string | null>(null);
    const [confirmDeleteEntry, setConfirmDeleteEntry] = useState<MemoryEntry | null>(null);
    const [confirmClearAll, setConfirmClearAll] = useState<MemoryEntry[] | null>(null);
    const [pickedCharId, setPickedCharId] = useState<string | null>(null);
    const [entryMenuId, setEntryMenuId] = useState<string | null>(null);
    const [memoryEditor, setMemoryEditor] = useState<MemoryEditorState | null>(null);
    const [savingMemory, setSavingMemory] = useState(false);
    const [summarizeRangeOpen, setSummarizeRangeOpen] = useState(false);
    const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
    const [oldestPreview, setOldestPreview] = useState<Awaited<ReturnType<typeof previewOldestSummary>> | null>(null);
    const [summaryInfo, setSummaryInfo] = useState<MemorySummaryStatus>({ text: "读取待整理状态…", count: 0, canSummarize: false, needsOldest: false });
    const { text: summaryStatus, needsOldest } = summaryInfo;
    const detailLoadedChar = useRef<string | undefined>(undefined);
    const detailScrollRef = useRef<HTMLDivElement>(null);
    const detailScrollPositions = useRef(new Map<string, number>());
    const previousDetailChar = useRef<string | undefined>(undefined);
    const detailCharacterRef = useRef(selectedCharId);
    detailCharacterRef.current = selectedCharId;

    const disabledSourceCount = MEMORY_SOURCE_OPTIONS
        .filter(source => (config.shortTermAllowedSources ?? {})[source.key] === false).length;

    // Resolve selected character object from ID
    const selectedChar = selectedCharId
        ? loadCharacters().find(c => c.id === selectedCharId) ?? null
        : null;

    const loadCharacterList = useCallback(async (isCancelled?: () => boolean) => {
        const allChars = loadCharacters();

        let charIdsWithMem: string[] = [];
        try { charIdsWithMem = await getAllCharacterIdsWithMemories(); } catch { charIdsWithMem = allChars.map(c=>c.id); }

        const infos: CharacterMemoryInfo[] = [];
        const seen = new Set<string>();

        // Characters with memories first
        for (const id of charIdsWithMem) {
            const char = allChars.find(c => c.id === id);
            if (!char) continue;
            seen.add(id);
            let ltCount = 0;
            let coreCount = 0;
            try {
                const rows = await loadMemoryEntries(id,true);
                ltCount = rows.filter(r=>r.type==="long_term").length;
                coreCount = rows.filter(r=>r.type==="core").length;
            } catch { /* Keep counts at zero on read failure. */ }
            infos.push({ character: char, longTermCount: ltCount, coreCount, shortTermCount: 0 });
        }

        // Remaining characters
        for (const char of allChars) {
            if (seen.has(char.id)) continue;
            infos.push({ character: char, longTermCount: 0, coreCount: 0, shortTermCount: 0 });
        }

        if (isCancelled?.()) return;
        setCharacters(infos);

        // 短期计数逐个异步补齐：loadNativeTimeline 是全量组装，重数据账号
        // 在循环里同步跑完会长时间卡死主线程、瞬时吃掉大量内存
        for (const info of infos) {
            await new Promise(resolve => setTimeout(resolve, 0));
            if (isCancelled?.()) return;
            let stCount = 0;
            try { stCount = loadNativeTimeline(info.character.id).length; } catch { /* ignore */ }
            if (isCancelled?.()) return;
            setCharacters(prev => prev.map(item =>
                item.character.id === info.character.id ? { ...item, shortTermCount: stCount } : item));
        }
    }, []);

    useEffect(() => {
        let cancelled = false;
        void loadCharacterList(() => cancelled);
        return () => { cancelled = true; };
    }, [loadCharacterList]);

    // Load detail data when entering detail view
    const loadDetailData = useCallback(async (charId: string) => {
        const initial = detailLoadedChar.current !== charId;
        if (initial) { setLoading(true); setSummaryInfo({ text: "读取待整理状态…", count: 0, canSummarize: false, needsOldest: false }); }
        try {
            await hydrateChatStorage();
            const [summary, core, lt] = await Promise.allSettled([
                inspectTimeSummary(charId), loadMemoryEntriesByType(charId, "core"), loadMemoryEntriesByType(charId, "long_term"),
            ]);
            if (detailCharacterRef.current !== charId) return;
            if (core.status === "fulfilled") setCoreEntries(core.value);
            if (lt.status === "fulfilled") setLongTermEntries(lt.value);
            if (summary.status === "fulfilled") setSummaryInfo(describeMemorySummary(loadMemoryConfig(), summary.value, lt.status === "fulfilled" ? lt.value : [], eventBalance(summary.value.progress, summary.value.entries)));
            else setSummaryInfo({ text: "待整理状态读取失败，请稍后重试", count: 0, canSummarize: false, needsOldest: false });
            const timeline = loadNativeTimeline(charId).slice(-MEMORY_TIMELINE_ENTRY_CAP);
            setShortTermEvents(timeline.filter(e => !(e.sourceApp === "moments" && e.postAuthorType === "user") && !(e.sourceApp === "interview_magazine" && e.sourceDetail === "interview_shared_issue")));
            setSharedEvents(timeline.filter(e => (e.sourceApp === "moments" && e.postAuthorType === "user") || (e.sourceApp === "chat" && e.sourceDetail === "group") || (e.sourceApp === "interview_magazine" && e.sourceDetail === "interview_shared_issue")));
            detailLoadedChar.current = charId;
        } catch {
            if (detailCharacterRef.current === charId) setSummaryInfo({ text: "待整理状态读取失败，请稍后重试", count: 0, canSummarize: false, needsOldest: false });
        } finally { if (detailCharacterRef.current === charId) setLoading(false); }
    }, []);

    useEffect(() => {
        if (view === "detail" && selectedCharId) {
            if (previousDetailChar.current !== selectedCharId) { setActiveTab("short"); setExpandedId(null); }
            previousDetailChar.current = selectedCharId;
            void loadDetailData(selectedCharId);
        }
    }, [view, selectedCharId, loadDetailData]);

    useLayoutEffect(() => {
        if (view !== "detail" || loading || !selectedCharId || !detailScrollRef.current) return;
        detailScrollRef.current.scrollTop = detailScrollPositions.current.get(selectedCharId + ":" + activeTab) || 0;
    }, [view, selectedCharId, activeTab, loading]);

    useEffect(() => {
        if (!selectedCharId || (view !== "detail" && view !== "settings")) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const refresh = (event: Event) => {
            const id = (event as CustomEvent).detail?.characterId;
            if (id && id !== selectedCharId) return;
            clearTimeout(timer);
            timer = setTimeout(() => { void loadDetailData(selectedCharId); }, 300);
        };
        window.addEventListener("memory-summary-wake", refresh);
        window.addEventListener("memory-summary-config-changed", refresh);
        return () => { clearTimeout(timer); window.removeEventListener("memory-summary-wake", refresh); window.removeEventListener("memory-summary-config-changed", refresh); };
    }, [view, selectedCharId, loadDetailData]);

    // Reset editing prompt when leaving settings
    useEffect(() => {
        if (view !== "settings") {
            setEditingPrompt(null);
            setEditingCorePrompt(null);
        }
    }, [view]);

    const handleSelectChar = (char: Character) => {
        onSelectChar(char.id);
    };

    const handleDeleteEntry = async (snapshot: MemoryEntry[], clear = false) => {
        const first = snapshot[0];
        if (!first || first.characterId !== selectedCharId) return;
        try {
            if (clear) await deleteCharacterMemoriesByType(first.characterId, first.type, snapshot);
            else await deleteMemoryEntry(first);
        } catch {
            showNotice("记忆已变化或删除失败，未删除，请重新核对");
        }
        void loadDetailData(first.characterId);
        void loadCharacterList();
    };

    const showNotice = (msg: string) => {
        onNotice?.(msg);
    };

    const handleManualSummarize = async (range: SummarizeRange = "auto", preview?: NonNullable<typeof oldestPreview>) => {
        if (!selectedCharId || summarizing) return;
        setSummarizeRangeOpen(false);
        setSummarizing(true);
        try {
            const sinceTimestamp = typeof range === "number"
                ? new Date(Date.now() - range * 86400000).toISOString()
                : undefined;
            const result = await runSummarizationPipeline(
                selectedCharId,
                selectedChar?.name ?? "",
                range === "oldest" ? { oldestFirst: true, expectedOldestIds: preview?.ids, expectedPreview: preview?.version } : range === "all" ? { force: true } : sinceTimestamp ? { sinceTimestamp } : undefined,
            );
            if (result.success) {
                showNotice(result.alreadySaved ? "相同范围已保存，未重复调用" : result.remaining ? `本批已保存，剩余 ${result.remaining} 条，请继续手动接续` : "总结完成");
                loadDetailData(selectedCharId);
                loadCharacterList();
            } else {
                showNotice(result.error || "总结失败");
                if (detailCharacterRef.current === selectedCharId) void loadDetailData(selectedCharId);
            }
        } catch (err) {
            console.error("[MemoryBank] Manual summarize failed:", err);
            showNotice("总结失败: " + String(err));
        } finally {
            setSummarizing(false);
        }
    };

    const handleManualRebuildCore = async () => {
        if (!selectedCharId || rebuildingCore) return;
        setRebuildingCore(true);
        try {
            const lastCoreSummarizedAt = getLastCoreSummarizedTimestamp(selectedCharId);
            const longTermEntries = await loadMemoryEntriesByType(selectedCharId, "long_term");
            const pendingLongTermCount = longTermEntries.filter(entry =>
                !lastCoreSummarizedAt || entry.createdAt > lastCoreSummarizedAt
            ).length;
            if (pendingLongTermCount === 0) {
                showNotice(lastCoreSummarizedAt ? "没有新的长期记忆需要总结" : "没有可用于总结核心记忆的长期记忆");
                return;
            }

            const result = await runCoreMemoryPipeline(selectedCharId, selectedChar?.name ?? "");
            if (result.success) {
                showNotice(result.rebuiltCount ? `核心记忆已重建（${result.rebuiltCount}条）` : "核心记忆已重建");
                loadDetailData(selectedCharId);
                loadCharacterList();
            } else {
                showNotice(result.error || "核心记忆重建失败");
            }
        } catch (err) {
            console.error("[MemoryBank] Manual core rebuild failed:", err);
            showNotice("核心记忆重建失败: " + String(err));
        } finally {
            setRebuildingCore(false);
        }
    };

    const saveBudget = (key: MemoryBudgetKey, value: number) => {
        if (!Number.isFinite(value)) return;
        const min = MEMORY_TOKEN_BUDGET_MIN[key];
        const nextValue = Math.min(MEMORY_TOKEN_BUDGET_MAX, Math.max(min, Math.round(value)));
        const next = { ...config, [key]: nextValue };
        setConfig(next);
        saveMemoryConfig(next);
    };

    const saveInterval = (value: number) => {
        if (!Number.isFinite(value)) return;
        const nextValue = Math.min(200, Math.max(10, Math.round(value)));
        const next = { ...config, summarizationEventInterval: nextValue };
        setConfig(next);
        saveMemoryConfig(next);
    };

    const saveCoreInterval = (value: number) => {
        if (!Number.isFinite(value)) return;
        const nextValue = Math.min(20, Math.max(1, Math.round(value)));
        const next = { ...config, coreSummarizationInterval: nextValue };
        setConfig(next);
        saveMemoryConfig(next);
    };

    // ── Prompt editing ──
    const handleSavePrompt = () => {
        if (editingPrompt === null) return;
        const next = { ...config, [config.summarizationMode === "time" ? "timeSummarizationPrompt" : "summarizationPrompt"]: editingPrompt };
        setConfig(next);
        saveMemoryConfig(next);
        showNotice("提示词已保存");
    };

    const handleResetPrompt = () => {
        const template = DEFAULT_SUMMARIZATION_PROMPT;
        setEditingPrompt(template);
        const next = { ...config, [config.summarizationMode === "time" ? "timeSummarizationPrompt" : "summarizationPrompt"]: template };
        setConfig(next);
        saveMemoryConfig(next);
        showNotice("已恢复默认提示词");
    };

    const handleSaveCorePrompt = () => {
        if (editingCorePrompt === null) return;
        const next = { ...config, coreMemoryPrompt: editingCorePrompt };
        setConfig(next);
        saveMemoryConfig(next);
        showNotice("核心记忆提示词已保存");
    };

    const handleResetCorePrompt = () => {
        setEditingCorePrompt(DEFAULT_CORE_MEMORY_PROMPT);
        const next = { ...config, coreMemoryPrompt: DEFAULT_CORE_MEMORY_PROMPT };
        setConfig(next);
        saveMemoryConfig(next);
        showNotice("核心记忆提示词已恢复默认");
    };

    const createManualMemoryId = (type: MemoryEntry["type"]) => (
        `mem_${type === "core" ? "core" : "lt"}_manual_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
    );

    const isManualMemoryEntry = (entry: MemoryEntry) => {
        const origin = String(entry.metadata?.origin ?? "");
        return origin === "user_manual" || origin === "user_edited" || entry.id.includes("_manual_");
    };

    const maybeBuildManualMemoryEmbedding = async (type: MemoryEntry["type"], content: string): Promise<number[] | undefined> => {
        if (type !== "long_term" || !config.vectorRecallEnabled) return undefined;
        const embeddingApiConfig = resolveAuxiliaryApiConfig("embeddingApiConfigId");
        if (!embeddingApiConfig || !resolveEmbeddingModel(embeddingApiConfig)) return undefined;
        try {
            return await generateEmbedding(content, embeddingApiConfig) ?? undefined;
        } catch {
            return undefined;
        }
    };

    const openCreateMemoryEditor = (type: MemoryEntry["type"]) => {
        setEntryMenuId(null);
        setMemoryEditor({ type, content: "" });
    };

    const openEditMemoryEditor = (entry: MemoryEntry) => {
        setEntryMenuId(null);
        setMemoryEditor({ type: entry.type, entry, content: entry.content });
    };

    const handleSaveManualMemory = async () => {
        if (!selectedCharId || !memoryEditor || savingMemory) return;
        const content = memoryEditor.content.trim();
        if (!content) {
            showNotice("记忆内容不能为空");
            return;
        }
        if (content.length > MANUAL_MEMORY_CONTENT_LIMIT) {
            showNotice(`记忆内容过长，请控制在 ${MANUAL_MEMORY_CONTENT_LIMIT} 字以内`);
            return;
        }

        setSavingMemory(true);
        try {
            const now = new Date().toISOString();
            const type = memoryEditor.type;
            const source = memoryEditor.entry;
            const contentChanged = !source || source.content.trim() !== content;
            const embedding = type === "long_term"
                ? (contentChanged ? await maybeBuildManualMemoryEmbedding(type, content) : source?.embedding)
                : undefined;
            const entry: MemoryEntry = source
                ? {
                    ...source,
                    content,
                    embedding,
                    updatedAt: now,
                    metadata: {
                        ...(source.metadata ?? {}),
                        origin: isManualMemoryEntry(source) ? "user_manual" : "user_edited",
                        editedByUser: true,
                    },
                }
                : {
                    id: createManualMemoryId(type),
                    characterId: selectedCharId,
                    sourceApp: "chat",
                    type,
                    content,
                    embedding,
                    importance: type === "core" ? 0.95 : 0.8,
                    createdAt: now,
                    updatedAt: now,
                    metadata: {
                        origin: "user_manual",
                    },
                };

            await saveMemoryEntry(entry,source ?? undefined);
            if (type === "core") {
                setCoreEntries(prev => source ? prev.map(item => item.id === entry.id ? entry : item) : [...prev, entry]);
            } else {
                setLongTermEntries(prev => source ? prev.map(item => item.id === entry.id ? entry : item) : [...prev, entry]);
            }
            setMemoryEditor(null);
            setExpandedId(entry.id);
            loadCharacterList();
            showNotice(type === "core" ? "核心记忆已保存" : "长期记忆已保存");
        } catch (error) {
            console.error("[MemoryBank] Save manual memory failed:", error);
            showNotice("记忆保存失败: " + String(error));
        } finally {
            setSavingMemory(false);
        }
    };

    const pendingSummaryCard = (
        <div className="menu-group shrink-0"><div className="menu-item">
                        <MemorySettingsIcon icon={Clock} color={BINDING_ACCENTS.memory} />
                        <div className="menu-label-group"><span className="menu-label">待整理的长期记忆</span><span className="menu-desc" role="status">{summaryStatus}</span></div>
                        {summaryInfo.canSummarize && <div className="menu-right"><button className="ui-btn ui-btn-outline py-1 px-3 ts-12" disabled={summarizing} onClick={() => needsOldest ? void prepareOldest() : void handleManualSummarize("auto")}>{summarizing ? "处理中…" : needsOldest ? "分批接续" : "接续"}</button></div>}
                    </div></div>
    );

    const renderMemoryEntries = (type: MemoryEntry["type"], entries: MemoryEntry[], emptyText: string) => {
        const label = type === "core" ? "核心记忆" : "长期记忆";
        return (
            <>
                {entries.length > 0 && (
                    <div className="mem-entry-toolbar">
                        <button
                            className="mem-entry-add-btn"
                            onClick={() => openCreateMemoryEditor(type)}
                        >
                            <Plus size={15} strokeWidth={1.8} />
                            <span>新增{label}</span>
                        </button>
                        <button
                            className="mem-entry-clear-btn"
                            onClick={() => setConfirmClearAll(entries)}
                        >
                            <Trash2 size={15} strokeWidth={1.8} />
                            <span>清除{label}</span>
                        </button>
                    </div>
                )}
                {type === "long_term" && pendingSummaryCard}
                {entryMenuId && (
                    <button
                        className="mem-entry-menu-backdrop"
                        aria-label="关闭菜单"
                        onClick={() => setEntryMenuId(null)}
                    />
                )}
                {entries.length === 0 ? (
                    <div className="mem-empty-card">
                        <p>{emptyText}</p>
                        <button className="mem-empty-add-btn" onClick={() => openCreateMemoryEditor(type)}>
                            <Plus size={14} />
                            <span>新增{label}</span>
                        </button>
                    </div>
                ) : (
                    entries.map(entry => (
                        <div
                            key={entry.id}
                            className={`g-card memory-report-card${entryMenuId === entry.id ? " is-menu-open" : ""}`}
                            onClick={() => {
                                if (entryMenuId) {
                                    setEntryMenuId(null);
                                    return;
                                }
                                setExpandedId(expandedId === entry.id ? null : entry.id);
                            }}
                        >
                            <div className="mem-report-head">
                                <span className="ts-11 text-secondary" style={{ letterSpacing: "1px" }}>[ DATE: {relativeTime(entry.createdAt)} ]</span>
                                <div className="mem-report-actions">
                                    <span className={`mem-origin-badge ${isManualMemoryEntry(entry) ? "is-manual" : ""}`}>
                                        {isManualMemoryEntry(entry) ? "MANUAL" : "AUTO"}
                                    </span>
                                    <div className="mem-entry-menu-wrap">
                                        <button
                                            className="mem-entry-menu-btn"
                                            onClick={(event) => {
                                                event.stopPropagation();
                                                setEntryMenuId(prev => prev === entry.id ? null : entry.id);
                                                const wrap = event.currentTarget.parentElement;
                                                requestAnimationFrame(()=>wrap?.querySelector(".mem-entry-menu")?.scrollIntoView({block:"nearest"}));
                                            }}
                                            title="更多"
                                        >
                                            <MoreHorizontal size={18} />
                                        </button>
                                        {entryMenuId === entry.id && (
                                            <div className="mem-entry-menu" onClick={event => event.stopPropagation()}>
                                                {type==="long_term"&&<button onClick={()=>{setEntryMenuId(null);setReview({id:selectedCharId!,single:entry.id});}}><RefreshCw size={13} /><span>重新整理</span></button>}
                                                <button onClick={() => openEditMemoryEditor(entry)}>
                                                    <Edit3 size={13} />
                                                    <span>编辑</span>
                                                </button>
                                                <button
                                                    className="is-danger"
                                                    onClick={() => {
                                                        setEntryMenuId(null);
                                                        setConfirmDeleteEntry(entry);
                                                    }}
                                                >
                                                    <Trash2 size={13} />
                                                    <span>删除</span>
                                                </button>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            </div>
                            <div className="ts-12 leading-[1.7]">
                                {expandedId === entry.id
                                    ? entry.content
                                    : entry.content.length > 100
                                        ? entry.content.slice(0, 100) + "..."
                                        : entry.content
                                }
                            </div>
                        </div>
                    ))
                )}
                {type === "long_term" && entries.length > 0 && (
                    <button className="mem-review-link mem-review-entry" onClick={()=>setReview({id:selectedCharId!})}>核对重复</button>
                )}
            </>
        );
    };


    const prepareOldest = async () => {
        if (!selectedCharId || summarizing) return;
        setSummarizeRangeOpen(false);
        try {
            const preview = await previewOldestSummary(selectedCharId, selectedChar?.name || "");
            if (detailCharacterRef.current !== selectedCharId) return;
            if (preview.error || !preview.count) { showNotice(preview.error || "没有待整理的新材料"); return; }
            setOldestPreview(preview);
        } catch { showNotice("读取本批范围失败，未发起总结"); }
    };
    const oldestConfirmation = oldestPreview && <ConfirmDialog
        title="从最早待处理开始"
        message={"本批 " + oldestPreview.count + " 条，覆盖 " + new Date(oldestPreview.earliest!).toLocaleString() + " 至 " + new Date(oldestPreview.latest!).toLocaleString() + "；保存后剩余 " + oldestPreview.remaining + " 条。本次执行一次总结并新增一条长期记忆；向量及达到阈值的核心提炼仍按原设置调用。剩余批次需你再次操作，不会自动连跑。"}
        icon={Clock} confirmLabel="整理本批"
        onConfirm={() => { setOldestPreview(null); void handleManualSummarize("oldest", oldestPreview); }}
        onCancel={() => setOldestPreview(null)} />;

    const reviewSheet = review && selectedCharId===review.id && <MemoryReview key={review.id}
        id={review.id} name={characters.find(c=>c.character.id===review.id)?.character.name||selectedChar?.name||""}
        single={review.single} close={()=>setReview(undefined)} changed={()=>{
            void loadCharacterList();
            void loadMemoryEntries(review.id,true).then(rows=>{
                if(detailCharacterRef.current===review.id) setLongTermEntries(rows.filter(r=>r.type==="long_term"));
            }).catch(()=>showNotice("请重新载入长期记忆"));
        }} core={()=>{
            setActiveTab("core");setReview(undefined);
        }}/>;
    // ── Detail View ──
    if (view === "detail" && selectedChar) {
        return (
            <div className="flex flex-col absolute inset-0 overflow-hidden" style={{ padding: "0 16px" }}>
                {reviewSheet}
                {oldestConfirmation}
                {/* Content */}
                <div ref={detailScrollRef} onScroll={event => { if (selectedCharId) detailScrollPositions.current.set(selectedCharId + ":" + activeTab, event.currentTarget.scrollTop); }} className="memory-detail-scroll flex-1 overflow-y-auto flex flex-col gap-2 min-h-0">
                    <MemoryDetailBoundary>
                    {loading ? (
                        <p className="text-center ts-14 mt-10 text-secondary">
                            加载中...
                        </p>
                    ) : activeTab === "short" ? (
                        /* ── Short-term: card view ── */
                        <>
                            <MemoryTimeline
                                events={shortTermEvents}
                                userName={resolveUserIdentity(selectedCharId!)?.name || "用户"}
                            />
                        </>
                    ) : activeTab === "shared" ? (
                        /* ── Shared events: card view ── */
                        sharedEvents.length === 0 ? (
                            <p className="text-center ts-14 mt-10 text-secondary">
                                暂无共享事件。用户发朋友圈或参与群聊后会自动显示。
                            </p>
                        ) : (
                            <MemoryTimeline
                                events={sharedEvents}
                                userName={resolveUserIdentity(selectedCharId!)?.name || "用户"}
                            />
                        )
                    ) : activeTab === "core" ? (
                        renderMemoryEntries("core", coreEntries, "暂无核心记忆。长期记忆累计到设定条数后会自动提炼，也可以手动新增。")
                    ) : (
                        /* ── Long-term: Summarized Memories ── */
                        renderMemoryEntries("long_term", longTermEntries, "暂无长期记忆。点击设置页的手动总结，或直接新增一条记忆。")
                    )}
                    </MemoryDetailBoundary>
                </div>

                {/* Bottom tab bar — floating above bottom */}
                <div className="chat-tab-bar" style={{ position: "absolute", bottom: 40, left: 40, right: 40, zIndex: 10, borderRadius: 28, borderTop: "none", padding: "10px 0" }}>
                    {([
                        { key: "short" as const, icon: Clock, label: "短期" },
                        { key: "shared" as const, icon: Users, label: "共享事件" },
                        { key: "long" as const, icon: Archive, label: "长期" },
                        { key: "core" as const, icon: Archive, label: "核心" },
                    ]).map(tab => (
                        <button
                            key={tab.key}
                            className={`chat-tab${activeTab === tab.key ? " chat-tab-active" : ""}`}
                            onClick={() => {
                                setActiveTab(tab.key);
                                setEntryMenuId(null);
                            }}
                        >
                            <tab.icon size={18} />
                            <span>{tab.label}</span>
                        </button>
                    ))}
                </div>

                {/* Manual memory editor */}
                {memoryEditor && (() => {
                    const isCore = memoryEditor.type === "core";
                    const isEdit = Boolean(memoryEditor.entry);
                    const title = `${isEdit ? "编辑" : "新增"}${isCore ? "核心记忆" : "长期记忆"}`;
                    const placeholder = isCore
                        ? "记录稳定、长期影响角色判断的事实，例如关系身份、重大约定、长期设定。"
                        : "记录一次重要事件、承诺、偏好、关系变化，后续对话会参考。";
                    const contentLength = memoryEditor.content.trim().length;
                    const overLimit = contentLength > MANUAL_MEMORY_CONTENT_LIMIT;
                    return (
                        <div className="modal-overlay modal-overlay-bottom" data-ui="modal" onClick={() => savingMemory ? undefined : setMemoryEditor(null)}>
                            <div className="modal-sheet mem-edit-sheet" data-ui="modal-sheet" onClick={event => event.stopPropagation()}>
                                <div className="modal-header" data-ui="modal-header">
                                    <button
                                        className="modal-header-btn modal-header-btn-muted"
                                        onClick={() => setMemoryEditor(null)}
                                        disabled={savingMemory}
                                    >
                                        <X size={18} />
                                    </button>
                                    <h3 className="modal-title">{title}</h3>
                                    <button
                                        className="modal-header-btn modal-header-btn-action"
                                        onClick={handleSaveManualMemory}
                                        disabled={savingMemory || !contentLength || overLimit}
                                    >
                                        <Check size={18} />
                                    </button>
                                </div>
                                <div className="modal-body mem-edit-body" data-ui="modal-body">
                                    <textarea
                                        className="ui-textarea mem-edit-textarea"
                                        value={memoryEditor.content}
                                        placeholder={placeholder}
                                        disabled={savingMemory}
                                        onChange={event => setMemoryEditor(prev => prev ? { ...prev, content: event.target.value } : prev)}
                                    />
                                    <div className={`mem-edit-footer ${overLimit ? "is-over-limit" : ""}`}>
                                        <span>{isCore ? "CORE" : "LONG TERM"}</span>
                                        <span>{contentLength}/{MANUAL_MEMORY_CONTENT_LIMIT}</span>
                                    </div>
                                    <button
                                        className="ui-btn ui-btn-primary mem-edit-save-btn"
                                        onClick={handleSaveManualMemory}
                                        disabled={savingMemory || !contentLength || overLimit}
                                    >
                                        {savingMemory ? "保存中..." : "保存记忆"}
                                    </button>
                                </div>
                            </div>
                        </div>
                    );
                })()}

                {/* Confirm delete single entry */}
                {confirmDeleteEntry && (
                    <ConfirmDialog
                        title="确认删除？"
                        message="删除记忆条目后无法恢复。是否继续？"
                        icon={AlertCircle}
                        variant="danger"
                        confirmLabel="确认删除"
                        onConfirm={() => {
                            void handleDeleteEntry([confirmDeleteEntry]);
                            setConfirmDeleteEntry(null);
                        }}
                        onCancel={() => setConfirmDeleteEntry(null)}
                    />
                )}

                {/* Confirm clear all long-term entries */}
                {confirmClearAll && (
                    <ConfirmDialog
                        title="确认清除？"
                        message={confirmClearAll[0]?.type === "core" ? "将清除该角色所有核心记忆，此操作无法恢复。" : "将清除该角色所有长期记忆，此操作无法恢复。"}
                        icon={AlertCircle}
                        variant="danger"
                        confirmLabel="确认清除"
                        onConfirm={() => {
                            void handleDeleteEntry(confirmClearAll, true);
                            setConfirmClearAll(null);
                        }}
                        onCancel={() => setConfirmClearAll(null)}
                    />
                )}
            </div>
        );
    }

    // ── Settings View ──
    if (view === "settings") {
        const currentPrompt = editingPrompt ?? activeSummarizationPrompt(config);
        const currentCorePrompt = editingCorePrompt ?? config.coreMemoryPrompt ?? DEFAULT_CORE_MEMORY_PROMPT;
        const isModified = currentPrompt !== activeSummarizationPrompt(config);
        const isDefault = activeSummarizationPrompt(config) === DEFAULT_SUMMARIZATION_PROMPT;
        const isCoreModified = currentCorePrompt !== (config.coreMemoryPrompt ?? DEFAULT_CORE_MEMORY_PROMPT);
        const isCoreDefault = (config.coreMemoryPrompt ?? DEFAULT_CORE_MEMORY_PROMPT) === DEFAULT_CORE_MEMORY_PROMPT;

        return (
            <div className="page-menu memory-settings-menu">
                {oldestConfirmation}
                {/* Manual summarize */}
                {selectedCharId && (
                    <>
                        <p className="menu-group-desc mx-2">手动操作</p>
                        <div className="menu-group">
                            <div className="menu-item">
                                <MemorySettingsIcon icon={Zap} color={BINDING_ACCENTS.memory} />
                                <div className="menu-label-group">
                                    <span className="menu-label">长期记忆手动总结</span>
                                    <span className="menu-desc">将新产生的事件整理为长期记忆</span>
                                </div>
                                <div className="menu-right">
                                    <button
                                        className="ui-btn ui-btn-outline py-1 px-3 ts-12"
                                        onClick={() => setSummarizeRangeOpen(true)}
                                        disabled={summarizing}
                                    >
                                        <Zap size={12} className="mr-1" />
                                        {summarizing ? "处理中..." : "总结"}
                                    </button>
                                </div>
                            </div>
                            <div className="menu-item">
                                <MemorySettingsIcon icon={Brain} color={BINDING_ACCENTS.embedding} />
                                <div className="menu-label-group">
                                    <span className="menu-label">核心记忆手动总结</span>
                                    <span className="menu-desc">将长期记忆整理为核心记忆</span>
                                </div>
                                <div className="menu-right">
                                    <button
                                        className="ui-btn ui-btn-outline py-1 px-3 ts-12"
                                        onClick={handleManualRebuildCore}
                                        disabled={rebuildingCore}
                                    >
                                        <Archive size={12} className="mr-1" />
                                        {rebuildingCore ? "处理中..." : "重建"}
                                    </button>
                                </div>
                            </div>
                        </div>

                        {summarizeRangeOpen ? (
                            <div className="modal-overlay modal-overlay-bottom" data-ui="modal" onClick={() => setSummarizeRangeOpen(false)}>
                                <div className="modal-sheet" data-ui="modal-sheet" onClick={event => event.stopPropagation()}>
                                    <div className="modal-header" data-ui="modal-header">
                                        <button className="modal-header-btn modal-header-btn-muted" onClick={() => setSummarizeRangeOpen(false)}><X size={18} /></button>
                                        <h3 className="modal-title">选择总结范围</h3>
                                        <span style={{ width: 44 }} />
                                    </div>
                                    <div className="modal-body modal-body-tight" data-ui="modal-body">
                                        <p className="menu-group-desc mx-2">最近 N 天与全部历史会重新选取范围，可能重复已有总结；跳过较早材料时不推进接续进度。</p>
                                        <div className="menu-group">
                                            {SUMMARIZE_RANGE_OPTIONS.map(option => (
                                                <button
                                                    key={String(option.value)}
                                                    type="button"
                                                    className="menu-item w-full text-left"
                                                    onClick={() => option.value === "oldest" ? void prepareOldest() : void handleManualSummarize(option.value)}
                                                >
                                                    <div className="menu-label-group">
                                                        <span className="menu-label">{option.label}</span>
                                                        {option.desc ? <span className="menu-desc">{option.desc}</span> : null}
                                                    </div>
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        ) : null}
                    </>
                )}

                {/* Memory source filter — one entry row, full picker lives in a bottom sheet */}
                <p className="menu-group-desc mx-2">记忆来源</p>
                <div className="menu-group">
                    <button type="button" className="menu-item" onClick={() => setSourcePickerOpen(true)}>
                        <MemorySettingsIcon icon={Filter} color={BINDING_ACCENTS.memory} />
                        <div className="menu-label-group">
                            <span className="menu-label">记忆来源</span>
                            <span className="menu-desc">选择哪些内容参与记忆</span>
                        </div>
                        <div className="menu-right">
                            <span className="menu-desc mr-1">{disabledSourceCount === 0 ? "全部开启" : `已关闭 ${disabledSourceCount} 项`}</span>
                            <ChevronRight size={16} />
                        </div>
                    </button>
                </div>

                {sourcePickerOpen ? (
                    <div className="modal-overlay modal-overlay-bottom" data-ui="modal" onClick={() => setSourcePickerOpen(false)}>
                        <div className="modal-sheet memory-source-sheet" data-ui="modal-sheet" onClick={event => event.stopPropagation()}>
                            <div className="modal-header" data-ui="modal-header">
                                <span style={{ width: 28 }} />
                                <h3 className="modal-title">记忆来源</h3>
                                <button className="modal-header-btn modal-header-btn-muted" onClick={() => setSourcePickerOpen(false)}><X size={18} /></button>
                            </div>
                            <div className="modal-body modal-body-tight" data-ui="modal-body">
                                <div className="memory-source-chips" style={{ "--chip-accent": BINDING_ACCENTS.memory } as CSSProperties}>
                                    {MEMORY_SOURCE_OPTIONS.map(source => {
                                        const allowed = config.shortTermAllowedSources ?? {};
                                        const isChecked = allowed[source.key] !== false;
                                        return (
                                            <button
                                                key={source.key}
                                                type="button"
                                                className="memory-source-chip"
                                                data-off={isChecked ? undefined : ""}
                                                aria-pressed={isChecked}
                                                onClick={() => {
                                                    const next = {
                                                        ...config,
                                                        shortTermAllowedSources: { ...allowed, [source.key]: !isChecked },
                                                    };
                                                    setConfig(next);
                                                    saveMemoryConfig(next);
                                                }}
                                            >
                                                {source.label}
                                            </button>
                                        );
                                    })}
                                </div>
                            </div>
                        </div>
                    </div>
                ) : null}

                {/* Feature toggles */}
                <p className="menu-group-desc mx-2">自动化</p>
                <div className="menu-group">
                    <div className="menu-item">
                        <MemorySettingsIcon icon={Clock} color={BINDING_ACCENTS.memory} />
                        <div className="menu-label-group">
                            <span className="menu-label">长期记忆自动总结</span>
                            <span className="menu-desc">按所选模式将新材料整理为长期记忆</span>
                        </div>
                        <div className="menu-right">
                            <Toggle checked={config.autoSummarizeEnabled ?? true} onChange={(v) => {
                                const next = { ...config, autoSummarizeEnabled: v };
                                setConfig(next);
                                saveMemoryConfig(next);
                            }} />
                        </div>
                    </div>
                    <div className="menu-item">
                        <MemorySettingsIcon icon={Clock} color={BINDING_ACCENTS.memory} />
                        <div className="menu-label-group">
                            <span className="menu-label">长期整理方式</span>
                            <span className="menu-desc">{!config.autoSummarizeEnabled ? "自动总结已关闭，仍可手动接续" : config.summarizationMode === "time" ? "三天后优先在聊天空档整理，第四天起在可用时检查" : "沿用原有事件计数与间隔"}</span>
                        </div>
                        <div className="menu-right">
                            <select aria-label="长期记忆整理方式" className="ui-select ts-12" value={config.summarizationMode || "events"} onChange={e => {
                                const next = { ...config, summarizationMode: e.target.value as "events" | "time" };
                                setEditingPrompt(null); setConfig(next); saveMemoryConfig(next);
                            }}>
                                <option value="events">按事件</option><option value="time">按时间</option>
                            </select>
                        </div>
                    </div>
                    <div className="menu-item">
                        <MemorySettingsIcon icon={Brain} color={BINDING_ACCENTS.embedding} />
                        <div className="menu-label-group">
                            <span className="menu-label">核心记忆自动总结</span>
                            <span className="menu-desc">每隔一定条数长期记忆，自动整理为核心记忆</span>
                        </div>
                        <div className="menu-right">
                            <Toggle checked={config.autoBuildCoreEnabled ?? true} onChange={(v) => {
                                const next = { ...config, autoBuildCoreEnabled: v };
                                setConfig(next);
                                saveMemoryConfig(next);
                            }} />
                        </div>
                    </div>
                    <div className="menu-item">
                        <MemorySettingsIcon icon={Search} color={BINDING_ACCENTS.embedding} />
                        <div className="menu-label-group">
                            <span className="menu-label">向量召回</span>
                            <span className="menu-desc">长期记忆超出预算时，通过 embedding 按相关性检索</span>
                        </div>
                        <div className="menu-right">
                            <Toggle checked={config.vectorRecallEnabled ?? true} onChange={(v) => {
                                const next = { ...config, vectorRecallEnabled: v };
                                setConfig(next);
                                saveMemoryConfig(next);
                            }} />
                        </div>
                    </div>
                    {selectedCharId && <VectorCoverage key={selectedCharId} characterId={selectedCharId}
                        entries={longTermEntries} name={selectedChar?.name || "当前角色"} enabled={config.vectorRecallEnabled} />}
                    {!selectedCharId && <p className="menu-desc px-6 py-3">从角色记忆详情进入设置，可查看并补齐长期记忆向量。</p>}
                </div>

                {/* Token budget sliders */}
                <p className="menu-group-desc mx-2">控制截断量</p>
                <div className="menu-group">
                    <MemorySettingsSliderItem
                        icon={Users}
                        color={BINDING_ACCENTS.voice}
                        label="线上短期记忆＋最近上下文"
                        desc="线上私聊、群聊及其他功能的近期上下文总预算"
                        value={config.shortTermTokenBudget}
                        min={MEMORY_TOKEN_BUDGET_MIN.shortTermTokenBudget}
                        max={MEMORY_TOKEN_BUDGET_MAX}
                        step={MEMORY_TOKEN_BUDGET_STEP.shortTermTokenBudget}
                        onChange={value => saveBudget("shortTermTokenBudget", value)}
                    />
                    <MemorySettingsSliderItem
                        icon={Users}
                        color={BINDING_ACCENTS.voice}
                        label="线下短期记忆＋最近上下文"
                        desc="线下私聊和群聊的近期上下文总预算；长篇内容可单独调高"
                        value={config.shortTermOfflineTokenBudget ?? config.shortTermTokenBudget}
                        min={MEMORY_TOKEN_BUDGET_MIN.shortTermOfflineTokenBudget}
                        max={MEMORY_TOKEN_BUDGET_MAX}
                        step={MEMORY_TOKEN_BUDGET_STEP.shortTermOfflineTokenBudget}
                        onChange={value => saveBudget("shortTermOfflineTokenBudget", value)}
                    />
                    <MemorySettingsSliderItem
                        icon={Archive}
                        color={BINDING_ACCENTS.memory}
                        label="长期记忆"
                        desc="总结记忆注入量"
                        value={config.longTermTokenBudget}
                        min={MEMORY_TOKEN_BUDGET_MIN.longTermTokenBudget}
                        max={MEMORY_TOKEN_BUDGET_MAX}
                        step={MEMORY_TOKEN_BUDGET_STEP.longTermTokenBudget}
                        onChange={value => saveBudget("longTermTokenBudget", value)}
                    />
                    <MemorySettingsSliderItem
                        icon={Brain}
                        color={BINDING_ACCENTS.embedding}
                        label="核心记忆"
                        desc="高优先级里程碑注入量"
                        value={config.coreMemoryTokenBudget}
                        min={MEMORY_TOKEN_BUDGET_MIN.coreMemoryTokenBudget}
                        max={MEMORY_TOKEN_BUDGET_MAX}
                        step={MEMORY_TOKEN_BUDGET_STEP.coreMemoryTokenBudget}
                        onChange={value => saveBudget("coreMemoryTokenBudget", value)}
                    />
                </div>

                <p className="menu-group-desc mx-2">缓存与写入</p>
                <HistoryOptions config={config} save={next => { setConfig(next); saveMemoryConfig(next); }} />
                <ObReviewList characters={characters} />

                {/* Summarization interval */}
                <p className="menu-group-desc mx-2">自动总结间隔</p>
                <div className="menu-group">
                    {config.summarizationMode !== "time" && <MemorySettingsSliderItem
                        icon={Clock}
                        color={BINDING_ACCENTS.api}
                        label="总结间隔"
                        desc="每 N 条事件自动触发总结"
                        value={config.summarizationEventInterval ?? 50}
                        min={10}
                        max={200}
                        step={10}
                        onChange={saveInterval}
                    />}
                    <MemorySettingsSliderItem
                        icon={Brain}
                        color={BINDING_ACCENTS.embedding}
                        label="核心记忆总结间隔"
                        desc="每 N 条长期记忆自动触发核心记忆总结"
                        value={config.coreSummarizationInterval ?? 5}
                        min={1}
                        max={20}
                        step={1}
                        onChange={saveCoreInterval}
                    />
                </div>

                {/* Summarization Prompt Editor */}
                <p className="menu-group-desc mx-2">长期记忆提示词</p>
                <div className="menu-group">
                    <div className="menu-item">
                        <MemorySettingsIcon icon={FileText} color={BINDING_ACCENTS.preset} />
                        <div className="menu-label-group">
                            <span className="menu-label">长期记忆总结提示词</span>
                            <span className="menu-desc">
                                变量：{"{{char}}"} 角色、{"{{earliest}}"} 起始时间、{"{{latest}}"} 结束时间、{"{{events}}"} 记录集合
                            </span>
                        </div>
                        {!isDefault && <div className="menu-right"><button onClick={handleResetPrompt} className="menu-label menu-label-danger ts-12 underline">恢复默认</button></div>}
                    </div>
                    <div className="px-4 pb-4 flex flex-col gap-3">
                        <p className="menu-desc">所有角色共用。恢复默认会回到 Float 最初的长期记忆提示词。</p>
                        <textarea
                            value={currentPrompt}
                            onChange={e => setEditingPrompt(e.target.value)}
                            className="ui-textarea w-full min-h-[200px] ts-14 leading-relaxed resize-y"
                        />
                        {isModified && (
                            <button
                                onClick={handleSavePrompt}
                                className="ui-btn ui-btn-primary p-2.5 w-full"
                            >
                                <Zap size={14} className="mr-1.5" /> 保存提词配置
                            </button>
                        )}
                    </div>
                </div>

                <p className="menu-group-desc mx-2">核心记忆提示词</p>
                <div className="menu-group">
                    <div className="menu-item">
                        <MemorySettingsIcon icon={FileText} color={BINDING_ACCENTS.embedding} />
                        <div className="menu-label-group">
                            <span className="menu-label">核心记忆总结提示词</span>
                            <span className="menu-desc">
                                变量：{"{{char}}"} 角色、{"{{earliest}}"} 起始时间、{"{{latest}}"} 结束时间、{"{{events}}"} 长期记忆集合
                            </span>
                        </div>
                        {!isCoreDefault && (
                            <div className="menu-right">
                                <button onClick={handleResetCorePrompt} className="menu-label menu-label-danger ts-12 underline">
                                    恢复默认
                                </button>
                            </div>
                        )}
                    </div>
                    <div className="px-4 pb-4 flex flex-col gap-3">
                        <textarea
                            value={currentCorePrompt}
                            onChange={e => setEditingCorePrompt(e.target.value)}
                            className="ui-textarea w-full min-h-[200px] ts-14 leading-relaxed resize-y"
                        />
                        {isCoreModified && (
                            <button
                                onClick={handleSaveCorePrompt}
                                className="ui-btn ui-btn-primary p-2.5 w-full"
                            >
                                <Archive size={14} className="mr-1.5" /> 保存核心记忆提词配置
                            </button>
                        )}
                    </div>
                </div>
            </div>
        );
    }

    // ── Character List View ──
    return (
        <div className="mem-picker">
            <div className="mem-picker-card">
                <p className="mem-picker-cover-title">Every moment we shared becomes a timeless memory</p>
                <div className="mem-picker-divider"><span>✦</span></div>
                <div className="mem-picker-cover-wrap">
                    {"MEMORY".split("").map((ch, i) => (
                        <span key={i} className={`mem-picker-cover-letter mem-picker-letter-${i}`}>{ch}</span>
                    ))}
                    <div className="mem-picker-cover-clip">
                        {(() => {
                            const coverSrc = pickedCharId
                                ? (characters.find(c => c.character.id === pickedCharId)?.character.avatar || "")
                                : (resolveUserIdentity()?.avatarUrl || "");
                            return coverSrc ? (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img
                                    src={coverSrc}
                                    alt=""
                                    className="mem-picker-cover"
                                    draggable={false}
                                />
                            ) : null;
                        })()}
                    </div>
                </div>

                <div className="mem-picker-body">
                    <p className="mem-picker-prompt">
                        你想查看谁的记忆呢？<br />
                        <span className="mem-picker-hint">点击TA的卡片查看吧</span>
                    </p>

                    <div className="mem-picker-chips">
                        {characters.map(({ character }) => (
                            <button
                                key={character.id}
                                className="ui-chip"
                                {...(pickedCharId === character.id ? { "data-selected": "" } : {})}
                                onClick={() => setPickedCharId(pickedCharId === character.id ? null : character.id)}
                            >
                                {character.name}
                            </button>
                        ))}
                    </div>

                    <div className="mem-picker-tear">
                        <div className="mem-picker-tear-line"><span>✦</span></div>
                    </div>

                    <div className="mem-picker-action">
                        <button
                            className="ui-chip ui-chip-lg"
                            {...(pickedCharId ? { "data-selected": "" } : {})}
                            onClick={() => pickedCharId && handleSelectChar(loadCharacters().find(c => c.id === pickedCharId)!)}
                        >
                            查看TA的记忆
                        </button>
                    </div>

                    <div className="mem-picker-footer">
                        <span>OBSERVER · 记忆观察员</span>
                        <span>{characters.length} PROFILES · {characters.reduce((s, c) => s + c.shortTermCount + c.coreCount + c.longTermCount, 0)} RECORDS</span>
                        <span>{new Date().toLocaleDateString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit" })}</span>
                    </div>
                </div>
            </div>
        </div>
    );
}
