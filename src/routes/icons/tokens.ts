import { createHash } from "crypto";
import { existsSync, readdirSync, readFileSync } from "fs";
import {
  extractParams,
  fetchRemoteImageBuffer,
  findAssetPath,
  getCacheKey,
  getImage,
  resizeImage,
  resizeImageBuffer,
} from "../../utils/image-resize";
import { getCache, getFileFromS3OrCacheBuffer, saveFileToS3AndCache, setCache } from "../../utils/cache-client";
import { Request, Response } from "express";
import { MAX_AGE_1_YEAR, MAX_AGE_10_MINUTES, MAX_AGE_4_HOURS } from "../../utils/cache-control-helper";
import { TokenList, getTokenList } from "../token-list";

const TOKEN_ASSETS_ROOT = "assets/tokens";
const GECKO_TOKEN_ASSETS_SUBDIR = "gecko";
const GECKO_TOKEN_S3_PREFIX = "token/gecko";
const GECKO_PLATFORM_CACHE_TAG = "P";
const GECKO_FALLBACK_CACHE_TAG = "G";
const GECKO_NO_PLATFORM_CACHE_TAG = "G0";
const GECKO_FALLBACK_CACHE_TTL_SECONDS = 10 * 60;
const geckoIdPattern = /^[a-z0-9._-]+$/;

const chainIconUrls: { [chainId: number]: string } = {
  1: "ethereum",
  56: "binance",
  42161: "ethereum",
  42424242: "genlayer",
  10: "ethereum",
  66: "okexchain",
  288: "ethereum",
  1666600000: "harmony",
  128: "heco",
  106: "velas",
  24462: "oasis",
  199: "bittorrent",
  1285: "moonriver",
  1284: "moonbeam",
  122: "fuse",
  2000: "dogechain",
  25: "cronos",
  42220: "celo",
  1313161554: "ethereum",
  43114: "avax",
  8217: "klaytn",
  250: "fantom",
  100: "gnosis",
  137: "polygon",
  534352: "scroll",
  8453: "ethereum",
  81457: "ethereum",
  146: "sonic",
  80094: "berachain",
  98866: "plume-mainnet",
  130: "unichain",
  4326: 'megaeth',
  143: 'monad',
  57073: 'ink',
  480: 'worldchain',
  9745: 'plasma',
  4217: 'tempo',
};

export const trustWalletChainsMap: { [chainId: number]: string } = {
  1: "ethereum",
  56: "smartchain",
  137: "polygon",
  10: "optimism",
  42161: "arbitrum",
  43114: "avalanchec",
  100: "xdai",
  250: "fantom",
  // 8217: "klaytn",
  1313161554: "aurora",
  42220: "celo",
  25: "cronos",
  // 2000: "dogechain",
  // 1285: "moonriver",
  // 199: "bttc",
  42262: "oasis",
  // 106: "velas",
  128: "heco",
  1666600000: "harmony",
  // 288: "boba",
  66: "okexchain",
  // 122: "fuse",
  1284: "moonbeam",
  8453: "base",
  81457: "blast",
  146: "sonic",
  98866: "plume-mainnet",
  // 130: "unichain",
  4326: 'megaeth',
  143: 'monad',
  // 57073: 'ink',
  // 480: 'worldchain',
  9745: 'plasma',
  4217: 'tempo',
} as const;

const blacklistedTokens = ["0x2338a5d62E9A766289934e8d2e83a443e8065b83"].map((token) => token.toLowerCase());

// Snapshot existing subdirectories of assets/tokens once so unknown :chainId values never hit disk.
const existingTokenAssetRoots = (() => {
  const roots = new Set<string>();
  if (!existsSync(TOKEN_ASSETS_ROOT)) return roots;
  roots.add(TOKEN_ASSETS_ROOT);
  for (const entry of readdirSync(TOKEN_ASSETS_ROOT, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      roots.add(`${TOKEN_ASSETS_ROOT}/${entry.name}`);
    }
  }
  return roots;
})();

const localAssetTagCache = new Map<string, string>();

const getLocalAssetTag = (filePath: string) => {
  const cached = localAssetTagCache.get(filePath);
  if (cached) return cached;
  const digest = createHash("sha256").update(readFileSync(filePath)).digest("hex").slice(0, 8);
  const tag = `L:${digest}`;
  localAssetTagCache.set(filePath, tag);
  return tag;
};

type LocalTokenAsset = {
  assetsRoot: string;
  tokenId: string;
  filePath: string;
  tag: string;
};

const normalizeGeckoId = (value: string) => value.trim().toLowerCase();

