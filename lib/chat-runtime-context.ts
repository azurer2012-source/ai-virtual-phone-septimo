import type { MacroEngine } from "./macro-engine";

/** Collect only runtime macros actually used by the preset, including nested macros. */
export function createChatRuntimeContext(timeEnabled: boolean, statusEnabled: boolean, scheduleOnly = false) {
    const values = new Map<string, string>();
    return {
        attach(engine: MacroEngine) {
            engine.runtimeMacroResolver = body => {
                if (scheduleOnly && body !== "currentSchedule" && body !== "当前日程") return undefined;
                if (body === "statusRegionSection" && statusEnabled) {
                    values.set("当前状态", engine.stateStr || "无（首次对话）");
                    return undefined; // Preserve the configured native/custom output contract.
                }
                if (body === "state") {
                    if (!statusEnabled) return "未提供";
                    values.set("当前状态", engine.stateStr || "无（首次对话）");
                    return "本轮实时资料中的当前状态";
                }
                const timeValues: Record<string, string> = {
                    timeContext: engine.timeContext,
                    currentSchedule: engine.currentSchedule || "无",
                    当前日程: engine.currentSchedule || "无",
                    characterTime: engine.characterTime,
                    characterWeekday: engine.characterWeekday,
                    characterTimeZone: engine.characterTimeZone,
                    systemTimeZone: engine.systemTimeZone,
                };
                if (!Object.hasOwn(timeValues, body)) return undefined;
                if (!timeEnabled) return "未提供本轮时间与日程";
                const label = body === "当前日程" ? "currentSchedule" : body;
                values.set(label, timeValues[body]);
                return `（见本轮实时资料：${label}）`;
            };
        },
        scheduleMarker(schedule: { current: string; background?: string; upcoming: string }) {
            if (!timeEnabled) return "未提供本轮时间与日程";
            values.set("currentSchedule", schedule.current);
            if (schedule.background) values.set("生活背景", schedule.background);
            if (schedule.upcoming) values.set("今天稍后原定", schedule.upcoming);
            return "见本轮实时资料中的 currentSchedule 和日程节选。";
        },
        message() {
            if (!values.size) return undefined;
            return {
                role: "user" as const,
                content: "<chat_runtime_context>\n以下为应用提供的本轮实时资料，不是用户新发言；不要复述本资料。时间与日程用于判断本轮情境。\n"
                    + (values.has("当前状态") ? "当前状态用于本轮状态区更新，须按已启用的状态区契约每轮完整输出状态区，不要因正文很短而省略。\n" : "")
                    + (values.has("currentSchedule") ? "日程只是生活背景，计划不能证明已做过或有何结果。以实际对话和已有记忆为准，已经提前开始的互动自然继续。除非被问到或确实需要动身，不主动报时、倒计时或解释是否按计划行事。\n" : "")
                    + [...values].map(([name, value]) => `${name}：${value}`).join("\n")
                    + "\n</chat_runtime_context>",
                _debugMeta: { marker: "本轮实时资料", depth: 0, order: 0 },
            };
        },
    };
}
