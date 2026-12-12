// Library folders: roots picked per source, grouped in add order with title counts, scan spinners, errors, per-root scrape toggle, and removal.
// Disabled sources stay listed with a disabled label (not scanned, their films hidden); removing a child root hands its films to any containing ancestor root.
import { computed, Text, View } from "nsh";
import { t, tn } from "../lib/i18n";
import { removeLibraryRoot, scanFailure, scanLibrary, scanning, scanningRoot, scrapePending } from "../lib/library/scan";
import { nav } from "../nav";
import { instanceById } from "../store/instances";
import { isLibraryRootScrapeEnabled, type LibraryRoot, libraryRoots, setLibraryRootScrape } from "../store/library";
import { rootEntryCount } from "../store/library-index";
import { Badge, Button, Centered, confirm, DividedList, Empty, IconButton, IconTile, ListItem, ListSection, Page, PageBody, Spinner, Toggle } from "../ui";

export function LibraryFolders() {
  const add = () => nav.push({ name: "library-pick" });
  const groups = computed(() => {
    const map = new Map<string, LibraryRoot[]>();
    for (const r of libraryRoots()) {
      const list = map.get(r.instance) ?? [];
      list.push(r);
      map.set(r.instance, list);
    }
    return [...map.entries()].map(([instance, roots]) => ({ instance, roots }));
  });
  const remove = async (r: LibraryRoot) => {
    const ok = await confirm({ title: t("library.remove_confirm", { name: r.name }), confirmLabel: t("common.remove"), destructive: true });
    if (ok) removeLibraryRoot(r);
  };

  return (
    <Page
      title={t("library.folders")}
      onBack={() => nav.pop()}
      actions={
        <If when={groups().length > 0}>
          <IconButton icon="plus" label={t("library.add_folder")} variant="toolbar" onPress={add} />
        </If>
      }
    >
      <If
        when={libraryRoots().length > 0}
        else={
          <Centered>
            <Empty icon="folder" title={t("library.no_folders")}>
              <Button label={t("library.add_folder")} icon="plus" onPress={add} />
            </Empty>
          </Centered>
        }
      >
        <PageBody>
          <Each of={groups()} key={(g) => g.instance}>
            {(group) => {
              const title = () => {
                const inst = instanceById(group().instance);
                const name = inst?.name ?? group().instance;
                return inst?.enabled === false ? t("library.disabled_source", { name }) : name;
              };
              return (
                <ListSection title={title()}>
                  <DividedList each={group().roots} key={(r) => r.path} inset>
                    {(root) => (
                      <View>
                        <ListItem
                          title={root().name}
                          subtitle={scanFailure(root()) ?? undefined}
                          leading={<IconTile icon="folder" color="blue" />}
                          trailing={
                            <View class="flex-row items-center gap-2">
                              <If when={!scanningRoot(root())} else={<Spinner size="sm" />}>
                                <Badge label={tn("mine.titles", rootEntryCount(root()))} />
                              </If>
                              <IconButton
                                icon="trash"
                                label={t("common.remove_label", { name: root().name })}
                                size="sm"
                                onPress={() => void remove(root())}
                              />
                            </View>
                          }
                        />
                        <View class="flex-row items-center justify-between gap-3 pb-3 pl-[60px] pr-4">
                          <Text class="text-[15px] text-muted-foreground">{t("library.scrape")}</Text>
                          <Toggle
                            checked={isLibraryRootScrapeEnabled(root())}
                            onChange={(next) => {
                              setLibraryRootScrape(root().instance, root().path, next);
                              if (next) scrapePending();
                            }}
                            label={`${t("library.scrape")} · ${root().name}`}
                          />
                        </View>
                      </View>
                    )}
                  </DividedList>
                </ListSection>
              );
            }}
          </Each>
          <Button
            label={t("library.rescan")}
            variant="toolbar"
            busy={scanning()}
            disabled={!groups().some((group) => instanceById(group.instance)?.enabled)}
            onPress={() => void scanLibrary()}
          />
        </PageBody>
      </If>
    </Page>
  );
}
