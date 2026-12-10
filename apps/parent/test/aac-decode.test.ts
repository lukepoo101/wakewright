import { describe, expect, test } from "bun:test";
import { noiseUnit, noiseUnits, speechLikeLevels } from "@wakewright/fake-kiosk/aac";
import {
  AacDecodeError,
  checkAudioConfig,
  DECODER_WARMUP_SAMPLES,
  decodeAdts,
  decoderBytes,
} from "../src/kiosk/aac-decode.ts";
import { toAdts } from "../src/kiosk/rtsp-ring.ts";

// The symphonia AAC-LC decoder compiled to WebAssembly (apps/parent/aac-wasm),
// fed real AAC-LC access units made of noise substitution (fake-kiosk/aac.ts).

const CONFIG = Uint8Array.of(0x14, 0x08); // AAC-LC, 16 kHz, mono ("1408")

function rmsDb(pcm: Int16Array): number {
  let sum = 0;
  for (const v of pcm) sum += v * v;
  return 10 * Math.log10(sum / pcm.length / 32768 ** 2);
}

function code(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (error) {
    return error instanceof AacDecodeError ? error.code : `other: ${(error as Error).message}`;
  }
}

describe("the AAC decoder", () => {
  test("is a small import-free module bundled with the parent", async () => {
    expect(decoderBytes()).toBeLessThan(200_000);
    const { default: path } = await import("../src/kiosk/aac.wasm");
    const mod = new WebAssembly.Module(await Bun.file(path).arrayBuffer());
    expect(WebAssembly.Module.imports(mod)).toEqual([]);
    expect(WebAssembly.Module.exports(mod).map((e) => e.name)).toEqual(
      expect.arrayContaining(["memory", "alloc", "dealloc", "decode_adts", "out_ptr", "clear"]),
    );
  });

  test("decodes AAC-LC to 16 kHz PCM16 at the level it was coded", () => {
    for (const level of [-60, -40, -20]) {
      const { pcm, frameErrors } = decodeAdts(toAdts(noiseUnits(Array(40).fill(level)), CONFIG));
      expect(frameErrors).toBe(0);
      expect(pcm.length).toBe(40 * 1024 - DECODER_WARMUP_SAMPLES);
      // Levels come in steps of 1.5 dB.
      expect(Math.abs(rmsDb(pcm) - level)).toBeLessThan(1);
    }
  });

  test("drops the first two frames after every start, and is repeatable", () => {
    const adts = toAdts(noiseUnits(speechLikeLevels(100, 7)), CONFIG);
    const all = decodeAdts(adts, 0).pcm;
    const warm = decodeAdts(adts).pcm;
    expect(all.length).toBe(100 * 1024);
    expect(warm.length).toBe(all.length - 2048);
    expect(warm).toEqual(all.subarray(2048));
    // Each call starts a fresh decoder: the same bytes give the same samples.
    expect(decodeAdts(adts).pcm).toEqual(warm);
  });

  test("keeps the timeline when a frame cannot be decoded", () => {
    const units = noiseUnits(Array(10).fill(-30));
    units[5] = Uint8Array.of(0x20, 0, 0, 0); // a stereo element in a mono stream
    const { pcm, frameErrors } = decodeAdts(toAdts(units, CONFIG), 0);
    expect(frameErrors).toBe(1);
    expect(pcm.length).toBe(10 * 1024);
    expect(pcm.subarray(5 * 1024, 6 * 1024).every((v) => v === 0)).toBe(true);
  });

  test("refuses audio it cannot read, and says why", () => {
    const good = toAdts([noiseUnit(-30), noiseUnit(-30)], CONFIG);
    expect(code(() => decodeAdts(new Uint8Array(0)))).toBeNull();
    expect(code(() => decodeAdts(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8)))).toBe("not_adts");
    expect(code(() => decodeAdts(good.subarray(0, good.length - 3)))).toBe("truncated");
    // AAC Main (object type 1) in the ADTS header.
    const main = good.slice();
    main[2] = (main[2] ?? 0) & 0x3f;
    expect(code(() => decodeAdts(main))).toBe("not_aac_lc");
    // The second frame says 8 kHz.
    const changed = good.slice();
    const second = (good[3] ?? 0) & 3 ? 0 : ((good[4] ?? 0) << 3) | ((good[5] ?? 0) >> 5);
    changed[second + 2] = ((changed[second + 2] ?? 0) & ~0x3c) | (11 << 2);
    expect(code(() => decodeAdts(changed))).toBe("config_changed");
  });

  test("accepts only the stream the slicer needs", () => {
    expect(code(() => checkAudioConfig(CONFIG))).toBeNull();
    expect(code(() => checkAudioConfig(Uint8Array.of(0x12, 0x10)))).toBe("unsupported"); // 44.1 kHz stereo
    expect(code(() => checkAudioConfig(Uint8Array.of(0x0c, 0x08)))).toBe("unsupported"); // Main
  });

  test("decodes 50 s in well under a second", () => {
    const adts = toAdts(noiseUnits(speechLikeLevels(782, 3)), CONFIG);
    const started = performance.now();
    const { pcm } = decodeAdts(adts);
    expect(pcm.length).toBe(782 * 1024 - 2048);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
