const BINARY_CACHE_MAGIC = Buffer.from("ICN1");

export type RedisCacheObject = {
  Body: string;
  ContentType: string;
};

export const encodeCacheEntry = (body: Buffer, contentType: string, tag?: string): Buffer => {
  const ctBuf = Buffer.from(contentType, "utf8").subarray(0, 255);
  const tagBuf = tag ? Buffer.from(tag, "utf8").subarray(0, 255) : Buffer.alloc(0);
  const header = Buffer.allocUnsafe(6 + ctBuf.length + tagBuf.length);
  BINARY_CACHE_MAGIC.copy(header, 0);
  header[4] = ctBuf.length;
  header[5] = tagBuf.length;
  ctBuf.copy(header, 6);
  tagBuf.copy(header, 6 + ctBuf.length);
  return Buffer.concat([header, body]);
};

export const decodeCacheEntry = (buf: Buffer): { Body: Buffer; ContentType: string; Tag?: string } => {
  if (
    buf.length >= 6 &&
    buf[0] === BINARY_CACHE_MAGIC[0] &&
    buf[1] === BINARY_CACHE_MAGIC[1] &&
    buf[2] === BINARY_CACHE_MAGIC[2] &&
    buf[3] === BINARY_CACHE_MAGIC[3]
  ) {
    const ctLen = buf[4];
    const tagLen = buf[5];
    const bodyOffset = 6 + ctLen + tagLen;
    if (bodyOffset <= buf.length) {
      const ContentType = buf.toString("utf8", 6, 6 + ctLen);
      const Tag = tagLen > 0 ? buf.toString("utf8", 6 + ctLen, bodyOffset) : undefined;
      return { Body: buf.subarray(bodyOffset), ContentType, Tag };
    }
  }

  // Legacy entries stored JSON-wrapped base64 strings; keep reading them seamlessly.
  const cacheObject: RedisCacheObject = JSON.parse(buf.toString("utf8"));
  return {
    Body: Buffer.from(cacheObject.Body, "base64"),
    ContentType: cacheObject.ContentType,
    Tag: undefined,
  };
};
