// Unit tests for remote-image: 4xx non-retry, slot release before backoff, and AbortSignal cancellation for queued/shared requests.
import { expect, test } from "nsh/test";
import { imageSource } from "./remote-image";

test("remote-image: 404 is not retried and AbortSignal cancels queued requests without consuming fetch slots", async () => {
  const origFetch = globalThis.fetch;
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;

  const fetchedUrls: string[] = [];
  let blobSeq = 0;
  (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    fetchedUrls.push(url);
    await new Promise<void>((resolve, reject) => {
      const id = setTimeout(resolve, 15);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(id);
        reject(new Error("Aborted"));
      });
    });
    if (url.includes("404")) return new Response("missing", { status: 404 });
    return new Response("img-bytes", { status: 200, headers: { "content-type": "image/jpeg" } });
  }) as typeof fetch;
  URL.createObjectURL = () => `blob:test-${++blobSeq}`;
  URL.revokeObjectURL = () => {};

  try {
    // 1. HTTP 404 should fail on first attempt with no retry
    await expect(imageSource("https://img.test/404-a.jpg", "https://ref.test/")).rejects.toThrow("HTTP 404");
    expect(fetchedUrls.filter((u) => u.includes("404-a.jpg")).length).toBe(1);

    // 2. Fill all 6 concurrency slots, then queue a 7th image and abort it before a slot frees
    const busy = Array.from({ length: 6 }, (_, i) => imageSource(`https://img.test/busy-${i}.jpg`, "https://ref.test/"));
    const queuedAbort = new AbortController();
    const queuedPromise = imageSource("https://img.test/queued-cancelled.jpg", "https://ref.test/", queuedAbort.signal);
    queuedAbort.abort();
    await expect(queuedPromise).rejects.toThrow("Aborted");
    await Promise.all(busy);
    expect(fetchedUrls.includes("https://img.test/queued-cancelled.jpg")).toBe(false);

    // 3. Shared callers: aborting one caller does not cancel the fetch for the other caller
    const a1 = new AbortController();
    const a2 = new AbortController();
    const s1 = imageSource("https://img.test/shared.jpg", "https://ref.test/", a1.signal);
    const s2 = imageSource("https://img.test/shared.jpg", "https://ref.test/", a2.signal);
    a1.abort();
    await expect(s1).rejects.toThrow("Aborted");
    expect(await s2).toContain("blob:test-");
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = origFetch;
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }
});

test("remote-image: evict() never revokes an in-flight entry still awaited by a caller", async () => {
  const origFetch = globalThis.fetch;
  const origCreate = URL.createObjectURL;
  const origRevoke = URL.revokeObjectURL;

  const revoked = new Set<string>();
  let blobSeq = 0;
  let releaseSlow!: () => void;
  const slowGate = new Promise<void>((r) => {
    releaseSlow = r;
  });

  (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (input: string | URL) => {
    const url = String(input);
    if (url.includes("slow-inflight")) {
      await slowGate;
      return new Response("slow-bytes", { status: 200, headers: { "content-type": "image/jpeg" } });
    }
    return new Response("fast-bytes", { status: 200, headers: { "content-type": "image/jpeg" } });
  }) as typeof fetch;
  URL.createObjectURL = () => `blob:evict-${++blobSeq}`;
  URL.revokeObjectURL = (u) => {
    revoked.add(u);
  };

  try {
    // Start 1 slow in-flight download first (making it the oldest Map entry), then saturate MAX_ENTRIES (300) with fast settled downloads
    const slowPromise = imageSource("https://img.test/slow-inflight.jpg", "https://ref.test/");
    for (let i = 0; i < 310; i++) {
      await imageSource(`https://img.test/fill-${i}.jpg`, "https://ref.test/");
    }
    releaseSlow();
    const slowUrl = await slowPromise;
    // The slow entry must NOT have been evicted & revoked before being returned to its awaiting caller
    expect(revoked.has(slowUrl)).toBe(false);
    // Settled entries past MAX_ENTRIES were evicted normally
    expect(revoked.size).toBeGreaterThan(0);
  } finally {
    (globalThis as unknown as { fetch: typeof fetch }).fetch = origFetch;
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
  }
});
