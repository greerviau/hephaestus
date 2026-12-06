import { X509Certificate, createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, request, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DashboardCertificate,
  caFingerprint,
  dashboardNames,
  ensureDashboardCertificate,
  tlsFiles,
} from "../src/tls.js";

/** Bytes the next randomBytes call returns instead of random ones, to pin a serial number. */
let nextRandom: Buffer<ArrayBuffer> | undefined;

vi.mock(import("node:crypto"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    randomBytes: (size: number) => {
      const pinned = nextRandom;
      nextRandom = undefined;
      return pinned ?? actual.randomBytes(size);
    },
  };
});

const NAMES = ["localhost", "127.0.0.1", "::1", "forge", "forge.local", "192.168.1.20", "fd00::20"];
const DAY_MS = 24 * 60 * 60 * 1000;

let dir: string;
let server: Server | undefined;

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "hephaestus-tls-test-")), "tls");
});

afterEach(async () => {
  const running = server;
  server = undefined;
  if (running) await new Promise((resolve) => running.close(resolve));
  rmSync(join(dir, ".."), { recursive: true, force: true });
});

/** Starts an HTTPS server with this certificate and gives its port. */
async function listen(tls: { key: string; cert: string }): Promise<number> {
  server = createServer(tls, (_request, response) => response.end("ok"));
  const running = server;
  await new Promise<void>((resolve) => running.listen(0, "127.0.0.1", resolve));
  return (running.address() as AddressInfo).port;
}

/** Opens a new connection to the port, trusting only ca, under the name servername. */
function connect(port: number, ca: string, servername: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sent = request({ host: "127.0.0.1", port, ca, servername, agent: false }, (response) => {
      response.setEncoding("utf8");
      let body = "";
      response.on("data", (chunk: string) => (body += chunk));
      response.on("end", () => {
        resolve(body);
      });
    });
    sent.on("error", reject);
    sent.end();
  });
}

/** Connects to a server with this certificate, trusting only ca, under the name servername. */
async function handshake(
  tls: { key: string; cert: string },
  ca: string,
  servername: string,
): Promise<string> {
  return connect(await listen(tls), ca, servername);
}

describe("ensureDashboardCertificate", () => {
  it("makes a local CA and a server certificate it signed for each name a device may use", () => {
    const tls = ensureDashboardCertificate(dir, NAMES);

    const ca = new X509Certificate(tls.ca);
    const cert = new X509Certificate(tls.cert);
    expect(ca.ca).toBe(true);
    expect(cert.ca).toBe(false);
    expect(cert.verify(ca.publicKey)).toBe(true);
    for (const name of ["localhost", "forge", "forge.local"]) {
      expect(cert.checkHost(name)).toBe(name);
    }
    for (const address of ["127.0.0.1", "::1", "192.168.1.20", "fd00::20"]) {
      expect(cert.checkIP(address)).toBe(address);
    }
    expect(cert.checkHost("example.com")).toBeUndefined();
    expect(cert.keyUsage).toEqual(["1.3.6.1.5.5.7.3.1"]);
    // Apple devices refuse a server certificate valid for more than 825 days.
    expect(Date.parse(cert.validTo) - Date.parse(cert.validFrom)).toBeLessThanOrEqual(825 * DAY_MS);
  });

  it("writes the keys readable by the owner only, in a folder only the owner can open", () => {
    ensureDashboardCertificate(dir, NAMES);
    const files = tlsFiles(dir);

    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(files.caKey).mode & 0o777).toBe(0o600);
    expect(statSync(files.key).mode & 0o777).toBe(0o600);
  });

  it("serves a handshake a client trusting only the CA accepts by host name", async () => {
    const tls = ensureDashboardCertificate(dir, NAMES);

    await expect(handshake(tls, tls.ca, "forge.local")).resolves.toBe("ok");
  });

  it("fails the handshake for a client that does not trust the CA", async () => {
    const tls = ensureDashboardCertificate(dir, NAMES);
    const other = ensureDashboardCertificate(join(dir, "..", "other"), NAMES);

    await expect(handshake(tls, other.ca, "forge.local")).rejects.toThrow(/certificate/i);
  });

  it("makes a CA a client can load when the random serial starts with a zero byte", async () => {
    nextRandom = Buffer.from("000102030405060708090a0b0c0d0e0f", "hex");

    const tls = ensureDashboardCertificate(dir, NAMES);

    await expect(handshake(tls, tls.ca, "forge.local")).resolves.toBe("ok");
  });

  it("keeps the CA and the server certificate when run again", () => {
    const first = ensureDashboardCertificate(dir, NAMES);
    const caKey = readFileSync(tlsFiles(dir).caKey, "utf8");

    const second = ensureDashboardCertificate(dir, NAMES);

    expect(second).toEqual(first);
    expect(readFileSync(tlsFiles(dir).caKey, "utf8")).toBe(caKey);
  });

  it("issues a new server certificate from the same CA when the host gets a new address", () => {
    const first = ensureDashboardCertificate(dir, NAMES);

    const second = ensureDashboardCertificate(dir, [...NAMES, "10.0.0.7"]);

    expect(second.ca).toBe(first.ca);
    expect(second.cert).not.toBe(first.cert);
    const cert = new X509Certificate(second.cert);
    expect(cert.checkIP("10.0.0.7")).toBe("10.0.0.7");
    expect(cert.verify(new X509Certificate(first.ca).publicKey)).toBe(true);
  });

  it("renews the server certificate within 30 days of its expiry, and keeps the CA", () => {
    const issued = new Date("2026-01-01T00:00:00Z");
    const first = ensureDashboardCertificate(dir, NAMES, issued);
    const validTo = Date.parse(new X509Certificate(first.cert).validTo);

    const early = ensureDashboardCertificate(dir, NAMES, new Date(validTo - 31 * DAY_MS));
    const late = ensureDashboardCertificate(dir, NAMES, new Date(validTo - 29 * DAY_MS));

    expect(Date.parse(new X509Certificate(first.cert).validFrom)).toBe(
      issued.getTime() - 60 * 60 * 1000,
    );
    expect(early.cert).toBe(first.cert);
    expect(late.cert).not.toBe(first.cert);
    expect(late.ca).toBe(first.ca);
  });
});

