const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const util = require("node:util");
const vm = require("node:vm");
const zlib = require("node:zlib");
const ts = require("typescript");

function encodeCatalogEnvelope(catalog) {
  const payload = JSON.stringify({ version: "zlib-1.0", llamaWrapped: catalog });
  return zlib.brotliCompressSync(Buffer.from(payload, "utf8")).toString("base64");
}

function load(file, dependencies, extraGlobals = {}) {
  const source = ts.transpileModule(fs.readFileSync(path.join(__dirname, "..", file), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module,
    exports: module.exports,
    console,
    Buffer,
    AbortController,
    setTimeout,
    clearTimeout,
    process: { env: {} },
    ...extraGlobals,
    require: (name) => {
      if (!(name in dependencies)) throw new Error(`Unexpected dependency in ${file}: ${name}`);
      return dependencies[name];
    },
  });
  return module.exports;
}

function setup(catalog, env = {}, s3Mock = null) {
  const encoded = encodeCatalogEnvelope(catalog);
  const reader = load(
    "src/utils/token-catalog.ts",
    {
      "@aws-sdk/client-s3": s3Mock ?? {
        S3Client: class {
          send() {
            throw new Error("S3Client should not be used without R2 credentials");
          }
        },
        GetObjectCommand: class {
          constructor(input) {
            this.input = input;
          }
        },
      },
      util,
      zlib,
    },
    {
      process: { env },
      fetch: async (url) => {
        assert.equal(url, "https://defillama-datasets.llama.fi/zlib-1.0/tokenlist/coingecko-catalog-v2.json");
        return { ok: true, status: 200, text: async () => encoded };
      },
    },
  );
  return load("src/routes/token-list.ts", {
    "../utils/token-catalog": reader,
    "../utils/cache-client": {},
    "../utils/cache-control-helper": {},
    "../utils/async-timeout": {
      fetchJsonWithTimeout: async (url) => {
        assert(!url.includes("tokenlist/"));
        return {};
      },
    },
  });
}

test("uses exact IDs for tokens sharing a logo and retains platform icons without logos", async () => {
  const { compileTokenList } = setup({
    schemaVersion: 2,
    generatedAt: 1,
    coins: {
      first: { name: "First", symbol: "F", logoURI: "https://coin-images.coingecko.com/shared.png", platforms: { ethereum: "0xAA" } },
      second: { name: "Second", symbol: "S", logoURI: "https://coin-images.coingecko.com/shared.png", platforms: { base: "0xBB" } },
      noLogo: { name: "No Logo", symbol: "N", platforms: { ethereum: "0xCC" } },
    },
  });
  const result = await compileTokenList();
  assert.equal(result.geckoPlatforms.first.length, 1);
  assert.equal(result.geckoPlatforms.first[0].tokenAddress, "0xaa");
  assert.equal(result.geckoPlatforms.second[0].chainId, 8453);
  assert.equal(result.geckoPlatforms.noLogo[0].tokenAddress, "0xcc");
  assert.equal(result.tokens[0].first, "https://assets.coingecko.com/shared.png");
  assert.equal(result.gecko.first, "https://assets.coingecko.com/shared.png");
  assert.equal(result.gecko.second, "https://assets.coingecko.com/shared.png");
});

test("reads catalog directly from R2 when R2 credentials are configured (bare, SDK_, or LLAMA_SDK_)", async () => {
  const catalog = {
    schemaVersion: 2,
    generatedAt: 2,
    coins: {
      eth: { name: "Ethereum", symbol: "ETH", logoURI: "https://assets.coingecko.com/eth.png", platforms: {} },
    },
  };
  const encoded = encodeCatalogEnvelope(catalog);

  for (const [env, expectedEndpoint, expectedBucket] of [
    [
      { R2_ENDPOINT: "bare.r2.cloudflarestorage.com", R2_ACCESS_KEY_ID: "ak", R2_SECRET_ACCESS_KEY: "sk" },
      "https://bare.r2.cloudflarestorage.com",
      "defillama-datasets",
    ],
    [
      {
        SDK_R2_ENDPOINT: "sdk.r2.cloudflarestorage.com",
        SDK_R2_ACCESS_KEY_ID: "ak",
        SDK_R2_SECRET_ACCESS_KEY: "sk",
        R2_ENDPOINT: "bare.r2.cloudflarestorage.com",
      },
      "https://sdk.r2.cloudflarestorage.com",
      "defillama-datasets",
    ],
    [
      {
        LLAMA_SDK_R2_CONFIG: JSON.stringify({
          public: {
            endpoint: "llama.r2.cloudflarestorage.com",
            accessKeyId: "ak",
            secretAccessKey: "sk",
            bucket: "custom-bucket",
          },
        }),
        SDK_R2_ENDPOINT: "sdk.r2.cloudflarestorage.com",
      },
      "https://llama.r2.cloudflarestorage.com",
      "custom-bucket",
    ],
  ]) {
    const sent = [];
    const s3Mock = {
      S3Client: class {
        constructor(cfg) {
          this.cfg = cfg;
        }
        async send(cmd) {
          sent.push({ endpoint: this.cfg.endpoint, input: cmd.input });
          return { Body: { transformToString: async () => encoded } };
        }
      },
      GetObjectCommand: class {
        constructor(input) {
          this.input = input;
        }
      },
    };
    const { compileTokenList } = setup(catalog, env, s3Mock);
    const result = await compileTokenList();
    assert.equal(result.gecko.eth, "https://assets.coingecko.com/eth.png");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].endpoint, expectedEndpoint);
    assert.equal(sent[0].input.Bucket, expectedBucket);
    assert.equal(sent[0].input.Key, "zlib-1.0/tokenlist/coingecko-catalog-v2.json");
  }
});

test("does not mix partial R2_CONFIG.public with standalone R2 env vars", async () => {
  const catalog = {
    schemaVersion: 2,
    generatedAt: 3,
    coins: {
      eth: { name: "Ethereum", symbol: "ETH", logoURI: "https://assets.coingecko.com/eth.png", platforms: {} },
    },
  };
  // setup() throws if S3Client.send() is invoked; partial R2_CONFIG.public must fall back to public HTTPS fetch.
  const { compileTokenList } = setup(catalog, {
    R2_CONFIG: JSON.stringify({ public: { endpoint: "partial.r2.cloudflarestorage.com" } }),
    R2_ACCESS_KEY_ID: "standalone-ak",
    R2_SECRET_ACCESS_KEY: "standalone-sk",
  });
  const result = await compileTokenList();
  assert.equal(result.gecko.eth, "https://assets.coingecko.com/eth.png");
});

test("rejects missing or old catalog without legacy endpoint fallback", async () => {
  for (const catalog of [{}, { schemaVersion: 1, coins: {} }]) {
    const { compileTokenList } = setup(catalog);
    await assert.rejects(compileTokenList(), /catalog schema 2/);
  }
});
