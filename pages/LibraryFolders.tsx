// The library directories: those picked into the library on each source, grouped by source, with each row giving how many films were found, a spinner while scanning and the reason for the last failure, plus a delete button at the right
// (deleting the films found with it, or handing them to the containing library directory, removeLibraryRoot in lib/library/scan).
// Adding a directory is at the top right (pages/LibraryPick). A disabled source's directories are still listed, marked "已停用" (not scanned, their films not shown).
import { computed, Scroll, View } from "nsh";
import { removeLibraryRoot, scanFailure, scanningRoot } from "../lib/library/scan";
import { nav } from "../nav";
import { instanceById } from "../store/instances";
import { rootEntryCount } from "../store/library-index";
import { type LibraryRoot, libraryRoots } from "../store/library";
import { Badge, Button, Centered, confirm, Empty, GUTTER_X, IconButton, IconTile, ListItem, ListSection, Page, PAGE_END, Separator, Spinner } from "../ui";
import { t, tn } from "../lib/i18n";

export function LibraryFolders() {
  const add = () => nav.push({ name: "library-pick" });
  /** Grouped by playback source (in the order added). */
  const groups = computed(() => {
    const map = new Map<string, LibraryRoot[]>();
    for (const r of libraryRoots()) {
      let list = map.get(r.instance);
      if (!list) {
        list = [];
        map.set(r.instance, list);
      }
      list.push(r);
    }
    return [...map.entries()].map(([instance, roots]) => ({ instance, roots }));
  });
  const count = (r: LibraryRoot) => rootEntryCount(r);
  const remove = async (r: LibraryRoot) => {
    const ok = await confirm({ title: t("library.remove_confirm", { name: r.name }), confirmLabel: t("common.remove"), destructive: true });
    if (ok) removeLibraryRoot(r);
  };

  return (
    <Page title={t("library.folders")} onBack={() => nav.pop()} actions={<IconButton icon="plus" label={t("library.add_folder")} variant="glass" onPress={add} />}>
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
        <Scroll class="flex-1" scrollbar={false}>
          <View class={`gap-6 pt-3 ${GUTTER_X} ${PAGE_END}`}>
            <Each of={groups()} key={(g) => g.instance}>
              {(group) => {
                const instance = () => instanceById(group().instance);
                const title = () => {
    const name = instance()?.name ?? group().instance;
    return instance()?.enabled === false ? t("library.disabled_source", { name }) : name;
  };
                return (
                  <ListSection title={title()}>
                    <Each of={group().roots} key={(r) => r.path}>
                      {(root, index) => (
                        <View>
                          <If when={index() > 0}>
                            <Separator inset />
                          </If>
                          <ListItem
                            title={root().name}
                            subtitle={scanFailure(root()) ?? undefined}
                            leading={<IconTile icon="folder" color="blue" />}
                            trailing={
                              <View class="flex-row items-center gap-2">
                                <If when={!scanningRoot(root())} else={<Spinner size="sm" />}>
                                  <Badge label={tn("mine.titles", count(root()))} />
                                </If>
                                <IconButton icon="trash" label={t("common.remove_label", { name: root().name })} size="sm" onPress={() => void remove(root())} />
                              </View>
                            }
                          />
                        </View>
                      )}
                    </Each>
                  </ListSection>
                );
              }}
            </Each>
          </View>
        </Scroll>
      </If>
    </Page>
  );
}
