// Open source licenses (About -> 开源许可): virtualized grouped component list and individual component license texts.
import { computed, type JSX, List, resource, Text, View } from "nsh";
import { errorMessage } from "../lib/error";
import { t } from "../lib/i18n";
import { type Component, type ComponentGroup, loadNotices } from "../lib/licenses";
import { nav } from "../nav";
import { Card, Centered, DesktopChrome, Empty, FORM, GAP, gutterX, isTv, ListItem, Page, PAGE_END, PageBody, pending, readableClass, Separator, Spinner, TAP_THROUGH } from "../ui";

const GROUP_TITLE: Record<ComponentGroup, () => string> = {
  native: () => t("licenses.group.native"),
  android: () => t("licenses.group.android"),
  rust: () => t("licenses.group.rust"),
};

type Row = { key: string; group: ComponentGroup } | { key: string; index: number; component: Component; first: boolean; last: boolean };

function rowsOf(components: Component[]): Row[] {
  const rows: Row[] = [];
  components.forEach((component, index) => {
    const first = components[index - 1]?.group !== component.group;
    if (first) rows.push({ key: `group:${component.group}`, group: component.group });
    rows.push({ key: `${index}`, index, component, first, last: components[index + 1]?.group !== component.group });
  });
  return rows;
}

/** Shared loading/error wrapper for the notices resource. */
function NoticesGate<T>(props: { title: string; error: unknown; ready: T | undefined; children: (value: () => T) => JSX.Element }) {
  const slow = pending(() => !props.ready && !props.error);
  return (
    <Page title={props.title} onBack={() => nav.pop()}>
      <If
        when={!props.error}
        else={<Centered><Empty icon="alert" title={t("common.load_failed")} description={errorMessage(props.error)} /></Centered>}
      >
        <If when={props.ready} else={<If when={slow()}><Centered><Spinner /></Centered></If>}>
          {(value) => props.children(value)}
        </If>
      </If>
    </Page>
  );
}

export function Licenses() {
  const notices = resource(() => true, () => loadNotices());
  const rows = computed(() => rowsOf(notices()?.components ?? []));
  const desktop = FORM === "desktop";
  const tv = isTv();
  const chrome = desktop || tv ? DesktopChrome() : null;
  const padClass = desktop || tv ? `${chrome?.inSettings ? "px-6" : gutterX()} pt-2` : "px-4 pt-4";
  return (
    <NoticesGate title={t("licenses.title")} error={notices.error()} ready={notices()}>
      {() => (
        <List
          scrollbar={desktop}
          each={rows()}
          keyExtractor={(row) => row.key}
          estimatedItemSize={desktop ? 48 : 60}
          keyboardShouldPersistTaps={TAP_THROUGH}
          class="flex-1"
          contentClass={`${padClass} ${PAGE_END}`}
        >
          {(row) => <LicenseRow row={row()} />}
        </List>
      )}
    </NoticesGate>
  );
}

function LicenseRow(props: { row: Row }) {
  const row = props.row;
  const desktop = FORM === "desktop";
  const readable = readableClass();
  if (!("component" in row)) {
    return (
      <Text class={`${readable} px-1 pb-2 pt-4 ${desktop ? "text-[13px] font-medium" : "text-[15px]"} text-muted-foreground`}>
        {GROUP_TITLE[row.group]()}
      </Text>
    );
  }
  const { component } = row;
  return (
    <View
      class={`${readable} overflow-hidden bg-card`}
      classList={{
        "rounded-t-(--radius)": row.first,
        "rounded-b-(--radius)": row.last,
      }}
    >
      <ListItem
        title={component.name}
        subtitle={`${component.version} · ${component.license}`}
        onPress={() => nav.push({ name: "license", index: row.index })}
      />
      <If when={!row.last}>
        <Separator />
      </If>
    </View>
  );
}

export function LicenseDetail(props: { index: number }) {
  const notices = resource(() => true, () => loadNotices());
  const component = computed(() => notices()?.components[props.index]);
  return (
    <NoticesGate title={component()?.name ?? t("licenses.title")} error={notices.error()} ready={component()}>
      {(c) => (
        <PageBody class={GAP.container}>
          <Card padded class={GAP.compact}>
            <Text class="text-[22px] font-bold text-foreground">{c().name}</Text>
            <Text class="text-[15px] text-muted-foreground">{`${c().version} · ${c().license}`}</Text>
            <Text class="select-text text-[13px] text-muted-foreground">{c().url}</Text>
            <If when={c().note}>{(note) => <Text class="pt-1 text-[15px] leading-[22px] text-foreground">{note()}</Text>}</If>
          </Card>
          <Each of={c().texts} key={(i) => String(i)}>
            {(i) => (
              <Card padded>
                <Text class="select-text text-[13px] leading-[19px] text-foreground">{notices()?.texts[i()] ?? ""}</Text>
              </Card>
            )}
          </Each>
        </PageBody>
      )}
    </NoticesGate>
  );
}
