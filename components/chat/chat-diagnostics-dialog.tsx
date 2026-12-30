"use client";

import { Bell, ChevronDown, ChevronUp, Database, ImageIcon, ListChecks, MessagesSquare, Wrench } from "lucide-react";
import { useEffect, useLayoutEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { diagnosticsForMessage, isUnreadProactiveFailure, loadChatDiagnostics, markProactiveFailuresSeen, type ChatDiagnostic, type DiagnosticMessageTarget, type DiagnosticMode } from "@/lib/chat-diagnostic-trace";
import { getCacheDiagnostics, getOpusLedger } from "@/lib/cache-diagnostics";
import { photoLogs, clearPhotoLogs } from "@/lib/moment-photo-log";
import { imageDiagnosticWriteFailed } from "@/lib/image-diagnostics";
import { loadMcpDiagnostics, type McpDiagnostic } from "@/lib/mcp-diagnostics";
import { readPhotoDiagnostics } from "@/lib/moment-photo";
import type { ImageDiagnostic, ImageDiagnosticTarget } from "@/lib/image-diagnostics";
import { CacheDiagnosticsPanel } from "./cache-diagnostics-panel";
import { failedStep, linkedRetry, roundIssues, unresolvedImages } from "@/lib/diagnostic-issues";
import { MemoryDetail, RequestDiagnosticDetail } from "./request-diagnostic-detail";
import { ApiLogEntry } from "./api-log-entry";
import { getApiLogs } from "@/lib/api-log-store";
import { loadCharacters } from "@/lib/character-storage";
import { isToolAnomaly, loadObRetryTasks, loadMomentPostTasks, loadCalendarTasks, loadBackupTasks, type BackupTask, type CalendarTask, type MomentPostTask } from "@/lib/chat-diagnostic-trace";
import { backupResult } from "@/lib/backup-diagnostics";
import { pendingObTasks, type ObRetryTask } from "@/lib/ob-write-guard";

function toolName(step: ChatDiagnostic["steps"][number]) {
    return step.ob ? "OB " + step.ob.name : step.toolName || (step.toolKind && toolLabels[step.toolKind]) || (step.mcpErrors?.length ? "MCP 工具" : "工具");
}

function contextLine(label: string | undefined, at: number) {
    return <span className="block chat-diagnostic-meta">{label && label + " · "}{new Date(at).toLocaleString(undefined,
        { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })}</span>;
}

const postLabels = {
    preparation_failed: "未能准备发帖", request_failed: "模型请求失败", invalid: "未解析到有效内容",
    duplicate: "重复内容，已跳过", storage_failed: "保存帖子失败", published: "已发布",
};
const retryLabels = { waiting: "等待前台重试", blocked: "已有相似成功记录，已拦截", unknown: "已取出，写入结果未确认",
    failed: "重试失败", complete: "重试成功", unavailable: "服务或工具不可用，未发送" };
const obLabels = { blocked: "已有相似成功记录，已拦截", existing: "已在重试队列", queued: "未发出，已安排重试",
    unknown: "写入结果未确认", failed: "调用失败", complete: "完成", cancelled: "已取消" };

const labels: Record<string, string> = {
    unconfirmed: "结果未确认", pending: "进行中或页面已中断", complete: "完成", failed: "失败", cancelled: "已取消",
    partial: "部分失败", network_error: "网络错误", interrupted: "响应中断",
    http_error: "响应报错", empty: "无响应体", diagnostic_limit: "超过用量读取上限", skipped: "未提交",
    no_output: "未产出回复",
};
const toolLabels = {
    internal: "内置工具", rest: "HTTP 工具", mcp: "MCP 工具", composite: "组合工具",
    custom_app: "应用工具", loader: "展开工具说明", unknown: "未识别工具",
};

type RoundSection = "cache" | "tools" | "requests" | "proactive";
type Section = RoundSection | "images" | "background";
const proactiveLabels = { followup: "追发", idle_wake: "长时间未回复" };
const proactiveApiLabels = { inherit: "沿用私聊 API 与缓存", off: "沿用私聊 API，停用 Float 缓存策略", independent: "独立 API" };

function toolAlert(steps: ChatDiagnostic["steps"]) {
    const codes = new Set(steps.flatMap(step => step.mcpErrors ?? []));
    const alerts: string[] = [];
    if (codes.size) alerts.push("HTTP " + [...codes].join("、"));
    if (steps.some(step => step.ob?.state === "unknown")) alerts.push("写入未确认");
    if (steps.some(step => !step.mcpErrors?.length && isToolAnomaly(step) && step.ob?.state !== "unknown")) {
        alerts.push("工具失败");
    }
    return alerts.length ? <span className="font-normal text-[var(--c-danger)]">{alerts.join(" · ")}</span> : null;
}

function requestAlert(steps: ChatDiagnostic["steps"]) {
    const codes = new Set(steps.flatMap(step => step.http !== undefined && step.http >= 400 ? [step.http] : []));
    return codes.size ? <span className="font-normal text-[var(--c-danger)]">HTTP {[...codes].join("、")}</span> : null;
}

const sectionIcons = { cache: Database, requests: MessagesSquare, tools: Wrench, background: ListChecks, images: ImageIcon, proactive: Bell };

function DiagnosticSection({ section, title, count, standaloneCount, expanded, hasUnreadFailure, onToggle, children }: {
    section: Section;
    title: string;
    count?: number;
    standaloneCount?: number;
    expanded: boolean;
    hasUnreadFailure?: boolean;
    onToggle: () => void;
    children: ReactNode;
}) {
    const contentId = useId();
    const Icon = sectionIcons[section];
    return (
        <div className="menu-group chat-diagnostics-section">
            <button type="button" className="menu-item chat-diagnostics-section-toggle" aria-expanded={expanded}
                aria-controls={contentId} onClick={onToggle}>
                <span className="menu-icon" aria-hidden="true"><Icon size={17} /></span>
                <span className="menu-label-group"><span className="menu-label">{title}</span></span>
                {hasUnreadFailure && <span className="chat-diagnostics-failure-badge" role="img" aria-label="未查看的失败">!</span>}
                {count !== undefined && <span className="chat-diagnostics-section-count">
                    {count || !standaloneCount ? <>{count} {section === "images" ? "次尝试" : section === "background" ? "项" : "轮"}</> : null}
                    {!!standaloneCount && <>{count ? " · " : ""}{standaloneCount} 条独立错误</>}
                </span>}
                <span className="menu-right" aria-hidden="true">{expanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}</span>
            </button>
            <div id={contentId} className="chat-diagnostics-section-content" hidden={!expanded}>
                {expanded && children}
            </div>
        </div>
    );
}

function LegacyPhotoLogs() {
    const [rows, setRows] = useState(() => {
        try { return photoLogs().reverse(); } catch { return null; }
    });
    const [failed, setFailed] = useState(false);
    if (rows?.length === 0) return null;
    return <details className="chat-diagnostics-entry">
        <summary>旧版朋友圈配图记录{rows ? " · " + rows.length + " 条" : "读取失败"}</summary>
        <p>可能与上方记录重复，不计入尝试次数。收到响应头不代表已出图。</p>
        {rows?.map((row, i) => <details key={i}>
            <summary>{new Date(row.time).toLocaleString()} · {row.manual ? "手动" : "自动"}</summary>
            <p>{row.steps.join(" → ")}</p>
        </details>)}
        <button type="button" className="ui-btn" onClick={() => {
            try { clearPhotoLogs(); setRows([]); } catch { setFailed(true); }
        }}>仅清除旧版配图记录</button>
        {failed && <p role="alert">清除失败，请检查浏览器存储权限。</p>}
    </details>;
}

const mcpHints: Record<string, string> = {
    expired: "响应提示可能已过期（expired）", invalid_token: "Token 无效（invalid_token）",
    session: "包含会话提示", "应用登录提示": "应用登录提示",
};

function mcpMethod(error: McpDiagnostic) {
    if (error.method === "initialize") return "初始化";
    if (error.method === "tools/list") return "获取工具列表";
    if (error.method === "tools/call" && typeof error.tool === "string" && error.tool.trim()) return error.tool;
    return error.method;
}

function McpEvidence({ error }: { error: McpDiagnostic }) {
    return <div>
        HTTP {error.status} · <bdi className="break-all">{mcpMethod(error)}</bdi> · {error.path} · 鉴权头{error.authorizationPresent ? "有" : "无"}
        {" · "}会话头{error.sessionPresent ? "有" : "无"} · 响应类型 {error.responseType}
        {" · "}授权挑战{error.challenge ? "有" : "无"}
        {error.proxyStage && " · " + error.proxyStage}
        {Object.entries(mcpHints).map(([key, hint]) => Array.isArray(error.hints) && error.hints.includes(key) && <p key={key}>{hint}</p>)}
    </div>;
}

export function ChatDiagnosticsDialog({ inline = false, away = false, sessionId, mode, messageId, onlyAnomalies = true, onAnomalyFilterChange, onClose, onJump, onJumpToSession, canOpenProactiveSession, exists, sessionLabel, imageTarget, onImageJump, imageExists }: {
    inline?: boolean;
    away?: boolean;
    sessionId?: string;
    mode?: DiagnosticMode;
    messageId?: string;
    onlyAnomalies?: boolean;
    onAnomalyFilterChange?: (onlyAnomalies: boolean) => void;
    onClose: () => void;
    onJump: (target: DiagnosticMessageTarget) => void;
    onJumpToSession?: (round: ChatDiagnostic) => void;
    canOpenProactiveSession?: (round: ChatDiagnostic) => boolean;
    exists: (target: DiagnosticMessageTarget) => boolean;
    sessionLabel?: (id: string, round?: ChatDiagnostic) => string;
    imageTarget?: ImageDiagnosticTarget;
    onImageJump?: (target: ImageDiagnosticTarget) => void;
    imageExists?: (target: ImageDiagnosticTarget) => boolean;
}) {
    const titleId = useId();
    const overlay = useRef<HTMLDivElement>(null);
    const closeButton = useRef<HTMLButtonElement>(null);
    const recordsBody = useRef<HTMLDivElement>(null);
    const clearRoundFilter = useRef<HTMLButtonElement>(null);
    const [rounds, setRounds] = useState<ChatDiagnostic[]>();
    const [images, setImages] = useState<ImageDiagnostic[]>([]);
    const [tasks, setTasks] = useState<ObRetryTask[]>([]);
    const [posts, setPosts] = useState<MomentPostTask[]>([]);
    const [calendar, setCalendar] = useState<CalendarTask[]>([]);
    const [backups, setBackups] = useState<BackupTask[]>([]);
    const [focusedTask, setFocusedTask] = useState<string>();
    const [logRequest, setLogRequest] = useState<string>();
    const logTrigger = useRef<HTMLElement | null>(null);
    const log = logRequest ? getApiLogs().find(item => item.diagnosticRequestId === logRequest) : undefined;
    const returnFromLog = () => {
        setLogRequest(undefined);
        requestAnimationFrame(() => logTrigger.current?.focus({ preventScroll: true }));
    };
    const [unavailable, setUnavailable] = useState<string[]>([]);
    const [cacheFocus, setCacheFocus] = useState<string>();
    const [selectedRoundId, setSelectedRoundId] = useState<string | undefined>();
    const [selectedRequestId, setSelectedRequestId] = useState<string | undefined>();
    const [expandedSection, setExpandedSection] = useState<Section | null>(imageTarget ? "images" : null);
    const globalView = !sessionId && !imageTarget;
    const [returnNotice, setReturnNotice] = useState("");
    type Bookmark = { section: Section | null; id: string; scroll: number; button: HTMLButtonElement };
    const lastAction = useRef<Bookmark | null>(null);
    const beforeRound = useRef<Bookmark | null>(null);
    const beforeJump = useRef<Bookmark | null>(null);
    const restoring = useRef<Bookmark | null>(null);
    useLayoutEffect(() => {
        if (away) {
            beforeJump.current = lastAction.current;
            return;
        }
        const saved = beforeJump.current ?? restoring.current;
        const body = recordsBody.current;
        if (!saved || !body) return;
        beforeJump.current = restoring.current = null;
        const row = Array.from(body.querySelectorAll<HTMLDetailsElement>("details[data-record]"))
            .find(node => node.dataset.record === saved.id);
        if (row) {
            for (let node: HTMLDetailsElement | null = row; node; node = node.parentElement?.closest("details") ?? null) node.open = true;
        } else {
            setReturnNotice("原诊断记录已过期或不可用。");
        }
        const button = saved.button.isConnected ? saved.button :
            Array.from(row?.querySelectorAll("button") ?? []).find(item => item.textContent === saved.button.textContent);
        const focus = button ?? row?.querySelector("summary") ?? body.querySelector<HTMLElement>('[aria-expanded="true"]') ?? body;
        focus.focus({ preventScroll: true });
        body.scrollTop = saved.scroll;
        if (row) focus.scrollIntoView({ block: "nearest" });
    }, [away, selectedRoundId]);
    // Reset before the cache panel's effect focuses the requested entry.
    useLayoutEffect(() => {
        if (!selectedRoundId) return;
        beforeRound.current = lastAction.current;
        if (recordsBody.current) recordsBody.current.scrollTop = 0;
        clearRoundFilter.current?.focus({ preventScroll: true });
    }, [selectedRoundId]);
    useEffect(() => {
        if (inline) return;
        const previousFocus = document.activeElement;
        closeButton.current?.focus({ preventScroll: true });
        return () => {
            if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
                previousFocus.focus({ preventScroll: true });
            }
        };
    }, [inline]);
    useEffect(() => {
        const layer = overlay.current;
        if (!layer) return;
        const viewport = window.visualViewport;
        const fitVisibleArea = () => {
            const rect = layer.getBoundingClientRect();
            if (!rect.width || !rect.height) return;
            const scaleX = rect.width / layer.offsetWidth;
            const scaleY = rect.height / layer.offsetHeight;
            const left = viewport?.offsetLeft ?? 0;
            const top = viewport?.offsetTop ?? 0;
            const right = left + (viewport?.width ?? window.innerWidth);
            const bottom = top + (viewport?.height ?? window.innerHeight);
            layer.style.setProperty("--diagnostics-clip-top", `${Math.max(0, top - rect.top) / scaleY}px`);
            layer.style.setProperty("--diagnostics-clip-right", `${Math.max(0, rect.right - right) / scaleX}px`);
            layer.style.setProperty("--diagnostics-clip-bottom", `${Math.max(0, rect.bottom - bottom) / scaleY}px`);
            layer.style.setProperty("--diagnostics-clip-left", `${Math.max(0, left - rect.left) / scaleX}px`);
        };
        fitVisibleArea();
        const observer = new ResizeObserver(fitVisibleArea);
        observer.observe(layer);
        window.addEventListener("resize", fitVisibleArea);
        window.addEventListener("scroll", fitVisibleArea, true);
        viewport?.addEventListener("resize", fitVisibleArea);
        viewport?.addEventListener("scroll", fitVisibleArea);
        return () => {
            observer.disconnect();
            window.removeEventListener("resize", fitVisibleArea);
            window.removeEventListener("scroll", fitVisibleArea, true);
            viewport?.removeEventListener("resize", fitVisibleArea);
            viewport?.removeEventListener("scroll", fitVisibleArea);
        };
    }, []);
    useEffect(() => {
        let active = true;
        let firstLoad = true;
        const refresh = () => {
            const failures: string[] = [];
            const read = async <T,>(source: string, load: () => Promise<T[]>): Promise<T[]> => {
                try { return await load(); }
                catch { failures.push(source); return []; }
            };
            void Promise.all([
                imageTarget ? [] : read("聊天轮次", () => loadChatDiagnostics(sessionId)),
                read("图片生成", () => readPhotoDiagnostics(imageTarget)),
                imageTarget ? [] : read("OB 重试", loadObRetryTasks),
                globalView ? read("朋友圈发帖", loadMomentPostTasks) : [],
                globalView ? read("日历更新", loadCalendarTasks) : [],
                globalView ? read("本地备份", loadBackupTasks) : [],
            ]).then(([rows, imageRows, saved, postRows, calendarRows, backupRows]) => {
                if (!active) return;
                const matched = mode ? diagnosticsForMessage(rows, mode, messageId) : rows;
                const roundIds = new Set(matched.map(round => round.id));
                const byId = new Map(saved.map(task => [task.id, task]));
                for (const task of pendingObTasks()) if (!byId.has(task.id)) byId.set(task.id, task);
                setTasks([...byId.values()].filter(task => !sessionId || (task.source && roundIds.has(task.source.roundId)) ||
                    matched.some(round => round.steps.some(step => step.ob?.retryId === task.id))).sort((a,b) => b.due - a.due));
                setPosts(postRows.reverse());
                setCalendar(calendarRows.reverse());
                setBackups(backupRows.reverse());
                if (firstLoad && messageId && !imageTarget) {
                    const failed = matched.flatMap(round => round.steps).find(failedStep);
                    const failedImage = unresolvedImages(imageRows.filter(img => img.kind === "chat" && img.sessionId === sessionId &&
                        (img.objectId === messageId || (!!img.roundId && roundIds.has(img.roundId)))))[0];
                    const missingImage = imageDiagnosticWriteFailed({ sessionId, messageId, rounds: matched });
                    setExpandedSection(failed?.kind === "tool" ? "tools" : !failed && (failedImage || missingImage) ? "images" : "requests");
                    setSelectedRequestId(failed?.id ?? failedImage?.id ?? matched[0]?.steps.find(step => step.kind === "request")?.id);
                }
                firstLoad = false;
                setRounds(matched);
                setImages(!sessionId ? imageRows : imageRows.filter(row =>
                    row.kind === "chat" && row.sessionId === sessionId &&
                    (row.objectId === messageId || (row.roundId !== undefined && roundIds.has(row.roundId)))));
                setUnavailable(failures);
            }).catch(() => { if (active) setUnavailable(["本地诊断"]); });
        };
        refresh();
        const interval = window.setInterval(refresh, 2000);
        return () => { active = false; window.clearInterval(interval); };
    }, [sessionId, mode, messageId, imageTarget]);
    const cache = getCacheDiagnostics();
    const mcpErrors = loadMcpDiagnostics().filter(error => error && Number.isInteger(error.status));
    const unfiltered = globalView && !selectedRoundId;
    const standalone = unfiltered ? mcpErrors.filter(error => !error.toolStepId ||
        !rounds?.some(round => round.steps.some(step => step.kind === "tool" && step.id === error.toolStepId))).reverse() : [];
    const standaloneEvents = standalone.map((error, i) => ({
        at: Date.parse(error.time),
        node: <details className="chat-diagnostics-entry" key={"mcp-" + error.time + i}>
            <summary><span className="font-normal text-[var(--c-danger)]">HTTP {error.status}</span> · MCP · <bdi className="break-all">{mcpMethod(error)}</bdi> · {new Date(error.time).toLocaleString()}</summary>
            <McpEvidence error={error} />
        </details>,
    }));
    const selectedRound = rounds?.find(round => round.id === selectedRoundId);
    const showAnomalies = globalView && onlyAnomalies && !selectedRoundId;
    const visibleRounds = rounds?.filter(round => !selectedRoundId || round.id === selectedRoundId);
    const visibleTasks = tasks.filter(task => selectedRoundId
        ? task.source?.roundId === selectedRoundId || selectedRound?.steps.some(step => step.ob?.retryId === task.id)
        : !showAnomalies || task.state === "failed" || task.state === "unknown" || task.state === "unavailable");
    const visiblePosts = !globalView || selectedRoundId ? [] : posts.filter(post =>
        !showAnomalies || (post.state !== "published" && post.state !== "duplicate"));
    const unconfirmed = (task: CalendarTask) => task.state === "running" && Date.now() - task.at > 15 * 60000;
    const visibleCalendar = !globalView || selectedRoundId ? [] : calendar.filter(task =>
        !showAnomalies || unconfirmed(task) || ["failed", "invalid", "missing_api"].includes(task.state));
    const visibleBackups = !globalView || selectedRoundId ? [] : backups.filter(task =>
        !showAnomalies || (task.state === "running" ? Date.now() - task.at > 60000 : task.state !== "returned"));
    const backgroundCount = visibleTasks.length + visiblePosts.length + visibleCalendar.length + visibleBackups.length;
    const imageWriteFailed = imageDiagnosticWriteFailed(unfiltered ? undefined :
        { imageTarget, sessionId, messageId, rounds: visibleRounds });
    const visibleImages = images.filter(image => !selectedRoundId || image.roundId === selectedRoundId);
    const billed = new Set(getOpusLedger().flatMap(group => group.entries.map(item => item.id)));
    const snapshots = new Map(cache.snapshots.map(snapshot => [snapshot.id, snapshot]));
    const stepsInSection = (round: ChatDiagnostic, section: RoundSection) =>
        section === "proactive" ? [] : round.steps.filter(step => section === "tools"
            ? step.kind === "tool" : step.kind === "request");
    const roundsInSection = (section: RoundSection) => visibleRounds?.filter(round =>
        section === "proactive" ? !!round.proactive
            : (section === "requests" && !round.steps.some(step => step.kind === "request")) || stepsInSection(round, section).length > 0) ?? [];
    const unreadProactiveFailures = new Set(roundsInSection("proactive").filter(isUnreadProactiveFailure).map(round => round.id));
    const markVisibleFailuresSeen = (ids: Set<string>) => {
        if (!ids.size) return;
        void markProactiveFailuresSeen([...ids]).then(() => {
            setRounds(current => current?.map(round => ids.has(round.id)
                ? { ...round, proactiveFailureSeen: true } : round));
        }).catch(() => undefined);
    };
    const toggleSection = (section: Section) => {
        setFocusedTask(undefined);
        setCacheFocus(undefined);
        setExpandedSection(current => current === section ? null : section);
    };
    const openRequestSection = (section: RoundSection, roundId: string, requestId: string) => {
        if (globalView) setSelectedRoundId(roundId);
        setCacheFocus(section === "cache" ? requestId : undefined);
        setSelectedRequestId(requestId);
        setExpandedSection(section);
    };

    const renderRound = (round: ChatDiagnostic, section: RoundSection, steps = stepsInSection(round, section), issue = false) => {
        const first = steps[0];
        const alert = issue ? (first?.mcpErrors?.length ? toolAlert(steps) : requestAlert(steps))
            : section === "tools" ? toolAlert(steps)
            : section === "requests" || section === "proactive" ? requestAlert(stepsInSection(round, "requests")) : null;
        const costs = steps.filter(step => step.usage?.cost !== undefined);
        const knownCost = costs.reduce((sum, step) => sum + (step.usage?.cost ?? 0), 0);
        const target = (id: string) => ({ sessionId: round.sessionId, mode: round.mode, messageId: id });
        const proactive = round.proactive;
        const failedFollowUp = proactive?.kind === "followup" && round.outcome === "failed";
        const jumpToCharacter = section === "tools" || failedFollowUp;
        const attachments = new Set(round.steps.flatMap(step => step.artifactIds ?? []));
        const outputs = round.outputIds.filter(id => !attachments.has(id));
        const destination = jumpToCharacter ? undefined : [
            ...outputs, ...(round.failureMessageIds ?? []), ...attachments,
            ...(round.mode === "online" && !proactive ? [...round.inputIds].reverse() : []),
        ].find(id => exists(target(id)));
        const numbers = new Map(round.steps.map((step, i) => [step.id, i + 1]));
        const activeRequest = round.steps.find(step => step.id === selectedRequestId);
        const key = issue ? round.id + ":" + (first?.id ?? "round") : round.id;
        const action = section === "tools" && first ? toolName(first) : proactive ? proactiveLabels[proactive.kind] : first ? "模型请求" : "本轮回复";
        const retry = first && linkedRetry(round.id, first, tasks);
        const result = retry ? retryLabels[retry.state]
            : first?.ob?.state === "queued" ? "已安排重试，结果未确认"
            : first?.ob ? obLabels[first.ob.state] : labels[first?.result ?? round.outcome] || "结果未确认";
        return <details key={key} data-record={key} open={(!issue && activeRequest !== undefined) || undefined} className="chat-diagnostics-entry" onToggle={event => {
            if ((section === "proactive" || issue) && event.target === event.currentTarget && event.currentTarget.open && isUnreadProactiveFailure(round)) {
                markVisibleFailuresSeen(new Set([round.id]));
            }
        }}>
            <summary>
                {issue ? <>
                    {first?.ob?.state === "queued" ? <>初次 {alert} · {action} · {result}
                        {retry?.http && <span className="font-normal text-[var(--c-danger)]"> · 重试 HTTP {retry.http}</span>}
                        {retry?.obCode && <span className="font-normal text-[var(--c-danger)]"> · {retry.obCode}</span>}
                    </> : first?.kind === "tool" && first.result === "complete" && alert
                        ? <>{alert} · 最终已完成 · {action}调用期间报错</>
                        : <>{alert && <>{alert} · </>}{action} · {result}</>}
                    {!first?.ob && round.outcome === "complete" && first?.result !== "complete" && " · 本轮已完成"}
                    {isUnreadProactiveFailure(round) && <span className="chat-diagnostics-failure-badge" aria-label="未查看的失败">!</span>}
                    {contextLine(sessionLabel?.(round.sessionId, round), first?.at ?? round.at)}
                </> : <>
                {alert && <>{alert} · </>}
                {sessionLabel && `${sessionLabel(round.sessionId, round)} · ${round.mode === "offline" ? "线下" : "线上"} · `}
                {proactive && `${proactiveLabels[proactive.kind]} · `}
                {new Date(round.at).toLocaleString()}{!alert && ` · ${labels[round.outcome]}`}
                {section === "requests" && proactive?.delivery !== "outbox" && <span className="block chat-diagnostic-meta">{steps.length} 次模型请求
                {costs.length > 0 &&
                    ` · ${costs.length === steps.length ? "报告费用" : "已知费用"} $${knownCost.toFixed(6)}`}</span>}
                </>}
            </summary>
            <div className="my-2 flex flex-wrap items-center gap-x-2 gap-y-1">
                {globalView && !selectedRoundId && <button type="button" className="ui-btn" onClick={() => {
                    setSelectedRoundId(round.id);
                    setExpandedSection(section);
                    setSelectedRequestId(first?.id);
                }}>仅看本轮</button>}
                {jumpToCharacter ? (
                    onJumpToSession && canOpenProactiveSession?.(round) !== false
                        ? <button type="button" className="ui-btn" onClick={() => onJumpToSession(round)}>跳转到该角色</button>
                        : <span>找不到对应的角色会话。</span>
                ) : destination
                    ? <button type="button" className="ui-btn" onClick={() => onJump(target(destination))}>转到该轮</button>
                    : <span>本轮尚无可跳转的消息。</span>}
            </div>
            {(section === "proactive" || issue) && proactive && <div className="space-y-1">
                <p>{proactive.delivery === "local" ? "本机生成" : "离线推送回传，未提供模型请求明细"}</p>
                {proactive.followUpNumber !== undefined && <p>第 {proactive.followUpNumber} 次追发</p>}
                {proactive.silenceSeconds !== undefined && <p>触发时已等待 {proactive.silenceSeconds >= 60
                    ? `${Math.floor(proactive.silenceSeconds / 60)} 分钟` : `${proactive.silenceSeconds} 秒`}</p>}
                {proactive.apiMode && <p>{proactiveApiLabels[proactive.apiMode]}</p>}
                {proactive.delivery === "local" && round.outcome === "failed" && !round.steps.some(step => step.kind === "request") &&
                    <p>在发出模型请求前失败。</p>}
            </div>}
            {section === "requests" && !steps.length && !issue && <p>{proactive?.delivery === "outbox"
                ? "离线推送回传未提供模型请求明细。" : "本轮没有发出模型请求。"}</p>}
            <ul className="space-y-2">
                {steps.map(step => {
                    const snapshot = snapshots.get(step.id);
                    if (section === "cache") return <li key={step.id}>
                        <div>步骤 {numbers.get(step.id)} · 缓存读取 {step.usage?.read ?? "未报告"} · 写入 {step.usage?.write ?? "未报告"}</div>
                        {step.cachePolicy && <div>{step.cachePolicy}</div>}
                    </li>;
                    const errors = section === "tools" ? mcpErrors.filter(item => item.toolStepId === step.id) : [];
                    return <li key={step.id}>
                        {section === "tools" && step.id === selectedRequestId && step.ob && <strong className="block">关联的原工具调用</strong>}
                        {section === "tools" ? toolName(step) : step.consumes?.length ? "工具结果回传" : step.id === round.steps.find(item => item.kind === "request")?.id ? "首次请求" : "后续请求"} · {step.ob ? obLabels[step.ob.state] : labels[step.result ?? "pending"] ?? step.result}
                        {section === "requests" && <details><summary>技术详情</summary>
                            步骤 {numbers.get(step.id)}{step.http !== undefined && " · HTTP " + step.http}
                            {step.elapsed !== undefined && " · " + step.elapsed + " ms"}
                        </details>}
                        {step.sourceId && ` · 来自步骤 ${numbers.get(step.sourceId)}`}
                        {!!step.consumes?.length && ` · 回传步骤 ${step.consumes.map(id => numbers.get(id)).join("、")}`}
                        {section === "requests" && (issue || steps.length > 1) && step.usage?.cost !== undefined && ` · $${step.usage.cost.toFixed(6)}`}
                        {!issue && step.mcpErrors?.map((status, i) => <div key={i}>MCP HTTP {status}</div>)}
                        {errors.length > 0 && <details>
                            <summary>鉴权和代理信息</summary>
                            {errors.map((error, i) => <McpEvidence error={error} key={i} />)}
                        </details>}
                        {step.artifactIds?.map((id, index) => exists(target(id))
                            ? <button key={id} type="button" className="ui-btn" onClick={() => onJump(target(id))}>转到工具附件 {index + 1}</button>
                            : <div key={id}>工具附件已不存在</div>)}
                        {section === "tools" && <details><summary>执行详情</summary>
                            步骤 {numbers.get(step.id)}{step.elapsed !== undefined && " · " + step.elapsed + " ms"}
                            {step.resultLength !== undefined && " · 结果长度 " + step.resultLength + " 字符"}
                        </details>}
                        {section === "requests" && <>
                            {step.cachePolicy && <div>{step.cachePolicy}</div>}
                            <MemoryDetail step={step} />
                            <RequestDiagnosticDetail step={step} snapshot={snapshot} initial={step.id === round.steps.find(item => item.kind === "request")?.id}
                                onOpenLog={trigger => {
                                    logTrigger.current = trigger;
                                    setLogRequest(step.id);
                                }} />
                            {billed.has(step.id) || snapshot ? (
                                <button type="button" className="ui-btn" onClick={() => openRequestSection("cache", round.id, step.id)}>
                                    {billed.has(step.id) ? snapshot ? "查看账单与前缀" : "查看该请求的账单" : "查看该请求的前缀"}
                                </button>
                            ) : step.usage?.read === undefined && step.usage?.write === undefined &&
                                <p>本次未报告缓存用量，未保留快照</p>}
                            {!billed.has(step.id) && (step.usage?.read !== undefined || step.usage?.write !== undefined) &&
                                <p>缓存读取 {step.usage?.read ?? "未报告"} · 写入 {step.usage?.write ?? "未报告"}</p>}
                            {(step.consumes?.length || round.steps.some(item => item.sourceId === step.id)) ? <button type="button" className="ui-btn"
                                onClick={() => openRequestSection("tools", round.id, step.id)}>查看关联工具</button> : null}
                        </>}
                        {section === "tools" && (step.ob?.retryId || step.sourceId) && <div className="flex flex-col items-start pl-4">
                            {step.ob?.retryId && (linkedRetry(round.id, step, tasks)
                                ? <button className="ui-btn" type="button" onClick={() => {
                                    if (globalView) setSelectedRoundId(round.id);
                                    setFocusedTask(step.ob?.retryId);
                                    setExpandedSection("background");
                                }}>查看后台任务</button> : <div>重试记录已过期或不可用。</div>)}
                            {step.sourceId && steps.find(item => item.sourceId === step.sourceId) === step && <button type="button" className="ui-btn"
                                onClick={() => openRequestSection("requests", round.id, step.sourceId!)}>查看发起请求</button>}
                        </div>}
                    </li>;
                })}
            </ul>
        </details>;
    };
    const imageAlert = (image: ImageDiagnostic) => {
        const codes = new Set(image.stages.flatMap(stage => stage.http && stage.http >= 400 ? [stage.http] : []));
        return codes.size ? <span className="font-normal text-[var(--c-danger)]">HTTP {[...codes].join("、")}</span> : null;
    };
    const renderImage = (image: ImageDiagnostic, expanded = false) => {
        const post = image.kind === "moment" ? posts.find(task => task.postId === image.objectId) : undefined;
        const author = post ? loadCharacters().find(c => c.id === post.characterId)?.name :
            image.kind === "chat" ? sessionLabel?.(image.sessionId) : undefined;
        const stages = image.stages.filter(stage => stage.name !== "未完成");
        const reason = stages.slice(-2).map(stage => stage.name).join(" · ");
        const code = imageAlert(image);
        const retryAttempt = images.find(previous => previous.id === image.retryOf)?.attempt;
        return <details key={image.id} data-record={image.id} open={expanded || selectedRequestId === image.id || undefined} className="chat-diagnostics-entry">
            <summary>
                {code && <>{code} · </>}{image.outcome === "unconfirmed" ? "朋友圈 · 配图结果未确认"
                    : (image.kind === "moment" ? "朋友圈配图" : "聊天生图") + " · " + labels[image.outcome]}
                {image.outcome === "failed" && reason && " · " + reason}
                {image.manual && " · 手动生成"}
                {image.retryOf && (retryAttempt ? ` · 重试第 ${retryAttempt} 次` : " · 上次记录已过期")}
                {contextLine(author, image.at)}
            </summary>
            <div className="my-2">第 {image.attempt} 次尝试</div>
            {image.outcome === "unconfirmed" && <p>未收到最终结果。请先核对是否出图或扣费，再决定是否手动重试。</p>}
            {globalView && !selectedRoundId && image.roundId && rounds?.some(round => round.id === image.roundId) &&
                <button type="button" className="ui-btn" onClick={() => {
                    setSelectedRoundId(image.roundId);
                    setExpandedSection("images");
                    setSelectedRequestId(image.id);
                }}>仅看本轮</button>}
            {onImageJump && (imageExists?.(image) !== false
                ? <button type="button" className="ui-btn" onClick={() => onImageJump(image)}>
                    {image.kind === "moment" ? "转到帖子" : "转到图片消息"}
                </button>
                : <p>原{image.kind === "moment" ? "帖子" : "消息"}已不存在。</p>)}
            <ol className="mt-2 list-decimal space-y-1 pl-5">
                {image.stages.map((stage, i) => <li key={i}>
                    {stage.name}{stage.http !== undefined && ` · HTTP ${stage.http}`} · {stage.elapsed} ms
                </li>)}
            </ol>
        </details>;
    };

    const renderBackup = (task: BackupTask) => (
        <details key={task.id} data-record={task.id} className="chat-diagnostics-entry">
            <summary>
                本地备份 · {task.stage} · {backupResult(task)}
                {contextLine(task.bytes === undefined ? task.environment :
                    (task.part ? "第 " + task.part + " 卷" : "完整 ZIP") + " · " + (task.bytes / 1048576).toFixed(2) + " MiB", task.at)}
            </summary>
            {task.error && <p>{task.error}</p>}
            <p>{task.environment}{task.elapsed !== undefined && " · 耗时 " + task.elapsed + " 毫秒"}</p>
            {task.bytes !== undefined && <p>文件大小 {task.bytes.toLocaleString()} 字节</p>}
            {task.waitMs !== undefined && <p>打包后 {(task.waitMs / 1000).toFixed(1)} 秒点击保存</p>}
            {task.active !== undefined && <p>调用时浏览器{task.active ? "检测到" : "未检测到"}用户操作</p>}
            {task.stage === "系统分享" && <p>系统返回值不能证明文件已保存，请在“文件”中核对。</p>}
        </details>
    );

    const renderCalendar = (task: CalendarTask) => {
        const source = { weekly: "每周自主计划", manual: "手动补全", online: "线上私聊", offline: "线下私聊" }[task.trigger];
        const result = {
            running: unconfirmed(task) ? "结果未确认" : "更新中", added: "新增 " + task.count + " 项",
            updated: "已更新 " + task.count + " 项", moved: "已改期", cancelled: "已取消一项", unchanged: "无需变更", protected: "保留已有安排",
            stale: "状态已变化，未写入", invalid: "返回内容未通过校验", failed: "更新失败", missing_api: "未配置可用的日历 API",
        }[task.state];
        const author = loadCharacters().find(c => c.id === task.characterId)?.name || "角色不可用";
        return <details key={task.id} data-record={task.id} className="chat-diagnostics-entry">
            <summary>
                {task.http !== undefined && <span className="font-normal text-[var(--c-danger)]">HTTP {task.http} · </span>}
                日历 · {source} · {result}
                {contextLine(author, task.at)}
            </summary>
            {task.reason && <p>触发原因 · {task.reason}</p>}
            {task.week && <p>周起始日 {task.week}</p>}
            {task.requestId ? <><p>请求编号 {task.requestId}</p>
                <button type="button" className="ui-btn" onClick={event => {
                    logTrigger.current = event.currentTarget;
                    setLogRequest(task.requestId);
                }}>查看日历请求日志</button></> : <p>暂无关联请求日志。</p>}
        </details>;
    };
    const renderPost = (task: MomentPostTask) => {
        const target = task.postId ? { kind: "moment", sessionId: "", objectId: task.postId } as const : undefined;
        const attempts = target ? images.filter(img => img.kind === "moment" && img.objectId === target.objectId) : [];
        const latest = attempts.find(item => item.outcome !== "skipped" && item.outcome !== "cancelled") ?? attempts[0];
        const photoAlert = latest && imageAlert(latest);
        const focus = attempts.find(item => item.outcome === "unconfirmed" || item.outcome === "failed" || item.outcome === "complete") ?? latest;
        const author = loadCharacters().find(c => c.id === task.characterId)?.name || "角色不可用";
        return <details key={task.id} data-record={task.id} className="chat-diagnostics-entry">
            <summary>
                {task.http !== undefined && <span className="font-normal text-[var(--c-danger)]">HTTP {task.http} · </span>}
                {photoAlert && <>{photoAlert} · </>}
                朋友圈 · {task.trigger === "immediate" ? "立即发帖" : "定时发帖"} · {postLabels[task.state]}
                {task.preparationReason === "missing_character" ? " · 找不到联系人对应的角色卡" : task.preparationReason === "missing_api" ? " · 未配置可用 API" : ""}
                {latest && <> · 配图{labels[latest.outcome]}</>}
                {contextLine(author, task.at)}
            </summary>
            {target && (imageExists?.(target) === false ? <p>原帖已删除或不可访问。</p>
                : <button type="button" className="ui-btn" onClick={() => onImageJump?.(target)}>打开原帖</button>)}
            {task.requestId && <p>请求编号 {task.requestId}</p>}
            {task.requestId && <button type="button" className="ui-btn" onClick={event => {
                logTrigger.current = event.currentTarget;
                setLogRequest(task.requestId);
            }}>查看发帖请求日志</button>}
            {latest ? attempts.map(image => renderImage(image, image === focus)) :
                task.photo && <p>暂无配图记录或记录已过期。</p>}
        </details>;
    };
    const renderRetry = (task: ObRetryTask) => {
        const source = task.source;
        const origin = rounds?.find(row => row.id === source?.roundId && row.steps.some(step =>
            step.kind === "tool" && step.id === source?.stepId && step.ob?.retryId === task.id));
        const tool = origin?.steps.find(step => step.id === source?.stepId)?.ob?.name;
        return <details key={task.id} data-record={task.id} className="chat-diagnostics-entry" open={focusedTask === task.id || undefined}>
            <summary>
                {task.http && <span className="font-normal text-[var(--c-danger)]">HTTP {task.http} · </span>}
                {task.obCode && <span className="font-normal text-[var(--c-danger)]">{task.obCode} · </span>}
                OB {tool} · {retryLabels[task.state]}
                {task.reason === "initialization" ? " · 初始化失败，未发出" : task.reason === "interrupted" ? " · 请求中断" :
                    task.state === "failed" && !task.obCode && !task.http ? " · 未记录原因" : ""}
                {contextLine(origin && sessionLabel?.(origin.sessionId, origin), task.finishedAt ?? task.due)}
            </summary>
            <p>计划 {new Date(task.due).toLocaleString()}</p>
            {task.finishedAt && <p>处理结束 {new Date(task.finishedAt).toLocaleString()}</p>}
            {origin && source ? <button type="button" className="ui-btn" onClick={() =>
                openRequestSection("tools", origin.id, source.stepId)}>查看原工具调用</button>
                : <p>{source ? "原工具记录已过期或不在当前范围。" : "未关联原工具调用。"}</p>}
        </details>;
    };
    const renderBackground = (title: string) => {
        if (!globalView && !visibleTasks.length) return null;
        return <DiagnosticSection section="background" key="background" title={title} count={backgroundCount}
            expanded={expandedSection === "background"} onToggle={() => toggleSection("background")}>
            {!backgroundCount && !unavailable.length && <p>暂无记录。</p>}
            {[...visiblePosts.map(task => ({ at: task.at, node: renderPost(task) })),
              ...visibleBackups.map(task => ({ at: task.at, node: renderBackup(task) })),
              ...visibleCalendar.map(task => ({ at: task.at, node: renderCalendar(task) }))]
                .sort((a, b) => b.at - a.at).map(entry => entry.node)}
            {visibleTasks.map(renderRetry)}
        </DiagnosticSection>;
    };

    const renderIssues = () => {
        const merged = new Set<string>();
        const events: { at: number; node: ReactNode }[] = [...standaloneEvents];
        for (const round of visibleRounds ?? []) {
            for (const step of roundIssues(round)) {
                const retry = step && linkedRetry(round.id, step, tasks);
                if (retry) merged.add(retry.id);
                const section = step?.kind === "tool" ? "tools" : !step && round.proactive ? "proactive" : "requests";
                events.push({ at: retry?.finishedAt ?? step?.at ?? round.at, node: renderRound(round, section, step ? [step] : [], true) });
            }
        }
        for (const image of unresolvedImages(images)) events.push({ at: image.at, node: renderImage(image) });
        for (const post of visiblePosts) events.push({ at: post.at, node: renderPost(post) });
        for (const task of visibleCalendar) events.push({ at: task.at, node: renderCalendar(task) });
        for (const task of visibleBackups) events.push({ at: task.at, node: renderBackup(task) });
        for (const task of visibleTasks) if (!merged.has(task.id)) events.push({ at: task.finishedAt ?? task.due, node: renderRetry(task) });
        return events.length ? events.sort((a, b) => b.at - a.at).map(event => event.node) : unavailable.length ? null : <p>暂无异常。</p>;
    };

    const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (logRequest) return returnFromLog();
            onClose();
            return;
        }
        if (event.key !== "Tab") return;
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
            'button:not(:disabled), summary, [tabindex="0"]',
        )).filter(item => item.getClientRects().length > 0);
        const first = items[0];
        const last = items[items.length - 1];
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first?.focus();
        }
    };
    const content = (
        <>
            {logRequest && <div className="chat-diagnostics-body" tabIndex={0}>
                {log ? <><p>{log.model} · {new Date(log.timestamp).toLocaleString()}</p><ApiLogEntry log={log} /></>
                    : <p>这次请求未生成日志，或日志已过期、已清除。</p>}
            </div>}
            <div ref={recordsBody} onClickCapture={event => {
                setReturnNotice("");
                const button = (event.target as Element).closest("button");
                const id = button?.closest<HTMLElement>("[data-record]")?.dataset.record;
                if (button && id) lastAction.current = { section: expandedSection, id, scroll: event.currentTarget.scrollTop, button };
            }} hidden={!!logRequest} className="chat-diagnostics-body" tabIndex={0} role="region" aria-label="诊断记录">
            {returnNotice && <p role="status">{returnNotice}</p>}
            {globalView && selectedRoundId && <div className="mb-2 flex flex-wrap items-center gap-2">
                <span role="status">{selectedRound
                    ? `仅看本轮 · ${sessionLabel?.(selectedRound.sessionId, selectedRound) || "私聊"} · ${new Date(selectedRound.at).toLocaleString()}`
                    : "本轮记录已过期"}</span>
                <button ref={clearRoundFilter} type="button" className="ui-btn" onClick={() => {
                    restoring.current = beforeRound.current;
                    if (beforeRound.current) setExpandedSection(beforeRound.current.section);
                    beforeRound.current = null;
                    setSelectedRoundId(undefined);
                    setCacheFocus(undefined);
                    setSelectedRequestId(undefined);
                    closeButton.current?.focus({ preventScroll: true });
                }}>退出本轮筛选</button>
            </div>}
            {globalView && !selectedRoundId && <div className="mb-2 flex gap-2">
                <button type="button" className="ui-btn aria-pressed:underline" aria-pressed={onlyAnomalies} onClick={() => onAnomalyFilterChange?.(true)}>最近异常</button>
                <button type="button" className="ui-btn aria-pressed:underline" aria-pressed={!onlyAnomalies} onClick={() => onAnomalyFilterChange?.(false)}>全部记录</button>
            </div>}
            {imageWriteFailed && <p role="alert">{unfiltered ? "本页" : imageTarget ? "此帖" : "本轮"}有图片诊断未能保存，请核对原图和扣费后再决定是否重试。</p>}
            {!!unavailable.length && <p role="alert">{unavailable.join("、")}读取失败，当前记录可能不完整。</p>}
            {!visibleRounds ? (unavailable.length ? null : <p>正在读取…</p>) : showAnomalies ? renderIssues() : <>
                {(imageTarget ? [["images", "图片生成"]] as const : [
                    ["cache", "缓存与费用"],
                    ["requests", "模型请求"],
                    ["tools", "工具调用"],
                    ["background", "后台任务"],
                    ["images", "图片生成"],
                    ["proactive", "主动消息"],
                ] as const).map(([section, title]) => {
                    if (section === "background") return renderBackground(title);
                    if (section === "proactive" && !globalView && !roundsInSection("proactive").length) return null;
                    const rows = section === "images" ? [] : roundsInSection(section);
                    const count = section === "images" ? visibleImages.length : rows.length;
                    const expanded = expandedSection === section;
                    return <DiagnosticSection section={section} key={section} title={title} count={section === "cache" ? undefined : count}
                        standaloneCount={section === "tools" ? standalone.length : undefined}
                        expanded={expanded} onToggle={() => toggleSection(section)}
                        hasUnreadFailure={section === "proactive" && unreadProactiveFailures.size > 0}>
                        {expanded && (section === "cache" ? <CacheDiagnosticsPanel
                            roundIds={globalView && !selectedRoundId ? undefined : new Set(visibleRounds.map(round => round.id))}
                            roundOnly={!!selectedRoundId || (!!messageId && visibleRounds.length === 1)}
                            focusRequestId={cacheFocus}
                            onOpenRequest={(round, request) => openRequestSection("requests", round, request)}
                            sessionLabel={sessionLabel}
                            showPauseNotice={unfiltered}
                            ordinaryUsage={billedRequestIds => {
                                const unbilled = rows.map(round => ({ round, steps: stepsInSection(round, "cache").filter(step =>
                                    (!cacheFocus || step.id === cacheFocus) && !billedRequestIds.has(step.id) && (step.usage?.read !== undefined || step.usage?.write !== undefined))
                                })).filter(item => item.steps.length);
                                if (!unbilled.length) return null;
                                return <details className="chat-diagnostics-entry">
                                    <summary>其他请求的缓存用量</summary>
                                    {unbilled.map(({ round, steps }) => renderRound(round, "cache", steps))}
                                </details>;
                            }}
                        /> : <>
                            {section === "tools" && standaloneEvents.map(event => event.node)}
                            {count === 0 && !(section === "images" && imageWriteFailed) && !(section === "tools" && standalone.length) && !unavailable.length &&
                                <p>{section === "images" && unfiltered ? "暂无近期图片生成记录。" : "暂无记录。"}</p>}
                            {section === "images" ? visibleImages.map(image => renderImage(image))
                                : rows.map(round => renderRound(round, section))}
                        </>)}
                        {expanded && unfiltered && section === "images" && <LegacyPhotoLogs />}
                    </DiagnosticSection>;
                })}
            </>}
            </div>
        </>
    );
    if (inline) return (
        <section className="chat-diagnostics-inline" aria-label="诊断中心">
            {logRequest && <div className="flex items-center gap-2 px-4">
                <button autoFocus type="button" className="ui-btn" onClick={returnFromLog}>返回诊断</button>
                <h2 className="font-semibold">底层调用大模型日志</h2>
            </div>}
            {content}
        </section>
    );
    return (
        <div ref={overlay} className="chat-diagnostics-overlay" onClick={event => {
            if (event.target === event.currentTarget) onClose();
        }}>
          <section className="chat-diagnostics-panel" role="dialog" aria-modal="true" aria-labelledby={titleId} onKeyDown={handleKeyDown}>
            <header className="chat-diagnostics-header">
                {logRequest && <button autoFocus type="button" className="ui-btn" onClick={returnFromLog}>返回诊断</button>}
                <h2 id={titleId} className="font-semibold">{logRequest ? "底层调用大模型日志" : imageTarget ? "配图诊断" : messageId ? "本轮诊断" : "诊断中心"}{mode && (mode === "offline" ? " · 线下" : " · 线上")}</h2>
                <button ref={closeButton} type="button" className="ui-btn shrink-0" onClick={onClose}>关闭</button>
            </header>
            {content}
          </section>
        </div>
    );
}
