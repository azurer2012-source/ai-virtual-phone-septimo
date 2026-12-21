const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function load(source, dependencies = {}, globals = {}) {
  const module = { exports: {} };
  const javascript = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  vm.runInNewContext(javascript, { module, exports: module.exports, require: id => {
    if (!(id in dependencies)) throw Error(`Unexpected import ${id}`);
    return dependencies[id];
  }, ...globals });
  return module.exports;
}

const vendor = load(fs.readFileSync('lib/vendor/stackblur-canvas.js', 'utf8'));
function pixels(flat = false) {
  const data = new Uint8ClampedArray(64 * 64 * 4);
  for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
    const at = (y * 64 + x) * 4;
    const value = flat ? 110 : ((Math.floor(x / 2) + Math.floor(y / 2)) % 2) * 255;
    data.set([value, value, value, 255], at);
  }
  return { width: 64, height: 64, data };
}
function energy(image) {
  let total = 0;
  for (let y = 8; y < 56; y++) for (let x = 8; x < 56; x++) {
    const at = (y * 64 + x) * 4;
    total += Math.abs(image.data[at] - image.data[at - 4]) + Math.abs(image.data[at] - image.data[at - 256]);
  }
  return total;
}
const canvasDocument = { createElement() {
  const canvas = { width: 0, height: 0 };
  const ctx = {
    get filter() { throw Error('Canvas filter must not be accessed'); },
    drawImage() {},
    getImageData() { return { width: canvas.width, height: canvas.height, data: new Uint8ClampedArray(canvas.width * canvas.height * 4).fill(255) }; },
    putImageData(value) { canvas.result = value; },
  };
  canvas.getContext = () => ctx;
  return canvas;
} };
const blur = load(fs.readFileSync('lib/splash-image-blur.ts', 'utf8'), { './vendor/stackblur-canvas': vendor }, { document: canvasDocument });
const energies = [];
for (const sigma of [0, 0.1, 0.4, 1, 4]) {
  const image = pixels();
  blur.blurSplashPixels(image, sigma);
  energies.push(energy(image));
  for (let at = 3; at < image.data.length; at += 4) assert.equal(image.data[at], 255);
}
for (let i = 1; i < energies.length; i++) assert(energies[i] < energies[i - 1], 'Increasing blur must reduce fine detail, including subpixel radii');
const flat = pixels(true);
blur.blurSplashPixels(flat, 4);
for (let at = 0; at < flat.data.length; at += 4) assert(Math.abs(flat.data[at] - 110) <= 1);
const texture = blur.createSplashBlurTexture({ naturalWidth: 1200, naturalHeight: 2600 }, 8, 960);
assert.equal(texture.width, 443);
assert.equal(texture.height, 960);
assert(texture.result, 'A blurred image must be written without Canvas filter');

const current = load(fs.readFileSync('components/splash-config.ts', 'utf8')).SPLASH_PRESETS;
const unchangedMist = {
  day: { enabled: true, topStrength: 0.66, bottomStrength: 0.31, transitionRange: 0.66, cloudUndulation: 0.09, edgeCondensation: 0.25, milkyDiffusion: 0.16, clearStreaks: 0.61, seed: 278270 },
  night: { enabled: true, topStrength: 0.66, bottomStrength: 0.34, transitionRange: 0.78, cloudUndulation: 0.05, edgeCondensation: 0.04, milkyDiffusion: 0.16, clearStreaks: 0.61, seed: 212489 },
};
for (const [period, softening] of [['day', 0.4], ['night', 0.1]]) {
  assert.equal(current[period].mist.textureSofteningCssPx, softening);
  assert.equal(current[period].mist.blurRadius, 8);
  const actual = JSON.parse(JSON.stringify(current[period].mist));
  delete actual.textureSofteningCssPx;
  delete actual.blurRadius;
  assert.deepEqual(actual, unchangedMist[period], 'Other mist parameters must remain unchanged');
}
console.log(JSON.stringify({ result: 'passed', energies, texture: [texture.width, texture.height], canvasFilter: 'not used', otherPresets: 'unchanged' }));
