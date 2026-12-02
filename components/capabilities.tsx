// The look of the plugin capabilities (extension points): an icon and colors per capability, a plugin's icon tile and a row of chips filtering by capability.
// Shared by the plugins page, the plugin repository page and the plugin detail, so one capability looks the same everywhere.
import type { Capability } from "ntv-native";
import { Scroll } from "nsh";
import { capabilityLabel } from "../lib/plugin-source";
import { Chip, type IconName, IconTile, type TileColor } from "../ui";
import { t } from "../lib/i18n";

/** The order the capabilities appear in. */
export const CAPABILITY_ORDER: readonly Capability[] = ["catalog", "source", "resolver", "theme"];

/** The icon and colors of each capability. */
export const CAPABILITY_LOOKS: Record<Capability, { icon: IconName; color: TileColor }> = {
  catalog: { icon: "film", color: "blue" },
  source: { icon: "server", color: "green" },
  resolver: { icon: "bolt", color: "orange" },
  theme: { icon: "sparkles", color: "purple" },
};

/** A plugin's icon tile: one capability uses its icon and colors, several use the generic icon and an `active` of false (not in use) turns it grey. */
export function CapabilityTile(props: { provides: readonly Capability[]; active: boolean }) {
  const look = () =>
    props.provides.length === 1 ? CAPABILITY_LOOKS[props.provides[0]] : { icon: "grid" as IconName, color: "indigo" as TileColor };
  return <IconTile icon={look().icon} color={props.active ? look().color : "gray"} />;
}

/** The capabilities provided, joined the way the language lists things. */
export const capabilityNames = (provides: readonly Capability[]) => provides.map(capabilityLabel).join(t("common.list_separator"));

/** Filtering by capability: "全部" plus the capabilities appearing in the list (none for those no plugin provides). A `value` of null means all. */
export function CapabilityFilter(props: {
  present: readonly Capability[];
  value: Capability | null;
  onChange: (value: Capability | null) => void;
}) {
  const shown = () => CAPABILITY_ORDER.filter((c) => props.present.includes(c));
  return (
    <Scroll horizontal scrollbar={false} class="-mx-4" contentClass="flex-row gap-2 px-4">
      <Chip label={t("common.all")} selected={props.value === null} onPress={() => props.onChange(null)} />
      <Each of={shown()} key={(c) => c}>
        {(c) => <Chip label={capabilityLabel(c())} selected={props.value === c()} onPress={() => props.onChange(c())} />}
      </Each>
    </Scroll>
  );
}
