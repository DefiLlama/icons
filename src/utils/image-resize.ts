import { config } from "dotenv";
config();

import { existsSync, readdirSync, readFileSync } from "fs";
import path from "path";
import type { FitEnum } from "sharp";
import sharp from "sharp";
import { getCache, setCache, sluggify } from "./cache-client";
import { MAX_AGE_1_YEAR, MAX_AGE_10_MINUTES, MAX_AGE_4_HOURS } from "./cache-control-helper";
import type { Request, Response } from "express";
import { fetchBufferWithTimeout } from "./async-timeout";

// Resize outputs are cached in Redis and Cloudflare CDN; disabling libvips's internal cache
// and capping concurrency prevents glibc malloc arena retention under concurrent traffic.
sharp.cache(false);
sharp.concurrency(2);

const blacklistedDomains = ["shibawallet.pro"];
const IMAGE_FETCH_TIMEOUT_MS = 8000;
const MAX_RESIZE_DIMENSION = 1024;
// Restrict decompression bombs on untrusted external buffers; trusted local repo assets keep sharp's default limit.
const SHARP_REMOTE_INPUT_OPTIONS = { limitInputPixels: 25_000_000 } as const;

const VALID_FITS = new Set<keyof FitEnum>(["contain", "cover", "fill", "inside", "outside"]);
const VALID_FORMATS = new Set<"webp" | "png">(["webp", "png"]);

export interface ResizeParams {
  width: number | undefined;
  height: number | undefined;
  fit: keyof FitEnum;
  format: "webp" | "png";
}

const parseDimension = (value: string | null): number | undefined => {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.min(parsed, MAX_RESIZE_DIMENSION);
};

export function extractParamsFromSearchParams(searchParams: URLSearchParams): ResizeParams {
  const width = parseDimension(searchParams.get("w"));
  const height = parseDimension(searchParams.get("h"));

  const fitParam = searchParams.get("fit");
  const fit: keyof FitEnum =
    fitParam && VALID_FITS.has(fitParam as keyof FitEnum) ? (fitParam as keyof FitEnum) : sharp.fit.contain;

  const formatParam = searchParams.get("format");
  const format: "webp" | "png" =
    formatParam && VALID_FORMATS.has(formatParam as "webp" | "png") ? (formatParam as "webp" | "png") : "webp";

  return { width, height, fit, format };
}

export function formatCanonicalQuery(searchParams: URLSearchParams): string {
  const { width, height, fit, format } = extractParamsFromSearchParams(searchParams);
  const parts: string[] = [];
  if (width !== undefined) parts.push(`w=${width}`);
  if (height !== undefined) parts.push(`h=${height}`);
  if (fit !== sharp.fit.contain) parts.push(`fit=${fit}`);
  if (format !== "webp") parts.push(`format=${format}`);
  return parts.length > 0 ? `?${parts.join("&")}` : "";
}

const parseRequestUrl = (req: Request) => new URL(`${req.protocol}://${req.get("host") || "localhost"}${req.originalUrl}`);

export function extractParams(req: Request): ResizeParams {
  return extractParamsFromSearchParams(parseRequestUrl(req).searchParams);
}

export const resizeImageBuffer = async (params: ResizeParams, buffer: Buffer) => {
  const { width, height, fit, format } = params;
  // determine if the image is a gif
  const isGIF = buffer.toString("ascii", 0, 3) === "GIF";
  const sharpTransforms = isGIF
    ? sharp(buffer, { ...SHARP_REMOTE_INPUT_OPTIONS, animated: true })
        .resize({
          width,
          height,
          fit,
        })
        .gif({ dither: 0 })
    : format === "png"
    ? sharp(buffer, SHARP_REMOTE_INPUT_OPTIONS)
        .resize({
          width,
          height,
          fit,
        })
        .png({ quality: 100 })
    : sharp(buffer, SHARP_REMOTE_INPUT_OPTIONS)
        .resize({
          width,
          height,
          fit,
        })
        .webp({ lossless: true });

  const payload = await sharpTransforms.toBuffer();
  return {
    contentType: isGIF ? "image/gif" : format === "png" ? "image/png" : "image/webp",
    payload,
  };
};

