import { useEffect } from "react";
import type { SimulatorComposition } from "../types.js";
import { extractJpegComposition } from "../jpeg-composition.js";
import {
  AvccDemuxer,
  avcCodecString,
  decodeBackpressureAction,
  isAvccSupported,
} from "../avcc-codec.js";
import { keyframeRecoveryAction, streamLivenessAction } from "../stream-liveness.js";
import { FramePresenter } from "../frame-presenter.js";

/** Per-frame telemetry handed to `onFrame` for the Connection Stats panel. */
export interface AvccFrameInfo {
  /** Encoded byte size of the chunk that produced this frame (0 for the seed). */
  bytes: number;
  /** Decode duration in ms (decode() → output), or null for the JPEG seed. */
  decodeMs: number | null;
  /** Active codec string (e.g. "avc1.640028"), or null before configuration. */
  codec: string | null;
  /** Cumulative count of video frames discarded before painting since stream start. */
  dropped: number;
  /** True if this painted frame was a keyframe (IDR) — drives keyframe-interval. */
  keyframe: boolean;
  /** Cumulative count of pipeline recoveries (decoder recreated / reconnected). */
  recoveries: number;
  composition?: SimulatorComposition;
}

export type AvccEncodedEvent =
  | { type: "description"; data: Uint8Array }
  | {
      type: "picture";
      keyframe: boolean;
      data: Uint8Array;
      timestampMicroseconds: number;
      durationMicroseconds: number;
      sequence: number;
      composition?: SimulatorComposition;
    }
  | { type: "error"; error: Error };

export interface UseAvccStreamOptions {
  /** Base server URL, e.g. "http://localhost:3100". */
  url: string;
  /** When false, the hook tears down any active decode and does nothing. */
  enabled: boolean;
  /** Target canvas the decoded frames are painted into. */
  canvasRef: React.RefObject<HTMLCanvasElement | null>;
  /** Called the first time any frame (seed or decoded) is painted. */
  onFirstFrame?: () => void;
  /** Called on every painted frame with per-frame telemetry — drives the FPS
   * counter / staleness check and the Connection Stats panel. */
  onFrame?: (info: AvccFrameInfo) => void;
  /** Called with a human-readable message when the decode pipeline fails. */
  onError?: (message: string) => void;
  /** Called on each fatal decoder fault, after recovery has been attempted.
   * Distinct from `onError`, which is diagnostic text for the UI: this one
   * counts, so a caller can give up on H.264 when recovery keeps failing. */
  onDecoderError?: () => void;
  /** Called (debounced) when the decoder needs a fresh IDR to recover — wire to
   * a client→server keyframe request so the server emits one promptly. */
  onRequestKeyframe?: () => void;
  /** Called whenever stream bytes arrive (decodable or not). A liveness signal
   * distinct from painted frames: during keyframe recovery the stream keeps
   * delivering bytes while painting nothing, so byte arrival — not paint — is
   * what proves the stream is still alive. */
  onProgress?: () => void;
  /** Encoded source packets, before any decoder-only backpressure decisions. */
  onEncoded?: (event: AvccEncodedEvent) => void;
}

/**
 * Decodes the `/stream.avcc` H.264 stream into a `<canvas>` using WebCodecs.
 *
 * A length-prefixed envelope carries an avcC `description` (decoder config),
 * `keyframe`/`delta` NAL chunks, and a one-shot JPEG `seed` painted before the
 * first IDR decodes so the canvas isn't blank on connect. No-op (and the caller
 * should fall back to MJPEG) when the browser lacks `VideoDecoder`.
 *
 * Recovery: a lost/garbled reference frame would otherwise ghost until the next
 * server IDR (up to the keyframe interval). Instead, a failed `decode()` drops
 * subsequent deltas until a fresh keyframe (drop-until-IDR) and asks the server
 * for one; a fatal `VideoDecoder` error (which permanently bricks the decoder)
 * reconnects the stream so the server re-primes config + a forced IDR.
 */
