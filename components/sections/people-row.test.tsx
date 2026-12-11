// Unit and headless UI tests for PeopleRow: verifies avatar-card preservation when photos are
// present, compact theme-tokenized chips with zero avatar placeholders when all people are
// photo-less (e.g. Cinemeta), role formatting, theme reactivity, and viewport bounds.
import { expect, open, test } from "nsh/test";
import type { MediaDetail, Person } from "ntv-native";
import { creditsOf, hasPeopleAvatars } from "./rows";

const HARNESS = "./people-row.harness.tsx";

test("hasPeopleAvatars detects non-empty avatar URLs accurately", () => {
  expect(hasPeopleAvatars([])).toBe(false);
  expect(
    hasPeopleAvatars([
      { name: "A", role: null, avatar: null },
      { name: "B", role: "Director", avatar: "" },
      { name: "C", role: "Actor", avatar: "   " },
    ]),
  ).toBe(false);
  expect(
    hasPeopleAvatars([
      { name: "A", role: null, avatar: null },
      { name: "B", role: "Neo", avatar: "https://image.tmdb.org/t/p/w185/keanu.jpg" },
    ]),
  ).toBe(true);
});

test("creditsOf preserves explicit crew roles/avatars and fills fallback director label", () => {
  const detail = {
    directors: [
      { name: "Lana Wachowski", role: null, avatar: null },
      { name: "Joel Silver", role: "Producer", avatar: "https://cdn.example/joel.jpg" },
    ],
    cast: [{ name: "Keanu Reeves", role: "Neo", avatar: "https://image.tmdb.org/t/p/w185/keanu.jpg" }],
  } as unknown as MediaDetail;

  const people: Person[] = creditsOf(detail);
  expect(people.length).toBe(3);
  expect(people[0].name).toBe("Lana Wachowski");
  expect(people[0].role).not.toBeNull();
  expect(people[1]).toEqual({ name: "Joel Silver", role: "Producer", avatar: "https://cdn.example/joel.jpg" });
  expect(people[2]).toEqual({ name: "Keanu Reeves", role: "Neo", avatar: "https://image.tmdb.org/t/p/w185/keanu.jpg" });
});

test("PeopleRow renders avatar cards with photos and compact theme-tokenized chips when photo-less", async () => {
  const app = await open(HARNESS, { width: 390, height: 844, colorScheme: "dark", locale: "en-US" });
  await app.waitFor("Keanu Reeves");

  // Photo-backed mode: preserves horizontal avatar-card layout (even with a mixed photo-less item).
  expect(app.shows("id:people-avatars")).toBe(true);
  expect(app.shows("id:people-chips")).toBe(false);
  expect(app.shows("id:people-avatar-0")).toBe(true);
  expect(app.shows("id:people-avatar-1")).toBe(true);
  expect(app.shows("id:people-avatar-2")).toBe(true);
  expect(app.shows("id:people-chip-0")).toBe(false);

  const textsWithPhotos = app.texts();
  expect(textsWithPhotos).toContain("Cast");
  expect(textsWithPhotos).toContain("Lana Wachowski");
  expect(textsWithPhotos).toContain("Director");
  expect(textsWithPhotos).toContain("Keanu Reeves");
  expect(textsWithPhotos).toContain("Neo");
  expect(textsWithPhotos).toContain("Laurence Fishburne");

  // Switch to photo-less Cinemeta preset: renders compact wrapped chips with zero avatar placeholders.
  await app.press("preset-cinemeta");
  await app.waitFor("Carrie-Anne Moss");

  expect(app.shows("id:people-chips")).toBe(true);
  expect(app.shows("id:people-avatars")).toBe(false);
  expect(app.shows("id:people-avatar-0")).toBe(false);
  expect(app.shows("id:people-chip-0")).toBe(true);
  expect(app.shows("id:people-chip-1")).toBe(true);
  expect(app.shows("id:people-chip-2")).toBe(true);
  expect(app.shows("id:people-chip-3")).toBe(true);
  expect(app.shows("id:people-chip-4")).toBe(true);

  const textsPhotoless = app.texts();
  expect(textsPhotoless).toContain("Lana Wachowski");
  expect(textsPhotoless).toContain("· Director");
  expect(textsPhotoless).toContain("Keanu Reeves");
  expect(textsPhotoless).toContain("Carrie-Anne Moss");
  expect(textsPhotoless).toContain("Hugo Weaving");
  expect(textsPhotoless).toContain("· Agent Smith");
  // Blank/null roles must never render a dangling separator.
  expect(textsPhotoless).not.toContain("· ");
  expect(textsPhotoless).not.toContain("·");

  // Theme tokens resolve properly in dark mode and react dynamically in light mode.
  expect(app.spanStyle("text:Lana Wachowski").color).toBe("#ffffffff");
  expect(app.spanStyle("text:· Director").color).toBe("#8e8e93ff");

  await app.press("theme-light");
  await app.waitUntil(() => app.spanStyle("text:Lana Wachowski").color === "#000000ff");
  expect(app.spanStyle("text:· Director").color).toBe("#6e6e73ff");

  // Every chip stays strictly inside the 390pt viewport width (including long name + role).
  for (let i = 0; i < 5; i++) {
    const box = app.layout(`id:people-chip-${i}`);
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    expect(box!.height).toBeGreaterThan(0);
    expect(box!.height).toBeLessThan(60);
  }

  // Switching back to photo-backed preset restores avatar cards cleanly.
  await app.press("preset-photos");
  await app.waitUntil(() => app.shows("id:people-avatars"));
  expect(app.shows("id:people-chips")).toBe(false);
});
