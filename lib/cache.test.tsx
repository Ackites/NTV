// Unit tests for GenerationalCache and AsyncTtlCache (coalescing, TTL expiry, error non-caching, ref-counted AbortSignal cancellation).
import { expect, test } from "nsh/test";
import { AsyncTtlCache, GenerationalCache } from "./cache";

test("GenerationalCache: promotes hot hits from previous generation and bounds total size", () => {
  const cache = new GenerationalCache<string, number>(2);
  cache.set("a", 1);
  cache.set("b", 2);
  // Adding "c" rotates curr -> prev
  cache.set("c", 3);
  // Accessing "a" promotes it from prev to curr
  expect(cache.get("a")).toBe(1);
  // Adding "d" rotates curr (["c", "a"]) -> prev, dropping "b"
  cache.set("d", 4);
  expect(cache.get("b")).toBe(undefined);
  expect(cache.get("a")).toBe(1);
  expect(cache.get("c")).toBe(3);
  expect(cache.get("d")).toBe(4);
});

test("AsyncTtlCache: coalesces concurrent loads, caches fresh hits, never caches errors, and honors bypass", async () => {
  const cache = new AsyncTtlCache<string>(8, 5000);
  let calls = 0;
  let shouldFail = false;
  const loader = async () => {
    const n = ++calls;
    await new Promise((r) => setTimeout(r, 10));
    if (shouldFail) throw new Error(`boom-${n}`);
    return `val-${n}`;
  };

  // Concurrent callers coalesce into 1 load
  const [r1, r2, r3] = await Promise.all([
    cache.getOrLoad("k1", loader),
    cache.getOrLoad("k1", loader),
    cache.getOrLoad("k1", loader),
  ]);
  expect([r1, r2, r3]).toEqual(["val-1", "val-1", "val-1"]);
  expect(calls).toBe(1);

  // Subsequent hit served from TTL cache
  expect(await cache.getOrLoad("k1", loader)).toBe("val-1");
  expect(calls).toBe(1);

  // Bypass forces a fresh load and updates the cache
  expect(await cache.getOrLoad("k1", loader, { bypass: true })).toBe("val-2");
  expect(calls).toBe(2);
  expect(await cache.getOrLoad("k1", loader)).toBe("val-2");

  // Errors are never cached
  shouldFail = true;
  await expect(cache.getOrLoad("k-err", loader)).rejects.toThrow("boom-3");
  shouldFail = false;
  expect(await cache.getOrLoad("k-err", loader)).toBe("val-4");
  expect(calls).toBe(4);
});

test("AsyncTtlCache: aborting one coalesced caller keeps shared load alive; aborting all cancels underlying load", async () => {
  const cache = new AsyncTtlCache<string>(8, 5000);
  let innerAborted = false;
  const load = (sig: AbortSignal) =>
    new Promise<string>((resolve, reject) => {
      sig.addEventListener("abort", () => {
        innerAborted = true;
        reject(new Error("inner aborted"));
      });
      setTimeout(() => resolve("ok"), 25);
    });

  // Two callers share one load; first aborts, second still succeeds
  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = cache.getOrLoad("shared", load, { signal: c1.signal });
  const p2 = cache.getOrLoad("shared", load, { signal: c2.signal });
  c1.abort();
  await expect(p1).rejects.toThrow("Aborted");
  expect(innerAborted).toBe(false);
  expect(await p2).toBe("ok");

  // Lone caller aborts -> underlying load aborts immediately
  innerAborted = false;
  const c3 = new AbortController();
  const p3 = cache.getOrLoad("solo", load, { signal: c3.signal });
  c3.abort();
  await expect(p3).rejects.toThrow("Aborted");
  expect(innerAborted).toBe(true);
});
