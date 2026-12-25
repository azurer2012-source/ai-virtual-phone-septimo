import JSZip from "jszip";
import { downloadFile, isIOSBrowser, type DownloadFileOptions } from "../download-utils";
import { IncrementalSha256, sha256BlobHex } from "../sha256-stream";
import { CLOUD_CREDENTIAL_KV_KEYS, DATA_MODULES } from "./modules";
import { clearSource, exportSource, importSource, inspectSource } from "./idb";
import { createMediaCollector, estimateValueBytes, utf8Bytes, type MediaCollector, type MediaResolver } from "./serializers";
import type {
  BackupEnvelope,
  BackupManifest,
  ClearResult,
  DataModuleId,
  DataSnapshot,
  ImportOptions,
  ImportResult,
  ModulePayload,
  ModuleStats,
  SourceBackup,
  DataSource,
} from "./types";

const BACKUP_FILE_VERSION = 2;                       // new backups: media stored as binary entries
const SUPPORTED_BACKUP_VERSIONS = new Set<number>([1, 2]); // still restore old base64 (v1) backups

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isBackupManifest(value: unknown): value is BackupManifest {
  if (!value || typeof value !== "object") return false;
  const manifest = value as Partial<BackupManifest>;
  return manifest.format === "ai-phone-backup"
    && SUPPORTED_BACKUP_VERSIONS.has(Number(manifest.version))
    && typeof manifest.createdAt === "string"
    && Number.isFinite(Date.parse(manifest.createdAt))
    && isFiniteNonNegative(manifest.totalBytes)
    && isFiniteNonNegative(manifest.totalRecords)
    && Array.isArray(manifest.modules)
    && manifest.modules.every((item) => (
      item
      && typeof item.id === "string"
      && typeof item.label === "string"
      && isFiniteNonNegative(item.records)
      && isFiniteNonNegative(item.bytes)
    ));
}

function isSourceBackup(value: unknown): value is SourceBackup {
  if (!value || typeof value !== "object") return false;
  const source = value as Partial<SourceBackup>;
  if (source.type === "kv" || source.type === "localStorage") {
    return Array.isArray(source.records) && source.records.every((record) => (
      record && typeof record.key === "string" && typeof record.value === "string"
    ));
  }
  if (source.type !== "indexeddb" || typeof source.dbName !== "string" || !Array.isArray(source.stores)) return false;
  return source.stores.every((store) => (
    store
    && typeof store.name === "string"
    && Array.isArray(store.records)
  ));
}

function isModulePayload(value: unknown): value is ModulePayload {
  if (!value || typeof value !== "object") return false;
  const payload = value as Partial<ModulePayload>;
  return typeof payload.moduleId === "string"
    && Array.isArray(payload.sources)
    && payload.sources.length > 0
    && payload.sources.every(isSourceBackup);
}

async function parseManifestFile(file: JSZip.JSZipObject): Promise<BackupManifest> {
  let value: unknown;
  try {
    value = JSON.parse(await file.async("string"));
  } catch {
    throw new Error("备份文件的 manifest.json 无法解析");
  }
  if (!isBackupManifest(value)) throw new Error("备份文件格式不受支持或清单已损坏");
  return value;
}

function getSelectedModules(moduleIds?: DataModuleId[]) {
  if (!moduleIds || moduleIds.length === 0) return DATA_MODULES;
  const selected = new Set(moduleIds);
  return DATA_MODULES.filter((module) => selected.has(module.id));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value >= 10 || unitIndex === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
}

