import { useCallback, useEffect, useRef } from "react";
import type { JSX, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import {
  observeCanvasThemeChanges,
  parseCssColorToRgba,
  readCanvasTheme,
} from "../../utils/canvasTheme";

export interface SolvencySpecimenCheck {
  id: string;
  title: string;
  ok: boolean;
  detail?: string;
}

export interface HalftoneSolvencySpecimenProps {
  checks: readonly SolvencySpecimenCheck[];
  selectedId?: string | null;
  onSelectCheck?: (id: string) => void;
  liveSlot?: number | string | null;
  vaultDiffMicroUsdc?: bigint | number;
  xrayMode?: boolean;
  pending?: boolean;
  size?: number; // default 240
  className?: string;
}

/** True 8x8 Ordered Bayer Dither Matrix (thresholds 0..63). */
const BAYER_8X8: readonly number[] = [
  0, 32, 8, 40, 2, 34, 10, 42,
  48, 16, 56, 24, 50, 18, 58, 26,
  12, 44, 4, 36, 14, 46, 6, 38,
  60, 28, 52, 20, 62, 30, 54, 22,
  3, 35, 11, 43, 1, 33, 9, 41,
  51, 19, 59, 27, 49, 17, 57, 25,
  15, 47, 7, 39, 13, 45, 5, 37,
  63, 31, 55, 23, 61, 29, 53, 21,
];

const LOBE_COUNT = 7;
const OFFSCREEN_DIM = 120;
const GRID_STEP = 16;

function formatVaultDiff(raw: bigint | number | undefined, xrayMode: boolean): string {
  let micro = 0;
  if (typeof raw === "bigint") {
    micro = Number(raw);
  } else if (typeof raw === "number" && Number.isFinite(raw)) {
    micro = Math.trunc(raw);
  }
  const absMicro = Math.abs(micro);
  if (xrayMode) {
    return `${micro < 0 ? "−" : ""}${absMicro.toLocaleString("en-US")} µUSDC`;
  }
  const usd = absMicro / 1_000_000;
  return `${micro < 0 ? "−" : ""}$${usd.toFixed(2)} diff`;
}

function sectorFromCoords(x: number, y: number, cx: number, cy: number): number {
  const angle = Math.atan2(y - cy, x - cx);
  // Start sector 0 centered at top (-PI/2)
  const shifted = angle + Math.PI * 0.5 + Math.PI / LOBE_COUNT;
  const wrapped = ((shifted % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  return Math.floor((wrapped / (Math.PI * 2)) * LOBE_COUNT) % LOBE_COUNT;
}

/**
 * Artifact 4 — Proofs 8×8 Ordered Bayer Halftone Solvency Specimen.
 * Strictly Zero-GPU dirty-driven Canvas 2D (`0%` idle CPU, zero `rAF` loops):
 * `120×120` offscreen `ImageData` integer-upscaled 2× (`imageSmoothingEnabled = false`)
 * onto a `240×240` Cartesian grid with 7 radial crystal lobes + zero-blur Bayer horizon corona.
 */
export function HalftoneSolvencySpecimen({
  checks,
  selectedId = null,
  onSelectCheck,
  liveSlot = null,
  vaultDiffMicroUsdc = 0n,
  xrayMode = false,
  pending = false,
  size = 240,
  className,
}: HalftoneSolvencySpecimenProps): JSX.Element {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const offscreenRef = useRef<HTMLCanvasElement | null>(null);
  const hoverSectorRef = useRef<number | null>(null);
  const visibleRef = useRef<boolean>(true);
  const dirtyRef = useRef<boolean>(true);

  const propsRef = useRef({
    checks,
    selectedId,
    liveSlot,
    vaultDiffMicroUsdc,
    xrayMode,
    pending,
    size,
  });
  propsRef.current = { checks, selectedId, liveSlot, vaultDiffMicroUsdc, xrayMode, pending, size };

  const paint = useCallback((force = false) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      dirtyRef.current = true;
      return;
    }
    if (!force && !visibleRef.current) {
      dirtyRef.current = true;
      return;
    }
    dirtyRef.current = false;

    const {
      checks: list,
      selectedId: selId,
      liveSlot: slot,
      vaultDiffMicroUsdc: diffVal,
      xrayMode: xray,
      pending: isPending,
      size: cssSize,
    } = propsRef.current;

    const dim = Math.max(120, Math.round(cssSize));
    const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2);
    const targetPx = Math.floor(dim * dpr);
    if (canvas.width !== targetPx || canvas.height !== targetPx) {
      canvas.width = targetPx;
      canvas.height = targetPx;
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const theme = readCanvasTheme();

    // Ensure 120x120 offscreen Bayer buffer
    let off = offscreenRef.current;
    if (!off && typeof document !== "undefined") {
      off = document.createElement("canvas");
      off.width = OFFSCREEN_DIM;
      off.height = OFFSCREEN_DIM;
      offscreenRef.current = off;
    }

    const fgRgba = parseCssColorToRgba(theme.fg1);
    const okRgba = parseCssColorToRgba(theme.zenith);
    const failRgba = parseCssColorToRgba(theme.nadir);
    const noonRgba = parseCssColorToRgba(theme.noon);
    const mutedRgba = parseCssColorToRgba(theme.fg3);

    const sectorStates = Array.from({ length: LOBE_COUNT }, (_, i) => {
      const chk = list[i];
      const ok = chk ? chk.ok : true;
      const isSel = chk ? chk.id === selId : false;
      const isHov = hoverSectorRef.current === i;
      return { ok, isSel, isHov };
    });

    if (off) {
      const octx = off.getContext("2d");
      if (octx) {
        const img = octx.createImageData(OFFSCREEN_DIM, OFFSCREEN_DIM);
        const data = img.data;
        const half = OFFSCREEN_DIM * 0.5;
        const maxR = OFFSCREEN_DIM * 0.44;
        const sectorArc = (Math.PI * 2) / LOBE_COUNT;

        for (let py = 0; py < OFFSCREEN_DIM; py += 1) {
          const dy = py - half + 0.5;
          const bayerRow = (py & 7) * 8;
          for (let px = 0; px < OFFSCREEN_DIM; px += 1) {
            const dx = px - half + 0.5;
            const r = Math.hypot(dx, dy);
            const rn = r / maxR;
            if (rn > 1.08) continue;

            const theta = Math.atan2(dy, dx);
            const secIdx = sectorFromCoords(px + 0.5, py + 0.5, half, half);
            const secCenter = -Math.PI * 0.5 + secIdx * sectorArc;
            let dTheta = theta - secCenter;
            while (dTheta > Math.PI) dTheta -= Math.PI * 2;
            while (dTheta < -Math.PI) dTheta += Math.PI * 2;

            const st = sectorStates[secIdx] ?? { ok: true, isSel: false, isHov: false };
            const lobeWave = Math.cos(Math.min(Math.PI * 0.5, Math.abs(dTheta) * (LOBE_COUNT * 0.5)));
            const baseRadius = isPending ? 0.46 : st.ok ? 0.54 : 0.34;
            const amp = isPending ? 0.2 : st.ok ? 0.28 : 0.14;
            const crystalEdge = baseRadius + amp * lobeWave * lobeWave;

            const threshold = ((BAYER_8X8[bayerRow + (px & 7)] ?? 0) + 0.5) / 64;
            const idx4 = (py * OFFSCREEN_DIM + px) * 4;

            if (rn <= crystalEdge) {
              // Faceted interior crystal halftone (core ring + radial crystalline falloff)
              const radialTerm = Math.max(0, 1 - rn / Math.max(0.01, crystalEdge));
              const coreHole = rn < 0.25 ? 0.12 : 1;
              const density = Math.min(1, (0.34 + 0.62 * radialTerm + 0.18 * lobeWave) * coreHole);
              if (density > threshold) {
                const isRim = crystalEdge - rn < 0.085;
                const ink = isPending
                  ? st.isSel || st.isHov
                    ? noonRgba
                    : mutedRgba
                  : !st.ok
                    ? failRgba
                    : st.isSel || st.isHov
                      ? noonRgba
                      : isRim
                        ? okRgba
                        : fgRgba;
                data[idx4] = ink[0];
                data[idx4 + 1] = ink[1];
                data[idx4 + 2] = ink[2];
                data[idx4 + 3] = isPending ? 195 : 245;
              }
            } else {
              // Bayer-dithered zero-blur horizon corona outside the crystal boundary
              const delta = rn - crystalEdge;
              const corona = Math.exp(-((delta / 0.12) * (delta / 0.12))) * (st.isSel || st.isHov ? 0.72 : 0.44);
              if (corona > threshold) {
                const ink = st.isSel || st.isHov ? noonRgba : isPending || st.ok ? mutedRgba : failRgba;
                data[idx4] = ink[0];
                data[idx4 + 1] = ink[1];
                data[idx4 + 2] = ink[2];
                data[idx4 + 3] = isPending ? 170 : 215;
              }
            }
          }
        }
        octx.putImageData(img, 0, 0);
      }
    }

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // 1. Background well
    ctx.fillStyle = theme.surfaceWell;
    ctx.fillRect(0, 0, dim, dim);

    // 2. Integer-snapped 16px Cartesian grid
    ctx.strokeStyle = theme.line1;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let g = GRID_STEP; g < dim; g += GRID_STEP) {
      const sg = Math.floor(g) + 0.5;
      ctx.moveTo(sg, 0);
      ctx.lineTo(sg, dim);
      ctx.moveTo(0, sg);
      ctx.lineTo(dim, sg);
    }
    ctx.stroke();

    // 3. Outer CAD calibration circle (dashed)
    const cx = dim * 0.5;
    const cy = dim * 0.5;
    const calR = dim * 0.43;
    ctx.save();
    ctx.strokeStyle = theme.lineDash;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.arc(cx, cy, calR, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    // 4. Integer-upscaled 2x Bayer ImageData blit (zero smoothing / zero blur)
    if (off) {
      ctx.save();
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(off, 0, 0, OFFSCREEN_DIM, OFFSCREEN_DIM, 0, 0, dim, dim);
      ctx.restore();
    }

    // 5. Radial sector spoke ticks + numeric sector indices (1..7)
    const sectorArc = (Math.PI * 2) / LOBE_COUNT;
    ctx.font = `600 9px ${theme.fontMono}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (let i = 0; i < LOBE_COUNT; i += 1) {
      const centerAngle = -Math.PI * 0.5 + i * sectorArc;
      const st = sectorStates[i] ?? { ok: true, isSel: false, isHov: false };
      const labelR = calR + 10;
      const lx = cx + Math.cos(centerAngle) * labelR;
      const ly = cy + Math.sin(centerAngle) * labelR;

      ctx.fillStyle = st.isSel || st.isHov ? theme.noonInk : isPending || st.ok ? theme.fg3 : theme.nadir;
      ctx.fillText(String(i + 1), Math.round(lx), Math.round(ly));
    }

    // 6. Center solvency diff core stamp
    const diffText = formatVaultDiff(diffVal, xray);
    ctx.font = `650 10px ${theme.fontMono}`;
    const diffW = Math.ceil(ctx.measureText(diffText).width) + 12;
    const diffH = 18;
    const bx = Math.round(cx - diffW * 0.5);
    const by = Math.round(cy - diffH * 0.5);

    ctx.fillStyle = theme.surface2;
    ctx.fillRect(bx, by, diffW, diffH);
    ctx.strokeStyle = theme.line2;
    ctx.lineWidth = 1;
    ctx.strokeRect(bx + 0.5, by + 0.5, diffW - 1, diffH - 1);

    ctx.fillStyle = theme.fg1;
    ctx.fillText(diffText, Math.round(cx), Math.round(cy + 0.5));

    // 7. Corner CAD registration stamps
    const passed = list.filter((c) => c.ok).length;
    const total = list.length || LOBE_COUNT;
    ctx.font = `600 9.5px ${theme.fontMono}`;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillStyle = theme.fg3;
    ctx.fillText(isPending ? "SYNCING" : `${passed}/${total} OK`, 8, 7);

    if (slot !== null && slot !== undefined && String(slot).length > 0) {
      ctx.textAlign = "right";
      ctx.fillText(`SLOT ${slot}`, dim - 8, 7);
    }

    ctx.restore();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas) {
      canvas.style.width = `${size}px`;
      canvas.style.height = `${size}px`;
    }
    paint(true);
  }, [paint, checks, selectedId, liveSlot, vaultDiffMicroUsdc, xrayMode, pending, size]);

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return undefined;

    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined") {
      io = new IntersectionObserver((entries) => {
        const nextVis = entries[0]?.isIntersecting ?? true;
        visibleRef.current = nextVis;
        if (nextVis && dirtyRef.current) {
          paint();
        }
      });
      io.observe(wrap);
    }

    const onVisibility = () => {
      if (document.visibilityState === "visible" && dirtyRef.current) {
        paint();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    const stopTheme = observeCanvasThemeChanges(() => {
      paint();
    });

    return () => {
      io?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      stopTheme();
    };
  }, [paint]);

  const handlePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const sec = sectorFromCoords(
        e.clientX - rect.left,
        e.clientY - rect.top,
        rect.width * 0.5,
        rect.height * 0.5
      );
      if (sec !== hoverSectorRef.current) {
        hoverSectorRef.current = sec;
        paint();
      }
    },
    [paint]
  );

  const handlePointerLeave = useCallback(() => {
    if (hoverSectorRef.current !== null) {
      hoverSectorRef.current = null;
      paint();
    }
  }, [paint]);

  const handleClick = useCallback(
    (e: ReactMouseEvent<HTMLCanvasElement>) => {
      if (!onSelectCheck) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const sec = sectorFromCoords(
        e.clientX - rect.left,
        e.clientY - rect.top,
        rect.width * 0.5,
        rect.height * 0.5
      );
      const target = checks[sec];
      if (target) {
        onSelectCheck(target.id);
      }
    },
    [checks, onSelectCheck]
  );

  const passedCount = checks.filter((c) => c.ok).length;
  const totalCount = checks.length || LOBE_COUNT;
  const diffLabel = formatVaultDiff(vaultDiffMicroUsdc, xrayMode);
  const sizeClass = `v7-bayer-${Math.round(size)}`;
  const rootClass = className ? `v7-bayer-wrap ${className}` : "v7-bayer-wrap";

  return (
    <div ref={wrapRef} className={rootClass}>
      <canvas
        ref={canvasRef}
        width={size}
        height={size}
        aria-hidden="true"
        className={`v7-bayer-canvas ${sizeClass}`}
        data-size={size}
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
        onClick={handleClick}
      />
      <div
        className="sr-only"
        role="group"
        aria-label={
          pending
            ? `Solvency proof specimen: syncing ${totalCount} checks, ${diffLabel}`
            : `Solvency proof specimen: ${passedCount} of ${totalCount} checks passing, ${diffLabel}`
        }
      >
        {checks.slice(0, LOBE_COUNT).map((chk, idx) => (
          <button
            key={chk.id}
            type="button"
            aria-pressed={selectedId === chk.id}
            onClick={onSelectCheck ? () => onSelectCheck(chk.id) : undefined}
          >
            {`Sector ${idx + 1}: ${chk.title} — ${pending ? "checking" : chk.ok ? "passed" : "attention"}${chk.detail ? ` (${chk.detail})` : ""}`}
          </button>
        ))}
      </div>
    </div>
  );
}
