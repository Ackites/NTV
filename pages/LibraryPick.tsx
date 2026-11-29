// Picking a library directory: the playback source first (only those supporting a library, that is plugins exporting source.browse; resource sites are not here), then down through the directories level by level,
// No count is shown: only the films recognized right at this level are known, those in subdirectories taking a scan, and most directories would read 0 here, which misleads.
// Adding returns to the page it came from (the library or the library directories) and starts scanning that directory.
import { resource, Scroll, View } from "nsh";
import { Sources } from "ntv-native";
import { errorMessage } from "../lib/error";
import { scanRoot } from "../lib/library/scan";
import { nav, rootStack } from "../nav";
import { type ActiveInstance, activate, activeInstances, instanceById, instancesLoaded } from "../store/instances";
import { addRoot, hasRoot } from "../store/library";
import { Button, Empty, GUTTER_X, IconButton, IconTile, ListItem, ListSection, Page, PAGE_END, Separator, Spinner } from "../ui";

export function LibraryPick(props: { instance?: string; path: string; trail: string[] }) {
  return (
    <If when={props.instance} else={<SourceList />}>
      {(id) => <FolderList instance={id()} path={props.path} trail={props.trail} />}
    </If>
  );
}

/** The first level: the sources supporting a library, whose root has to be listed once to know whether they do, with a failure giving the reason. */
function SourceList() {
  const probes = resource(
    () => (instancesLoaded() ? activeInstances() : null),
    (sources) =>
      Promise.all(
        sources.map(async (source) => {
          try {
            return { source, supported: (await Sources.browse(source.ref, "")) !== null, error: null };
          } catch (e) {
            return { source, supported: true, error: errorMessage(e) };
          }
        }),
      ),
  );
  const shown = () => (probes() ?? []).filter((p) => p.supported);
  return (
    <Page title="选择播放源" onBack={() => nav.pop()}>
      <If when={probes()} else={<View class="flex-1 items-center justify-center"><Spinner /></View>}>
        <If when={shown().length > 0} else={<Empty icon="server" title="没有支持片库的播放源" class="flex-1" />}>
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
                        onPress={() => nav.push({ name: "library-pick", instance: probe().source.instance.id, path: "", trail: [] })}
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
function FolderList(props: { instance: string; path: string; trail: string[] }) {
  const source = (): ActiveInstance | null => {
    const i = instanceById(props.instance);
    return i ? activate(i) : null;
  };
  const page = resource(
    () => source(),
    (s) => Sources.browse(s.ref, props.path),
  );
  const title = () => props.trail[props.trail.length - 1] ?? source()?.instance.name ?? "片库目录";
  const added = () => hasRoot(props.instance, props.path);
  const add = () => {
    const root = { instance: props.instance, path: props.path, name: props.trail.length > 0 ? props.trail.join(" / ") : "根目录" };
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
          icon={added() ? "check" : "plus"}
          label={added() ? "已添加" : "添加这个目录"}
          variant="glass"
          disabled={added()}
          onPress={add}
        />
      }
    >
      <If
        when={!page.error()}
        else={
          <Empty icon="alert" title="列不出这个目录" description={errorMessage(page.error())} class="flex-1">
            <Button label="重试" icon="refresh" variant="secondary" onPress={() => page.refetch()} />
          </Empty>
        }
      >
        <If when={page() !== undefined} else={<View class="flex-1 items-center justify-center"><Spinner /></View>}>
          <Scroll class="flex-1" scrollbar={false}>
            <View class={`gap-6 pt-3 ${GUTTER_X} ${PAGE_END}`}>
              <If when={folders().length > 0}>
                <ListSection title="目录">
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
                            nav.push({ name: "library-pick", instance: props.instance, path: folder().path, trail: [...props.trail, folder().name] })
                          }
                        />
                      </View>
                    )}
                  </Each>
                </ListSection>
              </If>
              <If when={items().length > 0}>
                <ListSection title="影片">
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
