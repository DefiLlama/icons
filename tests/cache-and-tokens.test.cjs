const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

function loadTs(file, dependencies, extraGlobals = {}) {
  const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, "..", file), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module,
    exports: module.exports,
    console,
    Buffer,
    URL,
    URLSearchParams,
    AbortController,
    setTimeout,
    clearTimeout,
    process,
    fetch: globalThis.fetch,
    ...extraGlobals,
    require: (name) => {
      if (name in dependencies) return dependencies[name];
      throw new Error(`Unexpected dependency in ${file}: ${name}`);
    },
  });
  return module.exports;
}

function makeMockReq(originalUrl, params = {}) {
  return {
    protocol: "https",
    originalUrl,
    url: originalUrl,
    params,
    get(header) {
      return header.toLowerCase() === "host" ? "icons.llamao.fi" : undefined;
    },
  };
}

function makeMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    headersSent: false,
    status(code) {
      this.statusCode = code;
      return this;
    },
    set(headers) {
      Object.assign(this.headers, headers);
      return this;
    },
    send(body) {
      this.body = body;
      this.headersSent = true;
      return this;
    },
    json(body) {
      this.body = body;
      this.headersSent = true;
      return this;
    },
  };
}

test("cache-client encodes binary with default TTL, decodes legacy JSON+base64, and separates strict errors", async () => {
  const store = new Map();
  const setCalls = [];
  let failNextGet = false;

  class MockRedis {
    on() {}
    async set(key, val, mode, ttl) {
      setCalls.push({ key, val, mode, ttl });
      store.set(key, Buffer.isBuffer(val) ? val : Buffer.from(val));
      return "OK";
    }
    async getBuffer(key) {
      if (failNextGet) {
        failNextGet = false;
        throw new Error("redis timeout");
      }
      return store.get(key) ?? null;
    }
    async del(key) {
      store.delete(key);
      return 1;
    }
  }

  const asyncTimeout = loadTs("src/utils/async-timeout.ts", {});
  const cacheClient = loadTs("src/utils/cache-client.ts", {
    dotenv: { config() {} },
    ioredis: MockRedis,
    "./cache-entry": loadTs("src/utils/cache-entry.ts", {}),
    "./s3-client": {
      deleteFileFromS3: async () => true,
    },
    "./async-timeout": asyncTimeout,
  });

  const body = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0xff, 0x10]);
  await cacheClient.setCache({ Key: "img-key", Body: body, ContentType: "image/webp", Tag: "P" });

  assert.equal(setCalls.length, 1);
  assert.equal(setCalls[0].mode, "EX");
  assert.equal(setCalls[0].ttl, cacheClient.DEFAULT_CACHE_TTL_SECONDS);
  assert.ok(Buffer.isBuffer(setCalls[0].val));
  assert.ok(setCalls[0].val.subarray(0, 4).equals(Buffer.from("ICN1")));

  const hit = await cacheClient.getCache("img-key");
  assert.equal(hit.ContentType, "image/webp");
  assert.equal(hit.Tag, "P");
  assert.deepEqual(hit.Body, body);

  // Explicit TTL is respected rather than overwritten with default.
  await cacheClient.setCache({ Key: "short-key", Body: body, ContentType: "image/png" }, 120);
  assert.equal(setCalls[1].ttl, 120);

  // Opposite edge: legacy JSON+base64 Redis entries still decode cleanly with Tag === undefined.
  store.set(
    "legacy-key",
    Buffer.from(JSON.stringify({ Body: body.toString("base64"), ContentType: "image/png" }), "utf8"),
  );
  const legacyHit = await cacheClient.getCache("legacy-key");
  assert.equal(legacyHit.ContentType, "image/png");
  assert.equal(legacyHit.Tag, undefined);
  assert.deepEqual(legacyHit.Body, body);

  // Strict read throws on Redis failure while getCache returns null for image fallback.
  failNextGet = true;
  await assert.rejects(() => cacheClient.getCacheStrict("img-key"), /redis timeout/);
  failNextGet = true;
  assert.equal(await cacheClient.getCache("img-key"), null);
});

test("image-resize clamps dimensions, canonicalizes cache keys, and indexes asset dirs once", () => {
  let readdirCalls = 0;
  const imageResize = loadTs("src/utils/image-resize.ts", {
    dotenv: { config() {} },
    fs: {
      existsSync: (p) => p === "assets/protocols",
      readdirSync: () => {
        readdirCalls++;
        return ["aave.png", "uniswap.svg"];
      },
      readFileSync: () => "{}",
    },
    path,
    sharp: Object.assign(() => ({}), {
      cache() {},
      concurrency() {},
      fit: { contain: "contain", cover: "cover", fill: "fill", inside: "inside", outside: "outside" },
    }),
    "./cache-client": {
      getCache: async () => null,
      setCache: async () => true,
      sluggify: (input) =>
        decodeURIComponent(input)
          .toLowerCase()
          .replace(/[^\w/]+/g, "-")
          .replace(/^-+/, "")
          .replace(/-+$/, ""),
    },
    "./cache-control-helper": {
      MAX_AGE_1_YEAR: "public, max-age=31536000",
      MAX_AGE_10_MINUTES: "public, max-age=600",
      MAX_AGE_4_HOURS: "public, max-age=14400",
    },
    "./remote-image-fetch": { fetchBufferWithTimeout: async () => null },
  });

  const clamped = imageResize.extractParamsFromSearchParams(new URLSearchParams("w=99999&h=0&fit=bogus&format=jpg"));
  assert.deepEqual({ ...clamped }, { width: 1024, height: undefined, fit: "contain", format: "webp" });

  const negative = imageResize.extractParamsFromSearchParams(new URLSearchParams("w=-10&h=abc&fit=cover&format=png"));
  assert.deepEqual({ ...negative }, { width: undefined, height: undefined, fit: "cover", format: "png" });

  // Normal, reordered, defaulted, and junk-param URLs all map to the exact same cache key.
  const k1 = imageResize.getCacheKey(makeMockReq("/icons/protocols/aave?w=48&h=48"));
  const k2 = imageResize.getCacheKey(makeMockReq("/icons/protocols/aave?h=48&w=48&utm=spam&fit=contain&format=webp"));
  const kPurge = imageResize.getCacheKeyFromUrl("https://icons.llamao.fi/icons/protocols/aave?w=48&h=48");
  assert.equal(k1, "icons/protocols/aave-w-48-h-48");
  assert.equal(k2, k1);
  assert.equal(kPurge, k1);

  // Opposite edge: non-default fit and format remain distinct and purge-compatible.
  const kPngCover = imageResize.getCacheKey(makeMockReq("/icons/protocols/aave?format=png&fit=cover&w=48"));
  const kPngCoverPurge = imageResize.getCacheKeyFromUrl(
    "https://icons.llamao.fi/icons/protocols/aave?w=48&fit=cover&format=png",
  );
  assert.equal(kPngCover, "icons/protocols/aave-w-48-fit-cover-format-png");
  assert.equal(kPngCoverPurge, kPngCover);

  // Route-aware parity: equities, equity flags, and RWA assets keep raw case + canonical query on both serve and /purge.
  for (const [reqPath, purgeUrl, expectedKey] of [
    [
      "/icons/equities/US/TSLA?h=48&w=48&utm=spam",
      "https://icons.llamao.fi/icons/equities/US/TSLA?w=48&h=48",
      "icons/equities/US/TSLA?w=48&h=48",
    ],
    [
      "/icons/equities/US/flag?w=48&h=48",
      "https://icons.llamao.fi/icons/equities/US/flag?h=48&w=48",
      "icons/equities/US/flag?w=48&h=48",
    ],
    [
      "/icons/rwa-assets/tesla-inc?w=48&h=48&fit=contain",
      "https://icons.llamao.fi/icons/rwa-assets/tesla-inc?w=48&h=48",
      "icons/rwa-assets/tesla-inc?w=48&h=48",
    ],
  ]) {
    assert.equal(imageResize.getCacheKey(makeMockReq(reqPath)), expectedKey);
    assert.equal(imageResize.getCacheKeyFromUrl(purgeUrl), expectedKey);
  }

  // Asset directory is scanned once across repeated lookups; unknown roots return null without throwing.
  assert.equal(imageResize.findAssetPath("AAVE", "assets/protocols"), path.join("assets/protocols", "aave.png"));
  assert.equal(imageResize.findAssetPath("uniswap", "assets/protocols"), path.join("assets/protocols", "uniswap.svg"));
  assert.equal(imageResize.findAssetPath("missing", "assets/protocols"), null);
  assert.equal(readdirCalls, 1);
  assert.equal(imageResize.findAssetPath("aave", "assets/nonexistent"), null);
  assert.equal(readdirCalls, 1);
});

