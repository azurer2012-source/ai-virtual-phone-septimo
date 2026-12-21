import type { SplashMistConfig } from "./splash-config";

const VERTEX_SHADER = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER = `
precision highp float;

varying vec2 v_uv;
uniform sampler2D u_crisp;
uniform sampler2D u_soft;
uniform vec2 u_res;
uniform vec2 u_imgSize;
uniform float u_posY;
uniform float u_topStrength;
uniform float u_bottomStrength;
uniform float u_range;
uniform float u_undulation;
uniform float u_edge;
uniform float u_milky;
uniform float u_streaks;
uniform float u_seed;
uniform float u_warmGlow;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21) + u_seed * 0.00137);
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

float fbm(vec2 p) {
  float v = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 4; i++) {
    v += amp * noise(p);
    p = p * 2.03 + vec2(17.1, 31.7);
    amp *= 0.5;
  }
  return v;
}

vec2 coverUv(vec2 uv) {
  float viewAspect = u_res.x / max(u_res.y, 1.0);
  float imgAspect = u_imgSize.x / max(u_imgSize.y, 1.0);
  vec2 scale = viewAspect > imgAspect
    ? vec2(1.0, imgAspect / viewAspect)
    : vec2(viewAspect / imgAspect, 1.0);
  vec2 centered = (uv - 0.5) * scale + 0.5;
  float maxShiftY = max(0.0, 1.0 - scale.y);
  centered.y += (0.5 - u_posY) * maxShiftY;
  return clamp(centered, 0.001, 0.999);
}

void main() {
  // v_uv.y: 0 = bottom, 1 = top
  vec2 uv = coverUv(v_uv);
  vec3 crisp = texture2D(u_crisp, uv).rgb;
  vec3 soft = texture2D(u_soft, uv).rgb;

  float fromTop = 1.0 - v_uv.y;
  float span = max(u_range, 0.08);
  float grad = 1.0 - smoothstep(0.0, span, fromTop);

  // 大尺度云雾起伏
  float cloud = fbm(vec2(v_uv.x * 2.4, v_uv.y * 3.8) + fract(u_seed * 0.017) * 10.0);
  float mist = mix(u_bottomStrength, u_topStrength, grad);
  mist += (cloud - 0.5) * u_undulation * 1.4;

  // 边缘凝露加厚
  vec2 edgeDist = abs(v_uv - 0.5) * 2.0;
  float edgeMask = smoothstep(0.55, 1.05, length(edgeDist * vec2(1.0, 0.72)));
  mist += edgeMask * u_edge * 0.45;

  // 清透水痕划开
  float sx = v_uv.x * 11.0 + sin(v_uv.y * 5.0 + u_seed * 0.01) * 0.28;
  float colId = floor(sx);
  float localX = fract(sx) - 0.5;
  float hasStreak = step(0.62, hash(vec2(colId, 19.3)));
  float streakStart = hash(vec2(colId, 7.1)) * 0.45;
  float streakMask = smoothstep(streakStart, streakStart + 0.14, fromTop);
  float streakWidth = 0.045 + hash(vec2(colId, 3.7)) * 0.04;
  float clearTrack = hasStreak * streakMask * (1.0 - smoothstep(0.0, streakWidth, abs(localX)));
  mist *= (1.0 - clearTrack * u_streaks * 0.72);

  mist = clamp(mist, 0.0, 1.0);

  // 双图柔焦混合 + 雾面乳白漫射
  vec3 color = mix(crisp, soft, mist);
  vec3 milkyTint = vec3(0.96, 0.965, 0.975);
  color = mix(color, milkyTint, mist * u_milky * 0.48);

  // 柔和暖白光（白天 10%，夜晚 0%）
  if (u_warmGlow > 0.001) {
    float topGlow = exp(-pow(fromTop * 1.65, 2.0)) * (1.0 - abs(v_uv.x - 0.5) * 0.6);
    color = mix(color, vec3(1.0, 0.985, 0.955), clamp(topGlow, 0.0, 1.0) * u_warmGlow * 0.55);
  }

  // 极轻微光学胶片颗粒防色带
  float grain = (hash(gl_FragCoord.xy) - 0.5) * 0.006 * mist;
  gl_FragColor = vec4(clamp(color + grain, 0.0, 1.0), 1.0);
}
`;

