import { useCallback, useEffect, useRef, useState } from "react";

// Image actions shared by the Prompts and Logos tabs. Phones get Save/Share
// (the Web Share API with the file), desktops Copy image (a PNG on the
// clipboard). Each hides where unsupported.

export type Flash = "idle" | "done" | "failed";

// A button's brief "Copied" (or failed) state.
export function useFlash(): [Flash, (s: Exclude<Flash, "idle">) => void] {
  const [state, setState] = useState<Flash>("idle");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const flash = useCallback((s: Exclude<Flash, "idle">) => {
    setState(s);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState("idle"), 1500);
  }, []);
  return [state, flash];
}

export const onPhone = () => window.matchMedia("(pointer: coarse)").matches;

export function canCopyImage(): boolean {
  if (typeof ClipboardItem === "undefined" || typeof navigator.clipboard?.write !== "function") return false;
  const supports = (ClipboardItem as unknown as { supports?: (type: string) => boolean }).supports;
  return typeof supports !== "function" || supports("image/png");
}

// Clipboard images must be PNG: redraw the image on a canvas (same origin,
// so the canvas stays readable). A raster image keeps its natural size.
// longSide is for vectors, whose natural size says little about how sharp
// they can be: the drawing is scaled so its longer side is that many pixels
// (a square of it when the image reports no size at all).
export function pngOf(src: string, { longSide }: { longSide?: number } = {}): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      let w = img.naturalWidth;
      let h = img.naturalHeight;
      if (longSide) {
        if (w > 0 && h > 0) {
          const scale = longSide / Math.max(w, h);
          w = Math.max(1, Math.round(w * scale));
          h = Math.max(1, Math.round(h * scale));
        } else {
          w = longSide;
          h = longSide;
        }
      }
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return reject(new Error("no 2d canvas"));
      ctx.drawImage(img, 0, 0, w, h);
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("no PNG"))), "image/png");
    };
    img.onerror = () => reject(new Error("image did not load"));
    img.src = src;
  });
}

// pngOf for bytes already in hand (a fetched file), drawn through an object
// URL that is let go once the drawing is done.
export function pngOfBlob(blob: Blob, opts: { longSide?: number } = {}): Promise<Blob> {
  const src = URL.createObjectURL(blob);
  return pngOf(src, opts).finally(() => URL.revokeObjectURL(src));
}
