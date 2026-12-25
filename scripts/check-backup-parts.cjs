// Node 22+, synthetic ZIP only. No browser data or API access.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const JSZip = require("jszip");
// JSZip uses FileReader for Blob inputs in browsers.
globalThis.FileReader = class {
  async readAsArrayBuffer(blob) {
    this.result = await blob.arrayBuffer();
    this.onload({ target: this });
  }
};
require.extensions[".ts"] = (module, filename) => {
  const source = fs.readFileSync(filename, "utf8");
  module._compile(ts.transpile(source, {
    target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
  }), filename);
};
const { createHash } = require("node:crypto");
const { collectZipBytes, createBackupParts, joinBackupParts, readBackupManifest, downloadBackupBlob } = require("../lib/data-management/backup.ts");

(async () => {
  const manifest = { format: "ai-phone-backup", version: 2, createdAt: new Date().toISOString(), modules: [], totalBytes: 0, totalRecords: 0 };
  const zip = new JSZip().file("manifest.json", JSON.stringify(manifest));
  const original = new Blob([await zip.generateAsync({ type: "uint8array" })]);
  assert.deepEqual(await createBackupParts(await collectZipBytes(zip)), []);
  assert.equal(await joinBackupParts([original]), original);
  assert.deepEqual(await readBackupManifest(original), manifest);
  const mib = 1024 * 1024;
  const target = Number(process.argv[2] || 116030864);
  zip.file("sample.bin", new Uint8Array(1), { compression: "STORE" });
  const overhead = (await collectZipBytes(zip)).size - 1;
  const sample = new Uint8Array(target - overhead);
  for (let n = 0; n < sample.length; n += 4093) sample[n] = n % 251;
  zip.file("sample.bin", sample, { compression: "STORE" });
  const big = await collectZipBytes(zip);
  assert.equal(big.size, target);
  const parts = [];
  let failed;
  Object.defineProperty(globalThis, "navigator", { value: {
    userAgent: "iPhone", canShare: () => true, share: async ({files:[file]}) => {
      if (file.size === target && !failed) {
        failed = file;
        for (const op of ["slice", "stream", "arrayBuffer"]) {
          file[op] = () => { throw new DOMException("unreadable full file", "NotReadableError"); };
        }
        throw new DOMException("Abort due to error while reading files.", "AbortError");
      }
      parts.push(file);
    },
  }, configurable: true });
  const share = (item, prefix = "") => downloadBackupBlob(item, manifest, { nativeShareOnly: true }, prefix);
  await assert.rejects(share(big), { name: "AbortError" });
  const volumes = await createBackupParts(big);
  for (const [i, part] of volumes.entries()) await share(part, "part-" + i + "-");
  assert.equal(parts.length, Math.ceil(target / (48 * mib)));
  assert(parts.every(p => p.type === "application/zip" && p.size < 49 * mib));
  const reversed = parts.slice().reverse();
  const restored = await joinBackupParts(reversed);
  assert.equal(restored.length, big.size);
  assert.equal(createHash("sha256").update(restored).digest("hex"), big.digest);
  assert.deepEqual(await readBackupManifest(restored), manifest);
  await share(big);
  const retry = parts.pop();
  assert.notEqual(retry, failed);
  assert.equal(createHash("sha256").update(new Uint8Array(await retry.arrayBuffer())).digest("hex"), big.digest);
  await JSZip.loadAsync(retry, {checkCRC32:true});
  navigator.userAgent = "desktop";
  assert.deepEqual(await readBackupManifest(await joinBackupParts(reversed)), manifest);
  navigator.userAgent = "iPhone";
  await assert.rejects(readBackupManifest(parts[0]), /分卷/);
  await assert.rejects(joinBackupParts(parts.slice(1)), /选齐/);
  await assert.rejects(joinBackupParts([parts[0], parts[0], ...parts.slice(2)]), /重复/);
  await assert.rejects(joinBackupParts([parts[0], original, ...parts.slice(2)]), /同一份/);
  const last = await JSZip.loadAsync(parts.at(-1));
  const name = Object.keys(last.files)[0];
  const substitute = async key => new Blob([await new JSZip().file(key, "damaged").generateAsync({ type: "uint8array" })]);
  const mixed = await substitute(name.replace(/[a-f0-9]{64}/, "0".repeat(64)));
  await assert.rejects(joinBackupParts([...parts.slice(0, -1), mixed]), /同一份/);
  const damaged = await substitute(name);
  await assert.rejects(joinBackupParts([...parts.slice(0, -1), damaged]), /校验失败/);
  Object.defineProperty(globalThis, "navigator", { value: {
    canShare: () => true, share: async () => { throw new DOMException("cancel", "AbortError"); },
  }, configurable: true });
  await assert.rejects(downloadBackupBlob(original, manifest, { nativeShareOnly: true }), { name: "AbortError" });
  console.log("PASS:", target, "bytes,", parts.length, "parts, unreadable original, retry CRC, iOS and desktop rejoin, invalid sets, cancellation");
})().catch(error => { console.error(error); process.exitCode = 1; });
