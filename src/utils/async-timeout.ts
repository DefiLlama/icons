export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

export const withTimeout = async <T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> => {
  let timeout: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      reject(new TimeoutError(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
};

export const fetchJsonWithTimeout = async <T>(url: string, timeoutMs: number): Promise<T> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Request failed with ${response.status} for ${url}`);
    }
    return (await response.json()) as T;
  } finally {
    clearTimeout(timeout);
  }
};

export const DEFAULT_MAX_FETCH_BYTES = 10 * 1024 * 1024;

export const fetchBufferWithTimeout = async (
  url: string,
  timeoutMs: number,
  maxBytes = DEFAULT_MAX_FETCH_BYTES,
): Promise<{ buffer: Buffer; contentType: string | null; responseUrl: string; ok: boolean; status: number }> => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, { signal: controller.signal });
    const contentType = response.headers.get("content-type");
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return {
        buffer: Buffer.alloc(0),
        contentType,
        responseUrl: response.url,
        ok: false,
        status: response.status,
      };
    }

    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      return {
        buffer: Buffer.alloc(0),
        contentType,
        responseUrl: response.url,
        ok: false,
        status: 413,
      };
    }

    if (!response.body) {
      const arrayBuffer = await response.arrayBuffer();
      if (arrayBuffer.byteLength > maxBytes) {
        return {
          buffer: Buffer.alloc(0),
          contentType,
          responseUrl: response.url,
          ok: false,
          status: 413,
        };
      }
      return {
        buffer: Buffer.from(arrayBuffer),
        contentType,
        responseUrl: response.url,
        ok: true,
        status: response.status,
      };
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        controller.abort();
        await reader.cancel().catch(() => {});
        return {
          buffer: Buffer.alloc(0),
          contentType,
          responseUrl: response.url,
          ok: false,
          status: 413,
        };
      }
      chunks.push(value);
    }

    return {
      buffer: Buffer.concat(chunks, totalBytes),
      contentType,
      responseUrl: response.url,
      ok: true,
      status: response.status,
    };
  } finally {
    clearTimeout(timeout);
  }
};