describe("DashboardCertificate", () => {
  it("loads a renewed certificate into the running server, so clients connect without a restart", async () => {
    let now = new Date(Date.now() - 398 * DAY_MS);
    const certificate = new DashboardCertificate(
      dir,
      () => NAMES,
      () => now,
    );
    const port = await listen(certificate.tls);
    await expect(connect(port, certificate.tls.ca, "forge.local")).rejects.toThrow(
      /certificate has expired/,
    );

    now = new Date();
    certificate.renew(server as Server);

    await expect(connect(port, certificate.tls.ca, "forge.local")).resolves.toBe("ok");
    expect(readFileSync(tlsFiles(dir).ca, "utf8")).toBe(certificate.tls.ca);
  });

  it("covers a name the host takes while the server runs", async () => {
    const names = [...NAMES];
    const certificate = new DashboardCertificate(
      dir,
      () => names,
      () => new Date(),
    );
    const port = await listen(certificate.tls);

    await expect(connect(port, certificate.tls.ca, "forge-wifi.local")).rejects.toThrow(
      /not in the cert's altnames/,
    );

    names.push("forge-wifi.local");
    certificate.renew(server as Server);

    await expect(connect(port, certificate.tls.ca, "forge-wifi.local")).resolves.toBe("ok");
  });
});

describe("caFingerprint", () => {
  it("gives the CA's SHA-256 fingerprint as the colon-separated hex devices show", () => {
    const tls = ensureDashboardCertificate(dir, NAMES);
    const der = Buffer.from(tls.ca.replace(/-----[^-]+-----|\s/g, ""), "base64");
    const hex = createHash("sha256").update(der).digest("hex").toUpperCase();

    expect(caFingerprint(dir)).toBe(hex.match(/../g)?.join(":"));
  });
});

describe("dashboardNames", () => {
  it("names the address the dashboard is bound to, besides localhost and the host's names", () => {
    const names = dashboardNames("192.0.2.9");

    expect(names).toEqual([
      "localhost",
      "127.0.0.1",
      "::1",
      hostname(),
      `${hostname()}.local`,
      "192.0.2.9",
    ]);
  });

  it("names no wildcard or link-local address when the dashboard listens on every interface", () => {
    const names = dashboardNames("0.0.0.0");

    expect(names.slice(0, 3)).toEqual(["localhost", "127.0.0.1", "::1"]);
    expect(names).not.toContain("0.0.0.0");
    expect(names.filter((name) => name.startsWith("fe80:"))).toEqual([]);
    expect(new Set(names).size).toBe(names.length);
  });
});
