// The casting panel: opening it searches the LAN for TVs (DLNA), lists the devices and casts on a tap.
// The right of the "设备" section holds a spinner while searching and a search again button afterwards; a device is a full width row of the panel (sharing the title's left margin) with thin dividers between rows.
import { Text, View } from "nsh";
import { castDevices, searchDevices } from "../../store/cast";
import { IconButton, IconTile, ListItem, PanelSection, Separator, Spinner } from "../../ui";
import { t } from "../../lib/i18n";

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
      <Each of={d().devices} key={(x) => x.id}>
        {(device, index) => (
          <View>
            <If when={index() > 0}>
              <Separator inset />
            </If>
            <ListItem
              title={device().name}
              leading={<IconTile icon="tv" color="indigo" />}
              chevron={false}
              onPress={() => props.onPick(device())}
            />
          </View>
        )}
      </Each>
      <If when={d().error}>{(error) => <Text class="px-4 text-[13px] text-destructive">{error()}</Text>}</If>
      <If when={!d().searching && !d().error && d().devices.length === 0}>
        <Text class="px-4 text-[15px] text-muted-foreground">{t("cast.no_devices")}</Text>
      </If>
    </PanelSection>
  );
}
