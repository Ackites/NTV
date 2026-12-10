// The casting panel: searches the LAN for TVs (DLNA), lists discovered devices and casts on a tap.
import { Text } from "nsh";
import { t } from "../../lib/i18n";
import { castDevices, searchDevices } from "../../store/cast";
import { DividedList, IconButton, IconTile, ListItem, PanelSection, Spinner } from "../../ui";

export function CastPanel(props: { onPick: (device: { id: string; name: string }) => void }) {
  searchDevices();
  const d = () => castDevices();
  return (
    <PanelSection
      title={d().devices.length > 0 ? t("cast.devices_count", { count: d().devices.length }) : t("cast.devices")}
      trailing={
        <If when={!d().searching} else={<Spinner size="sm" />}>
          <IconButton icon="refresh" label={t("cast.search_again")} variant="ghost" size="sm" onPress={searchDevices} />
        </If>
      }
    >
      <DividedList each={d().devices} key={(x) => x.id} inset>
        {(device) => (
          <ListItem
            title={device().name}
            leading={<IconTile icon="tv" color="indigo" />}
            chevron={false}
            onPress={() => props.onPick(device())}
          />
        )}
      </DividedList>
      <If when={d().error}>{(error) => <Text class="px-4 text-[13px] text-destructive">{error()}</Text>}</If>
      <If when={!d().searching && !d().error && d().devices.length === 0}>
        <Text class="px-4 text-[15px] text-muted-foreground">{t("cast.no_devices")}</Text>
      </If>
    </PanelSection>
  );
}
