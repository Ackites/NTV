// Reading a response body with a size limit: the app's own downloads (a plugin, a plugin repository, an image that needs a Referer) stop
// as soon as the body passes their limit and cancel the request, rather than read whatever a server sends up to nsh's last resort limit
// (64 MiB, tools/nsh-patches/0004). Reading a body whole through fetch costs more than its size: on nsh 0.8.0 one of 64 MiB took the
// native heap from 66 to 240 MB, where it stays for the reads that follow.
import { t } from "./i18n";

/** A body larger than the limit given: a declared length over it, or more bytes than that arriving. */
export class TooLargeBody extends Error {
  constructor(readonly limit: number) {
    super(`the response body is larger than ${limit} bytes`);
    this.name = "TooLargeBody";
  }
}

/**
 * The body of `response` as a Blob of its content type, at most `limit` bytes: a declared Content-Length over it is refused before
 * reading, and reading stops at the chunk that passes it, cancelling the rest. Throws TooLargeBody then, or what the read throws.
 */
export async function readAtMost(response: Response, limit: number): Promise<Blob> {
  const type = response.headers.get("content-type") ?? "";
  const body = response.body;
  if (!body) return new Blob([], { type });
  if (Number(response.headers.get("content-length")) > limit) {
    await body.cancel();
    throw new TooLargeBody(limit);
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Blob(chunks, { type });
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new TooLargeBody(limit);
    }
    chunks.push(value);
  }
}

/** Fetches `url` with a timeout, validates HTTP 2xx, and reads at most `limit` bytes. */
export async function fetchLimited(url: string, limit: number, timeoutMs: number): Promise<Blob> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(t("common.http_status", { status: response.status }));
  return readAtMost(response, limit);
}
