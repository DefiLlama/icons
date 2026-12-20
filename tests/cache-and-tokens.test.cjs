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
    "./s3-client": {
      saveFileToS3: async () => true,
      getFileFromS3: async () => null,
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
    "./async-timeout": { fetchBufferWithTimeout: async () => null },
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
        getCGTokenCatelog: async () => {
          catalogReads++;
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
        forEveryIntervalOf: () => "public, max-age=3600",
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
});

test("gecko and chain token routes hit Redis cache, honor platform/local tags, and coalesce misses", async () => {
  const redisStore = new Map();
  let s3Reads = 0;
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
      getFileFromS3OrCacheBuffer: async (key) => {
        s3Reads++;
        if (key === "token/1/0xabc") return Buffer.from("raw-platform-s3");
        return null;
      },
      saveFileToS3AndCache: async () => true,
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
  for (const res of concurrentResponses) {
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.toString(), "resized:remote:https://example.com/gecko-only.png");
  }
});

test("fetchBufferWithTimeout enforces maxBytes for both content-length and streamed bodies", async () => {
  let mockResponse;
  const asyncTimeout = loadTs("src/utils/async-timeout.ts", {}, { fetch: async () => mockResponse });

  // Oversized via Content-Length header.
  let cancelled = false;
  mockResponse = {
    ok: true,
    status: 200,
    url: "https://example.com/huge.png",
    headers: new Headers({ "content-type": "image/png", "content-length": "2048" }),
    body: {
      cancel: async () => {
        cancelled = true;
      },
    },
  };
  const headerReject = await asyncTimeout.fetchBufferWithTimeout("https://example.com/huge.png", 1000, 1024);
  assert.equal(headerReject.ok, false);
  assert.equal(headerReject.status, 413);
  assert.equal(cancelled, true);

  // Oversized via streamed chunks without Content-Length.
  const chunks = [new Uint8Array(600), new Uint8Array(600)];
  let i = 0;
  let readerCancelled = false;
  mockResponse = {
    ok: true,
    status: 200,
    url: "https://example.com/stream.png",
    headers: new Headers({ "content-type": "image/png" }),
    body: {
      getReader: () => ({
        read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true }),
        cancel: async () => {
          readerCancelled = true;
        },
      }),
    },
  };
  const streamReject = await asyncTimeout.fetchBufferWithTimeout("https://example.com/stream.png", 1000, 1024);
  assert.equal(streamReject.ok, false);
  assert.equal(streamReject.status, 413);
  assert.equal(readerCancelled, true);

  // Opposite edge: response within limit succeeds with concatenated bytes.
  const okChunks = [Uint8Array.from([1, 2, 3]), Uint8Array.from([4, 5])];
  let j = 0;
  mockResponse = {
    ok: true,
    status: 200,
    url: "https://example.com/ok.png",
    headers: new Headers({ "content-type": "image/png" }),
    body: {
      getReader: () => ({
        read: async () => (j < okChunks.length ? { done: false, value: okChunks[j++] } : { done: true }),
        cancel: async () => {},
      }),
    },
  };
  const okResult = await asyncTimeout.fetchBufferWithTimeout("https://example.com/ok.png", 1000, 1024);
  assert.equal(okResult.ok, true);
  assert.equal(okResult.status, 200);
  assert.deepEqual(okResult.buffer, Buffer.from([1, 2, 3, 4, 5]));
});
