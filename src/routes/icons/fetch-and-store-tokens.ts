import { Request, Response } from "express";
import { isAuthorizedAdmin } from "../../utils/admin-auth";
import { doesFileExistInS3, saveFileToS3 } from "../../utils/s3-client";
import { getTokenList } from "../token-list";
import { fetchBufferWithTimeout, parsePublicHttpsUrl } from "../../utils/remote-image-fetch";

const TOKEN_IMAGE_FETCH_TIMEOUT_MS = 8000;

export default async (req: Request, res: Response) => {
  if (!isAuthorizedAdmin(req.headers.authorization)) {
    return res.status(403).send("UNAUTHORIZED");
  }

  try {
    const tokenList = await getTokenList({ awaitRefresh: true });

    let processed = 0;
    let saved = 0;
    let failed = 0;

    const handleToken = async (key: string, imgUrl: string) => {
      const outcome = await fetchAndSaveTokenImage(key, imgUrl);
      if (outcome === "saved") saved++;
      else if (outcome === "failed") failed++;

      processed++;
      if (processed % 25 === 0) {
        console.log(`processed ${processed} (saved ${saved}, failed ${failed})`);
      }
    };

    for (const chain in tokenList.tokens) {
      for (const token in tokenList.tokens[chain]) {
        await handleToken(`token/${chain}/${token}`, tokenList.tokens[chain][token]);
      }
    }

    const geckoTokens = tokenList.gecko ?? {};
    for (const geckoId in geckoTokens) {
      await handleToken(`token/gecko/${geckoId}`, geckoTokens[geckoId]);
    }

    const summary = { processed, saved, failed };
    return res.status(failed > 0 ? 500 : 200).json(summary);
  } catch (error: unknown) {
    console.error("[error] [fetch-and-store-tokens]", error);
    return res.status(500).send("ERROR");
  }
};

const COINGECKO_ASSETS_HOST = "assets.coingecko.com";

const fetchAndSaveTokenImage = async (key: string, imgUrl: string): Promise<"saved" | "failed" | "skipped"> => {
  const parsedUrl = parsePublicHttpsUrl(imgUrl);
  if (!parsedUrl || parsedUrl.hostname.toLowerCase() !== COINGECKO_ASSETS_HOST) {
    return "skipped";
  }

  const exists = await doesFileExistInS3(key);
  if (exists) return "skipped";

  let tokenImage: Awaited<ReturnType<typeof fetchBufferWithTimeout>>;
  try {
    tokenImage = await fetchBufferWithTimeout(
      parsedUrl.toString().replace("/thumb/", "/large/"),
      TOKEN_IMAGE_FETCH_TIMEOUT_MS,
    );
  } catch (error) {
    console.error(`[error] [fetch-and-store-tokens] fetch failed for ${imgUrl}`, error);
    return "failed";
  }

  if (!tokenImage.ok) {
    return "failed";
  }

  if (!tokenImage.contentType?.startsWith("image")) {
    return "skipped";
  }

  const ok = await saveFileToS3({
    Key: key,
    Body: tokenImage.buffer,
    ContentType: tokenImage.contentType || "image/jpeg",
  });
  if (!ok) {
    return "failed";
  }

  console.log(`saved ${imgUrl}`);
  return "saved";
};
