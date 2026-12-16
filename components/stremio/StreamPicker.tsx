// Stremio Stream Picker: progressive per-addon stream list rendered inside detail or player panels.
// Groups streams by addon name, displays compact transport/quality badges (`Direct`, `P2P`, `External`,
// `YouTube`, `Live`, `NZB`, `Archive`), disables unsupported rows, highlights the active stream,
// and exposes retry actions on error — strictly without explanatory prose.
import { computed, Text, View } from "nsh";
import type { StremioStream } from "ntv-native";
import { t, tn } from "../../lib/i18n";
import { type AddonStreamGroup, stremioStreamIdentity } from "../../lib/stremio-playback";
import { Badge, Button, Card, DividedList, Empty, FORM, GAP, Icon, ListItem, PAD_X, PAD_Y, PanelSection, Spinner } from "../../ui";
import type { BadgeVariant } from "../../ui/surface";

export interface StreamPickerProps {
  /** Settled addon stream groups in addon priority order. */
  groups: readonly AddonStreamGroup[];
  /** True while one or more stream addons are still resolving. */
  loading: boolean;
  /** Optional top-level error (target resolution or launch failure). */
  error?: string | null;
  /** Identity key (`stremioStreamIdentity`) of the currently active stream for highlight state. */
  activeStreamKey?: string | null;
  /** Identity key of a stream currently starting (e.g., initializing a P2P torrent handle). */
  launchingStreamKey?: string | null;
  /** True when the media target is a live TV channel (`tv` / `channel`). */
  live?: boolean;
  /** Fired when the user selects a non-unsupported stream row. */
  onSelect: (stream: StremioStream, group: AddonStreamGroup) => void;
  /** Fired when the user retries either all addons or a specific failed addon instance. */
  onRetry?: (addonInstanceId?: string) => void;
}

function streamBadgeOf(stream: StremioStream, live: boolean): { label: string; variant: BadgeVariant } {
  switch (stream.kind) {
    case "url":
      return live
        ? { label: t("stremio.stream.live"), variant: "danger" }
        : { label: t("stremio.stream.direct"), variant: "success" };
    case "torrent":
      return { label: t("stremio.stream.p2p"), variant: "warning" };
    case "external":
      return { label: t("stremio.stream.external"), variant: "neutral" };
    case "youtube":
      return { label: t("stremio.stream.youtube"), variant: "neutral" };
    case "unsupported":
      if (stream.unsupportedReason === "nzb") {
        return { label: t("stremio.stream.nzb"), variant: "outline" };
      }
      if (stream.unsupportedReason === "archive") {
        return { label: t("stremio.stream.archive"), variant: "outline" };
      }
      return { label: t("stremio.stream.unsupported"), variant: "outline" };
  }
}

function primaryStreamText(stream: StremioStream): string {
  const name = stream.name?.replace(/\s+/g, " ").trim();
  if (name) return name;
  const firstLine = stream.title
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (firstLine) return firstLine;
  return stream.filename?.trim() || t("stremio.streams");
}

function secondaryStreamText(stream: StremioStream, primary: string): string | undefined {
  const rawTitle = stream.title?.trim();
  if (rawTitle) {
    const normalized = rawTitle
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .join(" · ");
    if (normalized && normalized !== primary) return normalized;
  }
  const filename = stream.filename?.trim();
  if (filename && filename !== primary) return filename;
  return undefined;
}

