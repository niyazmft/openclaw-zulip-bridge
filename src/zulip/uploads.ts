import path from "node:path";

export function normalizeZulipEmojiName(raw?: string | null): string {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) {
    return "";
  }
  return trimmed.replace(/^:+|:+$/g, "");
}

export function extractZulipUploadUrls(html: string, baseUrl: string): string[] {
  if (!html || !html.includes('/user_uploads/')) {
    return [];
  }
  let baseOrigin = "";
  try {
    baseOrigin = new URL(baseUrl).origin;
  } catch {
    baseOrigin = "";
  }
  const matches = html.matchAll(
    /(?:https?:\/\/[^\s"'<>)]+)?\/user_uploads\/\d+\/[a-zA-Z0-9_-]+\/[^\s"'<>)]+/g,
  );
  const urls = new Set<string>();
  for (const match of matches) {
    const raw = match[0];
    try {
      const absolute = new URL(raw, baseUrl);
      if (baseOrigin && absolute.origin !== baseOrigin) continue;
      if (!absolute.pathname.includes("/user_uploads/")) continue;
      urls.add(absolute.toString());
    } catch {
      // ignore malformed URLs
    }
  }
  return Array.from(urls);
}

function resolveFilename(url: string, contentDisposition?: string | null): string {
  let filename = "";
  if (contentDisposition) {
    const encodedMatch = contentDisposition.match(/filename\*=UTF-8''([^;]+)/i);
    if (encodedMatch?.[1]) {
      filename = decodeURIComponent(encodedMatch[1]);
    } else {
      const match = contentDisposition.match(/filename="?([^";]+)"?/i);
      if (match?.[1]) {
        filename = match[1];
      }
    }
  }

  if (!filename) {
    try {
      const parsed = new URL(url);
      const base = path.basename(parsed.pathname);
      if (base) {
        filename = base;
      }
    } catch {
      // ignore
    }
  }

  if (!filename) {
    filename = "upload.bin";
  }

  return path.basename(filename);
}

/** Request budget for an inbound upload download (matches the sibling's 30s). */
const DOWNLOAD_TIMEOUT_MS = 30_000;

/**
 * Read a response body with a hard byte cap.
 *
 * A `Content-Length` check is not enough: a chunked response (or a lying
 * header) otherwise buffers the whole body before the post-hoc size test
 * (#405). The reader stops at the cap and cancels the rest of the stream.
 */
async function readBodyWithCap(res: Response, maxBytes: number): Promise<Buffer> {
  const body = res.body;
  if (!body) {
    const buffer = Buffer.from(await res.arrayBuffer());
    if (buffer.length > maxBytes) {
      throw new Error(`Zulip upload exceeds max size (${buffer.length} > ${maxBytes})`);
    }
    return buffer;
  }
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`Zulip upload exceeds max size (> ${maxBytes})`);
      }
      chunks.push(Buffer.from(value));
    }
  } catch (err) {
    const name = (err as Error)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw new Error(
        `Zulip upload download timed out after ${DOWNLOAD_TIMEOUT_MS}ms`,
      );
    }
    throw err;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released/cancelled.
    }
  }
  return Buffer.concat(chunks, total);
}

export async function downloadZulipUpload(
  url: string,
  baseUrl: string,
  authHeader: string,
  maxBytes: number,
): Promise<{ buffer: Buffer; contentType: string; filename: string }> {
  const baseOrigin = new URL(baseUrl).origin;
  const target = new URL(url);
  if (target.origin !== baseOrigin || !target.pathname.includes("/user_uploads/")) {
    throw new Error("Refusing to download Zulip upload from non-Zulip origin");
  }
  // Security: the origin pin above only covers the URL we were given — a
  // redirect is resolved by the HTTP client *after* that check, so following one
  // defeats it entirely (#341). `redirect: "manual"` returns the 3xx response
  // instead of hopping, and it is refused explicitly below. The timeout keeps a
  // slow-loris realm from holding the turn open forever.
  let res: Response;
  try {
    res = await fetch(url, {
      headers: {
        Authorization: `Basic ${authHeader}`,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
  } catch (err) {
    const name = (err as Error)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw new Error(
        `Zulip upload download timed out after ${DOWNLOAD_TIMEOUT_MS}ms`,
      );
    }
    throw err;
  }
  if (res.status >= 300 && res.status < 400) {
    throw new Error(
      `Refusing to download Zulip upload: the realm answered ${res.status} (redirects are not followed)`,
    );
  }
  if (!res.ok) {
    throw new Error(`Zulip upload download failed: ${res.status} ${res.statusText}`);
  }
  const contentLength = res.headers.get("content-length");
  if (contentLength) {
    const length = Number(contentLength);
    if (!Number.isNaN(length) && length > maxBytes) {
      throw new Error(`Zulip upload exceeds max size (${length} > ${maxBytes})`);
    }
  }
  // Stream the body and stop at the cap. `arrayBuffer()` buffered the whole
  // response before the size check, so a chunked response without a usable
  // Content-Length could allocate far past `maxBytes` (#405 finding).
  const buffer = await readBodyWithCap(res, maxBytes);
  const contentType = res.headers.get("content-type") ?? "application/octet-stream";
  const filename = resolveFilename(url, res.headers.get("content-disposition"));
  return { buffer, contentType, filename };
}