test("getTokenList coalesces cold starts, caches in memory, and serves stale on Redis timeout", async () => {
  let now = 1_700_000_000_000;
  let redisReads = 0;
  let redisWrites = 0;
  let catalogReads = 0;
  let redisPayload = null;
  let redisShouldThrow = false;
  let catalogShouldThrow = false;

  const RealDate = Date;
  class FakeDate extends RealDate {
    static now() {
      return now;
    }
  }

  const tokenListMod = loadTs(
    "src/routes/token-list.ts",
    {
      "../utils/token-catalog": {
        getCGTokenCatalog: async () => {
          catalogReads++;
          if (catalogShouldThrow) throw new Error("catalog outage");
          await new Promise((resolve) => setTimeout(resolve, 15));
          return {
            schemaVersion: 2,
            generatedAt: now,
            coins: {
              ethereum: {
                name: "Ethereum",
                symbol: "ETH",
                logoURI: `https://assets.coingecko.com/eth-${catalogReads}.png`,
                platforms: { ethereum: "0xeee" },
              },
            },
          };
        },
      },
      "../utils/cache-client": {
        getCache: async () => null,
        getCacheStrict: async () => {
          redisReads++;
          if (redisShouldThrow) throw new Error("redis get timed out");
          return redisPayload ? { Key: "token-list-v7", Body: redisPayload, ContentType: "application/json" } : null;
        },
        setCache: async (payload) => {
          redisWrites++;
          redisPayload = payload.Body;
          return true;
        },
      },
      "../utils/cache-control-helper": {
        ttlForEveryIntervalOf: () => 3600,
      },
      "../utils/async-timeout": {
        fetchJsonWithTimeout: async () => ({}),
      },
    },
    { Date: FakeDate, Math: Object.assign(Object.create(Math), { random: () => 0 }) },
  );

  // 20 concurrent cold-start calls share 1 Redis read and 1 catalog compile.
  const results = await Promise.all(Array.from({ length: 20 }, () => tokenListMod.getTokenList()));
  assert.equal(redisReads, 1);
  assert.equal(catalogReads, 1);
  assert.equal(redisWrites, 1);
  assert.equal(results[0].gecko.ethereum, "https://assets.coingecko.com/eth-1.png");
  for (const r of results) assert.strictEqual(r, results[0]);

  // Warm calls hit memory with zero Redis reads and zero compiles.
  await tokenListMod.getTokenList();
  await tokenListMod.getTokenList();
  assert.equal(redisReads, 1);
  assert.equal(catalogReads, 1);

  // After TTL expires, a Redis timeout serves stale in memory without triggering compileTokenList.
  now += 3600 * 1000 + 1;
  redisShouldThrow = true;
  const staleResult = await tokenListMod.getTokenList();
  assert.strictEqual(staleResult, results[0]);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(redisReads, 2);
  assert.equal(catalogReads, 1);

  // Backoff prevents immediate re-polling of Redis on the next call.
  await tokenListMod.getTokenList();
  assert.equal(redisReads, 2);

  // Opposite edge: once backoff elapses and Redis has an updated payload, SWR refreshes in background.
  now += 61_000;
  redisShouldThrow = false;
  redisPayload = Buffer.from(
    JSON.stringify({
      tokens: { 1: { "0xeee": "https://assets.coingecko.com/eth-v2.png" } },
      gecko: { ethereum: "https://assets.coingecko.com/eth-v2.png" },
      geckoPlatforms: { ethereum: [{ chainId: 1, tokenAddress: "0xeee" }] },
    }),
  );
  const duringRefresh = await tokenListMod.getTokenList();
  assert.equal(duringRefresh.gecko.ethereum, "https://assets.coingecko.com/eth-1.png");
  await new Promise((resolve) => setTimeout(resolve, 25));
  const refreshed = await tokenListMod.getTokenList();
  assert.equal(refreshed.gecko.ethereum, "https://assets.coingecko.com/eth-v2.png");
  assert.equal(catalogReads, 1);

  // awaitRefresh: true waits for the shared refresh instead of returning the expired in-memory copy.
  now += 3600 * 1000 + 120_000;
  redisPayload = Buffer.from(
    JSON.stringify({
      tokens: { 1: { "0xeee": "https://assets.coingecko.com/eth-v3.png" } },
      gecko: { ethereum: "https://assets.coingecko.com/eth-v3.png" },
      geckoPlatforms: { ethereum: [{ chainId: 1, tokenAddress: "0xeee" }] },
    }),
  );
  const awaitedFresh = await tokenListMod.getTokenList({ awaitRefresh: true });
  assert.equal(awaitedFresh.gecko.ethereum, "https://assets.coingecko.com/eth-v3.png");

  // Opposite edge: awaitRefresh propagates refresh failures (both Redis timeout and catalog error)
  // while ordinary SWR callers keep serving the expired snapshot without throwing.
  now += 3600 * 1000 + 120_000;
  redisShouldThrow = true;
  await assert.rejects(() => tokenListMod.getTokenList({ awaitRefresh: true }), /redis get timed out/);
  const swrOnRedisErr = await tokenListMod.getTokenList();
  assert.equal(swrOnRedisErr.gecko.ethereum, "https://assets.coingecko.com/eth-v3.png");

  redisShouldThrow = false;
  redisPayload = null;
  catalogShouldThrow = true;
  await assert.rejects(() => tokenListMod.getTokenList({ awaitRefresh: true }), /catalog outage/);
  const swrOnCatalogErr = await tokenListMod.getTokenList();
  assert.equal(swrOnCatalogErr.gecko.ethereum, "https://assets.coingecko.com/eth-v3.png");
});

