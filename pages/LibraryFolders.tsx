// Library folders: roots picked per source, grouped in add order with title counts, scan spinners, errors, per-root scrape toggle, and removal.
// Disabled sources stay listed with a disabled label (not scanned, their films hidden); removing a child root hands its films to any containing ancestor root.
import { computed, Text, View } from "nsh";
import { t, tn } from "../lib/i18n";
import { removeLibraryRoot, scanFailure, scanLibrary, scanning, scanningRoot, scrapePending } from "../lib/library/scan";
import { nav } from "../nav";
import { instanceById } from "../store/instances";
import { isLibraryRootScrapeEnabled, type LibraryRoot, libraryRoots, setLibraryRootScrape } from "../store/library";
import { rootEntryCount } from "../store/library-index";
import { Badge, Button, ButtonRow, Centered, confirm, DividedList, Empty, FORM, IconButton, IconTile, LAYOUT_SPACE, ListItem, ListSection, Page, PageBody, pending, Spinner, Toggle, touchFill } from "../ui";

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
          <IconButton icon="plus" label={t("library.add_folder")} variant="ghost" onPress={add} />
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
                    {(root) => <FolderRow root={root()} onRemove={() => void remove(root())} />}
                  </DividedList>
                </ListSection>
              );
            }}
          </Each>
          <ButtonRow align="start">
            <Button
              label={t("library.rescan")}
              icon="refresh"
              variant="secondary"
              size="lg"
              class={touchFill("self-stretch")}
              busy={scanning()}
              disabled={!groups().some((group) => instanceById(group.instance)?.enabled)}
              onPress={() => void scanLibrary()}
            />
          </ButtonRow>
        </PageBody>
      </If>
    </Page>
  );
}

/** One library directory row: delays its scan spinner and overlays it within the count badge's footprint so fast rescans never blink or shift layout. */
function FolderRow(props: { root: LibraryRoot; onRemove: () => void }) {
  const showScanning = pending(() => scanningRoot(props.root));
  return (
    <View>
      <ListItem
        title={props.root.name}
        subtitle={scanFailure(props.root) ?? undefined}
        leading={<IconTile icon="folder" color="blue" />}
        trailing={
          <View class="flex-row items-center gap-2">
            <View class="relative items-center justify-center">
              <View classList={{ "opacity-0": showScanning() }} accessibilityElementsHidden={showScanning()}>
                <Badge label={tn("mine.titles", rootEntryCount(props.root))} />
              </View>
              <If when={showScanning()}>
                <View class="absolute inset-0 items-center justify-center" style={{ pointerEvents: "none" }}>
                  <Spinner size="sm" />
                </View>
              </If>
            </View>
            <IconButton
              icon="trash"
              label={t("common.remove_label", { name: props.root.name })}
              size="sm"
              onPress={props.onRemove}
            />
          </View>
        }
      />
      <View
        class={`flex-row items-center justify-between gap-3 ${FORM === "desktop" ? `pb-2 ${LAYOUT_SPACE.desktopRowTextIndent} pr-4` : "pb-3 pl-[60px] pr-4"}`}
      >
        <Text class={`${FORM === "desktop" ? "text-[13px]" : "text-[15px]"} text-muted-foreground`}>{t("library.scrape")}</Text>
        <Toggle
          checked={isLibraryRootScrapeEnabled(props.root)}
          onChange={(next) => {
            setLibraryRootScrape(props.root.instance, props.root.path, next);
            if (next) scrapePending();
          }}
          label={`${t("library.scrape")} · ${props.root.name}`}
        />
      </View>
    </View>
  );
}
