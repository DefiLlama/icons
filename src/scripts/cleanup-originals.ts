import "dotenv/config";
import Redis from "ioredis";
import { decodeCacheEntry } from "../utils/cache-entry";
import { getFileFromS3 } from "../utils/s3-client";

// An image can be replaced while the S3 download is in flight.
const removeIfUnchanged = `
  if redis.call("GET", KEYS[1]) == ARGV[1] then
    return redis.call("UNLINK", KEYS[1])
  end
  return 0
`;

export async function cleanupOriginals(redis: Redis, apply: boolean) {
  const counts = { checked: 0, verified: 0, removed: 0, unavailable: 0, mismatch: 0, invalid: 0, changed: 0 };
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", "token/*", "COUNT", 200);
    cursor = next;
    for (const key of keys) {
      if (!/^token\/(?:gecko|\d+)\/[^/?#\s]+$/.test(key)) continue;
      const value = await redis.getBuffer(key);
      if (!value) continue;
      counts.checked++;

      let entry;
      try {
        entry = decodeCacheEntry(value);
      } catch {
        counts.invalid++;
        console.warn("Invalid Redis entry", key);
        continue;
      }
      if (
        entry.Tag ||
        !entry.Body.length ||
        typeof entry.ContentType !== "string" ||
        !entry.ContentType.startsWith("image/")
      ) {
        counts.invalid++;
        console.warn("Unexpected Redis entry", key);
        continue;
      }

      const original = await getFileFromS3(key);
      if (!original) {
        counts.unavailable++;
        console.warn("Missing or unreadable S3 object", key);
        continue;
      }
      if (!original.Body.equals(entry.Body)) {
        counts.mismatch++;
        console.warn("Different S3 content", key);
        continue;
      }

      counts.verified++;
      if (!apply) continue;
      const removed = await redis.eval(removeIfUnchanged, 1, key, value);
      if (removed === 1) counts.removed++;
      else counts.changed++;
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
