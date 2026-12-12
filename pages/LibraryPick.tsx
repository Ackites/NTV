// Picking a library directory: first pick a browse-capable source (plugins exporting source.browse), then descend level by level
// and add the wanted folder (an already added or ancestor-contained folder shows a tick and is disabled).
// No count is shown here because only films at this exact level are known prior to a recursive scan.
import { resource } from "nsh";
import { Sources } from "ntv-native";
import { cancellable } from "../lib/cancel";
import { errorMessage } from "../lib/error";
import { t } from "../lib/i18n";
import { scanRoot } from "../lib/library/scan";
import { nav, rootStack } from "../nav";
import { type ActiveInstance, activate, activeInstances, instanceById, instancesLoaded } from "../store/instances";
import { addRoot, hasRoot } from "../store/library";
import { Button, Centered, DividedList, Empty, IconButton, IconTile, ListItem, ListSection, Page, PageBody, Spinner } from "../ui";

type Step = { path: string; name: string };

export function LibraryPick(props: { instance?: string; trail: Step[] }) {
  return (
    <If when={props.instance} else={<SourceList />}>
      {(id) => <FolderList instance={id()} trail={props.trail} />}
    </If>
  );
}

/** First level: probes active sources with browse("") to keep only those supporting library browsing; cancels probes on unmount. */
function SourceList() {
  const probes = resource(
    () => (instancesLoaded() ? activeInstances() : null),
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
          <PageBody>
            <ListSection>
              <DividedList each={shown()} key={(p) => p.source.instance.id} inset>
                {(probe) => (
                  <ListItem
                    title={probe().source.instance.name}
                    subtitle={probe().error ?? undefined}
                    leading={<IconTile icon="server" color="blue" />}
                    onPress={() => nav.push({ name: "library-pick", instance: probe().source.instance.id, trail: [] })}
                  />
                )}
              </DividedList>
            </ListSection>
          </PageBody>
        </If>
      </If>
    </Page>
  );
}

function FolderList(props: { instance: string; trail: Step[] }) {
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
  /** True when an ancestor directory (root or earlier trail step) is already in the library. */
  const contained = () => ["", ...props.trail.slice(0, -1).map((s) => s.path)].some((p) => p !== path() && hasRoot(props.instance, p));
  const add = () => {
    const name = props.trail.length > 0 ? props.trail.map((s) => s.name).join(" / ") : t("library.root");
    const root = { instance: props.instance, path: path(), name };
    addRoot(root);
    // Return to the page that started library-pick, popping every intermediate folder level at once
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
          variant="toolbar"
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
          <PageBody>
            <If when={folders().length > 0}>
              <ListSection title={t("library.subfolders")}>
                <DividedList each={folders()} key={(f) => f.path} inset>
                  {(folder) => (
                    <ListItem
                      title={folder().name}
                      leading={<IconTile icon="folder" color="blue" />}
                      onPress={() =>
                        nav.push({
                          name: "library-pick",
                          instance: props.instance,
                          trail: [...props.trail, { path: folder().path, name: folder().name }],
                        })
                      }
                    />
                  )}
                </DividedList>
              </ListSection>
            </If>
            <If when={items().length > 0}>
              <ListSection title={t("library.titles_here")}>
                <DividedList each={items()} key={(i) => i.id} inset>
                  {(item) => (
                    <ListItem
                      title={item().title}
                      subtitle={[item().year, item().remarks].filter(Boolean).join(" · ") || undefined}
                      leading={<IconTile icon={item().kind === "tv" ? "tv" : "film"} color="gray" />}
                    />
                  )}
                </DividedList>
              </ListSection>
            </If>
          </PageBody>
        </If>
      </If>
    </Page>
  );
}
