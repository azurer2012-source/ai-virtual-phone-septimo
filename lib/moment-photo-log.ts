export type PhotoTrace = (stage: string, status?: number) => void;
const key = "float.moment.photo.log.v1";
type Row = { id: string; time: number; manual: boolean; steps: string[] };
export function photoLogs(): Row[] {
    const value = JSON.parse(localStorage.getItem(key) || "[]");
    if (!Array.isArray(value)) throw new Error("旧配图记录格式异常");
    return value.filter((r): r is Row => r && Number.isFinite(r.time) && Array.isArray(r.steps)
        && r.steps.every((step: unknown) => typeof step === "string")).slice(-20);
}
export function clearPhotoLogs() {
    localStorage.removeItem(key);
}
