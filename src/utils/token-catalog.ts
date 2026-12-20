import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { promisify } from "util";
import { brotliDecompress } from "zlib";

export type CoinGeckoCatalog = {
  schemaVersion: 2;
  generatedAt: number;
  coins: Record<
    string,
    {
      name: string;
      symbol: string;
      logoURI?: string;
      platforms: Record<string, string | null>;
    }
  >;
};

const CATALOG_OBJECT_KEY = "zlib-1.0/tokenlist/coingecko-catalog-v2.json";
const DEFAULT_DATASET_BUCKET = "defillama-datasets";
const PUBLIC_DATASET_URL = `https://defillama-datasets.llama.fi/${CATALOG_OBJECT_KEY}`;
const CATALOG_FETCH_TIMEOUT_MS = 15_000;

const brotliDecompressAsync = promisify(brotliDecompress);

type R2PublicConfig = {
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  bucket?: string;
};

function createR2CatalogClient(): { client: S3Client; bucket: string } | null {
  let publicConfig: R2PublicConfig | undefined;
  const rawConfig = process.env.R2_CONFIG;
  if (typeof rawConfig === "string" && rawConfig.trim().length > 0) {
    const parsed = JSON.parse(rawConfig) as { public?: R2PublicConfig };
    publicConfig = parsed.public;
  }

  const endpoint = publicConfig?.endpoint ?? process.env.R2_ENDPOINT;
  const accessKeyId = publicConfig?.accessKeyId ?? process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = publicConfig?.secretAccessKey ?? process.env.R2_SECRET_ACCESS_KEY;
  if (!endpoint || !accessKeyId || !secretAccessKey) {
    return null;
  }

  return {
    client: new S3Client({
      region: "auto",
      endpoint: `https://${endpoint.replace(/^https?:\/\//, "")}`,
      credentials: { accessKeyId, secretAccessKey },
    }),
    bucket: publicConfig?.bucket ?? DEFAULT_DATASET_BUCKET,
  };
}

let r2CatalogClient: { client: S3Client; bucket: string } | null | undefined;

const getR2CatalogClient = () => {
  if (r2CatalogClient === undefined) {
    r2CatalogClient = createR2CatalogClient();
  }
  return r2CatalogClient;
};

async function fetchRawCatalogPayload(): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CATALOG_FETCH_TIMEOUT_MS);

  try {
    const r2 = getR2CatalogClient();
    if (r2) {
      const res = await r2.client.send(
        new GetObjectCommand({ Bucket: r2.bucket, Key: CATALOG_OBJECT_KEY }),
        { abortSignal: controller.signal },
      );
      const text = await res.Body?.transformToString();
      if (!text) {
        throw new Error(`Empty R2 response for ${CATALOG_OBJECT_KEY}`);
      }
      return text;
    }

    const res = await fetch(PUBLIC_DATASET_URL, { signal: controller.signal });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Request failed with ${res.status} for ${PUBLIC_DATASET_URL}`);
    }
    return await res.text();
  } finally {
    clearTimeout(timeout);
  }
}

export async function getCGTokenCatelog(): Promise<CoinGeckoCatalog> {
  const encoded = await fetchRawCatalogPayload();
  const decompressed = await brotliDecompressAsync(Buffer.from(encoded, "base64"));
  const parsed = JSON.parse(decompressed.toString("utf8")) as { llamaWrapped?: Partial<CoinGeckoCatalog> };
  const catalog = parsed?.llamaWrapped;
  if (catalog?.schemaVersion !== 2 || !catalog.coins) {
    throw new Error("Expected CoinGecko catalog schema 2");
  }
  return catalog as CoinGeckoCatalog;
}
