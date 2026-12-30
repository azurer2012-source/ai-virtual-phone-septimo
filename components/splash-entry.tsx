"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, RotateCw, AlertCircle } from "lucide-react";
import { useAccount } from "@/lib/account-context";
import { isCloudBackupConfigured, loadCloudBackupConfig, type CloudBackupConfig } from "@/lib/cloud-backup/config";
import { completeRestore, createRestoreRestart, restartAction, restoreSummary, type takeRestore } from "@/lib/cloud-backup/restart";
import type { CloudBackupListItem, CloudProgress, RestoreCounts } from "@/lib/cloud-backup/engine";
import { formatBytes } from "@/lib/data-management/backup";
import { SplashAnimation } from "./splash-animation";

type Props = {
  standaloneLaunch: boolean;
  restart: ReturnType<typeof takeRestore>;
  ready: boolean;
  exiting: boolean;
  onEnter?: () => void;
};

export function SplashEntry({ standaloneLaunch, restart, ready, exiting, onEnter }: Props) {
  const { account } = useAccount();
  const [config, setConfig] = useState<CloudBackupConfig>();
  const [manual, setManual] = useState(false);
  const [open, setOpen] = useState(false);
  const checked = useRef(false);
  const busy = useRef(false);
  const trigger = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!ready || checked.current) return;
    checked.current = true;
    const action = restartAction(restart, account.id);
    if (action === "hint") setManual(true);
    if (action === "enter") onEnter?.();
    const saved = loadCloudBackupConfig();
    if (isCloudBackupConfigured(saved)) setConfig(saved);
  }, [ready, restart, account.id, onEnter]);

  return <>
    <SplashAnimation ready={ready} exiting={exiting} blocked={open}
      onEnter={() => {
        if (busy.current) return;
        busy.current = true;
        onEnter?.();
      }}
      onRestore={config ? () => {
        if (busy.current) return;
        busy.current = true;
        trigger.current = document.querySelector(".splash-phone-screen .fs-splash-enter");
        setOpen(true);
      } : undefined} />
    {manual && <p className="fs-restore-hint">已恢复，点箭头进入即可</p>}
    {open && config && <RestoreDialog standaloneLaunch={standaloneLaunch} config={config} account={account.id} close={() => {
      busy.current = false;
      setOpen(false);
      requestAnimationFrame(() => trigger.current?.focus());
    }} />}
  </>;
}

const authError = /401|403|jwt|登录|公钥|token|unauthorized|forbidden/i;

function failure(error: unknown) {
  const message = String(error);
  if (authError.test(message))
    return "云端登录失效或权限不足，请从开屏直接进入，在设置 → 数据管理 → 云端备份与恢复中重新连接";
  if (/正在运行|另一个页面/.test(message)) return "另一个备份或恢复正在运行，请稍后重试";
  if (/清单|404/.test(message)) return "这份备份已不存在或清单损坏，请重新读取列表并选择";
  return "无法读取云端数据，请检查网络或云端连接后重试";
}