export function StreamPicker(props: StreamPickerProps) {
  const totalStreams = computed(() => {
    let count = 0;
    for (const g of props.groups) count += g.streams.length;
    return count;
  });
  const hasGroupErrors = computed(() => props.groups.some((g) => !!g.error));
  const isEmpty = computed(() => !props.loading && totalStreams() === 0 && !hasGroupErrors() && !props.error);
  const visibleGroups = computed(() => props.groups.filter((g) => g.streams.length > 0 || !!g.error));

  return (
    <View class={GAP.section}>
      <If when={props.error}>
        {(err) => (
          <View class={`mx-4 flex-row items-center ${GAP.element} rounded-(--radius) bg-destructive/15 ${PAD_X.container} ${PAD_Y.element}`}>
            <Icon name="alert" size="sm" tone="destructive" />
            <Text class="flex-1 text-[13px] text-destructive line-clamp-2">{err()}</Text>
            <If when={props.onRetry}>
              {(retry) => (
                <Button label={t("stremio.retry")} size="sm" variant="secondary" onPress={() => retry()()} />
              )}
            </If>
          </View>
        )}
      </If>

      <If when={props.loading}>
        <View class={`flex-row items-center ${GAP.compact} ${PAD_X.container} ${PAD_Y.tight}`}>
          <Spinner size="sm" />
          <Text class="text-[14px] text-muted-foreground">{t("stremio.loadingStreams")}</Text>
        </View>
      </If>

      <Each of={visibleGroups()} key={(g) => `${g.addonInstanceId}-${g.inline ? "inline" : "remote"}`}>
        {(group) => (
          <PanelSection
            title={group().addonName}
            trailing={
              <If
                when={!group().error && group().streams.length > 0}
                else={
                  <If when={group().error && props.onRetry}>
                    <Button
                      label={t("stremio.retry")}
                      size="sm"
                      variant="ghost"
                      onPress={() => props.onRetry?.(group().addonInstanceId)}
                    />
                  </If>
                }
              >
                <Badge label={tn("stremio.streamCount", group().streams.length)} variant="neutral" />
              </If>
            }
          >
            <If
              when={!group().error}
              else={<Empty mini icon="alert" title={group().error!} />}
            >
              <View class="px-4">
                <Card>
                  <DividedList
                    each={group().streams}
                    key={(s, i) => `${stremioStreamIdentity(group().addonInstanceId, s)}#${i}`}
                  >
                    {(stream) => {
                      const identity = computed(() => stremioStreamIdentity(group().addonInstanceId, stream()));
                      const active = computed(() => !!props.activeStreamKey && props.activeStreamKey === identity());
                      const launching = computed(() => !!props.launchingStreamKey && props.launchingStreamKey === identity());
                      const unsupported = computed(() => stream().kind === "unsupported");
                      const disabled = computed(() => unsupported() || !!props.launchingStreamKey);
                      const primary = computed(() => primaryStreamText(stream()));
                      const secondary = computed(() => secondaryStreamText(stream(), primary()));
                      const badge = computed(() => streamBadgeOf(stream(), !!props.live));
                      const quality = computed(() => {
                        const q = stream().quality?.trim();
                        if (!q) return null;
                        const low = `${primary()} ${secondary() ?? ""}`.toLowerCase();
                        return low.includes(q.toLowerCase()) ? null : q;
                      });
                      const external = computed(() => stream().kind === "external" || stream().kind === "youtube");

                      return (
                        <View class={FORM === "desktop" ? "rounded-[8px]" : undefined} classList={{ "bg-accent/50": active() }}>
                          <ListItem
                            title={primary()}
                            subtitle={secondary()}
                            disabled={disabled()}
                            chevron={external()}
                            leading={
                              launching() ? (
                                <Spinner size="sm" />
                              ) : active() ? (
                                <Icon name="check" size="sm" tone="highlight" />
                              ) : undefined
                            }
                            trailing={
                              <View class={`flex-row items-center ${GAP.tight}`}>
                                <If when={quality()}>
                                  {(q) => <Badge label={q()} variant="outline" />}
                                </If>
                                <Badge label={badge().label} variant={badge().variant} />
                              </View>
                            }
                            onPress={() => {
                              if (unsupported()) return;
                              props.onSelect(stream(), group());
                            }}
                          />
                        </View>
                      );
                    }}
                  </DividedList>
                </Card>
              </View>
            </If>
          </PanelSection>
        )}
      </Each>

      <If when={isEmpty()}>
        <Empty mini icon="film" title={t("stremio.noStreams")}>
          <If when={props.onRetry}>
            {(retry) => <Button label={t("stremio.retry")} size="sm" variant="secondary" onPress={() => retry()()} />}
          </If>
        </Empty>
      </If>
    </View>
  );
}