test("fetch-and-store-tokens awaits fresh list, counts S3/HTTP/network failures without aborting batch, and skips non-images", async () => {
  let saveShouldSucceed = true;
  let fetchMode = "ok";
  const getTokenListCalls = [];
  const realRemoteImageFetch = loadTs("src/utils/remote-image-fetch.ts", {
    dns: require("dns"),
    https: require("https"),
    net: require("net"),
  });
  const handler = loadTs(
    "src/routes/icons/fetch-and-store-tokens.ts",
    {
      "../../utils/admin-auth": loadTs("src/utils/admin-auth.ts", { crypto: require("crypto") }, { process: { env: { ADMIN_AUTH: "secret" } } }),
      "../../utils/s3-client": {
        doesFileExistInS3: async () => false,
        saveFileToS3: async () => saveShouldSucceed,
      },
      "../token-list": {
        getTokenList: async (opts) => {
          getTokenListCalls.push(opts);
          return {
            tokens: {
              1: {
                "0xabc": "https://assets.coingecko.com/coins/images/1/thumb/a.png",
                "0xext": "https://example.com/other.png",
                "0xspoof": "https://assets.coingecko.com.evil.com/coins/images/9/thumb/z.png",
              },
            },
            gecko: {
              coinA: "https://assets.coingecko.com/coins/images/2/thumb/b.png",
              coinB: "https://assets.coingecko.com/coins/images/3/thumb/c.png",
            },
          };
        },
      },
      "../../utils/remote-image-fetch": {
        parsePublicHttpsUrl: realRemoteImageFetch.parsePublicHttpsUrl,
        fetchBufferWithTimeout: async (url) => {
          if (fetchMode === "mixed") {
            if (url.includes("/1/")) throw new Error("network timeout");
            if (url.includes("/2/")) {
              return { buffer: Buffer.alloc(0), contentType: "text/plain", responseUrl: url, ok: false, status: 429 };
            }
            if (url.includes("/3/")) {
              return { buffer: Buffer.from("img"), contentType: "image/png", responseUrl: url, ok: true, status: 200 };
            }
          }
          if (fetchMode === "non-image") {
            return { buffer: Buffer.from("<html/>"), contentType: "text/html", responseUrl: url, ok: true, status: 200 };
          }
          return {
            buffer: Buffer.from("img"),
            contentType: "image/png",
            responseUrl: url,
            ok: true,
            status: 200,
          };
        },
      },
    },
    { process: { env: { ADMIN_AUTH: "secret" } } },
  ).default;

  const authReq = { headers: { authorization: "Llama secret" } };

  // Success path: non-CoinGecko and spoofed-prefix URLs are skipped, 3 CoinGecko images saved, requests awaitRefresh: true.
  const okRes = makeMockRes();
  await handler(authReq, okRes);
  assert.equal(okRes.statusCode, 200);
  assert.deepEqual({ ...okRes.body }, { processed: 5, saved: 3, failed: 0 });
  assert.equal(getTokenListCalls[0].awaitRefresh, true);

  // S3 write failures return 500 with failure count.
  saveShouldSucceed = false;
  const s3FailRes = makeMockRes();
  await handler(authReq, s3FailRes);
  assert.equal(s3FailRes.statusCode, 500);
  assert.deepEqual({ ...s3FailRes.body }, { processed: 5, saved: 0, failed: 3 });

  // Network exception + HTTP 429 count as individual failures and batch continues to save coinB.
  saveShouldSucceed = true;
  fetchMode = "mixed";
  const mixedRes = makeMockRes();
  await handler(authReq, mixedRes);
  assert.equal(mixedRes.statusCode, 500);
  assert.deepEqual({ ...mixedRes.body }, { processed: 5, saved: 1, failed: 2 });

  // Opposite edge: 200 non-image content types remain skipped (200 with 0 failures).
  fetchMode = "non-image";
  const nonImageRes = makeMockRes();
  await handler(authReq, nonImageRes);
  assert.equal(nonImageRes.statusCode, 200);
  assert.deepEqual({ ...nonImageRes.body }, { processed: 5, saved: 0, failed: 0 });
});

