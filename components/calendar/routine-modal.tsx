"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Plus, Wand2 } from "lucide-react";
import { createDefaultScheduleDraft, suggestCalendarRoutines } from "@/lib/calendar-engine";
import { loadCharacterRoutines, saveCharacterRoutines, validateScheduleDraft } from "@/lib/calendar-storage";
import { routineConflict, routineDay } from "@/lib/calendar-routines";
import { formatIsoDate, pickScheduleColorKey } from "@/lib/calendar-utils";
import type { RoutineDraft } from "@/lib/calendar-types";
import { CalendarEventEditModal, type CalendarEventDraft } from "./event-edit-modal";

function daysLabel(days: number[]) {
  const labels = ["", "一", "二", "三", "四", "五", "六", "日"];
  if (days.length === 7) return "每天";
  if (days.join() === "1,2,3,4,5") return "周一至周五";
  return "周" + days.map(day => labels[day]).join("、");
}

export function CalendarRoutineModal({ ownerId, name, onClose, onSaved }: {
  ownerId: string;
  name: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [original] = useState(() => loadCharacterRoutines(ownerId));
  const [rows, setRows] = useState(original);
  const [draft, setDraft] = useState<CalendarEventDraft | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [askAI, setAskAI] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [preview, setPreview] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const scroll = useRef<number | null>(0);
  const today = formatIsoDate(new Date());
  const changed = JSON.stringify(rows) !== JSON.stringify(original);
  const conflict = routineConflict(rows);
  useLayoutEffect(() => {
    if (!draft && body.current) body.current.scrollTop = scroll.current ?? body.current.scrollHeight;
  }, [draft]);

  function close() {
    if (!changed) onClose();
    else {
      setDiscard(true);
      body.current?.scrollTo(0, 0);
    }
  }

  function edit(row?: RoutineDraft) {
    scroll.current = body.current?.scrollTop ?? 0;
    setDiscard(false);
    setAskAI(false);
    setError("");
    setDraft(row ? { ...row, date: today, emoji: row.emoji || "" }
      : { ...createDefaultScheduleDraft(today), days: [routineDay(today)] });
  }

  function back() {
    setDraft(null);
    setError("");
  }

  function finish() {
    if (!draft?.days) return;
    const { id, days, startTime, endTime, emoji, colorKey } = draft;
    const issue = validateScheduleDraft(draft) || (!days.length && "请至少选择一天");
    if (issue) return setError(issue);
    const row: RoutineDraft = { id: id || crypto.randomUUID(), days, title: draft.title.trim(),
      location: draft.location.trim(), startTime, endTime, emoji, colorKey: colorKey || pickScheduleColorKey(startTime) };
    const next = id ? rows.map(r => r.id === id ? row : r) : [...rows, row];
    const overlap = routineConflict([row, ...rows.filter(r => r.id !== id)], true);
    if (overlap) return setError(overlap);
    if (!id) scroll.current = null;
    setRows(next);
    back();
  }

  async function suggest() {
    setAskAI(false);
    setBusy(true);
    setError("");
    try {
      setRows(await suggestCalendarRoutines(ownerId));
      setPreview(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "生成失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  function save() {
    try {
      saveCharacterRoutines(ownerId, rows, original);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : "未能保存作息");
      body.current?.scrollTo(0, 0);
    }
  }

  if (draft) return <CalendarEventEditModal draft={draft} error={error} onChange={next => {
    setDraft(next);
    setError("");
  }} onClose={back} onSave={finish} onDelete={() => {
    setRows(rows.filter(row => row.id !== draft.id));
    back();
  }} />;

  return (
    <div className="modal-overlay calendar-edit-modal-overlay" onClick={close}>
      <div className="calendar-edit-modal calendar-routine-modal" role="dialog" aria-label="日常安排"
        onClick={e => e.stopPropagation()}>
        <div className="modal-header">
          <button type="button" className="modal-header-btn modal-header-btn-muted" aria-label="返回" onClick={close}>
            <ChevronLeft size={18} />
          </button>
          <span className="modal-header-title">{preview ? "作息草稿" : "日常安排"}</span>
          <button type="button" className="modal-header-btn modal-header-btn-action" onClick={save}
            disabled={!changed || busy || !!conflict}>保存</button>
        </div>
        <div ref={body} className="modal-body hide-scrollbar flex flex-col gap-3 pb-10">
          <div className="calendar-routine-desc">
            <strong>{name}</strong> · {rows.length} 项{changed ? " · 未保存" : ""}<br />
            保存后从今天起每周重复。已改期或取消的单次安排会保留。只改某一天，请在日历里点那次日程。
          </div>
          {discard && <div className="flex gap-2">
            <button className="calendar-block-btn" data-variant="ghost" onClick={onClose}>放弃修改</button>
            <button className="calendar-block-btn" data-variant="primary" onClick={() => setDiscard(false)}>继续编辑</button>
          </div>}
          {(conflict || error) && <div role="alert" className="calendar-routine-error">{conflict || error}</div>}
          {!rows.length && !busy && <div className="calendar-routine-desc">
            {original.length ? "保存后将停止全部固定作息，过去的日期不变。" : "还没有固定作息。可以手动添加，也可以让 AI 拟一份草稿。"}
          </div>}
          {!busy && !askAI && <div className="flex gap-2">
            <button type="button" className="calendar-block-btn" data-variant="primary" onClick={() => edit()}>
              <Plus size={15} />新增作息
            </button>
            {!rows.length && !original.length && <button type="button" className="calendar-block-btn" data-variant="ghost"
              onClick={() => setAskAI(true)}><Wand2 size={15} />AI 拟作息</button>}
          </div>}
          {askAI && <>
            <div className="calendar-routine-desc">将调用已绑定的日历 API，可能产生费用。草稿可以逐条修改，保存前不会写入日历。</div>
            <div className="flex gap-2">
              <button className="calendar-block-btn" data-variant="ghost" onClick={() => setAskAI(false)}>取消</button>
              <button className="calendar-block-btn" data-variant="primary" onClick={suggest}>生成草稿</button>
            </div>
          </>}
          {busy && <div role="status" className="calendar-routine-desc">正在拟定作息… 退出不会中止已发出的请求。</div>}
          {rows.map(row => (
            <button className="calendar-routine-row" key={row.id} onClick={() => edit(row)}>
              <span><strong>{row.emoji} {row.title}</strong>
                <span>{daysLabel(row.days)} · {row.startTime}–{row.endTime}{row.location && " · " + row.location}</span>
              </span>
              <ChevronRight size={16} />
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
