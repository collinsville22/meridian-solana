#!/usr/bin/env bun
/**
 * Syncs sanitized MIT crypto token SVGs from `@web3icons/core` (devDependency only)
 * into `apps/terminal/public/tokens/<symbol>.svg` + writes `LICENSE-web3icons-MIT.txt`.
 *
 * Zero bytes are bundled into `index.js` or `index.css`; icons load lazily via `<img src="/tokens/<sym>.svg">`.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const TERMINAL_ROOT = resolve(dirname(import.meta.path), "..");
const WEB3ICONS_ROOT = join(TERMINAL_ROOT, "node_modules", "@web3icons", "core");
const OUT_DIR = join(TERMINAL_ROOT, "public", "tokens");

/** All 12 verified Pyth feeds (`packages/sdk/src/constants.ts`) + top 30 ecosystem tickers. */
export const TARGET_TOKEN_SYMBOLS = [
  // 12 Pyth feeds (100% guaranteed)
  "btc",
  "eth",
  "sol",
  "jup",
  "wif",
  "sui",
  "doge",
  "bonk",
  "avax",
  "link",
  "arb",
  "hype",
  // Top 30 ecosystem tokens
  "usdc",
  "usdt",
  "jitosol",
  "pyth",
  "jto",
  "rndr",
  "op",
  "aave",
  "uni",
  "pepe",
  "tia",
  "sei",
  "ray",
  "orca",
  "w",
  "drift",
  "tnsr",
  "popcat",
  "pengu",
  "xrp",
  "ada",
  "bnb",
  "ton",
  "ltc",
  "near",
  "apt",
  "mkr",
  "ena",
  "ondo",
  "trx",
] as const;

/** Network-branded SVG overrides inside `@web3icons/core` for tokens shipped under `networks/branded`. */
const NETWORK_BRANDED_MAP: Readonly<Record<string, string>> = {
  hype: "hyper-evm",
  ton: "ton",
};

/**
 * Clean minimal MIT vector marks for tokens not yet published in `@web3icons/core@4.0.61`.
 * Every mark is a self-contained 24x24 pure-vector SVG with zero external refs or scripts.
 */