export async function inspectData(): Promise<DataSnapshot> {
  const moduleStats: ModuleStats[] = [];
  let totalBytes = 0;
  let totalRecords = 0;

  for (const dataModule of DATA_MODULES) {
    let records = 0;
    let bytes = 0;
    const details: ModuleStats["details"] = [];
    for (const source of dataModule.sources) {
      const stats = await inspectSource(source);
      records += stats.records;
      bytes += stats.bytes;
      details.push(...(stats.details ?? []));
    }
    totalBytes += bytes;
    totalRecords += records;
    moduleStats.push({
      moduleId: dataModule.id,
      label: dataModule.label,
      description: dataModule.description,
      variant: dataModule.variant,
      records,
      bytes,
      percent: 0,
      critical: Boolean(dataModule.critical),
      large: Boolean(dataModule.large),
      details: details.sort((a, b) => b.bytes - a.bytes),
    });
  }

  for (const stats of moduleStats) {
    stats.percent = totalBytes > 0 ? Math.round((stats.bytes / totalBytes) * 100) : 0;
  }

  const storage = typeof navigator !== "undefined" && navigator.storage
    ? {
        ...(await navigator.storage.estimate().catch(() => ({}))),
        persisted: await navigator.storage.persisted().catch(() => undefined),
      }
    : undefined;

  return {
    totalBytes,
    totalRecords,
    modules: moduleStats,
    storage,
    createdAt: new Date().toISOString(),
  };
}

export type BackupOptions = {
  /** Strip embedded images/audio/video (keeps text/config/structure + avatars). */
  excludeMedia?: boolean;
  /**
   * 把云服务连接信息（项目地址 + 密钥 + 专用项目标记）一并写进备份。
   * 只给本地导出的文件用——文件在用户自己手里，恢复时靠它直接连回原来的云项目；
   * 云端备份不传这个（连接云的凭据不该躺在那个云里）。
   */
  includeCloudCredentials?: boolean;
};

/** 云服务连接信息的附加数据源：挂在「设置与规则」模块下，导入时按普通键值写回 */
const CLOUD_CREDENTIAL_SOURCE: DataSource = { type: "kv", label: "云服务连接信息", keys: CLOUD_CREDENTIAL_KV_KEYS };
const CLOUD_CREDENTIAL_MODULE: DataModuleId = "settings";
/** 文件名里的序号远离正常数据源的下标，导入时与它们互不冲突 */
const CLOUD_CREDENTIAL_SOURCE_INDEX = 900;

// Modules whose media is kept even in "exclude media" mode (avatars are identity).
const MEDIA_KEEP_MODULE_IDS = new Set<DataModuleId>(["characters"]);

const MEDIA_DATAURL_RE = /^data:(?:image|audio|video|application\/octet-stream)/i;
const MEDIA_MIN_BYTES = 2048;

function stripMediaDeep(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length > MEDIA_MIN_BYTES && MEDIA_DATAURL_RE.test(value) ? "" : value;
  }
  if (Array.isArray(value)) return value.map(stripMediaDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = stripMediaDeep(v);
    return out;
  }
  return value;
}

// KV / localStorage values are JSON strings; parse, strip nested data-URLs, re-stringify.
function stripMediaInString(value: string): string {
  if (typeof value !== "string" || value.length <= MEDIA_MIN_BYTES) return value;
  if (MEDIA_DATAURL_RE.test(value)) return "";
  if (/"data:(?:image|audio|video)/i.test(value)) {
    try { return JSON.stringify(stripMediaDeep(JSON.parse(value))); } catch { return value; }
  }
  return value;
}

function stripMediaFromSource(payload: SourceBackup): SourceBackup {
  if (payload.type === "indexeddb") {
    return {
      ...payload,
      stores: payload.stores.map((store) => ({
        ...store,
        records: store.records.map((record) => ({ ...record, value: stripMediaDeep(record.value) })),
      })),
    };
  }
  return {
    ...payload,
    records: payload.records.map((record) => ({ ...record, value: stripMediaInString(record.value) })),
  };
}


function countSourceRecords(sourcePayload: SourceBackup): number {
  if (sourcePayload.type === "indexeddb") {
    return sourcePayload.stores.reduce((sum, store) => sum + store.records.length, 0);
  }
  return sourcePayload.records.length;
}

/**
 * Build one source instead of one whole UI module. Large modules such as
 * “内容应用” group several unrelated databases; treating that group as the
 * streaming unit still lets all of them pile up in memory at once.
 */
