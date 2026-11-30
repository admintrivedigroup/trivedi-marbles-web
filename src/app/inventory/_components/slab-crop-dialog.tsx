"use client";

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { ArrowLeft, Check, CheckCircle2, Crop, LoaderCircle, RotateCcw, Sparkles, X } from "lucide-react";

import { compressImage } from "@/lib/cloudinary/compress";
import type { ProcessedKind } from "@/lib/cloudinary/upload";
import { BeforeAfterSlider } from "@/app/inventory/_components/before-after-slider";
import { detectSlabCropBox, type CropBox } from "@/lib/cloudinary/auto-crop";
import type { Quad } from "@/lib/slab-studio/homography";
import type { RGBAImage } from "@/lib/slab-studio/reflection-blend";
import {
  enhanceSlab,
  rgbaToCanvas,
  rgbaToJpegFile,
  straightenSlab,
  warmUpSlabStudio,
  type StudioProgress,
} from "@/lib/slab-studio/client";

/** Normalised (0–1) slab corners: TL, TR, BR, BL. Stored alongside the bounding box. */
export type SlabCropBox = CropBox & { quad?: [number, number][] };

export type SlabCropResult = {
  croppedFile: File;
  originalFile: File | null;
  cropBox: SlabCropBox | null;
  /** True only when the saved photo actually contains AI pixels. */
  aiEnhanced: boolean;
  /** How croppedFile was already processed; undefined = plain crop (delivery adds e_improve). */
  processed?: ProcessedKind;
};

type SlabCropDialogProps = {
  file: File;
  onCancel: () => void;
  onConfirm: (result: SlabCropResult) => void;
};

type Step = "adjust" | "cropped" | "enhancing" | "result" | "error";
type NQuad = [number, number][]; // normalised corners
type Drag = { corner: number | "move"; startX: number; startY: number; startQuad: NQuad };

/** Below this share of AI pixels the result is effectively lighting only. */
const MIN_AI_COVERAGE = 0.001;
const LOUPE_SIZE = 120;
const LOUPE_ZOOM = 3;

const PROGRESS_TEXT: Record<StudioProgress, string> = {
  uploading: "Trivedi Studio AI is analysing your slab…",
  waiting: "Removing reflections from the polish…",
  blending: "Applying studio lighting…",
};
/** Shown instead of the "waiting" text once a run is clearly hitting a cold start. */
const SLOW_START_TEXT = "Warming up Trivedi Studio AI — first photo of the day can take a minute.";
const SLOW_START_AFTER_MS = 12_000;

function clamp01(v: number) {
  return Math.min(1, Math.max(0, v));
}

function boxToQuad(b: CropBox): NQuad {
  return [
    [b.x, b.y],
    [b.x + b.width, b.y],
    [b.x + b.width, b.y + b.height],
    [b.x, b.y + b.height],
  ];
}

