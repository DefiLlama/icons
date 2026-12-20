import "dotenv/config";
import { createHash } from "crypto";
import Redis from "ioredis";
import { decodeCacheEntry } from "../utils/cache-entry";
import { getFileFromS3 } from "../utils/s3-client";

const DEFAULT_CONCURRENCY = 8;
const PROGRESS_INTERVAL = 250;

// An image can be replaced while the S3 download is in flight; compare SHA-1 in Redis Lua
// so the script sends 40 bytes instead of re-transmitting full image buffers.
const removeIfUnchanged = `
  local current = redis.call("GET", KEYS[1])
  if current and redis.sha1hex(current) == ARGV[1] then
    return redis.call("UNLINK", KEYS[1])
  end
  return 0
`;

const isOriginalTokenKey = (key: string) =>
  /^token\/(?:gecko|[1-9]\d*)\/[^/?#\s]+$/.test(key) || /^token\/0\/[^/?#\r\n]+$/.test(key);

export async function cleanupOriginals(redis: Redis, apply: boolean, concurrency = DEFAULT_CONCURRENCY) {
  const counts = { checked: 0, verified: 0, removed: 0, unavailable: 0, mismatch: 0, invalid: 0, changed: 0 };
  const workerLimit = Math.max(1, Math.floor(concurrency));
  let cursor = "0";

  const processKey = async (key: string) => {
    const value = await redis.getBuffer(key);
    if (!value) return;
    counts.checked++;
    if (counts.checked % PROGRESS_INTERVAL === 0) {
      console.log("Progress", counts);
    }

    let entry;
    try {
      entry = decodeCacheEntry(value);
    } catch {
      counts.invalid++;
      console.warn("Invalid Redis entry", key);
      return;
    }
    if (
      entry.Tag ||
      !entry.Body.length ||
      typeof entry.ContentType !== "string" ||
      !entry.ContentType.startsWith("image/")
    ) {
      counts.invalid++;
      console.warn("Unexpected Redis entry", key);
      return;
    }

    const original = await getFileFromS3(key);
    if (!original) {
      counts.unavailable++;
      console.warn("Missing or unreadable S3 object", key);
      return;
    }
    if (!original.Body.equals(entry.Body)) {
      counts.mismatch++;
      console.warn("Different S3 content", key);
      return;
    }

    counts.verified++;
    if (!apply) return;
    const digest = createHash("sha1").update(value).digest("hex");
    const removed = await redis.eval(removeIfUnchanged, 1, key, digest);
    if (removed === 1) counts.removed++;
    else counts.changed++;
  };

  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", "token/*", "COUNT", 200);
    cursor = next;

    // Deduplicate only within the current SCAN page to avoid same-batch worker races while keeping memory O(1).
    const batch = Array.from(new Set(keys)).filter(isOriginalTokenKey);
    if (!batch.length) continue;

    let index = 0;
    let firstError: unknown = null;
    const workers = Array.from({ length: Math.min(workerLimit, batch.length) }, async () => {
      while (!firstError && index < batch.length) {
        const key = batch[index++];
        try {
          await processKey(key);
        } catch (error) {
          firstError ??= error;
        }
      }
    });
    await Promise.all(workers);
    if (firstError) {
      console.error("Cleanup aborted after partial progress", counts);
      throw firstError;
    }
  } while (cursor !== "0");

  return counts;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--apply")) {
    throw new Error("Usage: pnpm run cleanup:originals [--apply]");
  }
  for (const name of ["REDIS_URL", "S3_ENDPOINT", "S3_BUCKET", "S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"]) {
    if (!process.env[name]?.trim()) throw new Error(`Missing ${name}`);
  }

  const apply = args[0] === "--apply";
  console.log(apply ? "Applying Redis cleanup" : "Dry run", "S3 bucket", process.env.S3_BUCKET);
  const redis = new Redis(process.env.REDIS_URL!, { retryStrategy: () => null, commandTimeout: 10000 });
  redis.on("error", (error) => {
    console.error("[error] [redis]", error);
  });
  try {
    const counts = await cleanupOriginals(redis, apply);
    console.log(counts);
    if (counts.unavailable || counts.mismatch || counts.invalid || counts.changed) process.exitCode = 1;
  } finally {
    redis.disconnect();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
