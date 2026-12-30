"use client";

import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ArrowRight, CloudDownload } from "lucide-react";
import {
  resolveSplashPeriod,
  SPLASH_PRESETS,
  SPLASH_TRANSITION,
  type SplashPeriod,
} from "./splash-config";
import { renderSplashMistGlass } from "./splash-mist-webgl";

interface SplashAnimationProps {
  ready?: boolean;
  exiting?: boolean;
  onRestore?: () => void;
  blocked?: boolean;
  onEnter?: () => void;
}

const PHRASE_GROUPS = [
  { text: "float", baseDelay: 0.08, step: 0.09 },
  { text: " · ", baseDelay: 0.62, step: 0.05 },
  { text: "septimo", baseDelay: 0.86, step: 0.085 },
] as const;

export function SplashAnimation({
  ready = true,
  exiting = false,
  onEnter, onRestore, blocked,
}: SplashAnimationProps) {
  const [period, setPeriod] = useState<SplashPeriod | null>(null);
  const preset = SPLASH_PRESETS[period ?? "day"];
  const [started, setStarted] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const initialPeriod = getComputedStyle(document.documentElement).getPropertyValue("--splash-initial-period").trim();
    setPeriod(initialPeriod === "day" || initialPeriod === "night" ? initialPeriod : resolveSplashPeriod());
    void document.fonts?.load('400 18px "Cormorant Garamond"').catch(() => undefined);
  }, []);

  const letters = useMemo(() => {
    const result: Array<{ char: string; delay: number; key: string }> = [];
    PHRASE_GROUPS.forEach((group, gIdx) => {
      Array.from(group.text).forEach((char, cIdx) => {
        result.push({
          char,
          delay: Number((group.baseDelay + cIdx * group.step).toFixed(3)),
          key: `${gIdx}-${cIdx}`,
        });
      });
    });
    return result;
  }, []);

  useEffect(() => {
    if (period === null) return;
    let cancelled = false;
    let stopMist = () => {};
    let raf1 = 0;
    let raf2 = 0;

    const img = new Image();
    img.src = preset.imageSrc;

    const decodePromise =
      typeof img.decode === "function"
        ? img.decode().catch(() => undefined)
        : new Promise<void>((resolve) => {
            img.onload = () => resolve();
            img.onerror = () => resolve();
          });

    void decodePromise.then(() => {
      if (cancelled) return;
      if (canvasRef.current && img.naturalWidth > 0) {
        stopMist = renderSplashMistGlass(
          canvasRef.current,
          img,
          preset.mist,
          preset.objectPositionY,
          preset.warmGlowOpacity
        );
      }
      raf1 = requestAnimationFrame(() => {
        raf2 = requestAnimationFrame(() => {
          if (!cancelled) setStarted(true);
        });
      });
    });

    return () => {
      cancelled = true;
      stopMist();
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
  }, [preset, period]);

  const stageVars = {
    "--splash-bg": period ? preset.fallbackBg : undefined,
    "--splash-title-color": preset.titleColor,
    "--splash-title-shadow": preset.titleShadow,
    "--splash-btn-bg": preset.buttonBg,
    "--splash-btn-color": preset.buttonIconColor,
    "--splash-exit-ms": `${SPLASH_TRANSITION.durationMs}ms`,
    "--splash-exit-ease": SPLASH_TRANSITION.easing,
    "--splash-exit-blur": `${SPLASH_TRANSITION.exitBlurPx}px`,
    "--splash-exit-scale": SPLASH_TRANSITION.exitScale,
    "--splash-title-exit-y": `${SPLASH_TRANSITION.titleExitOffsetY}px`,
  } as CSSProperties;

  return (
    <div
      className={`fs-splash-stage${exiting ? " is-exiting" : ""}`}
      data-period={period ?? undefined}
      style={stageVars}
    >
      {/* 首帧完成后一起显示底图和雾面，渲染失败时显示同组底图兜底。 */}
      <div className={`fs-splash-image${started ? " is-ready" : ""}`} aria-hidden="true">
        <div
          className="fs-splash-bg"
          style={{
            backgroundImage: period ? `url('${preset.imageSrc}')` : undefined,
            backgroundPosition: `center ${preset.objectPositionY}%`,
          }}
        />
        <canvas ref={canvasRef} className="fs-splash-canvas" />
      </div>

      {/* 电影感模糊浸出标题：float · septimo */}
      <div className={`fs-splash-title-wrap${started ? " is-started" : ""}`}>
        <h1 className="fs-splash-title" aria-label="float · septimo">
          {letters.map((item) => (
            <span
              key={item.key}
              className="fs-splash-char"
              style={{ animationDelay: `${item.delay}s` }}
            >
              {item.char === " " ? " " : item.char}
            </span>
          ))}
        </h1>
      </div>

      {onRestore && (
        <button type="button" aria-label="拉取备份后进入"
          className={`fs-splash-enter${ready ? " is-ready" : ""}`}
          style={{ marginLeft: -32 }} disabled={!ready || exiting || blocked} onClick={onRestore}>
          <CloudDownload size={18} strokeWidth={1.6} />
        </button>
      )}
      <button
        type="button"
        className={`fs-splash-enter${ready ? " is-ready" : ""}`}
        onClick={onEnter}
        style={{ marginLeft: onRestore ? 32 : 0 }}
        disabled={!ready || exiting || blocked}
        aria-label="进入桌面"
      >
        <ArrowRight size={18} strokeWidth={1.6} />
      </button>


    </div>
  );
}
