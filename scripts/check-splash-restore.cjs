// Run from the app root with node scripts/check-splash-restore.cjs.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const ts = require("typescript");

function load(file, deps, globals = {}) {
  const source = fs.readFileSync(file, "utf8");
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const exports = {};
  vm.runInNewContext(js, { exports, require: id => {
    assert.ok(id in deps, id);
    return deps[id];
  }, ...globals });
  return exports;
}

let mode = "browser", nav = "reload", now = 1000, stored;
const sessionStorage = {
  setItem(_, raw) { stored = raw; },
  getItem() { return stored; },
  removeItem() { stored = undefined; },
};
let reloads = 0, pending = false, timerId = 0;
const timers = new Map();
const clock = {
  setTimeout(fn, ms) { timers.set(++timerId, { fn, ms }); return timerId; },
  clearTimeout(id) { timers.delete(id); },
};
function fire(ms) {
  for (const [id, timer] of [...timers]) {
    if (timer.ms === ms) { timers.delete(id); timer.fn(); }
  }
}
const location = { pathname: "/", reload() { reloads++; } };
const { standalone, createRestoreRestart, rememberRestore, takeRestore, restartAction, completeRestore } = load(
  "lib/cloud-backup/restart.ts",
  { "@/lib/pwa-display-mode": { getRuntimePwaDisplayMode: () => mode } },
  { sessionStorage, window: clock, location, Date: { now: () => now },
    performance: { getEntriesByType: () => [{ type: nav }] } },
);

rememberRestore("local", standalone());
const marker = takeRestore(standalone());
assert.equal(restartAction(marker, "local"), "enter");
assert.equal(restartAction(marker, "other"), "stay");
assert.equal(takeRestore(standalone()), undefined);
rememberRestore("local", standalone());
now += 61000;
assert.equal(takeRestore(standalone()), undefined);
assert.equal(restartAction(marker, "local"), "stay");
nav = "navigate";
rememberRestore("local", standalone());
assert.equal(takeRestore(standalone()), undefined);
mode = "standalone";
rememberRestore("local", standalone());
assert.equal(restartAction(takeRestore(standalone()), "local"), "hint");
nav = "reload";
const setPending = value => { pending = value; };
const pwa = createRestoreRestart("local", true, standalone(), setPending);
mode = "browser";
fire(1400);
assert.equal(reloads, 0);
assert.equal(restartAction(takeRestore(false), "local"), "hint");
pwa.dispose();

const launchedStandalone = standalone();
mode = "fullscreen";
const slow = createRestoreRestart("local", true, launchedStandalone, setPending);
slow.manual();
slow.manual();
fire(1400);
fire(3000);
assert.equal(reloads, 1);
assert.equal(pending, true);
assert.equal(JSON.parse(stored).manual, false);
fire(5000);
assert.equal(pending, false);
assert.equal(reloads, 1);
mode = "browser";
assert.equal(restartAction(takeRestore(false), "local"), "enter");
slow.dispose();

location.reload = () => { reloads++; throw Error("blocked"); };
const blocked = createRestoreRestart("local", true, false, setPending);
fire(1400);
assert.equal(stored, undefined);
assert.equal(reloads, 2);
fire(5000);
location.reload = () => { reloads++; };
blocked.manual();
blocked.manual();
assert.equal(reloads, 3);
assert.equal(restartAction(takeRestore(false), "local"), "enter");
blocked.dispose();
const partial = createRestoreRestart("local", false, false, setPending);
fire(1400);
assert.equal(reloads, 3);
partial.manual();
assert.equal(reloads, 4);
assert.equal(stored, undefined);
partial.dispose();
sessionStorage.setItem = () => { throw Error("disabled"); };
assert.equal(rememberRestore("local", standalone()), false);
const unavailable = createRestoreRestart("local", true, false, setPending);
fire(1400);
assert.equal(reloads, 4);
unavailable.manual();
assert.equal(reloads, 5);
unavailable.dispose();
assert.equal(timers.size, 0);
assert.equal(completeRestore({ added: 0, overwritten: 0, skipped: 5, errors: [] }), false);

const payload = { moduleId: "settings", sources: [{ type: "kv", records: [] }] };
const mod = { id: "settings", label: "Test", bytes: 20, records: 1, hash: "ok", parts: ["data"] };
const manifest = { format: "ai-phone-cloud-backup", version: 1, createdAt: "2026-12-30",
  totalBytes: 20, totalRecords: 1, combinedHash: "ok", modules: [mod] };
const storage = {
  async getObject(_, path) {
    if (path === "chosen") return new Blob([JSON.stringify(manifest)]);
    if (path === "data") return new Blob([JSON.stringify(payload)]);
    if (path === "interrupt") throw Error("offline");
    return null;
  },
};
let writes = 0, counts, percent;
const navigator = {};
const { restoreFromCloudManifest, listCloudBackups } = load("lib/cloud-backup/engine.ts", {
  "../kv-db": { registerKvMigration() {} }, "../data-management/backup": {},
  "../data-management/serializers": {}, "../sha256-stream": { sha256TextHex: () => "ok" },
  "./storage-client": storage,
  "../data-management/idb": { async importSource(_, overwrite) {
    assert.equal(overwrite, true);
    assert.ok(counts);
    writes++;
    return { added: 1, overwritten: 0, skipped: 0, errors: [] };
  } },
}, { Blob, navigator });
function restore(name = "chosen") {
  counts = undefined;
  return restoreFromCloudManifest({}, name, {
    overwrite: true, onWriteStart: total => { counts = total; },
    onProgress: p => { percent = p.percent; },
  });
}
(async () => {
  const names = ["01", "04", "02", "05", "03"].map(day => "2026-12-" + day + "T00-00-00-000Z.json");
  storage.listObjects = async () => names.map(name => ({ name }));
  const originalGet = storage.getObject;
  const reads = [];
  storage.getObject = async (_, path) => {
    reads.push(path);
    return path.includes("12-04") ? null : new Blob([JSON.stringify(manifest)]);
  };
  const recent = await listCloudBackups({}, 3);
  assert.deepEqual(reads, [names[3], names[1], names[4]].map(name => "manifests/" + name));
  assert.equal(recent.length, 3);
  assert.ok(recent[1].error);
  assert.equal((await listCloudBackups({})).length, 5, "Settings still lists every manifest");
  storage.getObject = originalGet;

  navigator.locks = { request: (_, options, callback) => callback(null) };
  await assert.rejects(restore(), /另一个页面/);
  delete navigator.locks;
  await assert.rejects(restore("removed"), /找不到/);
  assert.equal(writes, 0);
  assert.equal(counts, undefined);
  assert.equal(completeRestore(await restore()), true);
  mod.mediaRefs = ["missing"];
  const result = await restore();
  assert.equal(percent, 100);
  assert.match(result.errors[0], /媒体/);
  assert.equal(completeRestore(result), false);
  delete mod.mediaRefs;
  manifest.modules.push({ ...mod, parts: ["interrupt"] });
  await assert.rejects(restore(), /offline/);
  assert.equal(counts.added, 1);
  assert.equal(writes, 3);
  console.log("PASS splash restart, identity, expiry, PWA, unavailable storage, lock, missing manifest, media and partial writes");
})().catch(error => { console.error(error); process.exitCode = 1; });