const FALLBACK_MIT_SVGS: Readonly<Record<string, string>> = {
  // dogwifhat (WIF) — iconic pink knitted beanie silhouette
  wif: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">
  <circle cx="12" cy="12" r="10.5" fill="#D98A6C"/>
  <path d="M5.2 13.8C5.2 9.4 8.2 6.2 12 6.2C15.8 6.2 18.8 9.4 18.8 13.8H5.2Z" fill="#E87A90"/>
  <rect x="4.5" y="13.2" width="15" height="3.4" rx="1.7" fill="#C95872"/>
  <circle cx="12" cy="5.4" r="1.6" fill="#F29EB0"/>
  <circle cx="9.2" cy="18.1" r="1.05" fill="#2A1B14"/>
  <circle cx="14.8" cy="18.1" r="1.05" fill="#2A1B14"/>
</svg>`,

  // Bonk (BONK) — vibrant orange solar-flame emblem
  bonk: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">
  <circle cx="12" cy="12" r="10.5" fill="#F97316"/>
  <path d="M7.6 15.6C7.6 11.7 9.6 8.6 12 6.2C14.4 8.6 16.4 11.7 16.4 15.6C16.4 17.7 14.5 19.2 12 19.2C9.5 19.2 7.6 17.7 7.6 15.6Z" fill="#FDE047"/>
  <circle cx="10.1" cy="13.8" r="1.15" fill="#7C2D12"/>
  <circle cx="13.9" cy="13.8" r="1.15" fill="#7C2D12"/>
  <path d="M10.4 16.4C11.2 17.1 12.8 17.1 13.6 16.4" stroke="#7C2D12" stroke-width="1.3" stroke-linecap="round"/>
</svg>`,

  // JitoSOL — emerald/teal liquid staking prism mark
  jitosol: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">
  <circle cx="12" cy="12" r="10.5" fill="#0F172A"/>
  <path d="M6.5 8.5H17.5L15.3 11.1H4.8L6.5 8.5Z" fill="#34D399"/>
  <path d="M8.7 12.9H19.2L17.5 15.5H6.5L8.7 12.9Z" fill="#2DD4BF"/>
  <circle cx="12" cy="12" r="2.1" fill="#A7F3D0"/>
</svg>`,

  // Jito (JTO) — crisp geometric green split chevron
  jto: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">
  <circle cx="12" cy="12" r="10.5" fill="#10B981"/>
  <path d="M7 9.2L12 6.2L17 9.2V12L12 9L7 12V9.2Z" fill="#FFFFFF"/>
  <path d="M7 14.8L12 17.8L17 14.8V12L12 15L7 12V14.8Z" fill="#D1FAE5"/>
</svg>`,

  // Orca (ORCA) — minimalist ocean wave + dorsal fin
  orca: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">
  <circle cx="12" cy="12" r="10.5" fill="#111827"/>
  <path d="M5.5 15.5C7.4 10.2 11.4 7.2 16.5 7.6C14.7 9.7 14.8 11.8 16.8 13.8C13.6 15.2 9.4 16.2 5.5 15.5Z" fill="#FACC15"/>
  <circle cx="12.6" cy="11.4" r="1.2" fill="#111827"/>
</svg>`,

  // Wormhole (W) — concentric portal rings
  w: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">
  <circle cx="12" cy="12" r="10.5" fill="#111116"/>
  <circle cx="12" cy="12" r="7" stroke="#E5E7EB" stroke-width="1.6"/>
  <circle cx="12" cy="12" r="3.6" stroke="#A78BFA" stroke-width="1.6"/>
  <circle cx="12" cy="12" r="1.3" fill="#FFFFFF"/>
</svg>`,

  // Drift (DRIFT) — stylized magenta-to-cyan tri-arc
  drift: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">
  <circle cx="12" cy="12" r="10.5" fill="#18122B"/>
  <path d="M6.8 8.2H12.4C15.5 8.2 17.6 9.9 17.6 12C17.6 14.1 15.5 15.8 12.4 15.8H6.8L8.8 13.4H12.2C13.8 13.4 14.9 12.8 14.9 12C14.9 11.2 13.8 10.6 12.2 10.6H8.8L6.8 8.2Z" fill="#F472B6"/>
  <path d="M6.8 15.8L9.6 12L6.8 8.2H9.6L12.4 12L9.6 15.8H6.8Z" fill="#38BDF8"/>
</svg>`,

  // Tensor (TNSR) — crisp precision T-prism
  tnsr: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">
  <circle cx="12" cy="12" r="10.5" fill="#18181B"/>
  <path d="M5.6 8.2H18.4L16.8 10.8H13.3V17.4L10.7 19V10.8H7.2L5.6 8.2Z" fill="#F4F4F5"/>
</svg>`,

  // Pudgy Penguins (PENGU) — clean arctic crest
  pengu: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">
  <circle cx="12" cy="12" r="10.5" fill="#38BDF8"/>
  <ellipse cx="12" cy="13.4" rx="5.6" ry="6.2" fill="#0F172A"/>
  <ellipse cx="12" cy="14.5" rx="3.7" ry="4.4" fill="#FFFFFF"/>
  <path d="M10.2 12.5H13.8L12 14.6L10.2 12.5Z" fill="#FB923C"/>
  <circle cx="9.8" cy="10.8" r="0.95" fill="#FFFFFF"/>
  <circle cx="14.2" cy="10.8" r="0.95" fill="#FFFFFF"/>
</svg>`,

  // Ethena (ENA) — twin-chevron orbital diamond
  ena: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">
  <circle cx="12" cy="12" r="10.5" fill="#111116"/>
  <path d="M6.8 12L12 6.4L17.2 12L12 17.6L6.8 12Z" stroke="#E5E7EB" stroke-width="1.8" stroke-linejoin="round"/>
  <path d="M9.6 12H14.4" stroke="#E5E7EB" stroke-width="1.8" stroke-linecap="round"/>
</svg>`,

  // Ondo (ONDO) — architectural wave bands
  ondo: `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">
  <circle cx="12" cy="12" r="10.5" fill="#0B132B"/>
  <path d="M6.5 9.5C8.5 7.8 15.5 7.8 17.5 9.5" stroke="#FFFFFF" stroke-width="1.8" stroke-linecap="round"/>
  <path d="M5.8 12.5C8.2 10.8 15.8 10.8 18.2 12.5" stroke="#93C5FD" stroke-width="1.8" stroke-linecap="round"/>
  <path d="M6.5 15.5C8.5 13.8 15.5 13.8 17.5 15.5" stroke="#60A5FA" stroke-width="1.8" stroke-linecap="round"/>
</svg>`,
};

