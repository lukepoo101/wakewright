import { readFileSync } from "node:fs";
import wasmPath from "./aac.wasm" with { type: "file" };
import { parseAudioSpecificConfig } from "./rtsp-wire.ts";

// Decodes the pre-wake ring's AAC-LC to 16 kHz mono PCM16 (ADR 0022) with
// symphonia compiled to WebAssembly (apps/parent/aac-wasm, MPL-2.0): no
// native addon, no FFmpeg, nothing but Bun.
//
// - Each call decodes one contiguous run with a fresh decoder and drops
//   its first two frames (2,048 samples): the first frame after a start
//   lacks its MDCT overlap, and the spike measured two as the safe margin.
//   Decoded sample n is therefore the run's sample n + 2,048.
// - Each call gets its own instance, and its whole memory is zeroed before
//   it is dropped, so no copy of the audio outlives the call inside it.
// - The module is compiled once, on first use.

export const DECODER_WARMUP_SAMPLES = 2048;
export const AAC_SAMPLE_RATE = 16_000;

export type AacDecodeErrorCode =
  | "not_adts"
  | "truncated"
  | "not_aac_lc"
  | "bad_config"
  | "config_changed"
  | "too_long"
  | "unsupported";

export class AacDecodeError extends Error {
  constructor(
    readonly code: AacDecodeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AacDecodeError";
  }
}

const CODES: Record<number, [AacDecodeErrorCode, string]> = {
  [-2]: ["not_adts", "The audio is not ADTS: a frame has no sync word."],
  [-3]: ["truncated", "An ADTS frame runs past the end of the audio."],
  [-4]: ["not_aac_lc", "The audio is not AAC-LC."],
  [-5]: ["bad_config", "The decoder refused the stream's configuration."],
  [-6]: ["config_changed", "The stream's configuration changes part way through."],
  [-7]: ["too_long", "The audio is too long to decode at once."],
};

interface Exports {
  memory: WebAssembly.Memory;
  alloc(n: number): number;
  dealloc(p: number, n: number): void;
  decode_adts(p: number, n: number, skip: number): number;
  out_ptr(): number;
  err_count(): number;
  clear(): void;
}

let compiled: WebAssembly.Module | null = null;

function module(): WebAssembly.Module {
  compiled ??= new WebAssembly.Module(readFileSync(new URL(wasmPath, import.meta.url)));
  return compiled;
}

/** The size of the bundled decoder, in bytes. */
export function decoderBytes(): number {
  return readFileSync(new URL(wasmPath, import.meta.url)).length;
}

/**
 * Refuses a stream the decoder cannot turn into the 16 kHz mono PCM16 that
 * clips use: anything but AAC-LC, 16 kHz, one channel.
 */
export function checkAudioConfig(config: Uint8Array): void {
  const asc = parseAudioSpecificConfig(config);
  if (asc.objectType !== 2 || asc.sampleRate !== AAC_SAMPLE_RATE || asc.channels !== 1) {
    throw new AacDecodeError(
      "unsupported",
      "The stream is not AAC-LC, 16 kHz, mono, which the pre-wake slicer needs.",
    );
  }
}

export interface Decoded {
  pcm: Int16Array;
  /** Frames that failed to decode and became silence. */
  frameErrors: number;
}

/**
 * Decodes ADTS frames to PCM16, dropping `skip` leading samples (by
 * default the decoder's warm-up). Throws AacDecodeError.
 */
export function decodeAdts(adts: Uint8Array, skip = DECODER_WARMUP_SAMPLES): Decoded {
  const instance = new WebAssembly.Instance(module(), {});
  const ex = instance.exports as unknown as Exports;
  try {
    const p = ex.alloc(adts.length);
    new Uint8Array(ex.memory.buffer, p, adts.length).set(adts);
    const n = ex.decode_adts(p, adts.length, skip);
    new Uint8Array(ex.memory.buffer, p, adts.length).fill(0);
    ex.dealloc(p, adts.length);
    if (n < 0) {
      const [code, message] = CODES[n] ?? ["bad_config", `The decoder failed (${n}).`];
      throw new AacDecodeError(code, message);
    }
    // A copy: the module's memory is zeroed below.
    const pcm = new Int16Array(ex.memory.buffer, ex.out_ptr(), n).slice();
    return { pcm, frameErrors: ex.err_count() };
  } finally {
    // Zero the memory directly: a trap in the module (Rust panics abort)
    // must never skip it.
    new Uint8Array(ex.memory.buffer).fill(0);
  }
}
