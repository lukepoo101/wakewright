import { isIPv4 } from "node:net";

// Throwaway X.509 certificates for the fake device's RTSPS server, made in
// memory with crypto.subtle (ECDSA P-256) and a few lines of DER: no
// openssl, no committed keys. Kiosk Satellite makes a self-signed
// certificate the same way (CN "Kiosk Satellite", its names and addresses
// as subject alternative names), so a fake one exercises certificate
// pinning; `issuer` signs a leaf with a test CA instead, for the
// CA-verified path.

export interface TestCertificate {
  /** PEM certificate. */
  cert: string;
  /** PEM PKCS #8 private key. */
  key: string;
  /** SHA-256 of the DER certificate, lowercase hex: what a pin holds. */
  fingerprintSha256: string;
  /** For signing leaves when this is a CA. */
  privateKey: CryptoKey;
  subject: string;
}

export interface CertificateOptions {
  /** Common name. Default "Kiosk Satellite". */
  commonName?: string;
  /** DNS names and IPv4 addresses the certificate covers. Default 127.0.0.1 and localhost. */
  names?: string[];
  /** A certificate authority (basicConstraints cA) instead of a server leaf. */
  ca?: boolean;
  /** Signs with this CA instead of self-signing. */
  issuer?: TestCertificate;
  /** Validity in days from now. Default 1. A negative value makes it expired. */
  days?: number;
}

export async function makeCertificate(options: CertificateOptions = {}): Promise<TestCertificate> {
  const subject = options.commonName ?? "Kiosk Satellite";
  const names = options.names ?? ["127.0.0.1", "localhost"];
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));

  const days = options.days ?? 1;
  const now = Date.now();
  const notBefore = new Date(Math.min(now, now + days * 86_400_000) - 300_000);
  const notAfter = new Date(now + days * 86_400_000);
  const serial = crypto.getRandomValues(new Uint8Array(16));
  serial[0] = (serial[0] ?? 0) & 0x7f;

  const extensions = options.ca
    ? [
        extension("2.5.29.19", true, seq(tlv(0x01, Uint8Array.of(0xff)))),
        extension("2.5.29.15", true, tlv(0x03, Uint8Array.of(1, 0x06))),
      ]
    : [
        extension("2.5.29.19", true, seq()),
        extension("2.5.29.15", true, tlv(0x03, Uint8Array.of(7, 0x80))),
        extension("2.5.29.37", false, seq(oid("1.3.6.1.5.5.7.3.1"))),
        extension("2.5.29.17", false, seq(...names.map(generalName))),
      ];

  const signatureAlgorithm = seq(oid("1.2.840.10045.4.3.2"));
  const tbs = seq(
    tlv(0xa0, integer(Uint8Array.of(2))),
    integer(serial),
    signatureAlgorithm,
    name(options.issuer?.subject ?? subject),
    seq(time(notBefore), time(notAfter)),
    name(subject),
    spki,
    tlv(0xa3, seq(...extensions)),
  );
  const signer = options.issuer?.privateKey ?? pair.privateKey;
  const raw = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer, tbs),
  );
  const der = seq(tbs, signatureAlgorithm, tlv(0x03, concat(Uint8Array.of(0), ecdsaDer(raw))));
  return {
    cert: pem("CERTIFICATE", der),
    key: pem("PRIVATE KEY", pkcs8),
    fingerprintSha256: new Bun.CryptoHasher("sha256").update(der).digest("hex"),
    privateKey: pair.privateKey,
    subject,
  };
}

// DER ---------------------------------------------------------------------

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function tlv(tag: number, ...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const body = concat(...parts);
  const n = body.length;
  const length =
    n < 0x80
      ? Uint8Array.of(n)
      : n < 0x100
        ? Uint8Array.of(0x81, n)
        : Uint8Array.of(0x82, n >> 8, n & 0xff);
  return concat(Uint8Array.of(tag), length, body);
}

const seq = (...parts: Uint8Array[]) => tlv(0x30, ...parts);

function integer(bytes: Uint8Array): Uint8Array {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  const trimmed = bytes.subarray(start);
  return tlv(0x02, (trimmed[0] ?? 0) & 0x80 ? concat(Uint8Array.of(0), trimmed) : trimmed);
}

function oid(dotted: string): Uint8Array {
  const [a = 0, b = 0, ...rest] = dotted.split(".").map(Number);
  const out = [a * 40 + b];
  for (const n of rest) {
    const groups = [n & 0x7f];
    for (let v = n >>> 7; v > 0; v >>>= 7) groups.unshift((v & 0x7f) | 0x80);
    out.push(...groups);
  }
  return tlv(0x06, Uint8Array.from(out));
}

function name(commonName: string): Uint8Array {
  const cn = tlv(0x0c, new TextEncoder().encode(commonName));
  return seq(tlv(0x31, seq(oid("2.5.4.3"), cn)));
}

function time(date: Date): Uint8Array {
  const text = `${date.toISOString().slice(2, 19).replace(/[-T:]/g, "")}Z`;
  return tlv(0x17, new TextEncoder().encode(text));
}

function extension(id: string, critical: boolean, value: Uint8Array): Uint8Array {
  const flag = critical ? [tlv(0x01, Uint8Array.of(0xff))] : [];
  return seq(oid(id), ...flag, tlv(0x04, value));
}

function generalName(value: string): Uint8Array {
  if (isIPv4(value)) return tlv(0x87, Uint8Array.from(value.split(".").map(Number)));
  return tlv(0x82, new TextEncoder().encode(value));
}

// crypto.subtle signs ECDSA as r || s; X.509 wants SEQUENCE { r, s }.
function ecdsaDer(raw: Uint8Array): Uint8Array {
  const half = raw.length / 2;
  return seq(integer(raw.subarray(0, half)), integer(raw.subarray(half)));
}

function pem(label: string, der: Uint8Array): string {
  const lines = der.toBase64().match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}