function quadToBox(q: NQuad): SlabCropBox {
  const xs = q.map((p) => p[0]);
  const ys = q.map((p) => p[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y, quad: q };
}

export function SlabCropDialog({ file, onCancel, onConfirm }: SlabCropDialogProps) {
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [quad, setQuad] = useState<NQuad | null>(null);
  const [step, setStep] = useState<Step>("adjust");
  const [croppedPreview, setCroppedPreview] = useState<string | null>(null);
  const [enhancedPreview, setEnhancedPreview] = useState<string | null>(null);
  const [progress, setProgress] = useState<StudioProgress>("uploading");
  const [slowStart, setSlowStart] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reflectionCoverage, setReflectionCoverage] = useState(0);
  const [reflectionsSkipped, setReflectionsSkipped] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  // Loupe position (normalised) plus the displayed image size it magnifies.
  const [loupe, setLoupe] = useState<{ x: number; y: number; w: number; h: number } | null>(null);

  const imgRef = useRef<HTMLImageElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const straightRef = useRef<RGBAImage | null>(null);
  const enhancedRef = useRef<RGBAImage | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    // Object URL is created *and* revoked inside this effect so the pair survives
    // React Strict Mode's dev-only mount→cleanup→mount cycle.
    const url = URL.createObjectURL(file);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- create/revoke pairing, not derived state.
    setObjectUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  useEffect(() => () => abortRef.current?.abort(), []);

  // Start booting the AI model now, while staff place the corners (~15–20 s).
  useEffect(() => {
    warmUpSlabStudio();
  }, []);

  async function detect() {
    if (!imgRef.current) return;
    setQuad(boxToQuad(await detectSlabCropBox(imgRef.current)));
  }

  // ── Corner dragging ───────────────────────────────────────────────────────
  function handlePointerDown(corner: number | "move", e: ReactPointerEvent<Element>) {
    if (!quad) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { corner, startX: e.clientX, startY: e.clientY, startQuad: quad };
    const img = imgRef.current;
    if (corner !== "move" && img) {
      setLoupe({ x: quad[corner][0], y: quad[corner][1], w: img.clientWidth, h: img.clientHeight });
    }
  }

  function handlePointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current;
    const rect = containerRef.current?.getBoundingClientRect();
    if (!drag || !rect) return;
    const dx = (e.clientX - drag.startX) / rect.width;
    const dy = (e.clientY - drag.startY) / rect.height;
    const s = drag.startQuad;
    if (drag.corner === "move") {
      const minX = Math.min(...s.map((p) => p[0]));
      const maxX = Math.max(...s.map((p) => p[0]));
      const minY = Math.min(...s.map((p) => p[1]));
      const maxY = Math.max(...s.map((p) => p[1]));
      const cdx = Math.min(1 - maxX, Math.max(-minX, dx));
      const cdy = Math.min(1 - maxY, Math.max(-minY, dy));
      setQuad(s.map(([x, y]) => [x + cdx, y + cdy]));
    } else {
      const next = s.map((p) => [...p]) as NQuad;
      next[drag.corner] = [clamp01(s[drag.corner][0] + dx), clamp01(s[drag.corner][1] + dy)];
      setQuad(next);
      const c = drag.corner;
      setLoupe((l) => (l ? { ...l, x: next[c][0], y: next[c][1] } : l));
    }
  }

  function handlePointerUp() {
    dragRef.current = null;
    setLoupe(null);
  }

  // ── Steps ─────────────────────────────────────────────────────────────────
  function confirmCrop() {
    const img = imgRef.current;
    if (!img || !quad) return;
    try {
      const pxQuad = quad.map(([x, y]) => ({ x: x * img.naturalWidth, y: y * img.naturalHeight })) as Quad;
      const straight = straightenSlab(img, pxQuad);
      straightRef.current = straight;
      setCroppedPreview(rgbaToCanvas(straight).toDataURL("image/jpeg", 0.85));
      setStep("cropped");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not crop. Adjust the corners and try again.");
      setStep("error");
    }
  }

  async function runAi() {
    const straight = straightRef.current;
    if (!straight) return;
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setError(null);
    setStep("enhancing");
    setSlowStart(false);
    const slowTimer = setTimeout(() => setSlowStart(true), SLOW_START_AFTER_MS);
    ctrl.signal.addEventListener("abort", () => clearTimeout(slowTimer));
    try {
      const { image, reflectionCoverage: cov, reflectionsSkipped: skipped } = await enhanceSlab(
        straight,
        (p) => {
          setProgress(p);
          if (p === "blending") clearTimeout(slowTimer);
        },
        ctrl.signal,
      ).finally(() => clearTimeout(slowTimer));
      if (ctrl.signal.aborted) return;
      enhancedRef.current = image;
      setReflectionCoverage(cov);
      setReflectionsSkipped(skipped);
      setEnhancedPreview(rgbaToCanvas(image).toDataURL("image/jpeg", 0.85));
      setStep("result");
    } catch (err) {
      if (ctrl.signal.aborted) return;
      setError(err instanceof Error ? err.message : "Trivedi Studio AI couldn't finish this photo. Please retry.");
      setStep("error");
    }
  }

  function cancelAi() {
    abortRef.current?.abort();
    setStep("cropped");
  }

  const aiUsed = !reflectionsSkipped && reflectionCoverage >= MIN_AI_COVERAGE;

  async function save(useAi: boolean) {
    const img = useAi ? enhancedRef.current : straightRef.current;
    if (!img || !quad) return;
    setIsSaving(true);
    const aiEnhanced = useAi && aiUsed;
    const processed: ProcessedKind | undefined = aiEnhanced ? "studio" : useAi ? "lit" : undefined;
    try {
      const base = file.name.replace(/\.[^.]+$/, "");
      const [croppedFile, originalFile] = await Promise.all([
        rgbaToJpegFile(img, `${base}-${processed ?? "cropped"}.jpg`),
        compressImage(file),
      ]);
      onConfirm({ croppedFile, originalFile, cropBox: quadToBox(quad), aiEnhanced, processed });
    } catch {
      setIsSaving(false);
      setError("Could not prepare the photo. Please try again.");
      setStep("error");
    }
  }

  function backToAdjust() {
    abortRef.current?.abort();
    setEnhancedPreview(null);
    enhancedRef.current = null;
    setStep("adjust");
  }

  // ── Render ────────────────────────────────────────────────────────────────
  const progressText = progress === "waiting" && slowStart ? SLOW_START_TEXT : PROGRESS_TEXT[progress];
  const subtitle: Record<Step, string> = {
    adjust: "Drag the 4 corners exactly onto the slab's corners.",
    cropped: "Check the crop, then let Trivedi Studio AI remove reflections.",
    enhancing: progressText,
    result: aiUsed
      ? "Reflections removed. Compare with the original before saving."
      : "Only studio lighting was applied.",
    error: "Something went wrong.",
  };

  const polygonPoints = quad?.map(([x, y]) => `${x * 100},${y * 100}`).join(" ") ?? "";

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4">
      <div className="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-gray-100 px-5 py-4">
          <div className="flex items-center gap-2">
            {step === "result" ? (
              <Sparkles className="h-4 w-4 text-amber-500" />
            ) : (
              <Crop className="h-4 w-4 text-gray-500" />
            )}
            <div>
              <h3 className="text-sm font-semibold text-gray-900">
                {step === "adjust" && "Crop slab — select 4 corners"}
                {step === "cropped" && "Crop done"}
                {step === "enhancing" && "Trivedi Studio AI"}
                {step === "result" && "Studio photo ready"}
                {step === "error" && "Couldn't finish"}
              </h3>
              <p className="text-xs text-gray-400">{subtitle[step]}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              abortRef.current?.abort();
              onCancel();
            }}
            disabled={isSaving}
            className="rounded-full p-1.5 text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-700"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="relative flex flex-1 items-center justify-center overflow-auto bg-gray-950 p-4">
          {/* Adjust step — kept mounted (hidden) afterwards so the <img> stays loaded for re-cropping. */}
          <div className={step === "adjust" ? "contents" : "hidden"}>
            {!objectUrl && <LoaderCircle className="h-6 w-6 animate-spin text-white" />}
            {objectUrl && (
              <div
                ref={containerRef}
                className="relative inline-block touch-none select-none"
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  ref={imgRef}
                  src={objectUrl}
                  alt="Slab to crop"
                  onLoad={detect}
                  className="block max-h-[62vh] max-w-full"
                  draggable={false}
                />
                {!quad && (
                  <div className="absolute inset-0 flex items-center justify-center bg-black/40">
                    <LoaderCircle className="h-6 w-6 animate-spin text-white" />
                  </div>
                )}
                {quad && (
                  <>
                    <svg
                      className="absolute inset-0 h-full w-full"
                      viewBox="0 0 100 100"
                      preserveAspectRatio="none"
                    >
                      <path
                        d={`M0,0 H100 V100 H0 Z M${polygonPoints.replace(/ /g, " L")} Z`}
                        fillRule="evenodd"
                        className="pointer-events-none fill-black/55"
                      />
                      <polygon
                        points={polygonPoints}
                        onPointerDown={(e) => handlePointerDown("move", e)}
                        className="cursor-move fill-transparent stroke-white"
                        strokeWidth={2}
                        vectorEffect="non-scaling-stroke"
                      />
                    </svg>
                    {quad.map(([x, y], i) => (
                      <div
                        key={i}
                        onPointerDown={(e) => handlePointerDown(i, e)}
                        className="absolute h-6 w-6 -translate-x-1/2 -translate-y-1/2 cursor-crosshair rounded-full border-2 border-gray-900 bg-white/90 shadow-lg"
                        style={{ left: `${x * 100}%`, top: `${y * 100}%` }}
                      >
                        <div className="absolute left-1/2 top-1/2 h-1.5 w-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-red-500" />
                      </div>
                    ))}
                    {loupe && loupe.w > 0 && (
                      <div
                        className="pointer-events-none absolute left-2 top-2 overflow-hidden rounded-full border-2 border-white shadow-xl"
                        style={{
                          width: LOUPE_SIZE,
                          height: LOUPE_SIZE,
                          backgroundImage: `url(${objectUrl})`,
                          backgroundSize: `${loupe.w * LOUPE_ZOOM}px ${loupe.h * LOUPE_ZOOM}px`,
                          backgroundPosition: `${LOUPE_SIZE / 2 - loupe.x * loupe.w * LOUPE_ZOOM}px ${LOUPE_SIZE / 2 - loupe.y * loupe.h * LOUPE_ZOOM}px`,
                        }}
                      >
                        <div className="absolute left-1/2 top-0 h-full w-px bg-red-500/80" />
                        <div className="absolute left-0 top-1/2 h-px w-full bg-red-500/80" />
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          {step === "cropped" && croppedPreview && (
            <div className="flex flex-col items-center gap-3">
              <div className="flex items-center gap-2 rounded-full bg-emerald-500/15 px-3 py-1.5 text-sm font-medium text-emerald-300">
                <CheckCircle2 className="h-4 w-4" />
                Crop done
              </div>
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={croppedPreview} alt="Cropped slab" className="block max-h-[56vh] max-w-full rounded" />
            </div>
          )}

          {step === "enhancing" && (
            <div className="relative">
              {croppedPreview && (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={croppedPreview} alt="" className="block max-h-[60vh] max-w-full rounded opacity-40" />
              )}
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-white">
                <LoaderCircle className="h-8 w-8 animate-spin" />
                <p className="px-6 text-center text-sm">{progressText}</p>
              </div>
            </div>
          )}

          {step === "result" && enhancedPreview && (
            <div className="flex flex-col items-center gap-3">
              {croppedPreview ? (
                <BeforeAfterSlider beforeSrc={croppedPreview} afterSrc={enhancedPreview} afterLabel={aiUsed ? "Enhanced" : "Lighting only"} />
              ) : (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={enhancedPreview} alt="Enhanced slab" className="block max-h-[56vh] max-w-full rounded" />
              )}
              <p className="text-xs text-gray-400">Drag the slider to compare original and enhanced.</p>
              {reflectionsSkipped ? (
                <p className="max-w-md text-center text-xs text-amber-300">
                  Trivedi Studio AI couldn’t safely separate reflections on this photo, so only studio lighting
                  was applied. Retry for another attempt, or use it as is.
                </p>
              ) : (
                reflectionCoverage < MIN_AI_COVERAGE && (
                  <p className="text-xs text-gray-400">No reflections detected — only brightness adjusted.</p>
                )
              )}
            </div>
          )}

          {step === "error" && (
            <p className="max-w-md text-center text-sm text-red-300">{error}</p>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-gray-100 px-5 py-4">
          <div className="flex items-center gap-2">
            {step === "adjust" && (
              <>
                <button
                  type="button"
                  onClick={detect}
                  disabled={!quad}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-40"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  Re-detect
                </button>
                <button
                  type="button"
                  onClick={() => setQuad(boxToQuad({ x: 0, y: 0, width: 1, height: 1 }))}
                  disabled={!quad}
                  className="rounded-lg px-3 py-2 text-sm font-medium text-gray-500 hover:bg-gray-50 disabled:opacity-40"
                >
                  Full photo
                </button>
              </>
            )}
            {(step === "cropped" || step === "result" || step === "error") && (
              <button
                type="button"
                onClick={backToAdjust}
                disabled={isSaving}
                className="inline-flex items-center gap-1.5 rounded-lg border border-gray-200 px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-40"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                Adjust corners
              </button>
            )}
            {step === "enhancing" && (
              <button
                type="button"
                onClick={cancelAi}
                className="rounded-lg border border-gray-200 px-3 py-2 text-sm font-medium text-gray-600 hover:bg-gray-50"
              >
                Cancel AI
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {step === "adjust" && (
              <button
                type="button"
                onClick={confirmCrop}
                disabled={!quad}
                className="inline-flex items-center gap-2 rounded-xl bg-gray-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-gray-700 disabled:bg-gray-400"
              >
                <Crop className="h-4 w-4" />
                Crop
              </button>
            )}
            {(step === "cropped" || step === "error") && croppedPreview && (
              <>
                <button
                  type="button"
                  onClick={() => save(false)}
                  disabled={isSaving}
                  className="rounded-xl border border-gray-200 px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-40"
                >
                  Save without AI
                </button>
                <button
                  type="button"
                  onClick={runAi}
                  disabled={isSaving}
                  className="inline-flex items-center gap-2 rounded-xl bg-gray-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-gray-700 disabled:bg-gray-400"
                >
                  <Sparkles className="h-4 w-4" />
                  {step === "error" ? "Retry AI" : "Remove reflections"}
                </button>
              </>
            )}
            {step === "result" && reflectionsSkipped && (
              <button
                type="button"
                onClick={runAi}
                disabled={isSaving}
                className="inline-flex items-center gap-2 rounded-xl border border-gray-200 px-4 py-2.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-40"
              >
                <Sparkles className="h-4 w-4" />
                Retry
              </button>
            )}
            {step === "result" && (
              <button
                type="button"
                onClick={() => save(true)}
                disabled={isSaving}
                className="inline-flex items-center gap-2 rounded-xl bg-gray-900 px-4 py-2.5 text-sm font-medium text-white hover:bg-gray-700 disabled:bg-gray-400"
              >
                {isSaving ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />}
                Use this photo
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
