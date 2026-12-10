// Real AAC-LC access units with no encoder and no audio, for tests of the
// pre-wake slicer's decoder and alignment (apps/parent/src/kiosk).
//
// Each unit is one long-window single channel element whose 40 scale
// factor bands (16 kHz) are all perceptual noise substitution (PNS, ISO
// 14496-3 4.6.13): the decoder fills them with its own pseudo-random noise
// at the energy the unit asks for. A sequence of levels therefore decodes
// to noise with that loudness envelope, the same samples every time the
// same units are decoded from the same first unit (the decoder's noise
// generator starts from a fixed seed). Nothing here is a recording.

const MAX_SFB = 40; // bands of a long window at 16 kHz
const NOISE_HCB = 13;
const GLOBAL_GAIN = 100;
// The noise scale factor index that decodes to about -17 dBFS RMS; each
// step of the index is 2^(1/4) in amplitude, about 1.5 dB.
const SCF_REFERENCE = 180;
const REFERENCE_DBFS = -17.1;
const DB_PER_STEP = 20 * Math.log10(2 ** 0.25);

class Bits {
  private readonly bytes = new Uint8Array(64);
  private at = 0;

  write(value: number, width: number): void {
    for (let i = width - 1; i >= 0; i--) {
      const byte = this.at >> 3;
      if ((value >> i) & 1) this.bytes[byte] = (this.bytes[byte] ?? 0) | (0x80 >> (this.at & 7));
      this.at++;
    }
  }

  done(): Uint8Array {
    return this.bytes.slice(0, (this.at + 7) >> 3);
  }
}

/** One access unit of noise at about `dbfs` RMS (-90 to -6, in steps of 1.5 dB). */
export function noiseUnit(dbfs: number): Uint8Array {
  const db = Math.max(-90, Math.min(-6, dbfs));
  const scf = SCF_REFERENCE + Math.round((db - REFERENCE_DBFS) / DB_PER_STEP);
  const b = new Bits();
  b.write(0, 3); // ID_SCE
  b.write(0, 4); // element_instance_tag
  b.write(GLOBAL_GAIN, 8);
  b.write(0, 1); // ics_reserved_bit
  b.write(0, 2); // ONLY_LONG_SEQUENCE
  b.write(0, 1); // window_shape: sine
  b.write(MAX_SFB, 6);
  b.write(0, 1); // predictor_data_present
  // One section of every band: codebook 13 (noise), length 40 = 31 + 9.
  b.write(NOISE_HCB, 4);
  b.write(31, 5);
  b.write(MAX_SFB - 31, 5);
  // The first noise energy is 9 raw bits, read as global_gain - 90 + bits -
  // 256 (offset by 100 in the table); the rest repeat it (the scale factor
  // Huffman code for a difference of 0 is the single bit 0).
  b.write(scf + 256 - (GLOBAL_GAIN - 90 + 100), 9);
  for (let sfb = 1; sfb < MAX_SFB; sfb++) b.write(0, 1);
  b.write(0, 1); // pulse_data_present
  b.write(0, 1); // tns_data_present
  b.write(0, 1); // gain_control_data_present
  b.write(7, 3); // ID_END
  return b.done();
}

/** Units for an envelope of levels (dBFS), one per 1,024-sample frame. */
export function noiseUnits(levels: readonly number[]): Uint8Array[] {
  return levels.map(noiseUnit);
}

/**
 * A deterministic loudness envelope of `frames` frames: bursts like
 * syllables over a quiet floor, from `seed`, so two seeds give unrelated
 * audio.
 */
export function speechLikeLevels(frames: number, seed: number): number[] {
  let s = seed >>> 0 || 1;
  const next = () => {
    s = (Math.imul(s, 1_664_525) + 1_013_904_223) >>> 0;
    return s / 2 ** 32;
  };
  const out: number[] = [];
  while (out.length < frames) {
    const burst = 2 + Math.floor(next() * 6);
    const loud = -40 + Math.floor(next() * 25);
    for (let i = 0; i < burst && out.length < frames; i++) out.push(loud - i * 3);
    const gap = 1 + Math.floor(next() * 5);
    for (let i = 0; i < gap && out.length < frames; i++) out.push(-70 + Math.floor(next() * 9));
  }
  return out;
}
