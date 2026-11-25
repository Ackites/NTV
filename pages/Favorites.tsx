import { Image, List, View } from "nsh";
import { nav } from "../nav";
import { allFavorites, clearFavorites, removeFavorite } from "../store/favorites";
import { Card, confirm, Empty, IconButton, ListItem, Page } from "../ui";

export function Favorites() {
  const clear = async () => {
    const ok = await confirm({ title: "清空收藏？", confirmLabel: "清空", destructive: true });
    if (ok) clearFavorites();
  };
  const clearButton = () => (
    <If when={allFavorites().length > 0}>
      <IconButton icon="trash" variant="glass" label="清空收藏" onPress={clear} />
    </If>
  );

  return (
    <Page title="收藏" onBack={() => nav.pop()} actions={clearButton()}>
      <View class="flex-1">
        <List
          each={allFavorites()}
          keyExtractor={(f) => `${f.api}|${f.vodId}`}
          estimatedItemSize={104}
          class="flex-1"
          contentClass="gap-2 p-4 pb-[env(safe-area-inset-bottom)]"
          empty={<Empty icon="star" title="还没有收藏" description="在影片详情页点星标即可收藏" />}
        >
          {/* 单元格会被复用：在用到的地方读 fav()，不在这里存状态 */}
          {(fav) => (
            <Card>
              <ListItem
                title={fav().name}
                subtitle={fav().remarks ?? undefined}
                leading={
                  <View class="w-12 overflow-hidden rounded-(--radius) bg-muted" style={{ aspectRatio: 2 / 3 }}>
                    <If when={fav().pic}>
                      {(pic) => <Image src={pic()} class="size-full" style={{ objectFit: "cover" }} />}
                    </If>
                  </View>
                }
                trailing={
                  <IconButton
                    icon="trash"
                    label={`取消收藏${fav().name}`}
                    onPress={() => removeFavorite(fav().api, fav().vodId)}
                  />
                }
                onPress={() => nav.push({ name: "detail", api: fav().api, id: fav().vodId, title: fav().name })}
              />
            </Card>
          )}
        </List>
      </View>
    </Page>
  );
}