function createSoftBlurCanvas(image: HTMLImageElement, blurRadius: number): HTMLCanvasElement {
  const maxDim = 960;
  const scale = Math.min(1, maxDim / Math.max(image.naturalWidth, image.naturalHeight, 1));
  const w = Math.max(1, Math.round(image.naturalWidth * scale));
  const h = Math.max(1, Math.round(image.naturalHeight * scale));
  const scaledBlur = Math.max(1, blurRadius * scale);

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return canvas;

  ctx.save();
  if (typeof Reflect.get(ctx, "filter") === "string") {
    ctx.filter = `blur(${scaledBlur}px)`;
    ctx.drawImage(image, 0, 0, w, h);
  } else {
    // 低版本 WebKit 兜底：降采样双线性柔焦
    const small = document.createElement("canvas");
    small.width = Math.max(16, Math.round(w / 10));
    small.height = Math.max(16, Math.round(h / 10));
    const sctx = small.getContext("2d");
    if (sctx) {
      sctx.drawImage(image, 0, 0, small.width, small.height);
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(small, 0, 0, w, h);
    } else {
      ctx.drawImage(image, 0, 0, w, h);
    }
  }
  ctx.restore();
  return canvas;
}

export function renderSplashMistGlass(
  canvas: HTMLCanvasElement,
  image: HTMLImageElement,
  config: SplashMistConfig,
  objectPositionY: number,
  warmGlowOpacity: number
): () => void {
  if (!config.enabled) return () => {};
  const gl = canvas.getContext("webgl", {
    alpha: false,
    antialias: false,
    powerPreference: "low-power",
  });
  if (!gl) return () => {};

  const shaders: WebGLShader[] = [];
  const textures: WebGLTexture[] = [];
  let program: WebGLProgram | null = null;
  let buffer: WebGLBuffer | null = null;
  let disposed = false;

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    window.removeEventListener("resize", draw);
    observer?.disconnect();
    canvas.removeEventListener("webglcontextlost", onContextLost);
    textures.forEach((t) => gl.deleteTexture(t));
    shaders.forEach((s) => gl.deleteShader(s));
    if (buffer) gl.deleteBuffer(buffer);
    if (program) gl.deleteProgram(program);
  };

  const onContextLost = (e: Event) => {
    e.preventDefault();
    canvas.style.opacity = "0";
    cleanup();
  };

  let resLoc: WebGLUniformLocation | null = null;
  let observer: ResizeObserver | undefined;

  const draw = () => {
    if (disposed || !program) return;
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const width = Math.max(1, Math.round(rect.width * dpr));
    const height = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      gl.viewport(0, 0, width, height);
    }
    gl.uniform2f(resLoc, width, height);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    canvas.style.opacity = "1";
  };

  try {
    const compile = (type: number, source: string) => {
      const shader = gl.createShader(type);
      if (!shader) throw new Error("Shader alloc failed");
      shaders.push(shader);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        throw new Error(gl.getShaderInfoLog(shader) || "Shader compile failed");
      }
      return shader;
    };

    program = gl.createProgram();
    if (!program) throw new Error("Program alloc failed");
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX_SHADER));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error("Program link failed");
    }
    gl.useProgram(program);

    buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW
    );
    const posLoc = gl.getAttribLocation(program, "a_pos");
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    const softCanvas = createSoftBlurCanvas(image, config.blurRadius);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);

    [image, softCanvas].forEach((source, index) => {
      const tex = gl.createTexture();
      if (!tex) throw new Error("Texture alloc failed");
      textures.push(tex);
      gl.activeTexture(gl.TEXTURE0 + index);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      gl.uniform1i(gl.getUniformLocation(program!, index === 0 ? "u_crisp" : "u_soft"), index);
    });

    resLoc = gl.getUniformLocation(program, "u_res");
    gl.uniform2f(gl.getUniformLocation(program, "u_imgSize"), image.naturalWidth, image.naturalHeight);
    gl.uniform1f(gl.getUniformLocation(program, "u_posY"), objectPositionY / 100);
    gl.uniform1f(gl.getUniformLocation(program, "u_topStrength"), config.topStrength);
    gl.uniform1f(gl.getUniformLocation(program, "u_bottomStrength"), config.bottomStrength);
    gl.uniform1f(gl.getUniformLocation(program, "u_range"), config.transitionRange);
    gl.uniform1f(gl.getUniformLocation(program, "u_undulation"), config.cloudUndulation);
    gl.uniform1f(gl.getUniformLocation(program, "u_edge"), config.edgeCondensation);
    gl.uniform1f(gl.getUniformLocation(program, "u_milky"), config.milkyDiffusion);
    gl.uniform1f(gl.getUniformLocation(program, "u_streaks"), config.clearStreaks);
    gl.uniform1f(gl.getUniformLocation(program, "u_seed"), config.seed);
    gl.uniform1f(gl.getUniformLocation(program, "u_warmGlow"), warmGlowOpacity);

    window.addEventListener("resize", draw);
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(draw);
      observer.observe(canvas);
    }
    canvas.addEventListener("webglcontextlost", onContextLost);
    draw();
  } catch {
    cleanup();
  }

  return cleanup;
}
