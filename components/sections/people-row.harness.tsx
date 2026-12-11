// Headless test harness for PeopleRow: switches between photo-backed (TMDB/Douban/TMDB Addon)
// and photo-less (Cinemeta) presets across dark and light color schemes.
import { mount, setColorScheme, signal, View } from "nsh";
import type { Person } from "ntv-native";
import { Button } from "../../ui";
import { PeopleRow } from "./rows";

const WITH_PHOTOS: readonly Person[] = [
  { name: "Lana Wachowski", role: "Director", avatar: "https://image.tmdb.org/t/p/w185/lana.jpg" },
  { name: "Keanu Reeves", role: "Neo", avatar: "https://image.tmdb.org/t/p/w185/keanu.jpg" },
  { name: "Laurence Fishburne", role: "Morpheus", avatar: null },
];

const PHOTOLESS_CINEMETA: readonly Person[] = [
  { name: "Lana Wachowski", role: "Director", avatar: null },
  { name: "Keanu Reeves", role: null, avatar: null },
  { name: "Carrie-Anne Moss", role: "   ", avatar: "" },
  { name: "Hugo Weaving", role: "Agent Smith", avatar: "   " },
  {
    name: "Maximilian Bartholomew Montgomery-Fitzwilliam III",
    role: "Executive Consulting Producer",
    avatar: null,
  },
];

function PeopleRowHarness() {
  const people = signal<readonly Person[]>(WITH_PHOTOS);

  return (
    <View class="flex-1 bg-background pt-4 gap-4">
      <View class="flex-row flex-wrap gap-2 px-4">
        <Button label="preset-photos" size="sm" onPress={() => people.set(WITH_PHOTOS)} />
        <Button label="preset-cinemeta" size="sm" onPress={() => people.set(PHOTOLESS_CINEMETA)} />
        <Button label="theme-light" size="sm" onPress={() => setColorScheme("light")} />
        <Button label="theme-dark" size="sm" onPress={() => setColorScheme("dark")} />
      </View>
      <PeopleRow title="Cast" people={people()} referer={null} />
    </View>
  );
}

mount(PeopleRowHarness);
