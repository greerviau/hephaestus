import {
  X509Certificate,
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname, networkInterfaces } from "node:os";
import { isIP } from "node:net";
import { join } from "node:path";
import type { Server } from "node:tls";

/** What the dashboard's HTTPS listener needs, plus the CA the owner's devices trust. */
export interface DashboardTls {
  key: string;
  cert: string;
  /** The local CA's certificate, in PEM. */
  ca: string;
}

/** The files install creates in the TLS folder; uninstall removes the folder with the rest. */
export function tlsFiles(dir: string): { ca: string; caKey: string; cert: string; key: string } {
  return {
    ca: join(dir, "ca.pem"),
    caKey: join(dir, "ca-key.pem"),
    cert: join(dir, "server.pem"),
    key: join(dir, "server-key.pem"),
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;
const CA_DAYS = 3650;
// Apple devices refuse a server certificate valid for more than 825 days.
const SERVER_DAYS = 397;
const RENEW_BEFORE_MS = 30 * DAY_MS;
// A device whose clock runs a little behind still accepts a certificate made just now.
const BACKDATE_MS = 60 * 60 * 1000;

/**
 * The dashboard's certificate and key, made if missing. The local CA is made
 * once and kept, since every device that trusts it would have to import a new
 * one; the server certificate is issued again when it does not cover names,
 * expires within 30 days, or was not signed by the CA.
 */
export function ensureDashboardCertificate(
  dir: string,
  names: string[],
  now: Date = new Date(),
): DashboardTls {
  const files = tlsFiles(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existsSync(files.ca) || !existsSync(files.caKey)) {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const subject = `Hephaestus CA on ${hostname()}`;
    const ca = certificate({
      subject,
      issuer: subject,
      publicKey,
      signer: privateKey,
      days: CA_DAYS,
      now,
      extensions: [
        extension("2.5.29.19", true, seq(boolean(true))),
        extension("2.5.29.15", true, keyUsage(0, 5, 6)),
        extension("2.5.29.14", false, octets(keyId(publicKey))),
      ],
    });
    writeFileSync(files.caKey, privateKey.export({ type: "pkcs8", format: "pem" }), {
      mode: 0o600,
    });
    writeFileSync(files.ca, ca, { mode: 0o644 });
  }
  const ca = readFileSync(files.ca, "utf8");
  if (!serverCertificateFits(files, ca, names, now)) {
    const caCert = new X509Certificate(ca);
    const caKey = createPrivateKey(readFileSync(files.caKey, "utf8"));
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const cert = certificate({
      subject: "Hephaestus dashboard",
      issuer: commonName(caCert.subject),
      publicKey,
      signer: caKey,
      days: SERVER_DAYS,
      now,
      extensions: [
        extension("2.5.29.19", true, seq()),
        extension("2.5.29.15", true, keyUsage(0)),
        extension("2.5.29.37", false, seq(oid("1.3.6.1.5.5.7.3.1"))),
        extension("2.5.29.17", false, subjectAltName(names)),
        extension("2.5.29.14", false, octets(keyId(publicKey))),
        extension("2.5.29.35", false, seq(der(0x80, keyId(caCert.publicKey)))),
      ],
    });
    writeFileSync(files.key, privateKey.export({ type: "pkcs8", format: "pem" }), {
      mode: 0o600,
    });
    writeFileSync(files.cert, cert, { mode: 0o644 });
  }
  return { key: readFileSync(files.key, "utf8"), cert: readFileSync(files.cert, "utf8"), ca };
}

/**
 * The certificate of a dashboard that keeps running. renew issues a new one
 * when it is due, as ensureDashboardCertificate decides, and loads it into the
 * listener, so connections that follow get it without a restart.
 */
export class DashboardCertificate {
  /** The certificate the listener was started with. */
  readonly tls: DashboardTls;
  private loaded: string;

  constructor(
    private readonly dir: string,
    private readonly names: () => string[],
    private readonly now: () => Date = () => new Date(),
  ) {
    this.tls = ensureDashboardCertificate(dir, names(), now());
    this.loaded = this.tls.cert;
  }

  renew(server: Pick<Server, "setSecureContext">): void {
    const next = ensureDashboardCertificate(this.dir, this.names(), this.now());
    if (next.cert === this.loaded) return;
    server.setSecureContext({ key: next.key, cert: next.cert });
    this.loaded = next.cert;
  }
}

/** The SHA-256 fingerprint of the CA in dir, which a device shows before the owner trusts it. */
export function caFingerprint(dir: string): string {
  return new X509Certificate(readFileSync(tlsFiles(dir).ca)).fingerprint256;
}

/**
 * The names a device may use to reach the dashboard: localhost, the host's
 * name with and without .local, and each address it listens on.
 */
export function dashboardNames(host: string): string[] {
  const name = hostname();
  const names = ["localhost", "127.0.0.1", "::1", name, `${name}.local`];
  if (host === "0.0.0.0" || host === "::") {
    for (const entry of Object.values(networkInterfaces()).flat()) {
      // A link-local address needs an interface scope, which a certificate cannot carry.
      if (entry === undefined || entry.internal || entry.address.startsWith("fe80:")) continue;
      names.push(entry.address);
    }
  } else names.push(host);
  return [...new Set(names)];
}

function serverCertificateFits(
  files: ReturnType<typeof tlsFiles>,
  ca: string,
  names: string[],
  now: Date,
): boolean {
  if (!existsSync(files.cert) || !existsSync(files.key)) return false;
  try {
    const cert = new X509Certificate(readFileSync(files.cert, "utf8"));
    return (
      cert.verify(new X509Certificate(ca).publicKey) &&
      cert.checkPrivateKey(createPrivateKey(readFileSync(files.key, "utf8"))) &&
      new Date(cert.validTo).getTime() - now.getTime() > RENEW_BEFORE_MS &&
      names.every((name) =>
        isIP(name) === 0 ? cert.checkHost(name) !== undefined : cert.checkIP(name) !== undefined,
      )
    );
  } catch {
    return false;
  }
}

function commonName(subject: string): string {
  return /^CN=(.*)$/m.exec(subject)?.[1] ?? "";
}

function certificate(options: {
  subject: string;
  issuer: string;
  publicKey: KeyObject;
  signer: KeyObject;
  days: number;
  now: Date;
  extensions: Buffer[];
}): string {
  const algorithm = seq(oid("1.2.840.10045.4.3.2"));
  const start = options.now.getTime() - BACKDATE_MS;
  const serial = randomBytes(16);
  // A DER INTEGER may not start with a zero byte the next byte does not need, and a serial must be positive.
  serial[0] = ((serial[0] ?? 0) & 0x3f) | 0x40;
  const tbs = seq(
    der(0xa0, integer(Buffer.from([2]))),
    integer(serial),
    algorithm,
    name(options.issuer),
    seq(time(new Date(start)), time(new Date(start + options.days * DAY_MS))),
    name(options.subject),
    options.publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, seq(...options.extensions)),
  );
  const body = seq(tbs, algorithm, bitString(sign("sha256", tbs, options.signer)));
  const lines = body.toString("base64").match(/.{1,64}/g) ?? [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;
}

function der(tag: number, content: Buffer): Buffer {
  const length = [];
  for (let rest = content.length; rest > 0; rest >>= 8) length.unshift(rest & 0xff);
  const header =
    content.length < 0x80 ? [tag, content.length] : [tag, 0x80 | length.length, ...length];
  return Buffer.concat([Buffer.from(header), content]);
}

function seq(...items: Buffer[]): Buffer {
  return der(0x30, Buffer.concat(items));
}

function octets(value: Buffer): Buffer {
  return der(0x04, value);
}

function boolean(value: boolean): Buffer {
  return der(0x01, Buffer.from([value ? 0xff : 0]));
}

function integer(value: Buffer): Buffer {
  return der(0x02, (value[0] ?? 0) & 0x80 ? Buffer.concat([Buffer.from([0]), value]) : value);
}

function bitString(value: Buffer, unused = 0): Buffer {
  return der(0x03, Buffer.concat([Buffer.from([unused]), value]));
}

function oid(dotted: string): Buffer {
  const [first = 0, second = 0, ...rest] = dotted.split(".").map(Number);
  const bytes = [first * 40 + second];
  for (const arc of rest) {
    const groups = [arc & 0x7f];
    for (let high = arc >> 7; high > 0; high >>= 7) groups.unshift((high & 0x7f) | 0x80);
    bytes.push(...groups);
  }
  return der(0x06, Buffer.from(bytes));
}

function name(commonNameValue: string): Buffer {
  return seq(der(0x31, seq(oid("2.5.4.3"), der(0x0c, Buffer.from(commonNameValue)))));
}

function time(date: Date): Buffer {
  const iso = date.toISOString().replace(/[-:T]/g, "").slice(0, 14);
  // X.509 dates up to 2049 are UTCTime, with a two-digit year.
  return date.getUTCFullYear() < 2050
    ? der(0x17, Buffer.from(`${iso.slice(2)}Z`))
    : der(0x18, Buffer.from(`${iso}Z`));
}

function extension(id: string, critical: boolean, value: Buffer): Buffer {
  return seq(oid(id), ...(critical ? [boolean(true)] : []), octets(value));
}

/** A KeyUsage bit string with the given bits set, bit 0 being digitalSignature. */
function keyUsage(...bits: number[]): Buffer {
  const last = Math.max(...bits);
  const value = Buffer.alloc((last >> 3) + 1);
  for (const bit of bits) value[bit >> 3] = (value[bit >> 3] ?? 0) | (0x80 >> (bit & 7));
  return bitString(value, 7 - (last & 7));
}

function keyId(publicKey: KeyObject): Buffer {
  return createHash("sha1")
    .update(publicKey.export({ type: "spki", format: "der" }))
    .digest();
}

function subjectAltName(names: string[]): Buffer {
  return seq(
    ...names.map((each) => {
      const family = isIP(each);
      if (family === 4) return der(0x87, Buffer.from(each.split(".").map(Number)));
      if (family === 6) return der(0x87, ipv6Bytes(each));
      return der(0x82, Buffer.from(each, "ascii"));
    }),
  );
}

function ipv6Bytes(address: string): Buffer {
  const [head = "", tail] = address.split("%")[0]?.split("::") ?? [];
  const hextets = (part: string | undefined): number[] =>
    part === undefined || part === "" ? [] : part.split(":").map((each) => parseInt(each, 16));
  const front = hextets(head);
  const back = hextets(tail);
  const all = [...front, ...Array<number>(8 - front.length - back.length).fill(0), ...back];
  const bytes = Buffer.alloc(16);
  all.forEach((value, index) => bytes.writeUInt16BE(value, index * 2));
  return bytes;
}
