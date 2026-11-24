import { resource, Scroll, signal, Text, View } from "nsh";
import { Catalog } from "ntv-native";
import { errorMessage } from "../lib/error";
import { nav } from "../nav";
import { currentSource, sourcesLoaded } from "../store/sources";
import { Button, Chip, Empty, Icon, Spinner } from "../ui";

export function Home() {
  const categories = resource(
    () => currentSource()?.api,
    (api) => Catalog.categories(api),
  );
  const topLevel = () => (categories() ?? []).filter((c) => !c.parentId);
  const category = signal<string | null>(null);

  return (
    <If
      when={sourcesLoaded()}
      else={
        <View class="flex-1 items-center justify-center">
          <Spinner />
        </View>
      }
    >
      <If
        when={currentSource()}
        else={
          <Empty icon="film" title="还没有添加资源站" description="添加一个苹果 CMS 采集接口后即可浏览影片" class="flex-1">
            <Button label="添加资源站" icon="plus" onPress={() => nav.push({ name: "source-add" })} />
          </Empty>
        }
      >
        {(source) => (
          <Scroll class="flex-1">
            <View class="gap-4 p-4">
              <View class="flex-row items-center gap-2">
                <Icon name="server" size="sm" tone="muted" />
                <Text class="flex-1 text-sm text-muted-foreground line-clamp-1">{source().name}</Text>
              </View>
              <If when={categories.error()}>
                {(error) => (
                  <Empty icon="alert" title="加载失败" description={errorMessage(error())}>
                    <Button label="重试" icon="refresh" variant="secondary" onPress={() => categories.refetch()} />
                  </Empty>
                )}
              </If>
              <If when={categories.state() === "pending"}>
                <View class="items-center p-8">
                  <Spinner />
                </View>
              </If>
              <If when={topLevel().length > 0}>
                <Text class="text-base font-semibold text-foreground">分类</Text>
                <View class="flex-row flex-wrap gap-2">
                  <Each of={topLevel()} key={(c) => c.id}>
                    {(c) => (
                      <Chip
                        label={c().name}
                        selected={category() === c().id}
                        onPress={() => category.set(category() === c().id ? null : c().id)}
                      />
                    )}
                  </Each>
                </View>
                <Text class="text-sm text-muted-foreground">影片列表将在下一步提供。</Text>
              </If>
            </View>
          </Scroll>
        )}
      </If>
    </If>
  );
}
