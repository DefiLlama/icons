import fs from "fs";
import express, { Request, Response, NextFunction } from "express";
import * as Sentry from "@sentry/node";
import { config } from "dotenv";
config();

import rootHandler from "./routes";
import purgeHandler from "./routes/purge";
import tokenListHandler from "./routes/token-list";
import tokensHandler, { geckoTokensHandler } from "./routes/icons/tokens";
import fetchAndStoreTokensHandler from "./routes/icons/fetch-and-store-tokens";
import {
  handleEquityCountryFlagResize,
  handleEquityImageResize,
  handleImageResize,
  handleRwaAssetImageResize,
} from "./utils/image-resize";
import { MAX_AGE_1_YEAR, MAX_AGE_4_HOURS } from "./utils/cache-control-helper";
import { closeCache } from "./utils/cache-client";

const app = express();
app.disable("x-powered-by");

Sentry.init({ dsn: process.env.SENTRY_DSN });

app.use(Sentry.Handlers.requestHandler());

const notFoundIconBuffer = fs.readFileSync("./assets/notfound.png");

const logger = (req: Request, res: Response, next: NextFunction) => {
  const ip = req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.socket.remoteAddress;
  const method = req.method;
  const url = req.url;
  const start = Date.now();

  res.on("finish", () => {
    const duration = Date.now() - start;
    const status = res.statusCode;
    console.log(`[${method}][${status}][${ip}][${duration}ms] ${url}`);
  });

  next();
};
app.use(logger);
app.use(express.json());

// Every icon is public, so any site may read one, as defillama.com does to draw icons into chart images it exports.
// A fixed `*`, never the request's origin, keeps one cached copy right for every site. The POST admin routes stay
// guarded by their Authorization secret and do not get it.
app.use((req: Request, res: Response, next: NextFunction) => {
  if (req.method === "GET" || req.method === "HEAD") res.set("Access-Control-Allow-Origin", "*");
  next();
});

app.use(
  express.static("public", {
    setHeaders: (res) => {
      res.set({
        "Cache-Control": MAX_AGE_1_YEAR,
        "CDN-Cache-Control": MAX_AGE_1_YEAR,
      });
    },
  }),
);

app.get("/", rootHandler);
// app.get("/token-list", tokenListHandler); // TODO: fix or remove, it's not used anywhere beyond icons server
app.post("/purge", purgeHandler);
app.get("/icons/tokens/gecko/:geckoId", geckoTokensHandler);
app.get("/icons/tokens/:chainId/:tokenAddress", tokensHandler);
app.get("/icons/notfound", (_: Request, res: Response) => {
  res
    .set({
      "Cache-Control": MAX_AGE_1_YEAR,
      "CDN-Cache-Control": MAX_AGE_1_YEAR,
    })
    .type("image/png")
    .send(notFoundIconBuffer);
});
app.get("/icons/equities/:country/flag", handleEquityCountryFlagResize);
app.get("/icons/equities/:country/:ticker", handleEquityImageResize);
app.get("/icons/rwa-assets/:slug", handleRwaAssetImageResize);
app.get("/icons/:category/:name", handleImageResize);

app.post("/fetch-and-store-tokens", fetchAndStoreTokensHandler);

app.all("*", (_: Request, res: Response) => {
  res
    .status(404)
    .set({
      "Cache-Control": MAX_AGE_4_HOURS,
      "CDN-Cache-Control": MAX_AGE_4_HOURS,
    })
    .send("NOT FOUND");
});

app.use(Sentry.Handlers.errorHandler());

const PORT = process.env.PORT || 3000;

const server = app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});

let shuttingDown = false;
const shutdown = (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down gracefully`);
  const forceExit = setTimeout(() => process.exit(1), 5000);
  forceExit.unref();
  server.close(async () => {
    await Promise.allSettled([closeCache(), Sentry.close(2000)]);
    process.exit(0);
  });
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
