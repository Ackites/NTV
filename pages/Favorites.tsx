import { List, View } from "nsh";
import { nav, openMedia } from "../nav";
import { allFavorites, clearFavorites, removeFavorite } from "../store/favorites";
import { refererFor } from "../store/library";
import { Artwork, Card, confirm, Empty, IconButton, ListItem, Page } from "../ui";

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
          keyExtractor={(e) => `${e.media.ext}|${e.media.id}`}
          estimatedItemSize={104}
          class="flex-1"
          contentClass="gap-2 p-4 pb-[env(safe-area-inset-bottom)]"
          empty={<Empty icon="star" title="还没有收藏" description="在影视详情页点右上角的星标即可收藏" />}
        >
          {/* 单元格会被复用：在用到的地方读 entry()，不在这里存状态 */}
          {(entry) => (
            <Card>
              <ListItem
                title={entry().media.title}
                subtitle={[entry().media.year, entry().media.rating ? entry().media.rating!.toFixed(1) : null].filter(Boolean).join(" · ") || undefined}
                leading={
                  <Artwork
                    src={entry().media.poster}
                    referer={refererFor(entry().media.ext)}
                    ratio={2 / 3}
                    class="w-12 rounded-[6px]"
                  />
                }
                trailing={
                  <IconButton
                    icon="trash"
                    label={`取消收藏${entry().media.title}`}
                    onPress={() => removeFavorite(entry().media)}
                  />
                }
                onPress={() => openMedia(entry().media.ext, entry().media)}
              />
            </Card>
          )}
        </List>
      </View>
    </Page>
  );
}
