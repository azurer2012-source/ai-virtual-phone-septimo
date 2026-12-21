import { imageDataRGB } from "./vendor/stackblur-canvas";

/** Nearly Gaussian RGB blur without Canvas 2D filter support. Alpha is preserved. */
export function blurSplashPixels(pixels: ImageData, sigma: number): void {
  if (sigma <= 0) return;
  // StackBlur uses an integer triangular-kernel radius. Its variance is r(r+2)/6.
  const radius = Math.max(1, Math.min(254, Math.round(Math.sqrt(6 * sigma * sigma + 1) - 1)));
  // Blend a small blur with the original so subpixel softening (e.g. 0.1 CSS px)
  // does not jump to the minimum integer kernel's full strength.
  const amount = Math.min(1, 2 * sigma * sigma);
  const original = amount < 1 ? pixels.data.slice() : null;
  imageDataRGB(pixels, 0, 0, pixels.width, pixels.height, radius);
  if (original) {
    for (let i = 0; i < pixels.data.length; i += 4) {
      for (let channel = 0; channel < 3; channel++) {
        const index = i + channel;
        pixels.data[index] = Math.round(original[index] + (pixels.data[index] - original[index]) * amount);
      }
    }
  }
}

/** sigma is measured in source-image pixels, with optional texture downscaling. */
export function createSplashBlurTexture(
  image: HTMLImageElement,
  sigma: number,
  maxDimension: number = Infinity,
): HTMLCanvasElement {
  const scale = Math.min(1, maxDimension / Math.max(image.naturalWidth, image.naturalHeight, 1));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Splash blur canvas unavailable");
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  blurSplashPixels(pixels, sigma * scale);
  ctx.putImageData(pixels, 0, 0);
  return canvas;
}
