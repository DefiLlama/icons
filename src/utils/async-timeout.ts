import { lookup as dnsLookup } from "dns";
import https from "https";
import { isIP, type LookupFunction } from "net";

export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

export const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> => {
  let timeout: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      reject(new TimeoutError(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
};

export const fetchJsonWithTimeout = async <T>(url: string, timeoutMs: number): Promise<T> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Request failed with ${response.status} for ${url}`);
    }
    return (await response.json()) as T;
  } finally {
    clearTimeout(timeout);
  }
};

export const DEFAULT_MAX_FETCH_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 3;

const isPrivateIpv4Octets = (a: number, b: number): boolean => {
  return (
    a === 0 || // 0.0.0.0/8
    a === 10 || // 10.0.0.0/8
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10 (shared address space / CGNAT)
    a === 127 || // 127.0.0.0/8 (loopback)
    (a === 169 && b === 254) || // 169.254.0.0/16 (link-local / cloud metadata)
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12
    (a === 192 && b === 168) || // 192.168.0.0/16
    a >= 224 // multicast & reserved
  );
};

const expandIpv6 = (raw: string): number[] | null => {
  const ip = raw.toLowerCase().split("%")[0];
  let normalized = ip;
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const octets = ip.slice(lastColon + 1).split(".").map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;

  const full = halves.length === 2 ? [...left, ...Array(missing).fill("0"), ...right] : left;
  if (full.length !== 8) return null;
  const groups = full.map((part) => Number.parseInt(part, 16));
  if (groups.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return groups;
};

export const isPrivateIp = (address: string): boolean => {
  const normalized = address.replace(/^\[|\]$/g, "").split("%")[0];
  const family = isIP(normalized);
  if (family === 4) {
    const octets = normalized.split(".").map(Number);
    return isPrivateIpv4Octets(octets[0], octets[1]);
  }
  if (family === 6) {
    const g = expandIpv6(normalized);
    if (!g) return true;
    const isAllZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    if (isAllZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true; // :: / ::1
    if (isAllZeroPrefix && (g[5] === 0xffff || g[5] === 0)) {
      return isPrivateIpv4Octets(g[6] >> 8, g[6] & 0xff);
    }
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
      return isPrivateIpv4Octets(g[6] >> 8, g[6] & 0xff); // ::ffff:0:0:0/96 IPv4-translated
    }
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isPrivateIpv4Octets(g[6] >> 8, g[6] & 0xff); // 64:ff9b::/96 NAT64
    }
    if (g[0] === 0x2002) {
      return isPrivateIpv4Octets(g[1] >> 8, g[1] & 0xff); // 2002::/16 6to4
    }
    if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 discard-only
    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
};

export const parsePublicHttpsUrl = (rawUrl: string, base?: URL): URL | null => {
  try {
    const parsed = base ? new URL(rawUrl, base) : new URL(rawUrl);
    if (parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    if (!host) return null;

    if (isIP(host) !== 0) {
      return isPrivateIp(host) ? null : parsed;
    }

    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      return null;
    }

    return parsed;
  } catch {
    return null;
  }
};

// Enforce public-IP resolution at socket connect time so DNS rebinding or internal CNAMEs cannot reach private IPs.
const safePublicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) {
      callback(err, "", 4);
      return;
    }
    const list = Array.isArray(addresses) ? addresses : [];
    if (!list.length || list.some((entry) => isPrivateIp(entry.address))) {
      callback(new Error(`Blocked non-public address for ${hostname}`), "", 4);
      return;
    }
    if (options?.all) {
      (callback as unknown as (err: null, addresses: typeof list) => void)(null, list);
      return;
    }
    callback(null, list[0].address, list[0].family);
  });
};

const publicHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });

type FetchBufferResult = {
  buffer: Buffer;
  contentType: string | null;
  responseUrl: string;
  ok: boolean;
  status: number;
};

const requestPublicHttpsBuffer = (
  targetUrl: URL,
  signal: AbortSignal,
  maxBytes: number,
): Promise<FetchBufferResult & { redirectLocation?: string }> =>
  new Promise((resolve, reject) => {
    const req = https.request(
      targetUrl,
      {
        method: "GET",
        signal,
        agent: publicHttpsAgent,
        lookup: safePublicLookup,
        headers: {
          Accept: "*/*",
          "User-Agent": "DefiLlama-Icons/2.0",
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const contentTypeHeader = res.headers["content-type"];
        const contentType = Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : (contentTypeHeader ?? null);

        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          resolve({
            buffer: Buffer.alloc(0),
            contentType,
            responseUrl: targetUrl.toString(),
            ok: false,
            status,
            redirectLocation: res.headers.location,
          });
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          resolve({
            buffer: Buffer.alloc(0),
            contentType,
            responseUrl: targetUrl.toString(),
            ok: false,
            status,
          });
          return;
        }

        const contentLength = Number(res.headers["content-length"]);
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
          res.destroy();
          req.destroy();
          resolve({
            buffer: Buffer.alloc(0),
            contentType,
            responseUrl: targetUrl.toString(),
            ok: false,
            status: 413,
          });
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        let settled = false;

        res.on("data", (chunk: Buffer | Uint8Array) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.byteLength;
          if (totalBytes > maxBytes) {
            settled = true;
            req.destroy();
            resolve({
              buffer: Buffer.alloc(0),
              contentType,
              responseUrl: targetUrl.toString(),
              ok: false,
              status: 413,
            });
            return;
          }
          chunks.push(buf);
        });

        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({
            buffer: Buffer.concat(chunks, totalBytes),
            contentType,
            responseUrl: targetUrl.toString(),
            ok: true,
            status,
          });
        });

        res.on("error", (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        });

        res.on("close", () => {
          if (settled) return;
          settled = true;
          reject(new Error(`Response closed prematurely for ${targetUrl.toString()}`));
        });
      },
    );

    req.on("error", reject);
    req.end();
  });

export const fetchBufferWithTimeout = async (
  url: string,
  timeoutMs: number,
  maxBytes = DEFAULT_MAX_FETCH_BYTES,
): Promise<FetchBufferResult> => {
  let currentUrl = parsePublicHttpsUrl(url);
  if (!currentUrl) {
    return {
      buffer: Buffer.alloc(0),
      contentType: null,
      responseUrl: url,
      ok: false,
      status: 400,
    };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      const result = await requestPublicHttpsBuffer(currentUrl, controller.signal, maxBytes);
      if (!result.redirectLocation) {
        return {
          buffer: result.buffer,
          contentType: result.contentType,
          responseUrl: result.responseUrl,
          ok: result.ok,
          status: result.status,
        };
      }
      if (hop === MAX_REDIRECT_HOPS) {
        return {
          buffer: Buffer.alloc(0),
          contentType: result.contentType,
          responseUrl: result.responseUrl,
          ok: false,
          status: 310,
        };
      }
      const nextUrl = parsePublicHttpsUrl(result.redirectLocation, currentUrl);
      if (!nextUrl) {
        return {
          buffer: Buffer.alloc(0),
          contentType: null,
          responseUrl: result.responseUrl,
          ok: false,
          status: 400,
        };
      }
      currentUrl = nextUrl;
    }

    return {
      buffer: Buffer.alloc(0),
      contentType: null,
      responseUrl: currentUrl.toString(),
      ok: false,
      status: 310,
    };
  } finally {
    clearTimeout(timeout);
  }
};
