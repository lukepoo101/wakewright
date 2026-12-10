import { describe, expect, test } from "bun:test";
import {
  AacDepacketizer,
  AudioTrackError,
  digestAuthorization,
  parseAudioSpecificConfig,
  parseAudioTrack,
  parseDigestChallenge,
  parseRtp,
  parseSenderReport,
  RtspProtocolError,
  RtspReader,
  type RtpPacket,
} from "../src/kiosk/rtsp-wire.ts";

// Kiosk Satellite's DESCRIBE answer with audio on (CameraRtspServer.kt).
const KS_SDP =
  "v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=Kiosk Satellite camera\r\nt=0 0\r\n" +
  "a=control:*\r\nm=video 0 RTP/AVP 96\r\nc=IN IP4 0.0.0.0\r\n" +
  "a=rtpmap:96 H264/90000\r\na=fmtp:96 packetization-mode=1;profile-level-id=42c01f;" +
  "sprop-parameter-sets=Z0LAH6tA,aM4xsg==\r\na=control:trackID=0\r\n" +
  "m=audio 0 RTP/AVP 97\r\nc=IN IP4 0.0.0.0\r\na=rtpmap:97 MPEG4-GENERIC/16000/1\r\n" +
  "a=fmtp:97 streamtype=5;profile-level-id=1;mode=AAC-hbr;config=1408;" +
  "sizeLength=13;indexLength=3;indexDeltaLength=3;constantDuration=1024\r\n" +
  "a=control:trackID=1\r\n";
const BASE = "rtsps://10.0.0.5:8554/camera/";
const URL = "rtsps://10.0.0.5:8554/camera";

const text = (s: string) => new TextEncoder().encode(s);

function interleaved(channel: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + payload.length);
  out.set([0x24, channel, payload.length >> 8, payload.length & 0xff]);
  out.set(payload, 4);
  return out;
}

function rtp(p: Partial<RtpPacket> & { payload: Uint8Array }): Uint8Array {
  const out = new Uint8Array(12 + p.payload.length);
  const view = new DataView(out.buffer);
  out[0] = 0x80;
  out[1] = (p.payloadType ?? 97) | (p.marker ? 0x80 : 0);
  view.setUint16(2, p.sequence ?? 0);
  view.setUint32(4, p.timestamp ?? 0);
  view.setUint32(8, p.ssrc ?? 1);
  out.set(p.payload, 12);
  return out;
}

/** An RFC 3640 AAC-hbr payload: AU headers of 13-bit size and 3-bit index, then the AUs. */
function aacPayload(units: Uint8Array[], headerSize?: number): Uint8Array {
  const headers = units.length * 2;
  const body = units.reduce((n, u) => n + u.length, 0);
  const out = new Uint8Array(2 + headers + body);
  out[1] = units.length * 16;
  let at = 2 + headers;
  units.forEach((u, i) => {
    const size = headerSize ?? u.length;
    out[2 + i * 2] = (size >> 5) & 0xff;
    out[3 + i * 2] = (size << 3) & 0xff;
    out.set(u, at);
    at += u.length;
  });
  return out;
}

/** A built packet, parsed back. */
function parsed(p: Partial<RtpPacket> & { payload: Uint8Array }): RtpPacket {
  const packet = parseRtp(rtp(p));
  if (!packet) throw new Error("not RTP");
  return packet;
}

describe("Digest authentication", () => {
  test("answers without qop, nc or cnonce, as Kiosk Satellite requires", () => {
    const header = digestAuthorization({
      username: "wakewright",
      password: "s3cret",
      challenge: { realm: "Kiosk Satellite", nonce: "abc-nonce" },
      method: "DESCRIBE",
      uri: "rtsps://10.0.0.5:8554/camera",
    });
    expect(header).toBe(
      'Digest username="wakewright", realm="Kiosk Satellite", nonce="abc-nonce", ' +
        'uri="rtsps://10.0.0.5:8554/camera", response="56cebd042503728a249aa860f0cf797f", algorithm=MD5',
    );
    expect(header).not.toMatch(/qop|nc=|cnonce/);
    expect(header).not.toContain("s3cret");
  });

  test("takes only a Digest MD5 challenge; Basic alone is refused", () => {
    expect(
      parseDigestChallenge([
        'Basic realm="x"',
        'Digest realm="Kiosk Satellite", nonce="n1", algorithm=MD5',
      ]),
    ).toEqual({ realm: "Kiosk Satellite", nonce: "n1" });
    expect(parseDigestChallenge(['Basic realm="x"'])).toBeNull();
    expect(parseDigestChallenge(['Digest realm="r", nonce="n", algorithm=SHA-256'])).toBeNull();
    expect(parseDigestChallenge(['Digest realm="r"'])).toBeNull();
    // Values that would break out of the quoted Authorization fields.
    expect(parseDigestChallenge(['Digest realm="r", nonce=a\\b'])).toBeNull();
    expect(parseDigestChallenge(['Digest realm="r\r\nX: y", nonce="n"'])).toBeNull();
    expect(parseDigestChallenge(['Digest realm="r", nonce=a"b'])).toBeNull();
    // A server that offers qop still gets an answer without it.
    expect(parseDigestChallenge(['Digest realm="r", nonce="n", qop="auth"'])).toEqual({
      realm: "r",
      nonce: "n",
    });
  });
});