export function sanitizeSvg(raw: string): string {
  let cleaned = raw
    .replace(/<\?xml[\s\S]*?\?>/gi, "")
    .replace(/<!DOCTYPE[\s\S]*?>/gi, "")
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, "")
    .replace(/<(?:iframe|object|embed)\b[\s\S]*?(?:<\/(?:iframe|object|embed)>|\/>)/gi, "")
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\b(?:xlink:)?href\s*=\s*(?:"\s*(?:javascript|data):[^"]*"|'\s*(?:javascript|data):[^']*')/gi, "")
    .trim();

  if (!cleaned.startsWith("<svg") || !cleaned.endsWith("</svg>")) {
    throw new Error("Sanitized SVG failed root <svg>...</svg> validation.");
  }
  if (/<script\b|<foreignObject\b|javascript:/i.test(cleaned)) {
    throw new Error("Sanitized SVG still contains forbidden active content.");
  }
  if (!/xmlns\s*=/.test(cleaned)) {
    cleaned = cleaned.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  return `${cleaned}\n`;
}

async function loadFromWeb3Icons(symbol: string): Promise<string | null> {
  const networkSlug = NETWORK_BRANDED_MAP[symbol];
  const candidates: string[] = [];
  if (networkSlug) {
    candidates.push(join(WEB3ICONS_ROOT, "dist", "svgs", "networks", "branded", `${networkSlug}.svg.js`));
  }
  candidates.push(
    join(WEB3ICONS_ROOT, "dist", "svgs", "tokens", "branded", `${symbol.toUpperCase()}.svg.js`),
    join(WEB3ICONS_ROOT, "dist", "svgs", "tokens", "mono", `${symbol.toUpperCase()}.svg.js`)
  );

  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const mod = (await import(pathToFileURL(candidate).href)) as { default?: unknown };
    if (typeof mod.default === "string" && mod.default.includes("<svg")) {
      return mod.default;
    }
  }
  return null;
}

async function main(): Promise<void> {
  mkdirSync(OUT_DIR, { recursive: true });

  const pkgPath = join(WEB3ICONS_ROOT, "package.json");
  let pkgVersion = "unknown";
  if (existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
    pkgVersion = pkg.version ?? pkgVersion;
  }

  let fromWeb3Icons = 0;
  let fromFallback = 0;

  for (const symbol of TARGET_TOKEN_SYMBOLS) {
    const web3Svg = await loadFromWeb3Icons(symbol);
    let rawSvg: string | null = web3Svg;
    if (rawSvg) {
      fromWeb3Icons += 1;
    } else if (FALLBACK_MIT_SVGS[symbol]) {
      rawSvg = FALLBACK_MIT_SVGS[symbol]!;
      fromFallback += 1;
    }

    if (!rawSvg) {
      throw new Error(`Missing SVG source for required token symbol "${symbol}".`);
    }

    const sanitized = sanitizeSvg(rawSvg);
    writeFileSync(join(OUT_DIR, `${symbol}.svg`), sanitized, "utf8");
  }

  const licenseText = [
    "MIT License",
    "",
    `Token SVGs in this directory were extracted from @web3icons/core@${pkgVersion}`,
    "(https://github.com/0xa3k5/web3icons, Copyright (c) 0xa3k5) and Project MERIDIAN",
    "fallback vector marks, all distributed under the MIT License.",
    "",
    "Permission is hereby granted, free of charge, to any person obtaining a copy",
    "of this software and associated documentation files (the \"Software\"), to deal",
    "in the Software without restriction, including without limitation the rights",
    "to use, copy, modify, merge, publish, distribute, sublicense, and/or sell",
    "copies of the Software, and to permit persons to whom the Software is",
    "furnished to do so, subject to the following conditions:",
    "",
    "The above copyright notice and this permission notice shall be included in all",
    "copies or substantial portions of the Software.",
    "",
    "THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR",
    "IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,",
    "FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE",
    "AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER",
    "LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,",
    "OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE",
    "SOFTWARE.",
    "",
  ].join("\n");

  writeFileSync(join(OUT_DIR, "LICENSE-web3icons-MIT.txt"), licenseText, "utf8");

  console.log(
    `[sync-token-icons] Wrote ${TARGET_TOKEN_SYMBOLS.length} sanitized SVGs (${fromWeb3Icons} from @web3icons/core@${pkgVersion}, ${fromFallback} MIT vector marks) + LICENSE-web3icons-MIT.txt -> ${OUT_DIR}`
  );
}

if (import.meta.main) {
  await main();
}