export async function buildSingleSourcePayload(
  dataModule: ReturnType<typeof getSelectedModules>[number],
  sourceIndex: number,
  options: BackupOptions = {},
  collector?: MediaCollector,
): Promise<{ payload: ModulePayload; records: number; warnings: string[] }> {
  const source = dataModule.sources[sourceIndex];
  if (!source) throw new Error(`找不到 ${dataModule.label} 的第 ${sourceIndex + 1} 个数据源`);
  const stripping = Boolean(options.excludeMedia) && !MEDIA_KEEP_MODULE_IDS.has(dataModule.id);
  const moduleCollector = stripping ? undefined : collector;
  let sourcePayload = await exportSource(source, moduleCollector, stripping);
  if (stripping) sourcePayload = stripMediaFromSource(sourcePayload);
  const records = countSourceRecords(sourcePayload);
  const payload: ModulePayload = { moduleId: dataModule.id, sources: [sourcePayload] };
  const warnings = sourcePayload.type === "indexeddb" && sourcePayload.error
    ? [`「${dataModule.label}」${sourcePayload.error}`]
    : [];
  return { payload, records, warnings };
}

export async function buildBackupEnvelope(moduleIds?: DataModuleId[], options: BackupOptions = {}): Promise<BackupEnvelope> {
  return buildEnvelope(moduleIds, options);
}

/** Module list for streaming (one-at-a-time) backup builds — see buildSingleModulePayload. */
export function getBackupModules(moduleIds?: DataModuleId[]) {
  return getSelectedModules(moduleIds);
}

/**
 * Build ONE module's payload. Lets callers stream "read → compress → upload →
 * release" per module instead of holding every module's data (objects + JSON
 * strings) in memory at once — the all-at-once peak is what crashes mobile
 * WebKit (page reload) on large libraries. Counts records from the payload
 * itself so callers don't need the double full read of inspectData().
 */
export async function buildSingleModulePayload(
  dataModule: ReturnType<typeof getSelectedModules>[number],
  options: BackupOptions = {},
  collector?: MediaCollector,
): Promise<{ payload: ModulePayload; records: number; warnings: string[] }> {
  const sources: SourceBackup[] = [];
  const warnings: string[] = [];
  let records = 0;
  for (let sourceIndex = 0; sourceIndex < dataModule.sources.length; sourceIndex += 1) {
    const built = await buildSingleSourcePayload(dataModule, sourceIndex, options, collector);
    sources.push(built.payload.sources[0]);
    records += built.records;
    warnings.push(...built.warnings);
  }
  const payload: ModulePayload = { moduleId: dataModule.id, sources };
  if (dataModule.critical && records === 0) {
    warnings.push(`「${dataModule.label}」导出了 0 条记录——如果这台设备上有过这类数据，说明备份不完整，请勿依赖。`);
  }
  return { payload, records, warnings };
}

async function buildEnvelope(moduleIds?: DataModuleId[], options: BackupOptions = {}, collector?: MediaCollector): Promise<BackupEnvelope> {
  // 这里刻意不再调 inspectData()：它会把所有库完整读第二遍，只为拿几个统计数字。
  // 记录数从 payload 自己数，字节数用零分配的 estimateValueBytes 量。
  const selectedModules = getSelectedModules(moduleIds);
  const modulePayloads: ModulePayload[] = [];
  const manifestModules: BackupManifest["modules"] = [];

  for (const dataModule of selectedModules) {
    const built = await buildSingleModulePayload(dataModule, options, collector);
    modulePayloads.push(built.payload);
    manifestModules.push({
      id: dataModule.id,
      label: dataModule.label,
      records: built.records,
      bytes: estimateValueBytes(built.payload),
    });
  }

  const manifest: BackupManifest = {
    format: "ai-phone-backup",
    // v2 only when media was actually extracted to binary entries (collector present).
    version: collector ? 2 : 1,
    createdAt: new Date().toISOString(),
    origin: typeof window !== "undefined" ? window.location.origin : "",
    modules: manifestModules,
    totalBytes: manifestModules.reduce((sum, item) => sum + item.bytes, 0),
    totalRecords: manifestModules.reduce((sum, item) => sum + item.records, 0),
    ...(options.excludeMedia ? { mediaExcluded: true } : {}),
  };

  return { manifest, modules: modulePayloads };
}

