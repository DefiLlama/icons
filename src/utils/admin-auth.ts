import { timingSafeEqual } from "crypto";

export const isAuthorizedAdmin = (authorization: string | undefined): boolean => {
  const secret = process.env.ADMIN_AUTH?.trim();
  if (!secret || typeof authorization !== "string") {
    return false;
  }
  const expected = Buffer.from(`Llama ${secret}`, "utf8");
  const provided = Buffer.from(authorization, "utf8");
  if (expected.length !== provided.length) {
    return false;
  }
  return timingSafeEqual(expected, provided);
};
