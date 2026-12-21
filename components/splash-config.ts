export type SplashPeriod = "day" | "night";

const DAY_START_HOUR = 7;
const NIGHT_START_HOUR = 19;

export interface SplashMistConfig {
  enabled: boolean;
  textureSofteningCssPx: number; // 原底图纹理柔化，按屏幕 CSS 像素计算
  blurRadius: number;       // 光学柔焦半径 (px)
  topStrength: number;      // 顶部雾气强度 (0~1)
  bottomStrength: number;   // 底部保底雾度 (0~1)
  transitionRange: number;  // 过渡覆盖范围 (0~1)
  cloudUndulation: number;  // 大尺度云雾起伏 (0~1)
  edgeCondensation: number; // 边缘凝露加厚 (0~1)
  milkyDiffusion: number;   // 雾面乳白漫射 (0~1)
  clearStreaks: number;     // 清透水痕划开 (0~1)
  seed: number;             // 云雾形态种子
}

export interface SplashThemePreset {
  period: SplashPeriod;
  imageSrc: string;
  fallbackBg: string;
  objectPositionY: number;  // 0~100 (%)
  warmGlowOpacity: number;  // 0~1
  titleColor: string;
  titleShadow: string;
  buttonBg: string;
  buttonIconColor: string;
  mist: SplashMistConfig;
}

/** 昼夜自动切换规则：07:00–18:59 白天，19:00–06:59 夜晚 */
export function resolveSplashPeriod(now: Date = new Date()): SplashPeriod {
  if (typeof window !== "undefined") {
    const override = new URLSearchParams(window.location.search).get("splash");
    if (override === "day" || override === "night") return override;
  }
  const hour = now.getHours();
  return hour >= DAY_START_HOUR && hour < NIGHT_START_HOUR ? "day" : "night";
}

export const SPLASH_TRANSITION = {
  durationMs: 850,
  easing: "cubic-bezier(0.22, 1, 0.36, 1)",
  exitBlurPx: 14,
  exitScale: 1.045,
  titleExitOffsetY: -6,
  desktopStartScale: 0.975,
  desktopStartBlurPx: 4,
} as const;

export const SPLASH_PRESETS: Record<SplashPeriod, SplashThemePreset> = {
  day: {
    period: "day",
    imageSrc: "/images/splash-day-hd-v1.webp",
    fallbackBg: "#d9dad5",
    objectPositionY: 50,
    warmGlowOpacity: 0.1,
    titleColor: "rgba(44, 48, 53, 0.98)",
    titleShadow: "0 3px 6px rgba(44, 48, 53, 0.41)",
    buttonBg: "rgba(255, 255, 255, 0.30)",
    buttonIconColor: "rgba(44, 48, 53, 0.82)",
    mist: {
      enabled: true,
      textureSofteningCssPx: 0.4,
      blurRadius: 8,
      topStrength: 0.66,
      bottomStrength: 0.31,
      transitionRange: 0.66,
      cloudUndulation: 0.09,
      edgeCondensation: 0.25,
      milkyDiffusion: 0.16,
      clearStreaks: 0.61,
      seed: 278270,
    },
  },
  night: {
    period: "night",
    imageSrc: "/images/splash-night-hd-v1.webp",
    fallbackBg: "#1e2a36",
    objectPositionY: 50,
    warmGlowOpacity: 0,
    titleColor: "rgba(244, 243, 239, 0.85)",
    titleShadow: "0 3px 14px rgba(244, 243, 239, 0.53)",
    buttonBg: "rgba(255, 255, 255, 0.16)",
    buttonIconColor: "rgba(244, 243, 239, 0.86)",
    mist: {
      enabled: true,
      textureSofteningCssPx: 0.1,
      blurRadius: 8,
      topStrength: 0.66,
      bottomStrength: 0.34,
      transitionRange: 0.78,
      cloudUndulation: 0.05,
      edgeCondensation: 0.04,
      milkyDiffusion: 0.16,
      clearStreaks: 0.61,
      seed: 212489,
    },
  },
};

// CSSOM changes leave the server-rendered DOM intact during hydration.
export const SPLASH_INITIAL_STYLE = `:root{--splash-initial-bg:${SPLASH_PRESETS.night.fallbackBg};--splash-initial-period:night;}`;
export const SPLASH_INITIAL_SCRIPT = `(() => {
  try {
    const override = new URLSearchParams(window.location.search).get("splash");
    const hour = new Date().getHours();
    const period = override === "day" || override === "night" ? override :
      (hour >= ${DAY_START_HOUR} && hour < ${NIGHT_START_HOUR} ? "day" : "night");
    const color = period === "day" ? ${JSON.stringify(SPLASH_PRESETS.day.fallbackBg)} : ${JSON.stringify(SPLASH_PRESETS.night.fallbackBg)};
    const sheet = document.getElementById("splash-initial-background").sheet;
    sheet.insertRule(":root{--splash-initial-bg:" + color + ";--splash-initial-period:" + period + ";}", sheet.cssRules.length);
  } catch {}
})();`;