/**
 * 逐模块流式导出：读一个模块 → 序列化 → 立刻释放对象树 → 转成 Blob 交给 zip →
 * 释放字符串 → 媒体随模块写进 zip → 下一个。云备份（cloud-backup/engine）早就是
 * 这么走的，本地导出此前还是"全部模块读完再一起 stringify 再一起压"，峰值内存能到
 * 数据本身的四五倍——大库用户点导出就闪退（移动端 WebKit 超限直接杀页，不报错）。
 *
 * 关键在于每一步都不让两份大数据同时活着：
 *  - payload 置空后，JSON 字符串是唯一的一份；
 *  - 字符串转成 Blob 后立刻丢掉引用：Blob 由浏览器托管（通常落盘），不占 JS 堆，
 *    否则所有模块的 JSON 会一直堆在堆里直到 generateAsync；
 *  - 媒体每模块写完即从 collector 里松手（zip 自己持有引用），不攒到最后。
 */
export async function createBackupBlob(moduleIds?: DataModuleId[], options: BackupOptions = {}) {
  const zip = new JSZip();
  const selectedModules = getSelectedModules(moduleIds);
  const warnings: string[] = [];
  const manifestModules: BackupManifest["modules"] = [];
  const writtenMedia = new Set<string>();
  let totalRecords = 0;
  let totalBytes = 0;

  for (const dataModule of selectedModules) {
    let moduleRecords = 0;
    let moduleBytes = 0;
    for (let sourceIndex = 0; sourceIndex < dataModule.sources.length; sourceIndex += 1) {
      // One collector per source. writtenMedia still dedupes identical objects
      // across the complete archive.
      const collector = createMediaCollector();
      const built = await buildSingleSourcePayload(dataModule, sourceIndex, options, collector);
      warnings.push(...built.warnings);
      moduleRecords += built.records;

      let json: string | null = JSON.stringify(built.payload);
      built.payload = null as unknown as ModulePayload;
      const jsonBytes = utf8Bytes(json);
      const sourceBlob = new Blob([json], { type: "application/json" });
      json = null;
      zip.file(`modules/${dataModule.id}/${String(sourceIndex).padStart(3, "0")}.json`, sourceBlob);

      let mediaBytes = 0;
      for (const [ref, mediaBlob] of collector.media) {
        mediaBytes += mediaBlob.size;
        if (writtenMedia.has(ref)) continue;
        writtenMedia.add(ref);
        zip.file(`media/${ref}.bin`, mediaBlob, { compression: "STORE" });
      }
      collector.media.clear();
      moduleBytes += jsonBytes + mediaBytes;
    }

    if (dataModule.critical && moduleRecords === 0) {
      warnings.push(`「${dataModule.label}」导出了 0 条记录——如果这台设备上有过这类数据，说明备份不完整，请勿依赖。`);
    }

    manifestModules.push({
      id: dataModule.id,
      label: dataModule.label,
      records: moduleRecords,
      bytes: moduleBytes,
    });
    totalRecords += moduleRecords;
    totalBytes += moduleBytes;
  }

  // 云服务连接信息：不在任何模块的常规数据源里（云端备份要排除它），本地文件单独补一份
  if (options.includeCloudCredentials && selectedModules.some((m) => m.id === CLOUD_CREDENTIAL_MODULE)) {
    const sourcePayload = await exportSource(CLOUD_CREDENTIAL_SOURCE);
    const records = countSourceRecords(sourcePayload);
    if (records > 0) {
      const payload: ModulePayload = { moduleId: CLOUD_CREDENTIAL_MODULE, sources: [sourcePayload] };
      const json = JSON.stringify(payload);
      const jsonBytes = utf8Bytes(json);
      zip.file(`modules/${CLOUD_CREDENTIAL_MODULE}/${String(CLOUD_CREDENTIAL_SOURCE_INDEX).padStart(3, "0")}.json`, new Blob([json], { type: "application/json" }));
      const entry = manifestModules.find((m) => m.id === CLOUD_CREDENTIAL_MODULE);
      if (entry) { entry.records += records; entry.bytes += jsonBytes; }
      totalRecords += records;
      totalBytes += jsonBytes;
    }
  }

  const manifest: BackupManifest = {
    format: "ai-phone-backup",
    version: BACKUP_FILE_VERSION,
    createdAt: new Date().toISOString(),
    origin: typeof window !== "undefined" ? window.location.origin : "",
    modules: manifestModules,
    totalBytes,
    totalRecords,
    ...(options.excludeMedia ? { mediaExcluded: true } : {}),
  };
  zip.file("manifest.json", JSON.stringify(manifest, null, 2));

  const blob = isIOSBrowser() ? await collectZipBytes(zip) : await generateZipBlob(zip);
  return { blob, manifest, warnings };
}

