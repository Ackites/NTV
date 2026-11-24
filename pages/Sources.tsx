import { Scroll, View } from "nsh";
import { NavPage } from "nsh/base";
import { nav } from "../nav";
import { allSources, currentSource, removeSource, selectSource, type Source } from "../store/sources";
import { Badge, Button, confirm, Empty, Icon, IconButton, ListItem, ListSection, PageHeader, Separator } from "../ui";

export function Sources() {
  const add = () => nav.push({ name: "source-add" });
  const remove = async (source: Source) => {
    const ok = await confirm({
      title: `删除“${source.name}”？`,
      description: "删除后需要重新添加。",
      confirmLabel: "删除",
      destructive: true,
    });
    if (ok) removeSource(source.id);
  };
  const isCurrent = (source: Source) => currentSource()?.id === source.id;

  return (
    <NavPage
      title="资源站"
      header={
        <PageHeader
          title="资源站"
          onBack={() => nav.pop()}
          trailing={<IconButton icon="plus" label="添加资源站" onPress={add} />}
        />
      }
      headerRight={<IconButton icon="plus" label="添加资源站" onPress={add} />}
    >
      <View class="flex-1 bg-background">
        <If
          when={allSources().length > 0}
          else={
            <Empty
              icon="server"
              title="资源站列表为空"
              description="添加苹果 CMS V10 采集接口，例如 https://…/api.php/provide/vod/"
              class="flex-1"
            >
              <Button label="添加资源站" icon="plus" onPress={add} />
            </Empty>
          }
        >
          <Scroll class="flex-1">
            <View class="p-4 pb-[env(safe-area-inset-bottom)]">
              <ListSection title="点按设为当前源">
                <Each of={allSources()} key={(s) => s.id}>
                  {(source, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Separator inset />
                      </If>
                      <ListItem
                        title={source().name}
                        subtitle={source().api}
                        leading={<Icon name="server" tone={isCurrent(source()) ? "primary" : "muted"} />}
                        trailing={
                          <View class="flex-row items-center gap-1">
                            <If when={isCurrent(source())}>
                              <Badge label="当前" variant="primary" />
                            </If>
                            <IconButton icon="trash" label={`删除${source().name}`} onPress={() => remove(source())} />
                          </View>
                        }
                        onPress={() => selectSource(source().id)}
                      />
                    </View>
                  )}
                </Each>
              </ListSection>
            </View>
          </Scroll>
        </If>
      </View>
    </NavPage>
  );
}