const findLocalTokenAsset = (tokenId: string, assetsRoots: string[]): LocalTokenAsset | null => {
  for (const assetsRoot of assetsRoots) {
    if (!existingTokenAssetRoots.has(assetsRoot)) continue;
    const filePath = findAssetPath(tokenId, assetsRoot);
    if (filePath) {
      return {
        assetsRoot,
        tokenId,
        filePath,
        tag: getLocalAssetTag(filePath),
      };
    }
  }
  return null;
};

const getGeckoTokenAssetRoots = () => [
  `${TOKEN_ASSETS_ROOT}/${GECKO_TOKEN_ASSETS_SUBDIR}`,
  TOKEN_ASSETS_ROOT,
];

const findLocalGeckoTokenAsset = (geckoId: string) => {
  return findLocalTokenAsset(geckoId, getGeckoTokenAssetRoots());
};

const findLocalChainTokenAsset = (chainId: string, tokenAddress: string) => {
  return findLocalTokenAsset(tokenAddress, [`${TOKEN_ASSETS_ROOT}/${chainId}`]);
};

const findLocalGeckoPlatformAsset = (geckoId: string, tokenList: TokenList | null): LocalTokenAsset | null => {
  const platformTokens = tokenList?.geckoPlatforms?.[geckoId];
  if (!platformTokens?.length) return null;
  for (const platformToken of platformTokens) {
    const normalized = platformToken.tokenAddress.toLowerCase();
    if (blacklistedTokens.includes(normalized)) continue;
    const local = findLocalChainTokenAsset(String(platformToken.chainId), normalized);
    if (local) return local;
  }
  return null;
};

const tryGetTokenList = async (): Promise<TokenList | null> => {
  try {
    return await getTokenList();
  } catch (error) {
    console.error("[error] [tokens] failed to load token list", error);
    return null;
  }
};

type ResolvedTokenIcon =
  | {
      type: "image";
      image: NonNullable<Awaited<ReturnType<typeof getImage>>>;
    }
  | {
      type: "buffer";
      buffer: Buffer;
    };

type RenderedTokenResult =
  | {
      status: 200;
      contentType: string;
      payload: Buffer;
      cacheControl: string;
    }
  | {
      status: 404;
      cacheControl: string;
    };

const inFlightTokenRenders = new Map<string, Promise<RenderedTokenResult>>();

const coalesceTokenRender = (
  cacheKey: string,
  render: () => Promise<RenderedTokenResult>,
): Promise<RenderedTokenResult> => {
  const existing = inFlightTokenRenders.get(cacheKey);
  if (existing) return existing;

  const promise = render().finally(() => {
    inFlightTokenRenders.delete(cacheKey);
  });
  inFlightTokenRenders.set(cacheKey, promise);
  return promise;
};

const resizeResolvedTokenIcon = (resizeParams: Parameters<typeof resizeImage>[0], icon: ResolvedTokenIcon) => {
  if (icon.type === "image") {
    return resizeImage(resizeParams, icon.image);
  }

  return resizeImageBuffer(resizeParams, icon.buffer);
};

const getS3TokenImage = async (chainId: string, tokenAddress: string) => {
  const normalizedTokenAddress = tokenAddress.toLowerCase();
  const tokenAddresses = Array.from(new Set([tokenAddress, normalizedTokenAddress]));

  for (const address of tokenAddresses) {
    const buffer = await getFileFromS3OrCacheBuffer(`token/${chainId}/${address}`);
    if (buffer) {
      return buffer;
    }
  }

  return null;
};

const resolveChainTokenIcon = async (chainId: string, tokenAddress: string, tokenList: TokenList) => {
  const normalizedTokenAddress = tokenAddress.toLowerCase();
  if (blacklistedTokens.includes(normalizedTokenAddress)) {
    return null;
  }

  const localAsset = findLocalChainTokenAsset(chainId, normalizedTokenAddress);
  if (localAsset) {
    const localTokenImage = await getImage(localAsset.tokenId, localAsset.assetsRoot);
    if (localTokenImage) {
      return {
        type: "image",
        image: localTokenImage,
      } satisfies ResolvedTokenIcon;
    }
  }

  const buffer = await getS3TokenImage(chainId, normalizedTokenAddress);
  if (buffer) {
    return {
      type: "buffer",
      buffer,
    } satisfies ResolvedTokenIcon;
  }

  const tokens = tokenList.tokens[Number(chainId)];
  const imgUrl = tokens ? tokens[tokenAddress] ?? tokens[normalizedTokenAddress] : null;
  const remote = imgUrl ? await fetchRemoteImageBuffer(imgUrl) : null;
  if (!remote) {
    return null;
  }

  await saveFileToS3AndCache({
    Key: `token/${chainId}/${normalizedTokenAddress}`,
    Body: remote.buffer,
    ContentType: `image/${remote.format}`,
  });

  return {
    type: "buffer",
    buffer: remote.buffer,
  } satisfies ResolvedTokenIcon;
};

