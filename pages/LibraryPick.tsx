// Picking a library directory: the playback source first (only those supporting a library, that is plugins exporting source.browse; resource sites are not here), then down through the directories level by level,
// with "添加这个目录" at the top right of the wanted level (an added one shows a tick and cannot be tapped, and a level inside an added directory along the way is already contained in it,
// showing a tick and staying untappable too). Every level lists its subdirectories and the films it recognizes (to look at, not to tap).
// No count is shown: only the films recognized right at this level are known, those in subdirectories taking a scan, and most directories would read 0 here, which misleads.
// Adding returns to the page it came from (the library or the library directories) and starts scanning that directory.
import { resource, Scroll, View } from "nsh";
import { Sources } from "ntv-native";
import { cancellable } from "../lib/cancel";
import { errorMessage } from "../lib/error";
import { scanRoot } from "../lib/library/scan";
import { nav, rootStack } from "../nav";
import { type ActiveInstance, activate, activeInstances, instanceById, instancesLoaded } from "../store/instances";
import { addRoot, hasRoot } from "../store/library";
import { Button, Centered, Empty, GUTTER_X, IconButton, IconTile, ListItem, ListSection, Page, PAGE_END, Separator, Spinner } from "../ui";
import { t } from "../lib/i18n";

/** One directory of the levels gone through. */
type Step = { path: string; name: string };

export function LibraryPick(props: { instance?: string; trail: Step[] }) {
  return (
    <If when={props.instance} else={<SourceList />}>
      {(id) => <FolderList instance={id()} trail={props.trail} />}
    </If>
  );
}

/** The first level: the sources supporting a library, whose root has to be listed once to know whether they do, with a failure giving the reason. */
function SourceList() {
  const probes = resource(
    () => (instancesLoaded() ? activeInstances() : null),
    // Leaving the page (or a reload) cancels the listings still running instead of letting them run on to the plugin's time limit
    (sources, { signal }) =>
      Promise.all(
        sources.map(async (source) => {
          try {
            return { source, supported: (await Sources.browse(cancellable(source.ref, signal), "")) !== null, error: null };
          } catch (e) {
            return { source, supported: true, error: errorMessage(e) };
          }
        }),
      ),
  );
  const shown = () => (probes() ?? []).filter((p) => p.supported);
  return (
    <Page title={t("playback.choose_source")} onBack={() => nav.pop()}>
      <If when={probes()} else={<Centered><Spinner /></Centered>}>
        <If when={shown().length > 0} else={<Centered><Empty icon="server" title={t("library.no_sources")} /></Centered>}>
          <Scroll class="flex-1" scrollbar={false}>
            <View class={`pt-3 ${GUTTER_X} ${PAGE_END}`}>
              <ListSection>
                <Each of={shown()} key={(p) => p.source.instance.id}>
                  {(probe, index) => (
                    <View>
                      <If when={index() > 0}>
                        <Separator inset />
                      </If>
                      <ListItem
                        title={probe().source.instance.name}
                        subtitle={probe().error ?? undefined}
                        leading={<IconTile icon="server" color="blue" />}
                        onPress={() => nav.push({ name: "library-pick", instance: probe().source.instance.id, trail: [] })}
                      />
                    </View>
                  )}
                </Each>
              </ListSection>
            </View>
          </Scroll>
        </If>
      </If>
    </Page>
  );
}

/** One level: "添加这个目录" at the top right with the subdirectories and the films recognized here below. */
function FolderList(props: { instance: string; trail: Step[] }) {
  /** This level's path, an empty trail being the source's root. */
  const path = () => props.trail[props.trail.length - 1]?.path ?? "";
  const source = (): ActiveInstance | null => {
    const i = instanceById(props.instance);
    return i ? activate(i) : null;
  };
  const page = resource(
    () => source(),
    (s, { signal }) => Sources.browse(cancellable(s.ref, signal), path()),
  );
  const title = () => props.trail[props.trail.length - 1]?.name ?? source()?.instance.name ?? t("library.folders");
  const added = () => hasRoot(props.instance, path());
  /** An upper directory (the root or one gone through) is added, so this level is already in the library. */
  const contained = () => ["", ...props.trail.slice(0, -1).map((s) => s.path)].some((p) => p !== path() && hasRoot(props.instance, p));
  const add = () => {
    const name = props.trail.length > 0 ? props.trail.map((s) => s.name).join(" / ") : t("library.root");
    const root = { instance: props.instance, path: path(), name };
    addRoot(root);
    // Back to the page the directory picking started from
    const routes = rootStack.routes();
    const first = routes.findIndex((r) => r.name === "library-pick");
    if (first > 0) rootStack.setRoutes(routes.slice(0, first));
    else nav.pop();
    void scanRoot(root);
  };
  const folders = () => page()?.folders ?? [];
  const items = () => page()?.items ?? [];

  return (
    <Page
      title={title()}
      onBack={() => nav.pop()}
      actions={
        <IconButton
          icon={added() || contained() ? "check" : "plus"}
          label={added() ? t("library.added") : contained() ? t("library.contained") : t("library.add_this")}
          variant="glass"
          disabled={added() || contained()}
          onPress={add}
        />
      }
    >
      <If
        when={!page.error()}
        else={
          <Centered>
            <Empty icon="alert" title={t("library.list_failed")} description={errorMessage(page.error())}>
              <Button label={t("common.retry")} icon="refresh" variant="secondary" onPress={() => page.refetch()} />
            </Empty>
          </Centered>
        }
      >
        <If when={page() !== undefined} else={<Centered><Spinner /></Centered>}>
          <Scroll class="flex-1" scrollbar={false}>
            <View class={`gap-6 pt-3 ${GUTTER_X} ${PAGE_END}`}>
              <If when={folders().length > 0}>
                <ListSection title={t("library.subfolders")}>
                  <Each of={folders()} key={(f) => f.path}>
                    {(folder, index) => (
                      <View>
                        <If when={index() > 0}>
                          <Separator inset />
                        </If>
                        <ListItem
                          title={folder().name}
                          leading={<IconTile icon="folder" color="blue" />}
                          onPress={() =>
                            nav.push({ name: "library-pick", instance: props.instance, trail: [...props.trail, { path: folder().path, name: folder().name }] })
                          }
                        />
                      </View>
                    )}
                  </Each>
                </ListSection>
              </If>
              <If when={items().length > 0}>
                <ListSection title={t("library.titles_here")}>
                  <Each of={items()} key={(i) => i.id}>
                    {(item, index) => (
                      <View>
                        <If when={index() > 0}>
                          <Separator inset />
                        </If>
                        <ListItem
                          title={item().title}
                          subtitle={[item().year, item().remarks].filter(Boolean).join(" · ") || undefined}
                          leading={<IconTile icon={item().kind === "tv" ? "tv" : "film"} color="gray" />}
                        />
                      </View>
                    )}
                  </Each>
                </ListSection>
              </If>
            </View>
          </Scroll>
        </If>
      </If>
    </Page>
  );
}