test("gecko and chain token routes hit Redis cache, honor platform/local tags, and coalesce misses", async () => {
  const redisStore = new Map();
  let s3Reads = 0;
  let s3Writes = [];
  let resizeBufferCalls = 0;
  let resizeImageCalls = 0;
  let remoteFetches = 0;
  let localFileContent = Buffer.from("local-v1");
  let hasLocalGeckoFile = false;

  const tokenList = {
    tokens: {
      1: { "0xabc": "https://example.com/platform.png" },
    },
    gecko: {
      "my-coin": "https://example.com/gecko.png",
      "gecko-only": "https://example.com/gecko-only.png",
    },
    geckoPlatforms: {
      "my-coin": [{ chainId: 1, tokenAddress: "0xabc" }],
    },
  };

  const tokensMod = loadTs("src/routes/icons/tokens.ts", {
    crypto: require("crypto"),
    fs: {
      existsSync: (p) => p === "assets/tokens",
      readdirSync: () => [{ name: "gecko", isDirectory: () => true }],
      readFileSync: () => localFileContent,
    },
    "../../utils/image-resize": {
      extractParams: () => ({ width: 48, height: 48, fit: "contain", format: "webp" }),
      getCacheKey: (req) => req.originalUrl.replace(/^\//, ""),
      isSafePathSegment: (v) => v.length > 0 && v !== "." && v !== ".." && !/[\\/\0]/.test(v),
      findAssetPath: (id, root) =>
        hasLocalGeckoFile && root === "assets/tokens/gecko" && id === "my-coin" ? "assets/tokens/gecko/my-coin.png" : null,
      getImage: async (id, root) => ({ kind: "local", id, root }),
      fetchRemoteImageBuffer: async (url) => {
        remoteFetches++;
        await new Promise((resolve) => setTimeout(resolve, 15));
        return { buffer: Buffer.from(`remote:${url}`), format: "png" };
      },
      resizeImage: async (_params, img) => {
        resizeImageCalls++;
        return { contentType: "image/webp", payload: Buffer.from(`resized-local:${img.id}:${localFileContent.toString()}`) };
      },
      resizeImageBuffer: async (_params, buf) => {
        resizeBufferCalls++;
        return { contentType: "image/webp", payload: Buffer.from(`resized:${buf.toString()}`) };
      },
    },
    "../../utils/cache-client": {
      getCache: async (key) => redisStore.get(key) ?? null,
      setCache: async (payload) => {
        redisStore.set(payload.Key, payload);
        return true;
      },
    },
    "../../utils/s3-client": {
      getFileFromS3: async (key) => {
        s3Reads++;
        if (key === "token/1/0xabc") return { Body: Buffer.from("raw-platform-s3"), ContentType: "image/png" };
        return null;
      },
      saveFileToS3: async (payload) => {
        s3Writes.push(payload.Key);
        return true;
      },
    },
    "../../utils/cache-control-helper": {
      MAX_AGE_1_YEAR: "public, max-age=31536000",
      MAX_AGE_10_MINUTES: "public, max-age=600",
      MAX_AGE_4_HOURS: "public, max-age=14400",
    },
    "../token-list": {
      getTokenList: async () => tokenList,
    },
  });

  // Legacy pre-platform entry (Tag === undefined) re-resolves once to prefer the platform icon.
  redisStore.set("icons/tokens/gecko/my-coin", {
    Key: "icons/tokens/gecko/my-coin",
    Body: Buffer.from("stale-legacy-gecko"),
    ContentType: "image/webp",
    Tag: undefined,
  });

  const res1 = makeMockRes();
  await tokensMod.geckoTokensHandler(makeMockReq("/icons/tokens/gecko/my-coin", { geckoId: "my-coin" }), res1);
  assert.equal(res1.statusCode, 200);
  assert.equal(res1.body.toString(), "resized:raw-platform-s3");
  assert.equal(s3Reads, 1);
  assert.equal(resizeBufferCalls, 1);
  assert.equal(redisStore.get("icons/tokens/gecko/my-coin").Tag, "P");

  // Second request hits Redis cache directly: zero S3 reads, zero sharp resizes.
  const res2 = makeMockRes();
  await tokensMod.geckoTokensHandler(makeMockReq("/icons/tokens/gecko/my-coin", { geckoId: "my-coin" }), res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(res2.body.toString(), "resized:raw-platform-s3");
  assert.equal(s3Reads, 1);
  assert.equal(resizeBufferCalls, 1);

  // Opposite edge: adding a local override invalidates the cached "P" entry once, then caches under L:<hash>.
  hasLocalGeckoFile = true;
  const res3 = makeMockRes();
  await tokensMod.geckoTokensHandler(makeMockReq("/icons/tokens/gecko/my-coin", { geckoId: "my-coin" }), res3);
  assert.equal(res3.body.toString(), "resized-local:my-coin:local-v1");
  assert.equal(resizeImageCalls, 1);
  assert.ok(redisStore.get("icons/tokens/gecko/my-coin").Tag.startsWith("L:"));

  const res4 = makeMockRes();
  await tokensMod.geckoTokensHandler(makeMockReq("/icons/tokens/gecko/my-coin", { geckoId: "my-coin" }), res4);
  assert.equal(res4.body.toString(), "resized-local:my-coin:local-v1");
  assert.equal(resizeImageCalls, 1);

  // Concurrent misses on /icons/tokens/0/gecko-only coalesce into 1 fetch and 1 resize.
  const concurrentResponses = Array.from({ length: 10 }, () => makeMockRes());
  await Promise.all(
    concurrentResponses.map((res) =>
      tokensMod.default(makeMockReq("/icons/tokens/0/gecko-only", { chainId: "0", tokenAddress: "gecko-only" }), res),
    ),
  );
  assert.equal(remoteFetches, 1);
  assert.equal(resizeBufferCalls, 2);
  assert.deepEqual(s3Writes, ["token/gecko/gecko-only"]);
  assert.equal(redisStore.has("token/gecko/gecko-only"), false, "raw HD token image must not be stored in Redis");
  for (const res of concurrentResponses) {
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.toString(), "resized:remote:https://example.com/gecko-only.png");
  }
});

test("gecko fallback uses short TTL tag G, recovers to P, upgrades G0 when platforms appear, and invalidates deleted local overrides", async () => {
  const redisStore = new Map();
  const setCalls = [];
  let platformAvailable = false;
  let tokenList = {
    tokens: {
      1: {
        "0xflaky": "https://example.com/flaky-platform.png",
        "0xnew": "https://example.com/new-platform.png",
        "0xchain": "https://example.com/chain-remote.png",
      },
    },
    gecko: {
      "flaky-coin": "https://example.com/flaky-gecko.png",
      "later-platform": "https://example.com/later-gecko.png",
    },
    geckoPlatforms: {
      "flaky-coin": [{ chainId: 1, tokenAddress: "0xflaky" }],
    },
  };

  const tokensMod = loadTs("src/routes/icons/tokens.ts", {
    crypto: require("crypto"),
    fs: {
      existsSync: () => false,
      readdirSync: () => [],
      readFileSync: () => Buffer.alloc(0),
    },
    "../../utils/image-resize": {
      extractParams: () => ({ width: 48, height: 48, fit: "contain", format: "webp" }),
      getCacheKey: (req) => req.originalUrl.replace(/^\//, ""),
      isSafePathSegment: (v) => v.length > 0 && v !== "." && v !== ".." && !/[\\/\0]/.test(v),
      findAssetPath: () => null,
      getImage: async () => null,
      fetchRemoteImageBuffer: async (url) => {
        if (url === "https://example.com/flaky-platform.png" && !platformAvailable) return null;
        return { buffer: Buffer.from(`remote:${url}`), format: "png" };
      },
      resizeImage: async () => {
        throw new Error("unexpected local resize");
      },
      resizeImageBuffer: async (_params, buf) => ({
        contentType: "image/webp",
        payload: Buffer.from(`resized:${buf.toString()}`),
      }),
    },
    "../../utils/cache-client": {
      getCache: async (key) => redisStore.get(key) ?? null,
      setCache: async (payload, ttl) => {
        setCalls.push({ Key: payload.Key, Tag: payload.Tag, ttl });
        redisStore.set(payload.Key, payload);
        return true;
      },
    },
    "../../utils/s3-client": {
      getFileFromS3: async () => null,
      saveFileToS3: async () => true,
    },
    "../../utils/cache-control-helper": {
      MAX_AGE_1_YEAR: "public, max-age=31536000",
      MAX_AGE_10_MINUTES: "public, max-age=600",
      MAX_AGE_4_HOURS: "public, max-age=14400",
    },
    "../token-list": {
      getTokenList: async () => tokenList,
    },
  });

  // 1. Platform lookup fails -> raw gecko fallback cached under tag "G" with 600s Redis TTL and 10m HTTP/CDN headers.
  const r1 = makeMockRes();
  await tokensMod.geckoTokensHandler(makeMockReq("/icons/tokens/gecko/flaky-coin", { geckoId: "flaky-coin" }), r1);
  assert.equal(r1.statusCode, 200);
  assert.equal(r1.body.toString(), "resized:remote:https://example.com/flaky-gecko.png");
  assert.equal(r1.headers["Cache-Control"], "public, max-age=600");
  assert.equal(r1.headers["CDN-Cache-Control"], "public, max-age=600");
  assert.equal(setCalls[0].Tag, "G");
  assert.equal(setCalls[0].ttl, 600);

  // While cached, subsequent request hits the short-lived fallback and still emits 10m HTTP/CDN headers.
  platformAvailable = true;
  const r2 = makeMockRes();
  await tokensMod.geckoTokensHandler(makeMockReq("/icons/tokens/gecko/flaky-coin", { geckoId: "flaky-coin" }), r2);
  assert.equal(r2.body.toString(), "resized:remote:https://example.com/flaky-gecko.png");
  assert.equal(r2.headers["Cache-Control"], "public, max-age=600");
  assert.equal(r2.headers["CDN-Cache-Control"], "public, max-age=600");

  // Same short HTTP/CDN headers apply on /icons/tokens/0/:geckoId for both fresh and cached G fallbacks.
  platformAvailable = false;
  const r0Fresh = makeMockRes();
  await tokensMod.default(makeMockReq("/icons/tokens/0/flaky-coin", { chainId: "0", tokenAddress: "flaky-coin" }), r0Fresh);
  assert.equal(r0Fresh.statusCode, 200);
  assert.equal(r0Fresh.headers["Cache-Control"], "public, max-age=600");
  assert.equal(r0Fresh.headers["CDN-Cache-Control"], "public, max-age=600");
  const r0Cached = makeMockRes();
  await tokensMod.default(makeMockReq("/icons/tokens/0/flaky-coin", { chainId: "0", tokenAddress: "flaky-coin" }), r0Cached);
  assert.equal(r0Cached.statusCode, 200);
  assert.equal(r0Cached.headers["Cache-Control"], "public, max-age=600");
  assert.equal(r0Cached.headers["CDN-Cache-Control"], "public, max-age=600");

  // Once the 600s fallback TTL expires, platform lookup recovers and caches under tag "P" with 1-year HTTP/CDN headers.
  platformAvailable = true;
  redisStore.delete("icons/tokens/gecko/flaky-coin");
  const r3 = makeMockRes();
  await tokensMod.geckoTokensHandler(makeMockReq("/icons/tokens/gecko/flaky-coin", { geckoId: "flaky-coin" }), r3);
  assert.equal(r3.body.toString(), "resized:remote:https://example.com/flaky-platform.png");
  assert.equal(r3.headers["Cache-Control"], "public, max-age=31536000");
  assert.equal(r3.headers["CDN-Cache-Control"], "public, max-age=31536000");
  assert.equal(setCalls.at(-1).Tag, "P");
  assert.equal(setCalls.at(-1).ttl, undefined);

  // 2. Coin with no platform mapping caches under "G0" (default TTL + 1-year headers), then upgrades once catalog adds a platform.
  const r4 = makeMockRes();
  await tokensMod.geckoTokensHandler(makeMockReq("/icons/tokens/gecko/later-platform", { geckoId: "later-platform" }), r4);
  assert.equal(r4.body.toString(), "resized:remote:https://example.com/later-gecko.png");
  assert.equal(r4.headers["Cache-Control"], "public, max-age=31536000");
  assert.equal(r4.headers["CDN-Cache-Control"], "public, max-age=31536000");
  assert.equal(setCalls.at(-1).Tag, "G0");
  assert.equal(setCalls.at(-1).ttl, undefined);

  tokenList = {
    ...tokenList,
    geckoPlatforms: {
      ...tokenList.geckoPlatforms,
      "later-platform": [{ chainId: 1, tokenAddress: "0xnew" }],
    },
  };
  const r5 = makeMockRes();
  await tokensMod.geckoTokensHandler(makeMockReq("/icons/tokens/gecko/later-platform", { geckoId: "later-platform" }), r5);
  assert.equal(r5.body.toString(), "resized:remote:https://example.com/new-platform.png");
  assert.equal(setCalls.at(-1).Tag, "P");

  // 3. Deleted local chain override (cached as L:...) is invalidated immediately when no local file exists.
  redisStore.set("icons/tokens/1/0xchain", {
    Key: "icons/tokens/1/0xchain",
    Body: Buffer.from("deleted-local-icon"),
    ContentType: "image/webp",
    Tag: "L:deadbeef",
  });
  const r6 = makeMockRes();
  await tokensMod.default(makeMockReq("/icons/tokens/1/0xchain", { chainId: "1", tokenAddress: "0xchain" }), r6);
  assert.equal(r6.body.toString(), "resized:remote:https://example.com/chain-remote.png");
  assert.equal(redisStore.get("icons/tokens/1/0xchain").Tag, undefined);
});

test("trusted local protocol assets over 25M pixels resize cleanly while oversized remote buffers are rejected", async () => {
  const realSharp = require("sharp");
  const imageResize = loadTs("src/utils/image-resize.ts", {
    dotenv: { config() {} },
    fs,
    path,
    sharp: realSharp,
    "./cache-client": {
      getCache: async () => null,
      setCache: async () => true,
      sluggify: (s) => s,
    },
    "./cache-control-helper": {
      MAX_AGE_1_YEAR: "public, max-age=31536000",
      MAX_AGE_10_MINUTES: "public, max-age=600",
      MAX_AGE_4_HOURS: "public, max-age=14400",
    },
    "./remote-image-fetch": { fetchBufferWithTimeout: async () => null },
  });

  // Existing >25M-pixel repo icons must still load and resize cleanly.
  for (const name of ["vaporwave", "candle", "fortune-dao"]) {
    const img = await imageResize.getImage(name, "assets/protocols");
    assert.ok(img, `expected assets/protocols/${name} to load`);
    const resized = await imageResize.resizeImage(
      { width: 48, height: 48, fit: "contain", format: "webp" },
      img,
    );
    assert.equal(resized.contentType, "image/webp");
    assert.ok(resized.payload.length > 0);
  }

  // Opposite edge: untrusted external buffers exceeding 25M pixels are rejected.
  const oversizedBuf = fs.readFileSync(path.join(__dirname, "..", "assets/protocols/vaporwave.png"));
  assert.equal(await imageResize.isImage(oversizedBuf), false);
});

test("fetchBufferWithTimeout enforces maxBytes, bounded sockets, immediate error/redirect teardown, DNS public IPs, and redirect validation", async () => {
  const { EventEmitter } = require("events");
  const net = require("net");
  let dnsResults = new Map([
    ["example.com", [{ address: "93.184.216.34", family: 4 }]],
    ["fdusd.org", [{ address: "104.21.10.20", family: 4 }]],
    ["fc.example.com", [{ address: "2606:4700::6815:a14", family: 6 }]],
    ["rebind.example.com", [{ address: "169.254.169.254", family: 4 }]],
    ["ula6.example.com", [{ address: "fd12:3456::1", family: 6 }]],
  ]);
  const requestedUrls = [];
  const createdAgents = [];
  const requestAgents = [];
  let mockHandler;

  const mockHttps = {
    Agent: class MockAgent {
      constructor(opts) {
        this.options = opts;
        createdAgents.push(this);
      }
    },
    request(url, options, cb) {
      requestAgents.push(options.agent);
      const req = new EventEmitter();
      req.destroyed = false;
      req.destroy = () => {
        req.destroyed = true;
      };
      req.end = () => {
        const hostname = url.hostname.replace(/^\[|\]$/g, "");
        options.lookup(hostname, { all: true }, (lookupErr) => {
          if (lookupErr) {
            req.emit("error", lookupErr);
            return;
          }
          requestedUrls.push(url.toString());
          const spec = mockHandler(url.toString());
          spec.req = req;
          const res = new EventEmitter();
          res.statusCode = spec.status ?? 200;
          res.headers = spec.headers ?? {};
          res.resume = () => {
            spec.resumed = true;
          };
          res.destroy = () => {
            spec.destroyed = true;
          };
          cb(res);
          if (spec.chunks) {
            queueMicrotask(() => {
              for (const chunk of spec.chunks) {
                if (req.destroyed || spec.destroyed) return;
                res.emit("data", chunk);
              }
              if (!req.destroyed && !spec.destroyed) res.emit("end");
            });
          }
        });
      };
      return req;
    },
  };

  const remoteImageFetch = loadTs("src/utils/remote-image-fetch.ts", {
    dns: {
      lookup(hostname, _opts, cb) {
        const addrs = dnsResults.get(hostname);
        if (!addrs) return cb(new Error(`NXDOMAIN ${hostname}`));
        cb(null, addrs);
      },
    },
    https: mockHttps,
    net,
  });

  // Agent bounds per-host, global total, and idle sockets explicitly.
  assert.equal(createdAgents.length, 1);
  const agentOpts = createdAgents[0].options;
  assert.equal(agentOpts.keepAlive, true);
  assert.ok(Number.isFinite(agentOpts.maxSockets) && agentOpts.maxSockets > 0);
  assert.ok(Number.isFinite(agentOpts.maxTotalSockets) && agentOpts.maxTotalSockets >= agentOpts.maxSockets);
  assert.ok(Number.isFinite(agentOpts.maxFreeSockets) && agentOpts.maxFreeSockets > 0);
  assert.ok(Number.isFinite(agentOpts.timeout) && agentOpts.timeout > 0);

  // Valid public domains starting with fc / fd are NOT falsely rejected by IPv6 rules.
  let okSpec;
  mockHandler = () => {
    okSpec = { status: 200, headers: { "content-type": "image/png" }, chunks: [Buffer.from([1, 2, 3])], destroyed: false };
    return okSpec;
  };
  const fdRes = await remoteImageFetch.fetchBufferWithTimeout("https://fdusd.org/logo.png", 1000, 1024);
  assert.equal(fdRes.ok, true);
  assert.equal(okSpec.destroyed, false);
  assert.equal(okSpec.req.destroyed, false);
  const fcRes = await remoteImageFetch.fetchBufferWithTimeout("https://fc.example.com/logo.png", 1000, 1024);
  assert.equal(fcRes.ok, true);

  // Non-2xx responses immediately destroy res and req instead of draining via res.resume().
  let errSpec;
  mockHandler = () => {
    errSpec = { status: 500, headers: { "content-type": "text/plain" }, destroyed: false, resumed: false };
    return errSpec;
  };
  const errRes = await remoteImageFetch.fetchBufferWithTimeout("https://example.com/error", 1000, 1024);
  assert.equal(errRes.ok, false);
  assert.equal(errRes.status, 500);
  assert.equal(errSpec.destroyed, true);
  assert.equal(errSpec.req.destroyed, true);
  assert.equal(errSpec.resumed, false);

  // Oversized via Content-Length header.
  let clSpec;
  mockHandler = () => {
    clSpec = { status: 200, headers: { "content-type": "image/png", "content-length": "2048" }, destroyed: false };
    return clSpec;
  };
  const headerReject = await remoteImageFetch.fetchBufferWithTimeout("https://example.com/huge.png", 1000, 1024);
  assert.equal(headerReject.ok, false);
  assert.equal(headerReject.status, 413);
  assert.equal(clSpec.destroyed, true);
  assert.equal(clSpec.req.destroyed, true);

  // Oversized via streamed chunks without Content-Length.
  mockHandler = () => ({
    status: 200,
    headers: { "content-type": "image/png" },
    chunks: [Buffer.alloc(600), Buffer.alloc(600)],
  });
  const streamReject = await remoteImageFetch.fetchBufferWithTimeout("https://example.com/stream.png", 1000, 1024);
  assert.equal(streamReject.ok, false);
  assert.equal(streamReject.status, 413);

  // Domain whose DNS resolves to cloud metadata or IPv6 ULA is rejected at connection time.
  await assert.rejects(() => remoteImageFetch.fetchBufferWithTimeout("https://rebind.example.com/a.png", 1000, 1024), /Blocked non-public address/);
  await assert.rejects(() => remoteImageFetch.fetchBufferWithTimeout("https://ula6.example.com/a.png", 1000, 1024), /Blocked non-public address/);

  // Redirect responses are destroyed immediately; redirects to private/plaintext/malformed targets are blocked; public HTTPS succeeds.
  const redirSpecs = [];
  mockHandler = (url) => {
    const record = (spec) => {
      redirSpecs.push({ url, spec });
      return spec;
    };
    if (url.includes("/to-private")) return record({ status: 302, headers: { location: "http://169.254.169.254/latest" }, destroyed: false, resumed: false });
    if (url.includes("/to-ipv4-mapped")) return record({ status: 302, headers: { location: "https://[::ffff:127.0.0.1]/secret" }, destroyed: false, resumed: false });
    if (url.includes("/to-nat64")) return record({ status: 302, headers: { location: "https://[64:ff9b::169.254.169.254]/latest" }, destroyed: false, resumed: false });
    if (url.includes("/to-malformed")) return record({ status: 302, headers: { location: "http://[" }, destroyed: false, resumed: false });
    if (url.includes("/to-public")) return record({ status: 302, headers: { location: "https://fdusd.org/final.png" }, destroyed: false, resumed: false });
    return { status: 200, headers: { "content-type": "image/png" }, chunks: [Buffer.from([4, 5])] };
  };
  const redirPrivate = await remoteImageFetch.fetchBufferWithTimeout("https://example.com/to-private", 1000, 1024);
  assert.equal(redirPrivate.ok, false);
  assert.equal(redirPrivate.status, 400);
  const redirMapped = await remoteImageFetch.fetchBufferWithTimeout("https://example.com/to-ipv4-mapped", 1000, 1024);
  assert.equal(redirMapped.ok, false);
  assert.equal(redirMapped.status, 400);
  const redirNat64 = await remoteImageFetch.fetchBufferWithTimeout("https://example.com/to-nat64", 1000, 1024);
  assert.equal(redirNat64.ok, false);
  assert.equal(redirNat64.status, 400);
  const redirMalformed = await remoteImageFetch.fetchBufferWithTimeout("https://example.com/to-malformed", 1000, 1024);
  assert.equal(redirMalformed.ok, false);
  assert.equal(redirMalformed.status, 400);
  const redirOk = await remoteImageFetch.fetchBufferWithTimeout("https://example.com/to-public", 1000, 1024);
  assert.equal(redirOk.ok, true);
  assert.equal(redirOk.responseUrl, "https://fdusd.org/final.png");
  assert.deepEqual(redirOk.buffer, Buffer.from([4, 5]));
  assert.equal(redirSpecs.length, 5);
  for (const { url, spec } of redirSpecs) {
    assert.equal(spec.destroyed, true, `expected redirect response destroyed for ${url}`);
    assert.equal(spec.req.destroyed, true, `expected redirect request destroyed for ${url}`);
    assert.equal(spec.resumed, false, `expected redirect response not resumed for ${url}`);
  }
  assert.ok(requestAgents.length > 0);
  assert.ok(requestAgents.every((agent) => agent === createdAgents[0]), "expected every https.request call to use the configured agent");
});

test("original cleanup verifies formats, bounds S3 concurrency, handles disappeared keys, and drains workers on Redis failure", async () => {
  const crypto = require("crypto");
  const codec = loadTs("src/utils/cache-entry.ts", {});
  const body = Buffer.from([0xff, 0, 0x80, 0x33]);
  const binary = codec.encodeCacheEntry(body, "image/png");
  const legacy = Buffer.from(JSON.stringify({ ContentType: "image/png", Body: body.toString("base64") }));
  const store = new Map([
    ["token/1/0xabc", binary],
    ["token/gecko/bitcoin", legacy],
    ["token/0/usd coin", binary],
    ["token/1/has space", binary],
    ["token/10/missing", binary],
    ["token/10/different", binary],
    ["token/10/corrupt", Buffer.from("bad")],
    ["token/10/invalid-type", Buffer.from(JSON.stringify({ Body: body.toString("base64"), ContentType: 42 }))],
    ["token/10/tagged", codec.encodeCacheEntry(body, "image/png", "P")],
    ["token/10/changed", binary],
    ["token/10/vanished", binary],
    ["icons/tokens/1/0xabc-w-32", binary],
    ["token/1/extra/path", binary],
    ["token/list/metadata", binary],
  ]);
  const reads = [];
  let activeS3 = 0;
  let maxActiveS3 = 0;
  const { cleanupOriginals } = loadTs("src/scripts/cleanup-originals.ts", {
    "dotenv/config": {},
    crypto,
    ioredis: class {},
    "../utils/cache-entry": codec,
    "../utils/s3-client": {
      async getFileFromS3(key) {
        activeS3++;
        maxActiveS3 = Math.max(maxActiveS3, activeS3);
        reads.push(key);
        try {
          await new Promise((resolve) => setTimeout(resolve, 10));
          if (key === "token/10/missing") return null;
          if (key === "token/10/different") return { Body: Buffer.from([1, 2, 3, 4]) };
          if (key === "token/10/changed") store.set(key, legacy);
          if (key === "token/10/vanished") store.delete(key);
          return { Body: body };
        } finally {
          activeS3--;
        }
      },
    },
  });
  const redis = {
    async scan(cursor, match, pattern) {
      assert.equal(match, "MATCH");
      assert.equal(pattern, "token/*");
      const keys = [...store.keys()];
      // Duplicate a key within the same SCAN page to verify per-page dedupe without unbounded state.
      return cursor === "0" ? ["42", [...keys.slice(2), "token/10/missing"]] : ["0", [...keys.slice(0, 2), "token/1/0xabc"]];
    },
    async getBuffer(key) {
      return store.get(key);
    },
    async eval(script, numKeys, key, expectedSha1) {
      assert.equal(numKeys, 1);
      assert.match(script, /redis\.sha1hex\(current\) == ARGV\[1\]/);
      assert.match(script, /redis\.call\("UNLINK", KEYS\[1\]\)/);
      assert.match(expectedSha1, /^[0-9a-f]{40}$/);
      const current = store.get(key);
      if (!current) return 0;
      const currentSha1 = crypto.createHash("sha1").update(current).digest("hex");
      if (currentSha1 !== expectedSha1) return 0;
      return Number(store.delete(key));
    },
  };

  const dry = await cleanupOriginals(redis, false, 2);
  assert.equal(dry.verified, 5);
  assert.equal(dry.removed, 0);
  assert.equal(maxActiveS3, 2);
  assert.deepEqual([...reads].sort(), [
    "token/0/usd coin",
    "token/1/0xabc",
    "token/10/changed",
    "token/10/different",
    "token/10/missing",
    "token/10/vanished",
    "token/gecko/bitcoin",
  ]);

  store.set("token/10/changed", binary);
  store.set("token/10/vanished", binary);
  maxActiveS3 = 0;
  const applied = await cleanupOriginals(redis, true, 2);
  assert.equal(maxActiveS3, 2);
  assert.deepEqual({ ...applied }, {
    checked: 10,
    verified: 5,
    removed: 3,
    unavailable: 1,
    mismatch: 1,
    invalid: 3,
    changed: 2,
  });
  assert.equal(store.has("token/1/0xabc"), false);
  assert.equal(store.has("token/gecko/bitcoin"), false);
  assert.equal(store.has("token/0/usd coin"), false);
  assert.equal(store.has("token/1/has space"), true);
  assert.equal(store.has("token/10/vanished"), false);
  assert.equal(store.get("token/10/changed"), legacy);

  // Mid-batch Redis error stops dispatching new keys and waits for in-flight workers to settle before rejecting.
  let inFlightWorkers = 0;
  let activeWhenRejected = -1;
  const startedKeys = [];
  const { cleanupOriginals: cleanupWithErr } = loadTs("src/scripts/cleanup-originals.ts", {
    "dotenv/config": {},
    crypto,
    ioredis: class {},
    "../utils/cache-entry": codec,
    "../utils/s3-client": {
      async getFileFromS3(key) {
        inFlightWorkers++;
        startedKeys.push(key);
        try {
          await new Promise((resolve) => setTimeout(resolve, key.endsWith("slow") ? 30 : 5));
          return { Body: body };
        } finally {
          inFlightWorkers--;
        }
      },
    },
  });
  const failingRedis = {
    async scan() {
      return ["0", ["token/1/slow", "token/1/fail", "token/1/never1", "token/1/never2"]];
    },
    async getBuffer() {
      return binary;
    },
    async eval(_s, _n, key) {
      if (key === "token/1/fail") throw new Error("redis write failed");
      return 1;
    },
  };
  await assert.rejects(
    async () => {
      try {
        await cleanupWithErr(failingRedis, true, 2);
      } catch (err) {
        activeWhenRejected = inFlightWorkers;
        throw err;
      }
    },
    /redis write failed/,
  );
  assert.equal(activeWhenRejected, 0, "in-flight workers must settle before rejecting");
  assert.deepEqual(startedKeys.sort(), ["token/1/fail", "token/1/slow"]);
});

test("security hardening blocks Host header key hijack, missing ADMIN_AUTH bypass, traversal params, and non-HTTPS/private fetches", async () => {
  const crypto = require("crypto");

  // 1. Fail-closed admin auth when ADMIN_AUTH is missing, empty, or mismatched.
  for (const env of [{}, { ADMIN_AUTH: "" }, { ADMIN_AUTH: "   " }]) {
    const { isAuthorizedAdmin } = loadTs("src/utils/admin-auth.ts", { crypto }, { process: { env } });
    assert.equal(isAuthorizedAdmin("Llama undefined"), false);
    assert.equal(isAuthorizedAdmin("Llama "), false);
    assert.equal(isAuthorizedAdmin(undefined), false);
  }
  {
    const { isAuthorizedAdmin } = loadTs("src/utils/admin-auth.ts", { crypto }, { process: { env: { ADMIN_AUTH: "top-secret" } } });
    assert.equal(isAuthorizedAdmin("Llama wrong"), false);
    assert.equal(isAuthorizedAdmin("Llama top-secre"), false);
    assert.equal(isAuthorizedAdmin("Llama top-secret"), true);
  }

  // 2. Host header injection and protocol-relative URLs cannot hijack cache keys; remote fetch blocks http:// and private IPs.
  const fetchedUrls = [];
  const remoteImageFetchForResize = loadTs("src/utils/remote-image-fetch.ts", {
    dns: require("dns"),
    https: require("https"),
    net: require("net"),
  });
  const imageResize = loadTs("src/utils/image-resize.ts", {
    dotenv: { config() {} },
    fs: { existsSync: () => false, readdirSync: () => [], readFileSync: () => "{}" },
    path,
    sharp: Object.assign(
      () => ({ metadata: async () => ({ format: "png" }) }),
      {
        cache() {},
        concurrency() {},
        fit: { contain: "contain", cover: "cover", fill: "fill", inside: "inside", outside: "outside" },
      },
    ),
    "./cache-client": {
      getCache: async () => null,
      setCache: async () => true,
      sluggify: (s) =>
        decodeURIComponent(s)
          .toLowerCase()
          .replace(/[^\w/]+/g, "-")
          .replace(/^-+/, "")
          .replace(/-+$/, ""),
    },
    "./cache-control-helper": {
      MAX_AGE_1_YEAR: "public, max-age=31536000",
      MAX_AGE_10_MINUTES: "public, max-age=600",
      MAX_AGE_4_HOURS: "public, max-age=14400",
    },
    "./remote-image-fetch": {
      parsePublicHttpsUrl: remoteImageFetchForResize.parsePublicHttpsUrl,
      fetchBufferWithTimeout: async (url) => {
        fetchedUrls.push(url);
        return { buffer: Buffer.from("png"), contentType: "image/png", responseUrl: url, ok: true, status: 200 };
      },
    },
  });

  const spoofedHostReq = {
    protocol: "https",
    originalUrl: "/icons/protocols/aave?w=48&h=48",
    url: "/icons/protocols/aave?w=48&h=48",
    params: { category: "protocols", name: "aave" },
    get: (h) => (h.toLowerCase() === "host" ? "evil.com/token-list-v7#" : undefined),
  };
  assert.equal(imageResize.getCacheKey(spoofedHostReq), "icons/protocols/aave-w-48-h-48");
  assert.equal(imageResize.getCacheKey(makeMockReq("//evil.com/token-list-v7")), null);
  assert.equal(imageResize.getCacheKey(makeMockReq("/\\evil.com/token-list-v7")), null);

  // Traversal :name on /icons/:category/:name returns 400.
  const dotDotRes = makeMockRes();
  await imageResize.handleImageResize(makeMockReq("/icons/protocols/..", { category: "protocols", name: ".." }), dotDotRes);
  assert.equal(dotDotRes.statusCode, 400);

  // Remote image fetches reject plaintext http:// and private/loopback/metadata/CGNAT/IPv4-mapped hosts,
  // but allow valid public https:// domains including fc*/fd* names.
  for (const blocked of [
    "http://assets.coingecko.com/logo.png",
    "https://127.0.0.1/logo.png",
    "https://100.64.0.1/cgnat.png",
    "https://localhost/logo.png",
    "https://localhost./logo.png",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.1/internal.png",
    "https://192.168.1.1/logo.png",
    "https://[::1]/logo.png",
    "https://[::ffff:127.0.0.1]/logo.png",
    "https://[fc00::1]/logo.png",
  ]) {
    assert.equal(await imageResize.fetchRemoteImageBuffer(blocked), null, `expected ${blocked} to be rejected`);
  }
  assert.equal(fetchedUrls.length, 0);
  const okRemote = await imageResize.fetchRemoteImageBuffer("https://assets.coingecko.com/coins/1/thumb/a.png");
  assert.ok(okRemote);
  const okFdDomain = await imageResize.fetchRemoteImageBuffer("https://fdusd.org/logo.png");
  assert.ok(okFdDomain);
  assert.deepEqual(fetchedUrls, ["https://assets.coingecko.com/coins/1/large/a.png", "https://fdusd.org/logo.png"]);

  // 3. Token routes reject non-numeric chainId, traversal tokenAddress, and . / .. geckoIds before touching S3 or Redis.
  let s3Touched = 0;
  let redisTouched = 0;
  const tokensMod = loadTs("src/routes/icons/tokens.ts", {
    crypto,
    fs: { existsSync: () => false, readdirSync: () => [], readFileSync: () => Buffer.alloc(0) },
    "../../utils/image-resize": imageResize,
    "../../utils/cache-client": {
      getCache: async () => {
        redisTouched++;
        return null;
      },
      setCache: async () => true,
    },
    "../../utils/s3-client": {
      getFileFromS3: async () => {
        s3Touched++;
        return null;
      },
      saveFileToS3: async () => true,
    },
    "../../utils/cache-control-helper": {
      MAX_AGE_1_YEAR: "public, max-age=31536000",
      MAX_AGE_10_MINUTES: "public, max-age=600",
      MAX_AGE_4_HOURS: "public, max-age=14400",
    },
    "../token-list": { getTokenList: async () => ({ tokens: {}, gecko: {}, geckoPlatforms: {} }) },
  });

  for (const params of [
    { chainId: "../secret", tokenAddress: "0xabc" },
    { chainId: "eth", tokenAddress: "0xabc" },
    { chainId: "1", tokenAddress: ".." },
    { chainId: "1", tokenAddress: "." },
    { chainId: "1", tokenAddress: "../other" },
    { chainId: "1", tokenAddress: "a\\b" },
  ]) {
    const res = makeMockRes();
    await tokensMod.default(makeMockReq(`/icons/tokens/${encodeURIComponent(params.chainId)}/${encodeURIComponent(params.tokenAddress)}`, params), res);
    assert.equal(res.statusCode, 400);
  }
  for (const badGecko of [".", "..", "../etc"]) {
    const res = makeMockRes();
    await tokensMod.geckoTokensHandler(makeMockReq(`/icons/tokens/gecko/${encodeURIComponent(badGecko)}`, { geckoId: badGecko }), res);
    assert.equal(res.statusCode, 400);
  }
  assert.equal(s3Touched, 0);
  assert.equal(redisTouched, 0);
});