const resolveGeckoPlatformTokenIcon = async (geckoId: string, tokenList: TokenList) => {
  const platformTokens = tokenList.geckoPlatforms?.[geckoId] ?? [];

  for (const platformToken of platformTokens) {
    const icon = await resolveChainTokenIcon(String(platformToken.chainId), platformToken.tokenAddress, tokenList);
    if (icon) {
      return icon;
    }
  }

  return null;
};

const resolveRawGeckoIcon = async (geckoId: string, tokenList: TokenList): Promise<Buffer | null> => {
  const rawCacheKey = `${GECKO_TOKEN_S3_PREFIX}/${geckoId}`;
  const buffer = await getFileFromS3OrCacheBuffer(rawCacheKey);
  if (buffer) {
    return buffer;
  }

  const imgUrl = tokenList.gecko?.[geckoId];
  const remote = imgUrl ? await fetchRemoteImageBuffer(imgUrl) : null;
  if (!remote) {
    return null;
  }

  await saveFileToS3AndCache({
    Key: rawCacheKey,
    Body: remote.buffer,
    ContentType: `image/${remote.format}`,
  });

  return remote.buffer;
};

const sendNotFound = (res: Response, cacheControl = MAX_AGE_4_HOURS) =>
  res
    .status(404)
    .set({
      "Cache-Control": cacheControl,
      "CDN-Cache-Control": cacheControl,
    })
    .send("NOT FOUND");

const sendBadRequest = (res: Response) =>
  res
    .status(400)
    .set({
      "Cache-Control": MAX_AGE_1_YEAR,
      "CDN-Cache-Control": MAX_AGE_1_YEAR,
    })
    .send("BAD REQUEST");

const sendServerError = (res: Response) =>
  res
    .status(500)
    .set({
      "Cache-Control": MAX_AGE_10_MINUTES,
      "CDN-Cache-Control": MAX_AGE_10_MINUTES,
    })
    .send("ERROR");

const getCacheControlForTag = (tag?: string) =>
  tag === GECKO_FALLBACK_CACHE_TAG ? MAX_AGE_10_MINUTES : MAX_AGE_1_YEAR;

const sendImage = (res: Response, contentType: string, payload: Buffer, cacheControl = MAX_AGE_1_YEAR) =>
  res
    .status(200)
    .set({
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
      "CDN-Cache-Control": cacheControl,
    })
    .send(payload);

const isCacheEntryFresh = (
  cachedTag: string | undefined,
  localAsset: LocalTokenAsset | null,
  isGeckoRoute: boolean,
  hasPlatformTokens: boolean,
): boolean => {
  if (localAsset) {
    return cachedTag === localAsset.tag;
  }
  // Invalidate cached local-override entries if the local asset was removed in a later deploy.
  if (cachedTag?.startsWith("L:")) {
    return false;
  }
  if (!isGeckoRoute) {
    return true;
  }
  if (cachedTag === GECKO_PLATFORM_CACHE_TAG || cachedTag === GECKO_FALLBACK_CACHE_TAG) {
    return true;
  }
  return !hasPlatformTokens && cachedTag === GECKO_NO_PLATFORM_CACHE_TAG;
};

const renderLocalTokenAsset = async (
  asset: LocalTokenAsset,
  resizeParams: Parameters<typeof resizeImage>[0],
  cacheKey: string,
): Promise<RenderedTokenResult | null> => {
  const localImage = await getImage(asset.tokenId, asset.assetsRoot);
  if (!localImage) {
    return null;
  }
  const { contentType, payload } = await resizeImage(resizeParams, localImage);
  await setCache({ Key: cacheKey, Body: payload, ContentType: contentType, Tag: asset.tag });
  return { status: 200, contentType, payload, cacheControl: MAX_AGE_1_YEAR };
};

const getGeckoFallbackCacheMeta = (hasPlatformTokens: boolean) => ({
  tag: hasPlatformTokens ? GECKO_FALLBACK_CACHE_TAG : GECKO_NO_PLATFORM_CACHE_TAG,
  ttl: hasPlatformTokens ? GECKO_FALLBACK_CACHE_TTL_SECONDS : undefined,
});