export function useAvccStream({
  url,
  enabled,
  canvasRef,
  onFirstFrame,
  onFrame,
  onError,
  onDecoderError,
  onRequestKeyframe,
  onProgress,
  onEncoded,
}: UseAvccStreamOptions): void {
  useEffect(() => {
    if (!enabled || !isAvccSupported()) return;

    let stopped = false;
    let painted = false;
    let timestamp = 0;
    let currentCodec: string | null = null;
    let currentDescription: Uint8Array | null = null;
    let decoderGeneration = 0;
    let connectionGeneration = 0;
    let dropped = 0;
    let recoveries = 0;
    // True until the next keyframe decodes. While set, deltas are skipped so we
    // never feed the decoder a P-frame that references a frame it lacks (the
    // classic ghosting source). Starts true: the first real frame after the
    // decoder config is always the server's forced IDR.
    let awaitingKeyframe = true;
    let lastKeyframeReqAt = -1e9;
    let configuredAtMs: number | null = null;

    // FIFO of in-flight decodes: outputs arrive in decode order (no B-frames in
    // this low-latency P-frame stream), so each output pairs with the oldest
    // pending entry to recover its size, decode latency, and keyframe flag.
    const pendingDecodes: {
      bytes: number;
      t0: number;
      keyframe: boolean;
      generation: number;
      composition?: SimulatorComposition;
    }[] = [];
    let composition: SimulatorComposition | undefined;
    let sourceTiming:
      | {
          timestampMicroseconds: number;
          durationMicroseconds: number;
          sequence: number;
        }
      | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let connController: AbortController | null = null;
    let reconnecting = false;
    const demuxer = new AvccDemuxer();
    let connectionStartedAtMs = performance.now();
    let lastStreamByteAtMs: number | null = null;

    const VideoDecoderCtor = (globalThis as any).VideoDecoder as typeof VideoDecoder;
    const EncodedVideoChunkCtor = (globalThis as any).EncodedVideoChunk as typeof EncodedVideoChunk;

    const requestKeyframe = () => {
      const now = performance.now();
      if (now - lastKeyframeReqAt < 200) return; // debounce — avoid IDR storms
      lastKeyframeReqAt = now;
      onRequestKeyframe?.();
    };

    // Cache the 2D context across frames. `desynchronized: true` puts the canvas
    // on Chromium's low-latency present path (decouples the paint from the
    // normal compositor sync — measurably tighter input→photon and less paint
    // jitter for a live video canvas); `alpha: false` lets the compositor treat
    // it as opaque (the stream fills the canvas; overlays are separate DOM).
    // Re-acquiring getContext per frame is pure overhead — the same context
    // object survives a width/height resize.
    let ctx2d: CanvasRenderingContext2D | null = null;
    let ctxCanvas: HTMLCanvasElement | null = null;
    const acquireCtx = (canvas: HTMLCanvasElement): CanvasRenderingContext2D | null => {
      if (ctxCanvas === canvas && ctx2d) return ctx2d;
      ctx2d = canvas.getContext("2d", { desynchronized: true, alpha: false });
      ctxCanvas = canvas;
      return ctx2d;
    };

    const paint = (source: CanvasImageSource, w: number, h: number, info: AvccFrameInfo) => {
      if (stopped) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      const ctx = acquireCtx(canvas);
      if (!ctx) return;
      ctx.drawImage(source, 0, 0, w, h);
      onFrame?.(info);
      if (!painted) {
        painted = true;
        onFirstFrame?.();
      }
    };

    type PendingPresentation = {
      width: number;
      height: number;
      info: Omit<AvccFrameInfo, "dropped">;
    };
    const presenter = new FramePresenter<VideoFrame, PendingPresentation>(
      (callback) => requestAnimationFrame(callback),
      (handle) => cancelAnimationFrame(handle),
      (frame, pending) => {
        paint(frame, pending.width, pending.height, { ...pending.info, dropped });
      },
      () => dropped++,
    );

    let decoder: VideoDecoder | null = null;
    const makeDecoder = (generation: number) =>
      new VideoDecoderCtor({
        output: (frame) => {
          if (stopped || generation !== decoderGeneration) {
            frame.close();
            return;
          }
          const pend = pendingDecodes.shift();
          if (!pend || pend.generation !== generation) {
            frame.close();
            return;
          }
          presenter.enqueue(frame, {
            width: frame.displayWidth,
            height: frame.displayHeight,
            info: {
              bytes: pend.bytes,
              decodeMs: performance.now() - pend.t0,
              codec: currentCodec,
              keyframe: pend.keyframe,
              recoveries,
              composition: pend.composition,
            },
          });
        },
        error: (err) => {
          if (stopped || generation !== decoderGeneration) return;
          onError?.(`decoder: ${err.message}`);
          onDecoderError?.();
          // A WebCodecs decoder can't be reconfigured after an error — it must be
          // recreated. Reconnect so the server re-primes config + a fresh IDR.
          reconnect();
        },
      });

    const closeDecoder = () => {
      if (decoder && decoder.state !== "closed") {
        try {
          decoder.close();
        } catch {}
      }
      decoder = null;
      configuredAtMs = null;
      if (!stopped) dropped += pendingDecodes.length;
      pendingDecodes.length = 0;
      presenter.clear(!stopped);
      decoderGeneration++;
    };

    /** H.264 arrives with an avcC description; a device's HEVC with only a
     *  codec string, its parameter sets in-band (Annex-B). */
    const decoderConfig = (): VideoDecoderConfig => ({
      codec: currentCodec!,
      ...(currentDescription ? { description: currentDescription } : {}),
      optimizeForLatency: true,
      hardwareAcceleration: "prefer-hardware",
    });

    const configureDecoder = (codec: string, description: Uint8Array | null) => {
      currentDescription = description?.slice() ?? null;
      currentCodec = codec;
      closeDecoder();
      decoder = makeDecoder(decoderGeneration);
      awaitingKeyframe = true;
      configuredAtMs = performance.now();
      try {
        decoder.configure(decoderConfig());
      } catch (e) {
        onError?.(`config: ${(e as Error).message}`);
        onDecoderError?.();
        closeDecoder();
        // Without a decoder every later chunk is ignored and the canvas freezes
        // on the JPEG seed. Reconnect so the config is retried (and the caller's
        // decoder-error fallback keeps advancing towards MJPEG).
        reconnect();
      }
    };

    const resetDecoderForKeyframe = () => {
      recoveries++;
      awaitingKeyframe = true;
      closeDecoder();
      if (currentCodec) {
        decoder = makeDecoder(decoderGeneration);
        configuredAtMs = performance.now();
        try {
          decoder.configure(decoderConfig());
        } catch (e) {
          onError?.(`config: ${(e as Error).message}`);
          onDecoderError?.();
          closeDecoder();
          reconnect();
        }
      }
      requestKeyframe();
    };

    const handleChunk = (
      type:
        | "description"
        | "keyframe"
        | "delta"
        | "seed"
        | "disposable-delta"
        | "metadata"
        | "timing"
        | "codec",
      payload: Uint8Array,
    ) => {
      if (type === "codec") {
        configureDecoder(new TextDecoder().decode(payload), null);
        return;
      }
      if (type === "timing") {
        sourceTiming = undefined;
        if (payload.byteLength === 24) {
          const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
          const timestampMicroseconds = Number(view.getBigUint64(0));
          const durationMicroseconds = Number(view.getBigUint64(8));
          const sequence = Number(view.getBigUint64(16));
          if (
            Number.isSafeInteger(timestampMicroseconds) &&
            Number.isSafeInteger(durationMicroseconds) &&
            durationMicroseconds > 0 &&
            Number.isSafeInteger(sequence)
          )
            sourceTiming = { timestampMicroseconds, durationMicroseconds, sequence };
        }
        return;
      }
      if (type === "metadata") {
        try {
          composition = JSON.parse(new TextDecoder().decode(payload)) as SimulatorComposition;
        } catch {
          composition = undefined;
        }
        return;
      }
      if (type === "seed") {
        // JPEG seed — paint immediately for an instant first frame.
        const seedBytes = payload.byteLength;
        const seedComposition = extractJpegComposition(payload);
        const seedGeneration = connectionGeneration;
        createImageBitmap(new Blob([payload as BlobPart], { type: "image/jpeg" }))
          .then((bmp) => {
            try {
              // Before the first frame, and after a reconnect until its
              // keyframe decodes: the seed is this connection's picture.
              if (
                !stopped &&
                (!painted || awaitingKeyframe) &&
                seedGeneration === connectionGeneration
              ) {
                paint(bmp, bmp.width, bmp.height, {
                  bytes: seedBytes,
                  decodeMs: null,
                  codec: currentCodec,
                  dropped,
                  keyframe: false,
                  recoveries,
                  composition: seedComposition,
                });
              }
            } finally {
              bmp.close();
            }
          })
          .catch(() => {});
        return;
      }
      if (type === "description") {
        onEncoded?.({ type: "description", data: payload });
        // A reconfigure invalidates any in-flight decodes for the old config and
        // requires a fresh IDR before any delta will decode.
        configureDecoder(avcCodecString(payload), payload);
        return;
      }
      // keyframe | reference delta | disposable temporal enhancement delta
      const timing = sourceTiming;
      sourceTiming = undefined;
      if (timing)
        onEncoded?.({
          type: "picture",
          keyframe: type === "keyframe",
          data: payload,
          ...timing,
          composition,
        });
      else onEncoded?.({ type: "error", error: new Error("encoded frame timing is unavailable") });
      if (!decoder || decoder.state !== "configured") {
        dropped++;
        return;
      }
      if ((type === "delta" || type === "disposable-delta") && awaitingKeyframe) {
        // Skip deltas until a keyframe resyncs the decoder — feeding them now
        // would composite on a stale/absent reference (ghosting).
        dropped++;
        return;
      }
      if (type !== "keyframe") {
        const action = decodeBackpressureAction(
          type,
          decoder.decodeQueueSize,
          pendingDecodes.length > 0 ? performance.now() - pendingDecodes[0]!.t0 : 0,
        );
        if (action === "drop") {
          // Temporal enhancement frames are explicitly non-reference frames.
          // Drop them early instead of accumulating hidden decode latency.
          dropped++;
          return;
        }
        if (action === "reset") {
          // A reference P-frame cannot be dropped safely. Reset and request an
          // IDR rather than playing an increasingly delayed queue.
          dropped++;
          resetDecoderForKeyframe();
          return;
        }
      }
      try {
        const t0 = performance.now();
        decoder.decode(
          new EncodedVideoChunkCtor({
            type: type === "keyframe" ? "key" : "delta",
            timestamp,
            data: payload,
          }),
        );
        if (type === "keyframe") awaitingKeyframe = false;
        pendingDecodes.push({
          bytes: payload.byteLength,
          t0,
          keyframe: type === "keyframe",
          generation: decoderGeneration,
          composition,
        });
        timestamp += 16667; // ~60fps tick; not displayed, just monotonic.
      } catch {
        // Undecodable chunk — drop to drop-until-IDR and pull a fresh keyframe.
        dropped++;
        resetDecoderForKeyframe();
      }
    };

    const reconnect = () => {
      if (stopped || reconnecting) return;
      onEncoded?.({ type: "error", error: new Error("encoded stream disconnected") });
      sourceTiming = undefined;
      reconnecting = true;
      connectionGeneration++;
      composition = undefined;
      recoveries++;
      closeDecoder();
      currentCodec = null;
      currentDescription = null;
      awaitingKeyframe = true;
      demuxer.reset();
      connController?.abort();
      if (retryTimer) clearTimeout(retryTimer);
      // Brief backoff so the server observes the closed socket before we re-open;
      // its per-connection priming re-sends config + forces an IDR.
      retryTimer = setTimeout(() => {
        retryTimer = null;
        reconnecting = false;
        void read();
      }, 120);
    };

    const scheduleRetry = () => {
      if (stopped || reconnecting || retryTimer) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void read();
      }, 1000);
    };

    // A TCP connection can remain open forever after its peer or route stops
    // making progress. Bound both network silence and a decoder that accepts
    // chunks but never emits output; neither condition may leave a frozen
    // simulator canvas indefinitely.
    const watchdogTimer = setInterval(() => {
      if (stopped || reconnecting || !connController) return;
      const action = streamLivenessAction({
        nowMs: performance.now(),
        connectionStartedAtMs,
        lastByteAtMs: lastStreamByteAtMs,
        oldestDecodeStartedAtMs: pendingDecodes[0]?.t0 ?? null,
      });
      if (action === "reconnect") reconnect();
      else if (action === "reset-decoder") resetDecoderForKeyframe();
      else if (
        keyframeRecoveryAction({
          nowMs: performance.now(),
          awaitingKeyframe,
          configuredAtMs,
          lastRequestAtMs: lastKeyframeReqAt,
        }) === "request"
      )
        requestKeyframe();
    }, 250);

    const read = async () => {
      connectionGeneration++;
      composition = undefined;
      const ctrl = new AbortController();
      connController = ctrl;
      connectionStartedAtMs = performance.now();
      lastStreamByteAtMs = null;
      try {
        const res = await fetch(`${url}/stream.avcc`, { signal: ctrl.signal });
        const reader = res.body?.getReader();
        if (!reader) {
          scheduleRetry();
          return;
        }
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          lastStreamByteAtMs = performance.now();
          // Bytes arrived → the stream is alive even if this chunk paints
          // nothing (e.g. a delta skipped while awaiting the next keyframe).
          onProgress?.();
          demuxer.visit(value, handleChunk);
        }
      } catch {
        /* aborted or network error */
      } finally {
        if (!stopped && !reconnecting && connController === ctrl) {
          onEncoded?.({ type: "error", error: new Error("encoded stream disconnected") });
          sourceTiming = undefined;
          scheduleRetry();
        }
      }
    };

    void read();

    return () => {
      onEncoded?.({ type: "error", error: new Error("encoded stream disconnected") });
      stopped = true;
      if (retryTimer) clearTimeout(retryTimer);
      clearInterval(watchdogTimer);
      connController?.abort();
      demuxer.reset();
      closeDecoder();
      presenter.close();
    };
  }, [
    url,
    enabled,
    canvasRef,
    onFirstFrame,
    onFrame,
    onError,
    onDecoderError,
    onRequestKeyframe,
    onProgress,
    onEncoded,
  ]);
}
