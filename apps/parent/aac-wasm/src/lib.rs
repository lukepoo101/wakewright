//! ADTS AAC-LC to PCM16, for the parent's pre-wake ring (ADR 0022).
//!
//! An import-free WebAssembly module: Bun instantiates it with no imports
//! and calls the exports below (`apps/parent/src/kiosk/aac-decode.ts`).
//! Only symphonia-core and symphonia-codec-aac (MPL-2.0, unmodified).
//!
//! - `decode_adts` decodes one buffer of ADTS frames with a fresh decoder,
//!   so every call starts cold and drops `skip` leading samples (the
//!   decoder's warm-up: the first frame lacks its MDCT overlap).
//! - Every frame must have the first frame's object type, sampling rate and
//!   channels, and only AAC-LC is accepted.
//! - A frame that fails to decode becomes 1,024 zero samples, so the
//!   timeline stays exact; `err_count` says how many did.

use symphonia_codec_aac::AacDecoder;
use symphonia_core::codecs::audio::well_known::CODEC_ID_AAC;
use symphonia_core::codecs::audio::{AudioCodecParameters, AudioDecoder, AudioDecoderOptions};
use symphonia_core::packet::PacketRef;
use symphonia_core::units::{Duration, Timestamp};

const FRAME_SAMPLES: usize = 1024;

/// The buffer is not ADTS: no sync word where a frame should start.
const ERR_SYNC: i32 = -2;
/// A frame's length runs past the end of the buffer, or is shorter than its header.
const ERR_TRUNCATED: i32 = -3;
/// Not AAC-LC.
const ERR_PROFILE: i32 = -4;
/// symphonia refused the stream's configuration.
const ERR_CONFIG: i32 = -5;
/// A later frame changes the object type, sampling rate or channels.
const ERR_CHANGED: i32 = -6;
/// More output than fits in an i32 count.
const ERR_TOO_LONG: i32 = -7;

static mut OUT: Vec<i16> = Vec::new();
static mut ERRS: u32 = 0;

/// Reserves `n` bytes for the caller to write input into.
#[unsafe(no_mangle)]
pub extern "C" fn alloc(n: usize) -> *mut u8 {
    let mut v = Vec::<u8>::with_capacity(n);
    let p = v.as_mut_ptr();
    core::mem::forget(v);
    p
}

/// Frees what `alloc(n)` returned.
///
/// # Safety
/// `p` must come from `alloc(n)` with the same `n`, and be freed once.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dealloc(p: *mut u8, n: usize) {
    unsafe { drop(Vec::from_raw_parts(p, 0, n)) };
}

/// Where the last decode's samples are.
#[allow(static_mut_refs)]
#[unsafe(no_mangle)]
pub extern "C" fn out_ptr() -> *const i16 {
    unsafe { OUT.as_ptr() }
}

/// How many frames of the last decode failed and were replaced by silence.
#[unsafe(no_mangle)]
pub extern "C" fn err_count() -> u32 {
    unsafe { ERRS }
}

/// Zeroes and frees the output, so decoded audio does not outlive its use.
#[allow(static_mut_refs)]
#[unsafe(no_mangle)]
pub extern "C" fn clear() {
    let out = unsafe { &mut OUT };
    out.fill(0);
    *out = Vec::new();
    unsafe { ERRS = 0 };
}

/// Decodes `n` bytes of ADTS frames at `p`, dropping the first `skip`
/// samples. Returns how many PCM16 samples are at `out_ptr()`, or a
/// negative error code.
///
/// # Safety
/// `p` must point to `n` readable bytes.
#[allow(static_mut_refs)]
#[unsafe(no_mangle)]
pub unsafe extern "C" fn decode_adts(p: *const u8, n: usize, skip: u32) -> i32 {
    let data = unsafe { core::slice::from_raw_parts(p, n) };
    clear();
    let out = unsafe { &mut OUT };
    match decode(data, skip as usize, out) {
        Ok(errs) => {
            unsafe { ERRS = errs };
            i32::try_from(out.len()).unwrap_or(ERR_TOO_LONG)
        }
        Err(code) => {
            out.fill(0);
            out.clear();
            code
        }
    }
}

fn decode(data: &[u8], skip: usize, out: &mut Vec<i16>) -> Result<u32, i32> {
    let mut decoder: Option<(AacDecoder, [u8; 3])> = None;
    let mut pos = 0usize;
    let mut errs = 0u32;
    let mut frame: Vec<f32> = Vec::with_capacity(FRAME_SAMPLES);
    let mut skipped = 0usize;
    while pos < data.len() {
        let h = &data[pos..];
        if h.len() < 7 {
            return Err(ERR_TRUNCATED);
        }
        if h[0] != 0xFF || (h[1] & 0xF6) != 0xF0 {
            return Err(ERR_SYNC);
        }
        let protection_absent = h[1] & 1;
        let object_type = (h[2] >> 6) + 1;
        let rate_index = (h[2] >> 2) & 0x0F;
        let channels = ((h[2] & 1) << 2) | (h[3] >> 6);
        let length = (((h[3] & 3) as usize) << 11) | ((h[4] as usize) << 3) | ((h[5] as usize) >> 5);
        let header = if protection_absent == 1 { 7 } else { 9 };
        if length < header || pos + length > data.len() {
            return Err(ERR_TRUNCATED);
        }
        let shape = [object_type, rate_index, channels];
        match &decoder {
            Some((_, first)) if *first != shape => return Err(ERR_CHANGED),
            Some(_) => {}
            None => {
                if object_type != 2 {
                    return Err(ERR_PROFILE);
                }
                // The 2-byte AudioSpecificConfig the header describes.
                let asc = [
                    (object_type << 3) | (rate_index >> 1),
                    ((rate_index & 1) << 7) | (channels << 3),
                ];
                let mut params = AudioCodecParameters::new();
                params.for_codec(CODEC_ID_AAC).with_extra_data(Box::new(asc));
                let d = AacDecoder::try_new(&params, &AudioDecoderOptions::default())
                    .map_err(|_| ERR_CONFIG)?;
                decoder = Some((d, shape));
            }
        }
        let (d, _) = decoder.as_mut().ok_or(ERR_CONFIG)?;
        let unit = &data[pos + header..pos + length];
        let packet = PacketRef::new(0, Timestamp::from(0i64), Duration::from(FRAME_SAMPLES as u64), unit);
        frame.clear();
        match d.decode_ref(&packet) {
            Ok(buf) => buf.copy_to_vec_interleaved(&mut frame),
            Err(_) => {
                errs += 1;
                frame.resize(FRAME_SAMPLES * usize::from(channels.max(1)), 0.0);
            }
        }
        for &s in frame.iter() {
            if skipped < skip {
                skipped += 1;
                continue;
            }
            out.push((s * 32768.0).round().clamp(-32768.0, 32767.0) as i16);
        }
        pos += length;
    }
    frame.fill(0.0);
    Ok(errs)
}