const resolveGeckoPreferredRender = async (
  geckoId: string,
  resizeParams: Parameters<typeof resizeImage>[0],
  cacheKey: string,
  activeTokenList: TokenList,
): Promise<RenderedTokenResult | null> => {
  const localPlatform = findLocalGeckoPlatformAsset(geckoId, activeTokenList);
  if (localPlatform) {
    const rendered = await renderLocalTokenAsset(localPlatform, resizeParams, cacheKey);
    if (rendered) return rendered;
  }

  const platformTokenIcon = await resolveGeckoPlatformTokenIcon(geckoId, activeTokenList);
  if (platformTokenIcon) {
    const { contentType, payload } = await resizeResolvedTokenIcon(resizeParams, platformTokenIcon);
    await setCache({ Key: cacheKey, Body: payload, ContentType: contentType, Tag: GECKO_PLATFORM_CACHE_TAG });
    return { status: 200, contentType, payload, cacheControl: MAX_AGE_1_YEAR };
  }

  return null;
};

const serveGeckoTokenIcon = async (req: Request, res: Response, rawGeckoId: string) => {
  const geckoId = normalizeGeckoId(rawGeckoId);
  if (!geckoIdPattern.test(geckoId)) {
    return sendBadRequest(res);
  }

  const cacheKey = getCacheKey(req);
  if (!cacheKey) {
    return sendBadRequest(res);
  }

  const localGecko = findLocalGeckoTokenAsset(geckoId);
  const [cached, tokenList] = localGecko
    ? [await getCache(cacheKey), null]
    : await Promise.all([getCache(cacheKey), tryGetTokenList()]);
  const localAsset = localGecko ?? findLocalGeckoPlatformAsset(geckoId, tokenList);
  const hasPlatformTokens = (tokenList?.geckoPlatforms?.[geckoId]?.length ?? 0) > 0;

  if (cached && isCacheEntryFresh(cached.Tag, localAsset, true, hasPlatformTokens)) {
    return sendImage(res, cached.ContentType, cached.Body, getCacheControlForTag(cached.Tag));
  }

  const resizeParams = extractParams(req);
  const rendered = await coalesceTokenRender(cacheKey, async (): Promise<RenderedTokenResult> => {
    if (localAsset) {
      const renderedLocal = await renderLocalTokenAsset(localAsset, resizeParams, cacheKey);
      if (renderedLocal) return renderedLocal;
    }

    const activeTokenList = tokenList ?? (await getTokenList());
    const platformRendered = await resolveGeckoPreferredRender(geckoId, resizeParams, cacheKey, activeTokenList);
    if (platformRendered) return platformRendered;

    const rawGeckoBuffer = await resolveRawGeckoIcon(geckoId, activeTokenList);
    if (!rawGeckoBuffer) {
      return { status: 404, cacheControl: MAX_AGE_10_MINUTES };
    }

    const activeHasPlatforms = (activeTokenList.geckoPlatforms?.[geckoId]?.length ?? 0) > 0;
    const { tag, ttl } = getGeckoFallbackCacheMeta(activeHasPlatforms);
    const { contentType, payload } = await resizeImageBuffer(resizeParams, rawGeckoBuffer);
    await setCache({ Key: cacheKey, Body: payload, ContentType: contentType, Tag: tag }, ttl);
    return { status: 200, contentType, payload, cacheControl: getCacheControlForTag(tag) };
  });

  if (rendered.status === 404) {
    return sendNotFound(res, rendered.cacheControl);
  }

  return sendImage(res, rendered.contentType, rendered.payload, rendered.cacheControl);
};

export const geckoTokensHandler = async (req: Request, res: Response) => {
  try {
    return await serveGeckoTokenIcon(req, res, req.params.geckoId);
  } catch (error) {
    console.error(`[error] [geckoTokensHandler] ${req.originalUrl}`, error);
    if (!res.headersSent) {
      return sendServerError(res);
    }
  }
};