/** 攒到这个量就把已压好的字节交给浏览器托管，JS 堆立刻还回去。 */
const ZIP_FLUSH_BYTES = 8 * 1024 * 1024;

/**
 * 流式收 zip 输出。generateAsync({type:"blob"}) 会把整个压缩结果先在 JS 堆里攒成
 * 一片，几百 MB 的备份到这一步仍可能被系统杀页——前面省下来的全白省。改成边压边把
 * 分片封进 Blob（浏览器通常落盘），堆里任何时刻只留最后不到 8MB。
 */
function generateZipBlob(zip: JSZip): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const parts: Blob[] = [];
    // Cast 同 serializers.bytesToBlob：TS 5.7 把 Uint8Array 标成 <ArrayBufferLike>，
    // BlobPart 要的是 <ArrayBuffer>。
    let pending: BlobPart[] = [];
    let pendingBytes = 0;

    const flush = () => {
      if (pendingBytes === 0) return;
      parts.push(new Blob(pending));
      pending = [];
      pendingBytes = 0;
    };

    try {
      zip.generateInternalStream({ type: "uint8array", compression: "DEFLATE" })
        .on("data", (chunk: Uint8Array) => {
          pending.push(chunk as unknown as BlobPart);
          pendingBytes += chunk.length;
          if (pendingBytes >= ZIP_FLUSH_BYTES) flush();
        })
        .on("error", (error: Error) => reject(error))
        .on("end", () => {
          flush();
          resolve(new Blob(parts, { type: "application/zip" }));
        })
        .resume();
    } catch (error) {
      // 老版本 JSZip 没有 generateInternalStream 时退回一次性生成——慢且吃内存，
      // 但总比导不出来强。
      zip.generateAsync({ type: "blob", compression: "DEFLATE", mimeType: "application/zip" })
        .then(resolve)
        .catch(() => reject(error));
    }
  });
}

export async function readBackupBlob(blob: Blob): Promise<BackupEnvelope> {
  const zip = await JSZip.loadAsync(blob);
  const manifestFile = zip.file("manifest.json");
  if (!manifestFile) throw new Error("备份文件缺少 manifest.json");
  const manifest = await parseManifestFile(manifestFile);

  const modules: ModulePayload[] = [];
  const moduleFolder = zip.folder("modules");
  if (!moduleFolder) return { manifest, modules };

  const fileNames = Object.keys(zip.files).filter((name) => name.startsWith("modules/") && name.endsWith(".json"));
  for (const fileName of fileNames) {
    const file = zip.file(fileName);
    if (!file) continue;
    const payload = JSON.parse(await file.async("string")) as unknown;
    if (!isModulePayload(payload)) throw new Error(`${fileName}: 数据结构损坏`);
    modules.push(payload);
  }

  return { manifest, modules };
}

/** Read only the tiny manifest for the import preview; module JSON stays compressed. */
// Each volume is a valid ZIP for iOS Files. Its entry identifies the original
// archive even when Files renames a download or returns selections out of order.
export const PART_BYTES = 48 * 1024 * 1024;
const PART_ENTRY = /^float-v1-([a-f0-9]{64})-(\d+)-(\d+)\.part$/;

// iOS: keep the compressor's typed bytes until the save dialog closes. A File
// is created directly from them on each tap. Never read a failed File back.
export type ZipBytes = { chunks: Uint8Array<ArrayBuffer>[]; size: number };
type ZipSource = ZipBytes & { digest: string };
export type BackupOutput = Blob | ZipBytes;