describe("the reader", () => {
  const response =
    "RTSP/1.0 200 OK\r\nCSeq: 3\r\nSession: abc;timeout=60\r\nContent-Length: 5\r\n\r\nhello";
  const packet = interleaved(0, Uint8Array.of(1, 2, 3, 4, 5, 6));

  test("splits responses from interleaved packets, however the bytes arrive", () => {
    const all = new Uint8Array([...packet, ...text(response), ...packet, ...packet]);
    for (const step of [1, 3, 7, all.length]) {
      const reader = new RtspReader();
      const out = [];
      for (let i = 0; i < all.length; i += step) out.push(...reader.push(all.slice(i, i + step)));
      expect(out.map((m) => m.kind)).toEqual(["packet", "response", "packet", "packet"]);
      const r = out[1];
      if (r?.kind !== "response") throw new Error("expected a response");
      expect(r.status).toBe(200);
      expect(r.headers.get("session")).toEqual(["abc;timeout=60"]);
      expect(r.body).toBe("hello");
      const p = out[0];
      if (p?.kind !== "packet") throw new Error("expected a packet");
      expect([...p.payload]).toEqual([1, 2, 3, 4, 5, 6]);
    }
  });

  test("keeps repeated headers", () => {
    const reader = new RtspReader();
    const [r] = reader.push(
      text(
        'RTSP/1.0 401 Unauthorized\r\nCSeq: 1\r\nWWW-Authenticate: Basic realm="a"\r\n' +
          'WWW-Authenticate: Digest realm="b", nonce="c"\r\nContent-Length: 0\r\n\r\n',
      ),
    );
    if (r?.kind !== "response") throw new Error("expected a response");
    expect(r.headers.get("www-authenticate")).toHaveLength(2);
  });

  test("refuses anything that is not RTSP, and oversized input", () => {
    expect(() => new RtspReader().push(text("HTTP/1.1 200 OK\r\n\r\n"))).toThrow(RtspProtocolError);
    expect(() =>
      new RtspReader().push(text(`RTSP/1.0 200 OK\r\nX: ${"a".repeat(20_000)}`)),
    ).toThrow(/too long/);
    const small = new RtspReader(64 * 1024);
    expect(() =>
      small.push(new Uint8Array([0x24, 0, 0xff, 0xff, ...new Uint8Array(70_000)])),
    ).toThrow(/too much/);
  });

  test("zeroes the audio it has consumed", () => {
    const reader = new RtspReader();
    reader.push(interleaved(0, new Uint8Array(100).fill(0xab)));
    const held = (reader as unknown as { buf: Uint8Array }).buf;
    expect(held.every((b) => b === 0)).toBe(true);
    reader.push(interleaved(0, new Uint8Array(100).fill(0xcd)).subarray(0, 50));
    reader.wipe();
    expect((reader as unknown as { buf: Uint8Array }).buf.every((b) => b === 0)).toBe(true);
  });
});

describe("the SDP audio track", () => {
  test("reads Kiosk Satellite's AAC-LC 16 kHz mono track", () => {
    const track = parseAudioTrack(KS_SDP, BASE, URL);
    expect(track).toMatchObject({
      payloadType: 97,
      controlUrl: "rtsps://10.0.0.5:8554/camera/trackID=1",
      configHex: "1408",
      sampleRate: 16000,
      channels: 1,
    });
    expect(parseAudioSpecificConfig(track.config)).toEqual({
      objectType: 2,
      sampleRateIndex: 8,
      sampleRate: 16000,
      channels: 1,
    });
  });

  test("says clearly when there is no audio, or audio it cannot use", () => {
    const videoOnly = KS_SDP.slice(0, KS_SDP.indexOf("m=audio"));
    expect(() => parseAudioTrack(videoOnly, BASE, URL)).toThrow(
      expect.objectContaining({ code: "no_audio" }),
    );
    for (const sdp of [
      KS_SDP.replace("16000/1", "48000/1"),
      KS_SDP.replace("16000/1", "16000/2"),
      KS_SDP.replace("config=1408", "config=1210"), // 48 kHz
      KS_SDP.replace("config=1408", "config=2b08"), // SBR object type
      KS_SDP.replace("sizeLength=13", "sizeLength=6"),
      KS_SDP.replace("mode=AAC-hbr", "mode=AAC-lbr"),
      KS_SDP.replace("MPEG4-GENERIC", "OPUS"),
    ]) {
      const error = (() => {
        try {
          parseAudioTrack(sdp, BASE, URL);
        } catch (e) {
          return e;
        }
      })();
      expect(error).toBeInstanceOf(AudioTrackError);
      expect((error as AudioTrackError).code).toBe("unsupported_audio");
    }
  });

  test("refuses a track on another server", () => {
    const elsewhere = KS_SDP.replace(
      "a=control:trackID=1",
      "a=control:rtsps://evil.example:8554/camera/trackID=1",
    );
    expect(() => parseAudioTrack(elsewhere, BASE, URL)).toThrow(/another server/);
    const plain = KS_SDP.replace("a=control:trackID=1", "a=control:rtsp://10.0.0.5:8554/x");
    expect(() => parseAudioTrack(plain, BASE, URL)).toThrow(/another server/);
  });

  test("refuses a Content-Base on another server, port or scheme", () => {
    for (const base of [
      "rtsps://evil.example:8554/camera/",
      "rtsps://10.0.0.5:9999/camera/",
      "rtsp://10.0.0.5:8554/camera/",
      "not a url",
    ]) {
      expect(() => parseAudioTrack(KS_SDP, base, URL)).toThrow(
        expect.objectContaining({ code: "bad_response" }),
      );
    }
  });
});

