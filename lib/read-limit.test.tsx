// Unit tests for reading a response body with a size limit: within the limit it is read whole, past it the read stops and the body is
// cancelled, and a declared length past it is refused before reading.
import { expect, test } from "nsh/test";
import { readAtMost, TooLargeBody } from "./read-limit";

/** A body that never ends, in 1 KiB chunks, counting what was pulled and whether it was cancelled. */
function endless() {
  const seen = { pulls: 0, cancelled: false };
  const chunk = new Uint8Array(1024).fill(120);
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      seen.pulls++;
      controller.enqueue(chunk);
    },
    cancel() {
      seen.cancelled = true;
    },
  });
  return { stream, seen };
}

test("a body within the limit is read whole, with its type", async () => {
  const body = await readAtMost(new Response("hello", { headers: { "content-type": "text/plain" } }), 5);
  expect(await body.text()).toBe("hello");
  expect(body.type).toBe("text/plain");
  expect(await (await readAtMost(new Response(null), 0)).text()).toBe("");
});

test("a body past the limit stops the read at once and cancels it", async () => {
  const { stream, seen } = endless();
  await expect(readAtMost(new Response(stream), 4096)).rejects.toThrow(TooLargeBody);
  expect(seen.cancelled).toBe(true);
  // 4 KiB fit, the fifth chunk passes the limit; the stream may have one more queued ahead
  expect(seen.pulls).toBeLessThanOrEqual(6);
});

test("a declared length past the limit is refused before the body is read", async () => {
  const { stream, seen } = endless();
  await expect(readAtMost(new Response(stream, { headers: { "content-length": "1000000" } }), 4096)).rejects.toThrow(TooLargeBody);
  expect(seen.cancelled).toBe(true);
  // A stream asks for its first chunk as it is made, before anyone reads
  expect(seen.pulls).toBeLessThanOrEqual(1);
});
