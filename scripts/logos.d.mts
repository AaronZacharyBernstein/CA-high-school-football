// Types for scripts/logos.mjs, the build-time half of the Logos tab.
import type { Plugin } from "vite";

export interface Logo {
  name: string;
  file: string;
  ext: string;
  type: string;
  bytes: number;
  url: string;
  link: string;
}

// A manifest entry plus what only the build and deploy need.
export interface BuildLogo extends Logo {
  // Absolute path of the source file.
  path: string;
  // Hex SHA-256 of the source bytes.
  sha256: string;
}

export interface Scan {
  logos: BuildLogo[];
  warnings: string[];
  errors: string[];
}

export const LOGOS_DIR: string;
export const LOGOS_DIR_ENV: string;
export const URL_PREFIX: string;
export const WARN_BYTES: number;
export const MAX_BYTES: number;
export const TYPES: Readonly<Record<string, string>>;

export function sniffType(bytes: Uint8Array): string | null;
export function formatBytes(bytes: number): string;
export function scanLogos(dir: string): Scan;
export function clientManifest(logos: readonly BuildLogo[]): Logo[];
export function copyLogos(logos: readonly BuildLogo[], outDir: string): number;
export function verifyLogos(logos: readonly BuildLogo[], outDir: string): { ok: boolean; problems: string[] };
export function logosPlugin(opts?: { dir?: string }): Plugin;