describe("RTP and RFC 3640", () => {
  test("parses the RTP header, skipping CSRCs, extensions and padding", () => {
    const packet = rtp({ timestamp: 0xfffffc00, sequence: 7, marker: true, payload: text("abc") });
    expect(parseRtp(packet)).toMatchObject({
      payloadType: 97,
      marker: true,
      sequence: 7,
      timestamp: 0xfffffc00,
      ssrc: 1,
    });
    const padded = new Uint8Array([...packet, 0, 0, 3]);
    padded[0] = 0xa0; // version 2, padding
    expect([...(parseRtp(padded)?.payload ?? [])]).toEqual([...text("abc")]);
    expect(parseRtp(new Uint8Array(4))).toBeNull();
  });

  test("strips AU headers, one or several AUs a packet", () => {
    const d = new AacDepacketizer();
    const one = d.push(parsed({ timestamp: 5, payload: aacPayload([text("first")]) }));
    expect(one.map((u) => [u.rtpTimestamp, new TextDecoder().decode(u.data)])).toEqual([
      [5, "first"],
    ]);
    const two = d.push(
      parsed({ timestamp: 0xfffffc00, payload: aacPayload([text("a"), text("bb")]) }),
    );
    // The second AU is 1,024 samples later, across the 32-bit wrap.
    expect(two.map((u) => u.rtpTimestamp)).toEqual([0xfffffc00, 0]);
  });

  test("reassembles an AU split across packets, and drops one with a missing piece", () => {
    const au = new Uint8Array(3000).map((_, i) => i & 0xff);
    const pieces: [Uint8Array, Uint8Array, Uint8Array] = [
      au.subarray(0, 1196),
      au.subarray(1196, 2392),
      au.subarray(2392),
    ];
    const d = new AacDepacketizer();
    const out = pieces.flatMap((piece, i) =>
      d.push(parsed({ timestamp: 9, marker: i === 2, payload: aacPayload([piece], au.length) })),
    );
    expect(out).toHaveLength(1);
    expect(out[0]?.data).toEqual(au);

    const lossy = new AacDepacketizer();
    lossy.push(parsed({ timestamp: 9, payload: aacPayload([pieces[0]], au.length) }));
    const after = lossy.push(
      parsed({ timestamp: 9, marker: true, payload: aacPayload([pieces[2]], au.length) }),
    );
    expect(after).toEqual([]);
    expect(lossy.dropped).toBeGreaterThan(0);

    // A packet of whole AUs drops a fragment still waiting for its rest.
    const stale = new AacDepacketizer();
    stale.push(parsed({ timestamp: 9, payload: aacPayload([pieces[0]], au.length) }));
    const whole = stale.push(
      parsed({ timestamp: 10, payload: aacPayload([text("a"), text("b")]) }),
    );
    expect(whole).toHaveLength(2);
    expect(stale.dropped).toBe(1);
    expect((stale as unknown as { pending: unknown }).pending).toBeNull();
  });

  test("reads the RTCP sender report's clock mapping", () => {
    const sr = new Uint8Array(28);
    const v = new DataView(sr.buffer);
    sr[0] = 0x80;
    sr[1] = 200;
    v.setUint16(2, 6);
    v.setUint32(4, 0xabc);
    v.setUint32(8, 1_765_000_000 + 2_208_988_800);
    v.setUint32(12, 2 ** 31);
    v.setUint32(16, 4242);
    expect(parseSenderReport(sr)).toEqual({
      ssrc: 0xabc,
      wallMs: 1_765_000_000_500,
      rtpTimestamp: 4242,
    });
    sr[1] = 201;
    expect(parseSenderReport(sr)).toBeNull();
  });
});
