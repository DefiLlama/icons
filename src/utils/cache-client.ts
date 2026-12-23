import { config } from "dotenv";
config();

import Redis from "ioredis";
import { decodeCacheEntry, encodeCacheEntry } from "./cache-entry";
import { deleteFileFromS3 } from "./s3-client";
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

export type CachePayload = {
  Key: string;
  Body: Buffer;
  ContentType: string;
  Tag?: string;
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

export const deleteFileFromS3AndCache = async (Key: string) => {
  try {
    const [resRedis, resS3] = await Promise.all([deleteCache(Key), deleteFileFromS3(Key)]);
    return resS3 && resRedis;
  } catch (error) {
    console.error("[error] [cache] [failed to delete]", Key);
    console.error(error);
    return false;
  }
};
