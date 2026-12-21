"use client";

import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ArrowRight } from "lucide-react";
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
  onEnter,
}: SplashAnimationProps) {
  const [period, setPeriod] = useState<SplashPeriod | null>(null);
  const preset = SPLASH_PRESETS[period ?? "day"];
  const [started, setStarted] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    setPeriod(resolveSplashPeriod());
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
    "--splash-bg": preset.fallbackBg,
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
      {/* 兜底底图层（WebGL 首帧就绪前保证无缝显示） */}
      <div
        className="fs-splash-bg"
        style={{
          backgroundImage: period ? `url('${preset.imageSrc}')` : undefined,
          backgroundPosition: `center ${preset.objectPositionY}%`,
        }}
        aria-hidden="true"
      />

      {/* 双图柔焦混合水雾 WebGL 画布 */}
      <canvas ref={canvasRef} className="fs-splash-canvas" aria-hidden="true" />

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

      {/* 底部无描边半透明圆形进入按钮 */}
      <button
        type="button"
        className={`fs-splash-enter${ready ? " is-ready" : ""}`}
        onClick={onEnter}
        disabled={!ready || exiting}
        aria-label="进入桌面"
      >
        <ArrowRight size={18} strokeWidth={1.6} />
      </button>

      <style jsx global>{`
        .fs-splash-stage {
          position: absolute;
          inset: 0;
          overflow: hidden;
          background: var(--splash-bg);
          transform-origin: center center;
          transition:
            opacity var(--splash-exit-ms) var(--splash-exit-ease),
            transform var(--splash-exit-ms) var(--splash-exit-ease),
            filter var(--splash-exit-ms) var(--splash-exit-ease);
          will-change: opacity, transform, filter;
        }
        .fs-splash-stage.is-exiting {
          opacity: 0;
          transform: scale(var(--splash-exit-scale));
          filter: blur(var(--splash-exit-blur));
          pointer-events: none;
        }

        .fs-splash-bg,
        .fs-splash-canvas {
          position: absolute;
          inset: 0;
          width: 100%;
          height: 100%;
          pointer-events: none;
        }
        .fs-splash-bg {
          background-size: cover;
          background-repeat: no-repeat;
        }
        .fs-splash-canvas {
          opacity: 0;
          transition: opacity 0.25s ease;
        }

        .fs-splash-title-wrap {
          position: absolute;
          top: 26%;
          left: 50%;
          z-index: 3;
          transform: translateX(calc(-50% + 5px));
          pointer-events: none;
          transition:
            opacity calc(var(--splash-exit-ms) * 0.5) var(--splash-exit-ease),
            transform calc(var(--splash-exit-ms) * 0.55) var(--splash-exit-ease);
        }
        .fs-splash-stage.is-exiting .fs-splash-title-wrap {
          opacity: 0;
          transform: translate3d(calc(-50% + 5px), var(--splash-title-exit-y), 0);
        }

        .fs-splash-title {
          margin: 0;
          padding-left: 0.16em; /* 自动抵消末尾字距实现视觉居中 */
          white-space: nowrap;
          font-family: "Cormorant Garamond", Georgia, serif;
          font-weight: 400;
          font-size: 18px;
          letter-spacing: 0.16em;
          line-height: 1.7;
          color: var(--splash-title-color);
          text-shadow: var(--splash-title-shadow);
        }
        .fs-splash-title-wrap.is-started .fs-splash-title {
          animation: fsSplashFloat 5.6s ease-in-out 2.5s infinite;
        }

        .fs-splash-char {
          display: inline-block;
          opacity: 0;
          filter: blur(13px);
          transform: translateY(2px);
          will-change: opacity, filter, transform;
        }
        .fs-splash-title-wrap.is-started .fs-splash-char {
          animation: fsSplashBlurIn 1.35s cubic-bezier(0.22, 1, 0.36, 1) forwards;
        }

        @keyframes fsSplashBlurIn {
          0% {
            opacity: 0;
            filter: blur(13px);
            transform: translateY(2px);
          }
          100% {
            opacity: 1;
            filter: blur(0px);
            transform: translateY(0);
          }
        }
        @keyframes fsSplashFloat {
          0%, 100% {
            transform: translateY(0px);
          }
          50% {
            transform: translateY(-2.5px);
          }
        }

        .fs-splash-enter {
          position: absolute;
          left: 50%;
          bottom: max(9%, calc(env(safe-area-inset-bottom, 0px) + 42px));
          z-index: 4;
          width: 44px;
          height: 44px;
          border: none;
          border-radius: 9999px;
          display: flex;
          align-items: center;
          justify-content: center;
          background: var(--splash-btn-bg);
          color: var(--splash-btn-color);
          backdrop-filter: blur(10px);
          -webkit-backdrop-filter: blur(10px);
          box-shadow: none;
          cursor: pointer;
          opacity: 0;
          transform: translateX(-50%) translateY(6px);
          transition:
            opacity 0.55s ease,
            transform 0.35s cubic-bezier(0.22, 1, 0.36, 1);
          -webkit-tap-highlight-color: transparent;
          touch-action: manipulation;
        }
        .fs-splash-enter.is-ready {
          opacity: 1;
          transform: translateX(-50%) translateY(0);
        }
        .fs-splash-enter:focus-visible {
          outline: 2px solid currentColor;
          outline-offset: 4px;
        }
        .fs-splash-enter:active {
          transform: translateX(-50%) scale(0.94);
        }
        .fs-splash-stage.is-exiting .fs-splash-enter {
          opacity: 0;
          transform: translateX(-50%) scale(0.92);
          transition-duration: 0.35s;
        }

        @media (prefers-reduced-motion: reduce) {
          .fs-splash-stage,
          .fs-splash-title-wrap,
          .fs-splash-enter {
            transition: none !important;
          }
          .fs-splash-stage.is-exiting {
            transform: none;
            filter: none;
          }
          .fs-splash-char {
            opacity: 1;
            filter: none;
            transform: none;
            animation: none !important;
          }
          .fs-splash-title {
            animation: none !important;
          }
        }
      `}</style>
    </div>
  );
}
