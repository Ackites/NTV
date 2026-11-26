import { Text, View } from "nsh";
import { castDevices, searchDevices } from "../../store/cast";
import { Button, IconTile, ListItem, ListSection, Separator, Spinner } from "../../ui";

export function CastPanel(props: { onPick: (device: { id: string; name: string }) => void }) {
  searchDevices();
  const d = () => castDevices();
  return (
    <View class="gap-4 px-4">
      <If when={d().devices.length > 0}>
        <ListSection title="设备">
          <Each of={d().devices} key={(x) => x.id}>
            {(device, index) => (
              <View>
                <If when={index() > 0}>
                  <Separator inset />
                </If>
                <ListItem
                  title={device().name}
                  leading={<IconTile icon="tv" color="indigo" />}
                  onPress={() => props.onPick(device())}
                />
              </View>
            )}
          </Each>
        </ListSection>
      </If>
      <If when={d().error}>{(error) => <Text class="text-[13px] text-destructive">{error()}</Text>}</If>
      <View class="flex-row items-center gap-3">
        <If
          when={!d().searching}
          else={
            <View class="flex-row items-center gap-2">
              <Spinner />
              <Text class="text-[15px] text-muted-foreground">搜索中</Text>
            </View>
          }
        >
          <Text class="flex-1 text-[15px] text-muted-foreground">{d().devices.length > 0 ? `${d().devices.length} 台设备` : "没有找到设备"}</Text>
          <Button label="重新搜索" icon="refresh" size="sm" variant="secondary" onPress={searchDevices} />
        </If>
      </View>
    </View>
  );
}