export function collectZipBytes(zip: JSZip): Promise<ZipSource> {
  return new Promise((resolve, reject) => {
    const chunks: ZipBytes["chunks"] = [];
    const hash = new IncrementalSha256();
    let size = 0;
    // Coalesce at volume boundaries. JSZip STORE can reuse these buffers via
    // subarray views instead of retaining a second copy of the whole backup.
    let pending: Uint8Array[] = [];
    let length = 0;
    function flush() {
      if (!length) return;
      const block = new Uint8Array(length);
      let offset = 0;
      for (const data of pending) {
        block.set(data, offset);
        offset += data.length;
      }
      chunks.push(block);
      pending = [];
      length = 0;
    }
    const stream = zip.generateInternalStream({ type: "uint8array", compression: "DEFLATE", streamFiles: true });
    stream.on("data", chunk => {
        try {
          size += chunk.length;
          hash.update(chunk);
          for (let start = 0; start < chunk.length;) {
            const take = Math.min(PART_BYTES - length, chunk.length - start);
            pending.push(chunk.subarray(start, start + take));
            start += take;
            length += take;
            if (length === PART_BYTES) flush();
          }
        } catch (error) {
          stream.pause();
          reject(error);
        }
      })
      .on("error", reject)
      .on("end", () => {
        try {
          flush();
          resolve({ chunks, size, digest: hash.digestHex() });
        } catch (error) { reject(error); }
      })
      .resume();
  });
}

export async function createBackupParts(source: ZipSource): Promise<ZipBytes[]> {
  const count = source.chunks.length;
  if (count < 2) return [];
  const parts: ZipBytes[] = [];
  for (let i = 0; i < count; i++) {
    const zip = new JSZip();
    zip.file(`float-v1-${source.digest}-${i + 1}-${count}.part`, source.chunks[i]);
    const part: ZipBytes = { chunks: [], size: 0 };
    await new Promise<void>((resolve, reject) => {
      zip.generateInternalStream({ type: "uint8array", compression: "STORE", streamFiles: true })
        .on("data", chunk => {
          part.chunks.push(chunk.buffer instanceof ArrayBuffer
            ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength) : chunk.slice());
          part.size += chunk.length;
        })
        .on("error", reject)
        .on("end", () => resolve())
        .resume();
    });
    parts.push(part);
  }
  return parts;
}

export type BackupInput = Blob | Uint8Array<ArrayBuffer>;

export async function joinBackupParts(files: Blob[]): Promise<BackupInput> {
  if (files.length === 1) return files[0];
  if (!files.length) throw new Error("请选择备份文件。");
  const chunks: Blob[] = [];
  // STORE volumes are slightly larger than their payload. Use that bound to
  // fill a single JSZip input without making or reading another composite Blob.
  const buffer = isIOSBrowser() ? new Uint8Array(files.reduce((n, f) => n + f.size, 0)) : undefined;
  const seen = new Set<number>();
  let size = 0;
  let digest = "";
  for (const file of files) {
    const zip = await JSZip.loadAsync(file);
    const names = Object.keys(zip.files);
    const match = names.length === 1 && PART_ENTRY.exec(names[0]);
    if (!match || (digest && digest !== match[1])) throw new Error("请选择同一份备份的全部分卷，或单独选择完整 ZIP。");
    digest = match[1];
    const index = Number(match[2]) - 1;
    const count = Number(match[3]);
    if (count !== files.length) throw new Error(`本组共 ${count} 卷，请一次选齐全部分卷。`);
    if (index < 0 || index >= count || seen.has(index)) throw new Error("分卷重复或编号错误，请重新选择。");
    seen.add(index);
    if (buffer) {
      const bytes = await zip.files[names[0]].async("uint8array");
      if (!bytes.length || bytes.length > PART_BYTES || (index < count - 1 && bytes.length !== PART_BYTES)
        || index * PART_BYTES + bytes.length > buffer.length) throw new Error("分卷校验失败，请重新选择完整文件。");
      buffer.set(bytes, index * PART_BYTES);
      size += bytes.length;
    } else {
      chunks[index] = await zip.files[names[0]].async("blob");
    }
  }
  if (buffer) {
    const result = buffer.subarray(0, size);
    const hash = new IncrementalSha256();
    hash.update(result);
    if (hash.digestHex() !== digest) throw new Error("分卷校验失败，请重新保存或选择完整文件。");
    return result;
  }
  const result = new Blob(chunks, { type: "application/zip" });
  if (await sha256BlobHex(result) !== digest) throw new Error("分卷校验失败，请重新保存或选择完整文件。");
  return result;
}