function time(item: CloudBackupListItem) {
  return new Date(item.createdAt).toLocaleString("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  });
}

function RestoreRing({ percent }: { percent: number }) {
  const value = Math.max(0, Math.min(100, Math.floor(percent)));
  return <span className="fs-restore-ring" role="progressbar" aria-label="恢复进度" aria-valuenow={value}>
    <svg viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
      <circle cx="24" cy="24" r="21" opacity=".22" />
      <circle cx="24" cy="24" r="21" pathLength="100" strokeDasharray={`${value} 100`} transform="rotate(-90 24 24)" />
    </svg>
    {value}%
  </span>;
}

type Phase = "loading" | "choose" | "retry" | "writing" | "restart";

function RestoreDialog({ standaloneLaunch, config, account, close }: { standaloneLaunch: boolean; config: CloudBackupConfig; account: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const locked = useRef(false);
  const [phase, setPhase] = useState<Phase>("loading");
  const [items, setItems] = useState<CloudBackupListItem[]>([]);
  const [selected, select] = useState<CloudBackupListItem>();
  const [review, setReview] = useState<CloudBackupListItem>();
  const [message, setMessage] = useState("");
  const [progress, setProgress] = useState<CloudProgress>();
  const [reconnect, setReconnect] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const restart = useRef<ReturnType<typeof createRestoreRestart> | null>(null);
  const [success, setSuccess] = useState(false);

  useEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    panel.querySelector("h2")?.focus({ preventScroll: true });
    return () => panel.close();
  }, []);

  useEffect(() => {
    if (phase !== "writing") return;
    function preventExit(event: BeforeUnloadEvent) {
      if (!locked.current) return;
      event.preventDefault();
      event.returnValue = true;
    }
    window.addEventListener("beforeunload", preventExit);
    return () => {
      window.removeEventListener("beforeunload", preventExit);
    };
  }, [phase]);

  useEffect(() => {
    if (phase !== "loading") return;
    let cancelled = false;
    void (async () => {
      try {
        const { listCloudBackups } = await import("@/lib/cloud-backup/engine");
        if (cancelled) return;
        const list = await listCloudBackups(config, 3);
        if (cancelled) return;
        setItems(list);
        setReview(undefined);
        setMessage(list.length ? "" : "云端还没有备份");
        setPhase(list.length ? "choose" : "retry");
      } catch (error) {
        if (cancelled) return;
        setMessage(failure(error));
        setPhase("retry");
      }
    })();
    return () => { cancelled = true; };
  }, [config, phase]);

  async function restore(item: CloudBackupListItem, confirmed = false) {
    if (locked.current || phase !== "choose" || item.error) return;
    if (item.quarantine && (!confirmed || review !== item)) {
      setReview(item);
      return;
    }
    select(item);
    setReview(undefined);
    locked.current = true;
    setPhase("writing");
    let counts: Readonly<RestoreCounts> | undefined;
    try {
      const { restoreFromCloudManifest } = await import("@/lib/cloud-backup/engine");
      const result = await restoreFromCloudManifest(config, item.name, {
        overwrite: true, onProgress: setProgress, onWriteStart: total => { counts = total; },
      });
      if (completeRestore(result)) {
        setSuccess(true);
        setMessage(restoreSummary(result));
        setPhase("restart");
        return;
      }
      const media = result.errors.some(e => e.includes("媒体对象"));
      setMessage(restoreSummary(result) + (media ? "\n部分媒体缺失或损坏" :
        result.errors.length ? "\n部分数据未通过校验或导入失败" : "\n没有新增或覆盖的记录"));
    } catch (error) {
      const expired = Boolean(counts) && authError.test(String(error));
      setReconnect(expired);
      const reason = expired ? "云端登录失效或权限不足" : failure(error);
      setMessage(counts ? restoreSummary(counts) + "\n恢复中断，" + reason : reason);
    }
    locked.current = Boolean(counts);
    setPhase(counts ? "restart" : "retry");
  }

  useEffect(() => {
    if (phase !== "restart") return;
    const controller = createRestoreRestart(account, success, standaloneLaunch, setRestarting);
    restart.current = controller;
    return () => {
      controller.dispose();
      restart.current = null;
    };
  }, [phase, success, account, standaloneLaunch]);

  const readError = items.find(item => item.error && !/清单/.test(item.error))?.error;
  const canClose = phase !== "writing" && phase !== "restart";
  const writing = phase === "writing";
  const stage = progress?.detail.startsWith("下载媒体") ? "下载媒体" : progress?.detail.split(/[ ·（]/)[0];
  return <dialog ref={dialog} className="fs-restore" aria-labelledby="restore-title"
    onCancel={event => { event.preventDefault(); if (canClose && !locked.current) close(); }}>
    <h2 id="restore-title" tabIndex={-1}>{phase === "restart" ? success ? "恢复完成" : "恢复未完成" :
      writing ? "正在恢复" : "云端备份"}</h2>
    {(phase === "choose" || writing) && <>
      <div className="fs-restore-list">
        {items.map(item => {
          const active = writing && item === selected;
          const error = item.error && (authError.test(item.error) ? "登录失效" : /清单/.test(item.error) ? "清单损坏或缺失" : "读取失败");
          return <div key={item.name} className="fs-restore-card" data-muted={writing && !active}>
            <div className="fs-restore-row">
              <div>
                <time dateTime={item.createdAt}>{time(item)}</time>
                <div className="fs-restore-meta">
                  {active ? stage || "准备恢复…" : error ||
                    `${item.quarantine ? "待复核 · " : ""}${formatBytes(item.totalBytes)} · ${item.totalRecords.toLocaleString("zh-CN")} 条`}
                </div>
              </div>
              {active ? <RestoreRing percent={progress?.percent ?? 0} /> :
                error ? <AlertCircle size={18} aria-hidden="true" /> :
                <button type="button" disabled={writing} onClick={() => restore(item)}
                  aria-label={`${item.quarantine ? "复核" : "恢复并进入"} ${time(item)}`}>
                  <ArrowRight size={22} strokeWidth={1.5} />
                </button>}
            </div>
            {review === item && <div className="fs-restore-review">
              数据量异常变小，备份可能不完整
              <button type="button" onClick={() => restore(item, true)}>仍要恢复这份备份</button>
            </div>}
          </div>;
        })}
      </div>
      {phase === "choose" && <>
        {readError && <p>{failure(readError)}</p>}
        {items.some(item => !item.error) && <p>同 ID 以备份为准，本机额外记录保留<br />
          {standaloneLaunch ? "恢复后请重启应用" : "恢复完成后自动重启"}</p>}
      </>}
      {writing && <p>请保持页面打开，等待恢复完成</p>}
    </>}
    {phase !== "choose" && !writing && <div className="fs-restore-card" role="status">
      {phase === "loading" ? "正在读取备份列表…" : <span style={{ whiteSpace: "pre-line" }}>{message}</span>}
      {phase === "restart" && <p>
        {!success && <>部分数据可能已写入，{standaloneLaunch ? "请从后台划掉应用再打开" : "请先重启回开屏"}<br /></>}
        {reconnect && "重启后点箭头进入，在设置 → 数据管理 → 云端备份与恢复中重新连接"}
        {!success && !reconnect && "请勿继续使用旧页面"}
        {success && (standaloneLaunch ? "请从后台划掉应用再打开，点箭头进入，无需重复恢复" :
          "若未自动进入，请重启页面后点箭头，无需再次恢复")}
      </p>}
    </div>}
    {canClose && <footer>
      <button type="button" aria-label="返回开屏" onClick={() => { if (!locked.current) close(); }}><ArrowLeft /></button>
      <button type="button" aria-label="重试" disabled={phase === "loading"}
        onClick={() => { if (!locked.current) setPhase("loading"); }}><RotateCw /></button>
    </footer>}
    {phase === "restart" && <button className="fs-restore-reload" disabled={restarting}
      onClick={() => restart.current?.manual()}>{restarting ? "正在重启…" : "重启页面"}</button>}
  </dialog>;
}
