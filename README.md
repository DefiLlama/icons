# Icons v2

This Express service uses sharp to resize icons from [local assets](assets) and
external token sources. S3 stores downloaded token originals. Redis caches
rendered images and the compiled token list.

## Local setup

Use Node.js 26 and the pnpm version in [package.json](package.json).
Install dependencies with `pnpm install --frozen-lockfile`. Copy
[example.env](example.env) to `.env` and fill in the Redis connection, S3
settings and a private `ADMIN_AUTH` value. Use development services locally.

```sh
pnpm run build
pnpm test
pnpm start
```

The server listens on `PORT` (default `3000`). Set it to `5001` if you use
the port exposed by the [Dockerfile](Dockerfile). Rebuild after TypeScript
changes because `pnpm start` runs the compiled app.

## Request an icon

| Source | Example path |
| --- | --- |
| Exchange slug | `/icons/exchanges/binance?w=48&h=48` |
| Crypto card ID | `/icons/crypto-cards/coinbase-one?w=48&h=48` |
| RWA platform slug | `/icons/rwa/trade-xyz?w=48&h=48` |
| RWA reference asset | `/icons/rwa-assets/tesla-inc?w=48&h=48` |
| CoinGecko ID | `/icons/tokens/gecko/bitcoin?w=48&h=48` |
| Chain ID and token address | `/icons/tokens/1/0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48?w=48&h=48` |

The service caps each requested dimension (`w`, `h`) at 1024 pixels.
`fit` defaults to `contain` and also accepts `cover`, `fill`, `inside` and
`outside`. Output defaults to WebP. Use `format=png` for PNG. Animated GIFs
stay GIFs.

### Adding artwork

- Use the canonical exchange slug in [assets/exchanges](assets/exchanges)
  and the card ID in [assets/crypto-cards](assets/crypto-cards).
- If an RWA platform uses artwork filed under another name, add its slug to
  `RWA_PLATFORM_LOGOS` in [image-resize.ts](src/utils/image-resize.ts).
- For the underlying asset of an RWA perpetual, map its reference name in
  [assets/rwa-assets.json](assets/rwa-assets.json) to existing artwork such
  as `equities/US/TSLA`. Match the app's `rwaSlug` by lowercasing the name and
  replacing each run of non-word characters with one hyphen. Store new art
  once in its own category. Unmapped slugs return 404.

After changing a mapping, purge the affected URLs, including cached size
variants. Successful responses can be cached for a year.

## Token catalog and admin routes

The service reads `zlib-1.0/tokenlist/coingecko-catalog-v2.json` from the
public dataset over HTTPS by default. The schema 2 catalog maps CoinGecko
IDs to names, logo URLs and platform addresses.

For direct R2 reads, set `R2_ENDPOINT`, `R2_ACCESS_KEY_ID` and
`R2_SECRET_ACCESS_KEY`, or supply `R2_CONFIG` as JSON with a `public` object
containing `endpoint`, `accessKeyId`, `secretAccessKey` and optionally `bucket`.
If present, `public` takes precedence as a unit. Incomplete credentials select
the public URL. Each variable is checked with the `LLAMA_SDK_` prefix first,
then `SDK_`, then without a prefix. These settings are separate from the
`S3_*` credentials for token originals.

Both POST routes require the header `Authorization: Llama <ADMIN_AUTH>`.

- `/fetch-and-store-tokens` refreshes the token list and imports missing
  CoinGecko images into S3. The batch reports `processed`, `saved` and
  `failed`. Any failed downloads or writes result in HTTP 500.
- `/purge` accepts a JSON object with a `urls` array of absolute URLs.
  It deletes the corresponding keys from Redis and S3 and requests a
  Cloudflare purge using `CF_ZONE` and `CF_PURGE_CACHE_AUTH`.

## One-time Redis cleanup

Older releases cached original token images in Redis, sometimes without an
expiration. **Wait until every writer sharing the Redis database stores
originals only in S3.** Run the cleanup from one application container per
shared database. It never runs on startup.

### Coolify

In **Terminal**, select the running `token-icons-v2` application container.
The Docker image already includes the compiled script. Start with a dry run.

```sh
node /app/dist/scripts/cleanup-originals.js
```

Check the printed S3 bucket, counts and warnings. The dry run should report
zero removals. To recheck the objects and remove verified Redis copies, run
the following command in the same container.

```sh
node /app/dist/scripts/cleanup-originals.js --apply
```

### From a checkout

Use the target deployment's `REDIS_URL`, `S3_ENDPOINT`, `S3_BUCKET`,
`S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`. After `pnpm run build`, use
`pnpm run cleanup:originals` for the dry run and
`pnpm run cleanup:originals --apply` to remove verified copies.

### What gets removed

Each pass scans Redis for `token/<numeric chain ID>/<address>` and
`token/gecko/<id>`. It downloads one S3 object at a time and compares its
bytes with the decoded image from Redis. Apply mode atomically checks that
the Redis value is unchanged before removing it. Rendered icons, token
lists and S3 objects stay untouched.

The script exits nonzero if it encounters invalid entries, unavailable S3
objects, different bytes or concurrent changes during removal. Inspect the
warnings before retrying. An interrupted or failed run can leave some
verified entries already removed. It is safe to rerun.
