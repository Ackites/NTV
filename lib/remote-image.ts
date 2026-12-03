// Remote images needing headers: the Image component cannot send headers while sites such as Douban reject an image without a Referer (418).
// Here fetch downloads it with the Referer and turns it into a blob: URL for Image, with the most recent kept in an LRU cache and whatever is pushed out released.
// The home page asks for hundreds of images at once: at most MAX_CONCURRENT download together and the rest queue (image sites are sensitive to concurrency and refuse a stampede).
// An image needing no Referer gets its URL back as it is for Image to load and cache itself.
// A download stops at MAX_BYTES (lib/read-limit): an image URL comes from a site's data, and an endless one must not fill the memory.
import { readAtMost, TooLargeBody } from "./read-limit";

/** At most this many are cached (a poster about 80 KB and a still about 200 KB). */
const MAX_ENTRIES = 300;

/** The concurrent download limit. */
const MAX_CONCURRENT = 6;

/** The largest image downloaded here (bytes): a poster is about 80 KB and a still a few hundred, so anything near this is no picture to show. */
const MAX_BYTES = 16 * 1024 * 1024;

/** The retry count and interval (ms) after a failure. */
const RETRIES = 1;
const RETRY_DELAY = 800;

/** key → the Promise of a blob: URL, the Map keeping insertion order with the most recently used moved to the end. */
const cache = new Map<string, Promise<string>>();

/** The downloads running and the queued tasks. */
let active = 0;
const queue: (() => void)[] = [];

/** Returns a URL Image can use directly (`url` itself with an empty `referer`), rejecting on a failed download (which is not cached). */
export function imageSource(url: string, referer?: string | null): Promise<string> {
  if (!referer) return Promise.resolve(url);
  const key = `${referer}\n${url}`;
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const loading = limited(() => download(url, referer, RETRIES));
  loading.catch((e) => {
    cache.delete(key);
    console.warn(`loading the image failed: ${url}`, String(e));
  });
  cache.set(key, loading);
  evict();
  return loading;
}

/** Runs `task` within the concurrency limit. */
function limited<T>(task: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const start = () => {
      active++;
      task()
        .then(resolve, reject)
        .finally(() => {
          active--;
          queue.shift()?.();
        });
    };
    if (active < MAX_CONCURRENT) start();
    else queue.push(start);
  });
}

async function download(url: string, referer: string, retries: number): Promise<string> {
  try {
    const response = await fetch(url, { headers: { Referer: referer } });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return URL.createObjectURL(await readAtMost(response, MAX_BYTES));
  } catch (e) {
    // An oversized image would be as large again
    if (retries <= 0 || e instanceof TooLargeBody) throw e;
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY));
    return download(url, referer, retries - 1);
  }
}

/** Beyond the limit the earliest used is released, without affecting an Image still showing it (the image data goes with the view). */
function evict() {
  while (cache.size > MAX_ENTRIES) {
    const [key, oldest] = cache.entries().next().value as [string, Promise<string>];
    cache.delete(key);
    oldest.then((blobUrl) => URL.revokeObjectURL(blobUrl), () => {});
  }
}