// express app handler for route /tokens/:chainId/:tokenAddress
export default async (req: Request, res: Response) => {
  try {
    const { chainId, tokenAddress } = req.params;
    const normalizedTokenAddress = tokenAddress.toLowerCase();

    if (blacklistedTokens.includes(normalizedTokenAddress)) {
      return sendNotFound(res);
    }

    const cacheKey = getCacheKey(req);
    if (!cacheKey) {
      return sendBadRequest(res);
    }

    const localChain = findLocalChainTokenAsset(chainId, normalizedTokenAddress);
    const rawGeckoId = chainId === "0" ? normalizeGeckoId(tokenAddress) : null;
    const geckoId = rawGeckoId && geckoIdPattern.test(rawGeckoId) ? rawGeckoId : null;
    const localGecko = !localChain && geckoId ? findLocalGeckoTokenAsset(geckoId) : null;

    const needsTokenList = !localChain && !localGecko && Boolean(geckoId);
    const [cached, tokenList] = needsTokenList
      ? await Promise.all([getCache(cacheKey), tryGetTokenList()])
      : [await getCache(cacheKey), null];

    const localAsset = localChain ?? localGecko ?? (geckoId ? findLocalGeckoPlatformAsset(geckoId, tokenList) : null);
    const hasPlatformTokens = geckoId ? (tokenList?.geckoPlatforms?.[geckoId]?.length ?? 0) > 0 : false;

    if (cached && isCacheEntryFresh(cached.Tag, localAsset, Boolean(geckoId), hasPlatformTokens)) {
      return sendImage(res, cached.ContentType, cached.Body, getCacheControlForTag(cached.Tag));
    }

    const resizeParams = extractParams(req);
    const rendered = await coalesceTokenRender(cacheKey, async (): Promise<RenderedTokenResult> => {
      if (localAsset) {
        const renderedLocal = await renderLocalTokenAsset(localAsset, resizeParams, cacheKey);
        if (renderedLocal) return renderedLocal;
      }

      let activeTokenList = tokenList;
      if (geckoId) {
        activeTokenList = activeTokenList ?? (await getTokenList());
        const platformRendered = await resolveGeckoPreferredRender(geckoId, resizeParams, cacheKey, activeTokenList);
        if (platformRendered) return platformRendered;
      }

      let _contentType: string;
      let _payload: Buffer;

      if (tokenAddress === "0x0000000000000000000000000000000000000000" && chainIconUrls[Number(chainId)]) {
        const image = await getImage(chainIconUrls[Number(chainId)], "assets/agg_icons");
        if (!image) {
          return { status: 404, cacheControl: MAX_AGE_4_HOURS };
        }
        const { contentType, payload } = await resizeImage(resizeParams, image);
        _contentType = contentType;
        _payload = payload;
      } else {
        const buffer = await getS3TokenImage(chainId, tokenAddress);
        if (buffer) {
          const { contentType, payload } = await resizeImageBuffer(resizeParams, buffer);
          _contentType = contentType;
          _payload = payload;
        } else {
          activeTokenList = activeTokenList ?? (await getTokenList());

          if (chainId === "0" && activeTokenList.gecko?.[normalizedTokenAddress]) {
            const rawGeckoBuffer = await resolveRawGeckoIcon(normalizedTokenAddress, activeTokenList);
            if (!rawGeckoBuffer) {
              return { status: 404, cacheControl: MAX_AGE_10_MINUTES };
            }
            const { contentType, payload } = await resizeImageBuffer(resizeParams, rawGeckoBuffer);
            _contentType = contentType;
            _payload = payload;
          } else {
            const tokens = activeTokenList.tokens[Number(chainId)];
            const imgUrl = tokens ? tokens[tokenAddress] ?? tokens[normalizedTokenAddress] : null;
            const remote = imgUrl ? await fetchRemoteImageBuffer(imgUrl) : null;
            if (!remote) {
              return { status: 404, cacheControl: MAX_AGE_4_HOURS };
            }

            await saveFileToS3AndCache({
              Key: `token/${chainId}/${normalizedTokenAddress}`,
              Body: remote.buffer,
              ContentType: `image/${remote.format}`,
            });

            const { contentType, payload } = await resizeImageBuffer(resizeParams, remote.buffer);
            _contentType = contentType;
            _payload = payload;
          }
        }
      }

      const activeHasPlatforms = geckoId ? (activeTokenList?.geckoPlatforms?.[geckoId]?.length ?? 0) > 0 : false;
      const cacheMeta = geckoId ? getGeckoFallbackCacheMeta(activeHasPlatforms) : { tag: undefined, ttl: undefined };
      await setCache({ Key: cacheKey, Body: _payload, ContentType: _contentType, Tag: cacheMeta.tag }, cacheMeta.ttl);
      return {
        status: 200,
        contentType: _contentType,
        payload: _payload,
        cacheControl: getCacheControlForTag(cacheMeta.tag),
      };
    });

    if (rendered.status === 404) {
      return sendNotFound(res, rendered.cacheControl);
    }

    return sendImage(res, rendered.contentType, rendered.payload, rendered.cacheControl);
  } catch (error) {
    console.error(`[error] [tokensHandler] ${req.originalUrl}`, error);
    if (!res.headersSent) {
      return sendServerError(res);
    }
  }
};
