import { config } from "dotenv";
config();

import Redis from "ioredis";
import { saveFileToS3, getFileFromS3, deleteFileFromS3 } from "./s3-client";
import { withTimeout } from "./async-timeout";

const REDIS_URL = process.env.REDIS_URL as string;
const redis = new Redis(REDIS_URL, {
  connectTimeout: 1000,
  maxRetriesPerRequest: 1,
  retryStrategy: (retries) => Math.min(retries * 200, 2000),
});
const REDIS_TIMEOUT_MS = 1500;
// Every cached entry gets a finite TTL so Redis stays bounded as a hot cache instead of growing forever.
export const DEFAULT_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;
const BINARY_CACHE_MAGIC = Buffer.from("ICN1");

const CF_PURGE_CACHE_AUTH = process.env.CF_PURGE_CACHE_AUTH as string;
const CF_ZONE = process.env.CF_ZONE as string;

redis.on("error", (error) => {
  console.error("[error] [redis]", error);
});

export const sluggify = (input: string) => {
  const slug = decodeURIComponent(input)
    .toLowerCase()
    .replace(/[^\w\/]+/g, "-");
  return slug.replace(/^-+/, "").replace(/-+$/, "");
};

export type RedisCacheObject = {
  Body: string;
  ContentType: string;
};

export type CachePayload = {
  Key: string;
  Body: Buffer;
  ContentType: string;
  Tag?: string;
};

export const encodeCacheEntry = (body: Buffer, contentType: string, tag?: string): Buffer => {
  const ctBuf = Buffer.from(contentType, "utf8").subarray(0, 255);
  const tagBuf = tag ? Buffer.from(tag, "utf8").subarray(0, 255) : Buffer.alloc(0);
  const header = Buffer.allocUnsafe(6 + ctBuf.length + tagBuf.length);
  BINARY_CACHE_MAGIC.copy(header, 0);
  header[4] = ctBuf.length;
  header[5] = tagBuf.length;
  ctBuf.copy(header, 6);
  tagBuf.copy(header, 6 + ctBuf.length);
  return Buffer.concat([header, body]);
};

export const decodeCacheEntry = (buf: Buffer): { Body: Buffer; ContentType: string; Tag?: string } => {
  if (
    buf.length >= 6 &&
    buf[0] === BINARY_CACHE_MAGIC[0] &&
    buf[1] === BINARY_CACHE_MAGIC[1] &&
    buf[2] === BINARY_CACHE_MAGIC[2] &&
    buf[3] === BINARY_CACHE_MAGIC[3]
  ) {
    const ctLen = buf[4];
    const tagLen = buf[5];
    const bodyOffset = 6 + ctLen + tagLen;
    if (bodyOffset <= buf.length) {
      const ContentType = buf.toString("utf8", 6, 6 + ctLen);
      const Tag = tagLen > 0 ? buf.toString("utf8", 6 + ctLen, bodyOffset) : undefined;
      return { Body: buf.subarray(bodyOffset), ContentType, Tag };
    }
  }

  // Legacy entries stored JSON-wrapped base64 strings; keep reading them seamlessly.
  const cacheObject: RedisCacheObject = JSON.parse(buf.toString("utf8"));
  return {
    Body: Buffer.from(cacheObject.Body, "base64"),
    ContentType: cacheObject.ContentType,
    Tag: undefined,
  };
};

export const setCache = async (
  payload: CachePayload,
  ttl?: string | number,
  timeoutMs = REDIS_TIMEOUT_MS,
) => {
  try {
    const encoded = encodeCacheEntry(payload.Body, payload.ContentType, payload.Tag);
    const parsedTtl = ttl === undefined ? DEFAULT_CACHE_TTL_SECONDS : Number(ttl);
    const effectiveTtl = Number.isFinite(parsedTtl) && parsedTtl > 0 ? Math.floor(parsedTtl) : DEFAULT_CACHE_TTL_SECONDS;
    await withTimeout(redis.set(payload.Key, encoded, "EX", effectiveTtl), timeoutMs, "redis set");
    return true;
  } catch (error) {
    console.error("[error] [cache] [failed to set]", payload.Key);
    console.error(error);
    return false;
  }
};

export const getCacheStrict = async (Key: string, timeoutMs = REDIS_TIMEOUT_MS): Promise<CachePayload | null> => {
  const res = await withTimeout(redis.getBuffer(Key), timeoutMs, "redis get");
  if (res === null) {
    return null;
  }
  try {
    const decoded = decodeCacheEntry(res);
    return {
      Key,
      ...decoded,
    };
  } catch (error) {
    console.error("[error] [cache] [failed to decode]", Key);
    console.error(error);
    return null;
  }
};

export const getCache = async (Key: string, timeoutMs = REDIS_TIMEOUT_MS): Promise<CachePayload | null> => {
  try {
    return await getCacheStrict(Key, timeoutMs);
  } catch (error) {
    console.error("[error] [cache] [failed to get]", Key);
    console.error(error);
    return null;
  }
};

export const deleteCache = async (Key: string) => {
  try {
    await withTimeout(redis.del(Key), REDIS_TIMEOUT_MS, "redis del");
    return true;
  } catch (error) {
    console.error("[error] [cache] [failed to delete]", Key);
    console.error(error);
    return false;
  }
};

export const closeCache = async () => {
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
};

export const purgeCloudflareCache = async (urls: string[]) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${CF_ZONE}/purge_cache`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${CF_PURGE_CACHE_AUTH}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        files: urls,
      }),
      signal: controller.signal,
    });
    const json = await res.json();
    if (json.success) {
      return true;
    }
    console.error("[error] [cache] [failed to purge]", urls);
    console.error(json);
    return false;
  } catch (error) {
    console.error("[error] [cache] [failed to purge]", urls);
    console.error(error);
    return false;
  } finally {
    clearTimeout(timeout);
  }
};

export const saveFileToS3AndCache = async (
  payload: { Key: string; Body: Buffer; ContentType: string },
  ttl?: string | number,
) => {
  try {
    const [resS3, resRedis] = await Promise.all([saveFileToS3(payload), setCache(payload, ttl)]);
    return resS3 && resRedis;
  } catch (error) {
    console.error("[error] [cache] [failed to save]", payload.Key);
    console.error(error);
    return false;
  }
};

export const deleteFileFromS3AndCache = async (Key: string) => {
  try {
    const [resS3, resRedis] = await Promise.all([deleteCache(Key), deleteFileFromS3(Key)]);
    return resS3 && resRedis;
  } catch (error) {
    console.error("[error] [cache] [failed to delete]", Key);
    console.error(error);
    return false;
  }
};

export const getFileFromS3OrCacheBuffer = async (Key: string, ttl?: string | number) => {
  try {
    const cache = await getCache(Key);
    const cachedBuffer = cache?.Body ?? null;
    if (cachedBuffer !== null) {
      return cachedBuffer;
    }

    const file = await getFileFromS3(Key);
    if (file === null) {
      return null;
    }
    const { Body, ContentType } = file;

    await setCache({ Key, Body, ContentType }, ttl);
    return Body;
  } catch (error) {
    console.error("[error] [cache] [failed to get S3 or redis]", Key);
    console.error(error);
    return null;
  }
};
