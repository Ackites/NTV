// Remote images needing headers: the Image component cannot send headers while sites such as Douban reject an image without a Referer (418).
// Here fetch downloads it with the Referer and turns it into a blob: URL for Image, with the most recent kept in an LRU cache and whatever is pushed out released.
// An image needing no Referer gets its URL back as it is for Image to load and cache itself.

/** At most this many are cached (a poster about 80 KB and a still about 200 KB). */
const MAX_ENTRIES = 150;

/** key → the Promise of a blob: URL, the Map keeping insertion order with the most recently used moved to the end. */
const cache = new Map<string, Promise<string>>();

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
  const loading = download(url, referer);
  loading.catch(() => cache.delete(key));
  cache.set(key, loading);
  evict();
  return loading;
}

async function download(url: string, referer: string): Promise<string> {
  const response = await fetch(url, { headers: { Referer: referer } });
  if (!response.ok) throw new Error(`图片加载失败：HTTP ${response.status}`);
  return URL.createObjectURL(await response.blob());
}

/** Beyond the limit the earliest used is released, without affecting an Image still showing it (the image data goes with the view). */
function evict() {
  while (cache.size > MAX_ENTRIES) {
    const [key, oldest] = cache.entries().next().value as [string, Promise<string>];
    cache.delete(key);
    oldest.then((blobUrl) => URL.revokeObjectURL(blobUrl), () => {});
  }
}