export async function readBackupManifest(blob: BackupInput): Promise<BackupManifest> {
  const zip = await JSZip.loadAsync(blob);
  if (Object.keys(zip.files).some(name => PART_ENTRY.test(name))) throw new Error("这是分卷备份，请一次选齐全部分卷，无需解压。");
  const manifestFile = zip.file("manifest.json");
  if (!manifestFile) throw new Error("备份文件缺少 manifest.json");
  return parseManifestFile(manifestFile);
}

export function backupFilename(manifest: BackupManifest) {
  const date = manifest.createdAt.replace(/[:.]/g, "-").slice(0, 19);
  return `ai-phone-backup-${date}.zip`;
}

export async function downloadBackupBlob(source: BackupOutput, manifest: BackupManifest, options: DownloadFileOptions = {}, prefix = ""): Promise<void> {
  const filename = prefix + backupFilename(manifest);
  const blob = source instanceof Blob ? source : new File(source.chunks, filename, { type: "application/zip" });
  if (blob.size !== source.size) throw new DOMException("Incomplete ZIP", "NotReadableError");
  const zipBlob = blob.type === "application/zip" ? blob : blob.slice(0, blob.size, "application/zip");
  // Plain .zip extension so iOS Safari's file picker recognizes the type and
  // lets the user select it for import (a custom .aiphone extension is greyed
  // out on iOS, which has no UTI for it). The backup is validated by the
  // manifest's format/version on import, not by the file extension.
  await downloadFile(zipBlob, filename, options);
}

export async function importBackupBlob(blob: BackupInput, moduleIds?: DataModuleId[], options: ImportOptions = {}): Promise<ImportResult> {
  const zip = await JSZip.loadAsync(blob);
  const manifestFile = zip.file("manifest.json");
  if (!manifestFile) throw new Error("备份文件缺少 manifest.json");
  await parseManifestFile(manifestFile);

  const selected = moduleIds && moduleIds.length > 0 ? new Set(moduleIds) : null;
  const total: ImportResult = { added: 0, skipped: 0, overwritten: 0, errors: [] };

  // Pull each media binary straight from the zip, one at a time (low peak memory).
  // v1 backups have no media/ entries — markers there are inline base64, resolver is never hit.
  const invalidMedia = new Set<string>();
  const resolver: MediaResolver = async (ref) => {
    const file = zip.file(`media/${ref}.bin`);
    if (!file) { invalidMedia.add(ref); return null; }
    const media = await file.async("blob");
    if (await sha256BlobHex(media) !== ref) {
      invalidMedia.add(ref);
      return null;
    }
    return media;
  };

  // Process modules one at a time — never hold every module's parsed JSON at once
  // (the all-at-once parse of base64-laden modules is what OOM-crashed mobile WebKit).
  const fileNames = Object.keys(zip.files).filter((name) => name.startsWith("modules/") && name.endsWith(".json"));
  for (const fileName of fileNames) {
    const file = zip.file(fileName);
    if (!file) continue;
    let modulePayload: ModulePayload;
    try {
      const parsed = JSON.parse(await file.async("string")) as unknown;
      if (!isModulePayload(parsed)) throw new Error("数据结构损坏");
      modulePayload = parsed;
    } catch {
      total.errors.push(`${fileName}: 解析失败`);
      continue;
    }
    if (selected && !selected.has(modulePayload.moduleId)) continue;
    for (const sourcePayload of modulePayload.sources) {
      const result = await importSource(sourcePayload, Boolean(options.overwrite), resolver);
      total.added += result.added;
      total.skipped += result.skipped;
      total.overwritten += result.overwritten;
      total.errors.push(...result.errors);
    }
  }

  if (invalidMedia.size > 0) {
    total.errors.push(`${invalidMedia.size} 个媒体对象缺失或损坏，部分图片/文件可能丢失`);
  }

  return total;
}

export async function clearModules(moduleIds: DataModuleId[]): Promise<ClearResult> {
  const selected = getSelectedModules(moduleIds);
  const total: ClearResult = { removed: 0, errors: [] };

  for (const dataModule of selected) {
    for (const source of dataModule.sources) {
      const result = await clearSource(source);
      total.removed += result.removed;
      total.errors.push(...result.errors);
    }
  }

  return total;
}