export const resizeImage = async (params: ResizeParams, image: sharp.Sharp) => {
  const { width, height, fit, format } = params;
  // determine if the image is a gif
  const isGIF = (await image.metadata()).format === "gif";
  const sharpTransforms = isGIF
    ? sharp(await image.toBuffer(), { animated: true })
        .resize({
          width,
          height,
          fit,
        })
        .gif({ dither: 0 })
    : format === "png"
    ? image
        .resize({
          width,
          height,
          fit,
        })
        .png({ quality: 100 })
    : image
        .resize({
          width,
          height,
          fit,
        })
        .webp({ lossless: true });

  const payload = await sharpTransforms.toBuffer();
  return {
    contentType: isGIF ? "image/gif" : format === "png" ? "image/png" : "image/webp",
    payload,
  };
};

// Equities tickers and RWA asset slugs use case-sensitive raw URL keys; share this rule with /purge.
const isRawCacheKeyPath = (pathname: string) =>
  pathname.startsWith("icons/equities/") || pathname.startsWith("icons/rwa-assets/");

const buildCacheKey = (rawPathname: string, searchParams: URLSearchParams, ignoreQueryParams = false) => {
  const pathname = rawPathname.replace(/^\//, "").replace(/\/$/, "");
  const fullPath = ignoreQueryParams ? pathname : pathname + formatCanonicalQuery(searchParams);
  return isRawCacheKeyPath(pathname) ? fullPath : sluggify(fullPath);
};

export const getCacheKey = (req: Request, ignoreQueryParams = false) => {
  try {
    const url = parseRequestUrl(req);
    return buildCacheKey(url.pathname, url.searchParams, ignoreQueryParams);
  } catch (err) {
    console.error(`[error] [getCacheKey] ${req.originalUrl}`, err);
    return null;
  }
};

export const getCacheKeyFromUrl = (url: string, ignoreQueryParams = false) => {
  try {
    const parsedUrl = new URL(url);
    return buildCacheKey(parsedUrl.pathname, parsedUrl.searchParams, ignoreQueryParams);
  } catch (err) {
    console.error(`[error] [getCacheKeyFromUrl] ${url}`, err);
    return null;
  }
};

export const ASSETS_ROOT_MAP: { [key: string]: `assets/${string}` | undefined } = {
  "agg_icons": "assets/agg_icons",
  "chains": "assets/chains",
  "crypto-cards": "assets/crypto-cards",
  "directory": "assets/directory",
  "exchanges": "assets/exchanges",
  "extension": "assets/extension",
  "liquidations": "assets/liquidations",
  "memes": "assets/memes",
  "misc": "assets/misc",
  "pegged": "assets/pegged",
  "protocols": "assets/protocols",
  "pre-ipo": "assets/pre-ipo",
  "rwa": "assets/rwa",
  "stocks": "assets/stocks",
};

const isSafePathSegment = (value: string) => value.length > 0 && value !== "." && value !== ".." && !/[\\/]/.test(value);
const EQUITY_ASSETS_ROOT = path.join("assets/equities", "US");
const EQUITY_FLAGS_ROOT = path.join("assets/equities", "flags");
const EQUITY_LOGO_ALIASES: Record<string, string> = {
  "US:CON": "CONCENTRA",
};

// The app builds every RWA platform logo as /icons/rwa/<platform slug>; these platforms' art is filed under another name.
const RWA_PLATFORM_LOGOS: Record<string, string> = {
  "asa-gold": "rwa/asa.gold",
  "asseto": "rwa/asseto-finance",
  "coinbase-international-exchange": "rwa/coinbase-international",
  "hibachi": "protocols/hibachi",
  "j-p-morgan": "rwa/j.p.-morgan",
  "j-p-morgan-asset-management": "rwa/j.p.-morgan-asset-management",
  // Every Lend opLEND asset shares the official opLend logo.
  "oplend-1": "rwa/oplend",
  "oplend-2": "rwa/oplend",
  "oplend-3": "rwa/oplend",
  "oplend-4": "rwa/oplend",
  "re-al": "rwa/re.al",
  // rwa/robinhood holds the US Steel mark.
  "robinhood": "rwa/anchored-ahood",
  "trade-xyz": "rwa/tradexyz",
  "uranium-io": "rwa/uranium.io",
  "usd-ai": "rwa/usd.ai",
  "wise-telecom-nodes": "protocols/wise-token",
};

// An RWA perp's underlying asset, keyed by the slug of its reference asset name, points at art already filed
// elsewhere (equities, stocks, rwa), so one company keeps one image.
const RWA_ASSET_LOGOS: Record<string, string> = JSON.parse(readFileSync("assets/rwa-assets.json", "utf8"));

const aliasedAsset = (target: string) => {
  const slash = target.lastIndexOf("/");
  return { assetsRoot: path.join("assets", target.slice(0, slash)), name: target.slice(slash + 1) };
};

const getEquityLogoName = (country: string, ticker: string) => {
  return EQUITY_LOGO_ALIASES[`${country.toUpperCase()}:${ticker.toUpperCase()}`] ?? ticker;
};

const inFlightAssetRenders = new Map<string, Promise<{ payload: Buffer; contentType: string } | null>>();

const handleAssetImageResize = async (
  req: Request,
  res: Response,
  {
    cacheKey,
    assetsRoot,
    name,
  }: {
    cacheKey: string | null;
    assetsRoot: string;
    name: string;
  },
) => {
  if (!cacheKey) {
    return res
      .status(400)
      .set({
        "Cache-Control": MAX_AGE_1_YEAR,
        "CDN-Cache-Control": MAX_AGE_1_YEAR,
      })
      .send("BAD REQUEST");
  }

  const resizeParams = extractParams(req);
  let _contentType: string;
  let _payload: Buffer;
  const cacheObject = await getCache(cacheKey);

  if (cacheObject) {
    _contentType = cacheObject.ContentType;
    _payload = cacheObject.Body;
  } else {
    let renderPromise = inFlightAssetRenders.get(cacheKey);
    if (!renderPromise) {
      renderPromise = (async () => {
        const image = await getImage(name, assetsRoot);
        if (!image) {
          return null;
        }
        const rendered = await resizeImage(resizeParams, image);
        await setCache({ Key: cacheKey, Body: rendered.payload, ContentType: rendered.contentType });
        return rendered;
      })().finally(() => {
        inFlightAssetRenders.delete(cacheKey);
      });
      inFlightAssetRenders.set(cacheKey, renderPromise);
    }

    const rendered = await renderPromise;
    if (!rendered) {
      return res
        .status(404)
        .set({
          "Cache-Control": MAX_AGE_4_HOURS,
          "CDN-Cache-Control": MAX_AGE_4_HOURS,
        })
        .send("NOT FOUND");
    }

    _contentType = rendered.contentType;
    _payload = rendered.payload;
  }

  return res
    .status(200)
    .set({
      "Content-Type": _contentType,
      "Cache-Control": MAX_AGE_1_YEAR,
      "CDN-Cache-Control": MAX_AGE_1_YEAR,
    })
    .send(_payload);
};

export const handleEquityImageResize = async (req: Request, res: Response) => {
  try {
    const { country, ticker } = req.params;
    if (!isSafePathSegment(country) || !isSafePathSegment(ticker)) {
      return res
        .status(400)
        .set({
          "Cache-Control": MAX_AGE_1_YEAR,
          "CDN-Cache-Control": MAX_AGE_1_YEAR,
        })
        .send("BAD REQUEST");
    }

    if (country !== "US") {
      return res
        .status(404)
        .set({
          "Cache-Control": MAX_AGE_4_HOURS,
          "CDN-Cache-Control": MAX_AGE_4_HOURS,
        })
        .send("NOT FOUND");
    }

    return await handleAssetImageResize(req, res, {
      cacheKey: getCacheKey(req),
      assetsRoot: EQUITY_ASSETS_ROOT,
      name: getEquityLogoName(country, ticker),
    });
  } catch (err) {
    console.error(`[error] [handleEquityImageResize] ${req.url}`, err);
    return res
      .status(500)
      .set({ "Cache-Control": MAX_AGE_10_MINUTES, "CDN-Cache-Control": MAX_AGE_10_MINUTES })
      .send("ERROR");
  }
};

export const handleEquityCountryFlagResize = async (req: Request, res: Response) => {
  try {
    const { country } = req.params;
    if (!isSafePathSegment(country)) {
      return res
        .status(400)
        .set({
          "Cache-Control": MAX_AGE_1_YEAR,
          "CDN-Cache-Control": MAX_AGE_1_YEAR,
        })
        .send("BAD REQUEST");
    }

    return await handleAssetImageResize(req, res, {
      cacheKey: getCacheKey(req),
      assetsRoot: EQUITY_FLAGS_ROOT,
      name: country,
    });
  } catch (err) {
    console.error(`[error] [handleEquityCountryFlagResize] ${req.url}`, err);
    return res
      .status(500)
      .set({ "Cache-Control": MAX_AGE_10_MINUTES, "CDN-Cache-Control": MAX_AGE_10_MINUTES })
      .send("ERROR");
  }
};

export const handleRwaAssetImageResize = async (req: Request, res: Response) => {
  try {
    const { slug } = req.params;
    if (!Object.hasOwn(RWA_ASSET_LOGOS, slug)) {
      return res
        .status(404)
        .set({
          "Cache-Control": MAX_AGE_4_HOURS,
          "CDN-Cache-Control": MAX_AGE_4_HOURS,
        })
        .send("NOT FOUND");
    }

    return await handleAssetImageResize(req, res, {
      cacheKey: getCacheKey(req),
      ...aliasedAsset(RWA_ASSET_LOGOS[slug]),
    });
  } catch (err) {
    console.error(`[error] [handleRwaAssetImageResize] ${req.url}`, err);
    return res
      .status(500)
      .set({ "Cache-Control": MAX_AGE_10_MINUTES, "CDN-Cache-Control": MAX_AGE_10_MINUTES })
      .send("ERROR");
  }
};

export const handleImageResize = async (req: Request, res: Response) => {
  try {
    const { category, name } = req.params;
    const Key = getCacheKey(req);

    if (!Object.hasOwn(ASSETS_ROOT_MAP, category)) {
      console.error(`[error] [handleImageResize] ${req.originalUrl}`);
      return res
        .status(404)
        .set({
          "Cache-Control": MAX_AGE_4_HOURS,
          "CDN-Cache-Control": MAX_AGE_4_HOURS,
        })
        .send("NOT FOUND");
    }

    if (category === "rwa" && Object.hasOwn(RWA_PLATFORM_LOGOS, name)) {
      return await handleAssetImageResize(req, res, { cacheKey: Key, ...aliasedAsset(RWA_PLATFORM_LOGOS[name]) });
    }

    const assetsRoot = ASSETS_ROOT_MAP[category];
    if (!assetsRoot) {
      return res.status(200).send("TOKEN ICONS NOT SUPPORTED YET");
    }

    return await handleAssetImageResize(req, res, {
      cacheKey: Key,
      assetsRoot,
      name,
    });
  } catch (err) {
    console.error(`[error] [handleImageResize] ${req.url}`, err);
    return res
      .status(500)
      .set({ "Cache-Control": MAX_AGE_10_MINUTES, "CDN-Cache-Control": MAX_AGE_10_MINUTES })
      .send("ERROR");
  }
};

// cacheKey includes both the path and query params
export const getResizeImageResponse = async (cacheKey: string, params: ResizeParams, buffer: Buffer) => {
  try {
    const cacheObject = await getCache(cacheKey);
    if (cacheObject) {
      return new Response(cacheObject.Body, {
        headers: {
          "Content-Type": cacheObject.ContentType,
          "Cache-Control": MAX_AGE_1_YEAR,
          "CDN-Cache-Control": MAX_AGE_1_YEAR,
        },
        status: 200,
      });
    }

    const { payload, contentType } = await resizeImageBuffer(params, buffer);
    await setCache({ Key: cacheKey, Body: payload, ContentType: contentType });
    return new Response(payload, {
      headers: {
        "Content-Type": contentType,
        "Cache-Control": MAX_AGE_1_YEAR,
        "CDN-Cache-Control": MAX_AGE_1_YEAR,
      },
      status: 200,
    });
  } catch (error) {
    console.error(`[error] [getResizeImageResponse] ${cacheKey} ${JSON.stringify(params)}`);
    console.error(error);
    return new Response(`ERROR`, {
      headers: {
        "Cache-Control": MAX_AGE_10_MINUTES,
        "CDN-Cache-Control": MAX_AGE_10_MINUTES,
      },
      status: 500,
    });
  }
};

type AssetDirIndex = {
  byBaseName: Map<string, string>;
  byFileName: Map<string, string>;
};

const assetDirIndexCache = new Map<string, AssetDirIndex>();

const getAssetDirIndex = (assetsRoot: string): AssetDirIndex | null => {
  const cached = assetDirIndexCache.get(assetsRoot);
  if (cached) return cached;
  // Never cache missing roots so untrusted dynamic path segments cannot grow this map.
  if (!existsSync(assetsRoot)) return null;

  const byBaseName = new Map<string, string>();
  const byFileName = new Map<string, string>();
  for (const file of readdirSync(assetsRoot)) {
    const fullPath = path.join(assetsRoot, file);
    byFileName.set(file, fullPath);
    const parts = file.split(".");
    parts.pop();
    byBaseName.set(parts.join(".").toLowerCase(), fullPath);
  }
  const index = { byBaseName, byFileName };
  assetDirIndexCache.set(assetsRoot, index);
  return index;
};

export function findAssetPath(src: string, assetsRoot: string): string | null {
  const index = getAssetDirIndex(assetsRoot);
  if (!index) return null;
  return index.byBaseName.get(src.toLowerCase()) ?? index.byFileName.get(src) ?? null;
}

export const fetchRemoteImageBuffer = async (src: string): Promise<{ buffer: Buffer; format: string } | null> => {
  try {
    if (!src.startsWith("http")) {
      return null;
    }
    if (blacklistedDomains.some((domain) => src.toLowerCase().includes(domain.toLowerCase()))) {
      return null;
    }
    const url = src.replace("/thumb/", "/large/");
    const { buffer, contentType, ok, status, responseUrl } = await fetchBufferWithTimeout(url, IMAGE_FETCH_TIMEOUT_MS);
    if (!ok || !contentType?.startsWith("image")) {
      console.error(`[error] [getImage] invalid response ${status} ${contentType ?? "unknown"} ${responseUrl}`);
      return null;
    }
    const metadata = await sharp(buffer, SHARP_REMOTE_INPUT_OPTIONS).metadata();
    if (!metadata.format) {
      return null;
    }
    return { buffer, format: metadata.format };
  } catch (error) {
    console.error(`[error] [getImage]`, error);
    return null;
  }
};

export const getImage = async (src: string, assetsRoot?: string) => {
  try {
    if (assetsRoot) {
      const srcPath = findAssetPath(src, assetsRoot);
      if (!srcPath) {
        return null;
      }
      const image = sharp(srcPath);
      await image.metadata();
      return image;
    } else if (src.startsWith("http")) {
      const remote = await fetchRemoteImageBuffer(src);
      return remote ? sharp(remote.buffer, SHARP_REMOTE_INPUT_OPTIONS) : null;
    } else {
      return null;
    }
  } catch (error) {
    console.error(`[error] [getImage]`, error);
    return null;
  }
};

export const isImage = async (buffer: Buffer) => {
  try {
    await sharp(buffer, SHARP_REMOTE_INPUT_OPTIONS).metadata();
    return true;
  } catch (err) {
    return false;
  }
};
