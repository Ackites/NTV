// The casting panel: opening it searches the LAN for TVs (DLNA), lists the devices and casts on a tap.
// The right of the "设备" section holds a spinner while searching and a search again button afterwards; a device is a full width row of the panel (sharing the title's left margin) with thin dividers between rows.
import { Text, View } from "nsh";
import { castDevices, searchDevices } from "../../store/cast";
import { IconButton, IconTile, ListItem, PanelSection, Separator, Spinner } from "../../ui";

export function CastPanel(props: { onPick: (device: { id: string; name: string }) => void }) {
  searchDevices();
  const d = () => castDevices();
  return (
    <PanelSection
      title={d().devices.length > 0 ? `设备（${d().devices.length}）` : "设备"}
      trailing={
        <If when={!d().searching} else={<Spinner size="sm" />}>
          <IconButton icon="refresh" label="重新搜索" variant="ghost" size="sm" onPress={searchDevices} />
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
        <Text class="px-4 text-[15px] text-muted-foreground">没有找到设备</Text>
      </If>
    </PanelSection>
  );
}
