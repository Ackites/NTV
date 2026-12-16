// Unified "Open Link" screen (`magnet:`, `.torrent`, direct video/playlist URLs, and HTML web pages):
// - `magnet:` and `.torrent` files: inspects metainfo (<= 16 MiB), auto-launches single-video torrents
//   into `Player`, and presents a naturally sorted episode picker for multi-file season packs.
// - Direct video URLs and web pages: runs parallel `Resolvers.fetchPageMeta` + matching resolver plugin
//   via `inspectDirectLink`, showing a preview card with cover, badges, stream selector, Play, Open details,
//   and 1-tap Favorite under `catalog: "direct"` with cooperative cancellation on new submit or unmount.
import { batch, Clipboard, computed, Picker, type PickedFile, signal, Text, untracked, View } from "nsh";
import { Torrent, type TorrentInspection } from "ntv-torrent";
import {
  buildDirectLinkRoute,
  buildDirectPlayRoute,
  classifyDirectInput,
  inspectDirectLink,
  type InspectedDirectLink,
} from "../lib/direct-link";
import {
  buildDirectTorrentRoute,
  bytesToBase64,
  formatTorrentEpisodeTitle,
  formatTorrentFileCaption,
  MAX_TORRENT_FILE_BYTES,
  sortTorrentVideoFiles,
} from "../lib/direct-torrent";
import { errorMessage } from "../lib/error";
import { t, tn } from "../lib/i18n";
import { DIRECT_CATALOG, directTorrentId } from "../lib/non-catalog";
import { readAtMost, TooLargeBody } from "../lib/read-limit";
import { nav } from "../nav";
import { isFavorite, toggleFavorite } from "../store/favorites";
import type { MediaSnapshot } from "../store/snapshot";
import { torrentSettings } from "../store/torrent";
import {
  Artwork,
  Badge,
  Button,
  ButtonRow,
  Card,
  Chip,
  createSelector,
  DividedList,
  Empty,
  Field,
  FORM,
  GAP,
  Icon,
  IconButton,
  IconTile,
  ListItem,
  ListSection,
  Page,
  PageBody,
  pageSignal,
  TextField,
  touchFill,
} from "../ui";

export interface TorrentOpenProps {
  uri?: string;
  filePath?: string;
  title?: string;
}

let nextInspectTicket = 1;

async function readPickedFileBytes(file: File): Promise<Uint8Array> {
  if (typeof file.bytes === "function") {
    return await file.bytes();
  }
  return new Uint8Array(await file.arrayBuffer());
}

function formatInspectError(err: unknown): string {
  if (err instanceof TooLargeBody) {
    return t("torrent.fileTooLarge");
  }
  const reason = errorMessage(err);
  if (/16\s*mib|size limit/i.test(reason)) {
    return t("torrent.fileTooLarge");
  }
  return t("torrent.inspectFailed", { reason });
}

function normalizeTorrentLocalPath(raw: string): string {
  const trimmed = raw.trim();
  if (!/^file:\/\//i.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed);
    const decoded = decodeURIComponent(parsed.pathname);
    return /^\/[a-zA-Z]:\//.test(decoded) ? decoded.slice(1) : decoded;
  } catch {
    return trimmed;
  }
}

function torrentSnapshotOf(result: TorrentInspection): MediaSnapshot {
  return {
    catalog: DIRECT_CATALOG,
    id: directTorrentId(result.infoHash),
    title: result.name,
    poster: null,
    backdrop: null,
    year: null,
    rating: null,
  };
}

export function TorrentOpen(props: TorrentOpenProps) {
  const initialUri = untracked(() => props.uri?.trim() ?? "");
  const initialFilePath = untracked(() => props.filePath?.trim() ?? "");

  const linkInput = signal(initialUri);
  const inspection = signal<TorrentInspection | null>(null);
  const torrentBytesBase64 = signal<string | null>(null);
  const linkResult = signal<InspectedDirectLink | null>(null);
  const selectedStream = signal(0);
  const loading = signal(false);
  const error = signal<string | null>(null);

  const isSelectedStream = createSelector(selectedStream);

  const videos = computed(() => {
    const current = inspection();
    return current ? sortTorrentVideoFiles(current.files) : [];
  });

  const sig = pageSignal();
  let activeToken: string | null = null;
  let activeDirectAbort: AbortController | null = null;
  let inspectGen = 0;

  const cancelActive = () => {
    inspectGen += 1;
    if (activeDirectAbort) {
      const ctrl = activeDirectAbort;
      activeDirectAbort = null;
      ctrl.abort();
    }
    if (activeToken) {
      const tok = activeToken;
      activeToken = null;
      try {
        Torrent.cancel(tok);
      } catch {
        // Best-effort cancellation when native Torrent module is mocked without `cancel`.
      }
    }
  };
  sig.addEventListener("abort", cancelActive, { once: true });

  const clearResults = (errMessage: string | null = null) => {
    batch(() => {
      inspection.set(null);
      torrentBytesBase64.set(null);
      linkResult.set(null);
      selectedStream.set(0);
      loading.set(false);
      error.set(errMessage);
    });
  };

  const applyInspection = (result: TorrentInspection, bytesBase64: string | null) => {
    const sortedVideos = sortTorrentVideoFiles(result.files);
    if (sortedVideos.length === 1) {
      batch(() => {
        linkResult.set(null);
        selectedStream.set(0);
        error.set(null);
        loading.set(false);
      });
      if (!sig.aborted) {
        nav.replace(buildDirectTorrentRoute(result, sortedVideos[0].idx, bytesBase64));
      }
      return;
    }
    batch(() => {
      linkResult.set(null);
      selectedStream.set(0);
      inspection.set(result);
      torrentBytesBase64.set(bytesBase64);
      error.set(null);
      loading.set(false);
    });
  };

  const inspectMagnet = async (target: string) => {
    cancelActive();
    const gen = ++inspectGen;
    const token = `torrent-open-magnet-${nextInspectTicket++}`;
    activeToken = token;
    batch(() => {
      linkResult.set(null);
      selectedStream.set(0);
      loading.set(true);
      error.set(null);
    });

    try {
      const result = await Torrent.inspectMagnet(target, token);
      if (sig.aborted || gen !== inspectGen) return;
      activeToken = null;
      applyInspection(result, null);
    } catch (err) {
      if (sig.aborted || gen !== inspectGen) return;
      activeToken = null;
      clearResults(formatInspectError(err));
    }
  };

  const inspectTorrentUrl = async (target: string) => {
    cancelActive();
    const gen = ++inspectGen;
    const controller = new AbortController();
    activeDirectAbort = controller;
    batch(() => {
      linkResult.set(null);
      selectedStream.set(0);
      loading.set(true);
      error.set(null);
    });

    try {
      const response = await fetch(target, { signal: controller.signal });
      if (sig.aborted || gen !== inspectGen) return;
      if (!response.ok) {
        throw new Error(t("common.http_status", { status: response.status }));
      }
      const blob = await readAtMost(response, MAX_TORRENT_FILE_BYTES);
      if (sig.aborted || gen !== inspectGen) return;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (sig.aborted || gen !== inspectGen) return;
      if (bytes.byteLength === 0) {
        activeDirectAbort = null;
        clearResults(t("torrent.invalidSource"));
        return;
      }
      const base64 = bytesToBase64(bytes);
      const result = await Torrent.inspectTorrentBytes(base64);
      if (sig.aborted || gen !== inspectGen) return;
      activeDirectAbort = null;
      applyInspection(result, base64);
    } catch (err) {
      if (sig.aborted || gen !== inspectGen) return;
      activeDirectAbort = null;
      clearResults(formatInspectError(err));
    }
  };

  const inspectFilePath = async (rawPath: string) => {
    const target = normalizeTorrentLocalPath(rawPath);
    if (!target) {
      cancelActive();
      clearResults(t("torrent.invalidSource"));
      return;
    }

    cancelActive();
    const gen = ++inspectGen;
    batch(() => {
      linkResult.set(null);
      selectedStream.set(0);
      loading.set(true);
      error.set(null);
    });

    try {
      const result = await Torrent.inspectTorrentPath(target);
      if (sig.aborted || gen !== inspectGen) return;
      applyInspection(result, null);
    } catch (err) {
      if (sig.aborted || gen !== inspectGen) return;
      clearResults(formatInspectError(err));
    }
  };

  const inspectLink = async (target: string) => {
    cancelActive();
    const gen = ++inspectGen;
    const controller = new AbortController();
    activeDirectAbort = controller;
    batch(() => {
      inspection.set(null);
      torrentBytesBase64.set(null);
      linkResult.set(null);
      selectedStream.set(0);
      loading.set(true);
      error.set(null);
    });

    try {
      const result = await inspectDirectLink(target, {
        signal: controller.signal,
        title: untracked(() => props.title?.trim() || undefined),
      });
      if (sig.aborted || gen !== inspectGen) return;
      activeDirectAbort = null;
      batch(() => {
        linkResult.set(result);
        selectedStream.set(0);
        error.set(null);
        loading.set(false);
      });
    } catch (err) {
      if (sig.aborted || gen !== inspectGen) return;
      activeDirectAbort = null;
      clearResults(formatInspectError(err));
    }
  };

  const inspectSource = async (overrideRaw?: string) => {
    const target = (overrideRaw ?? untracked(linkInput)).trim();
    const kind = classifyDirectInput(target);
    switch (kind) {
      case "magnet":
        await inspectMagnet(target);
        return;
      case "torrent":
        if (/^https?:\/\//i.test(target)) {
          await inspectTorrentUrl(target);
        } else {
          await inspectFilePath(target);
        }
        return;
      case "direct":
      case "web":
        await inspectLink(target);
        return;
      default:
        cancelActive();
        clearResults(t("torrent.invalidSource"));
        return;
    }
  };

  const pickTorrentFile = async () => {
    if (untracked(loading)) return;
    let picked: PickedFile[];
    try {
      picked = await Picker.pickFiles({
        filters: [{ name: "BitTorrent", extensions: ["torrent"] }],
        maxSize: MAX_TORRENT_FILE_BYTES,
      });
    } catch (err) {
      if (!sig.aborted) {
        error.set(formatInspectError(err));
      }
      return;
    }
    if (sig.aborted || picked.length === 0) return;

    const entry = picked[0];
    if (entry.status === "tooLarge" || entry.size > MAX_TORRENT_FILE_BYTES) {
      cancelActive();
      clearResults(t("torrent.fileTooLarge"));
      return;
    }
    if (!entry.file) {
      cancelActive();
      clearResults(t("torrent.invalidSource"));
      return;
    }

    cancelActive();
    const gen = ++inspectGen;
    batch(() => {
      linkResult.set(null);
      selectedStream.set(0);
      loading.set(true);
      error.set(null);
    });

    try {
      const bytes = await readPickedFileBytes(entry.file);
      if (sig.aborted || gen !== inspectGen) return;
      if (bytes.byteLength === 0) {
        clearResults(t("torrent.invalidSource"));
        return;
      }
      if (bytes.byteLength > MAX_TORRENT_FILE_BYTES) {
        clearResults(t("torrent.fileTooLarge"));
        return;
      }

      const base64 = bytesToBase64(bytes);
      const result = await Torrent.inspectTorrentBytes(base64);
      if (sig.aborted || gen !== inspectGen) return;
      linkInput.set("");
      applyInspection(result, base64);
    } catch (err) {
      if (sig.aborted || gen !== inspectGen) return;
      clearResults(formatInspectError(err));
    }
  };

  const pasteLink = async () => {
    if (untracked(loading)) return;
    try {
      const text = (await Clipboard.readText()).trim();
      if (sig.aborted) return;
      if (!text) {
        error.set(t("common.clipboard_empty"));
        return;
      }
      linkInput.set(text);
      error.set(null);
      void inspectSource(text);
    } catch (err) {
      if (!sig.aborted) error.set(errorMessage(err));
    }
  };

  const launchVideo = (result: TorrentInspection, fileIdx: number) => {
    const route = buildDirectTorrentRoute(result, fileIdx, untracked(torrentBytesBase64));
    nav.push(route);
  };

  const launchDirectLink = (result: InspectedDirectLink) => {
    if (result.streams.length === 0) return;
    nav.push(buildDirectPlayRoute(result, untracked(selectedStream)));
  };

  const openDirectDetails = (result: InspectedDirectLink) => {
    nav.push(buildDirectLinkRoute(result));
  };

  if (initialUri) {
    void inspectSource(initialUri);
  } else if (initialFilePath) {
    void inspectFilePath(initialFilePath);
  }

  const title = () => props.title?.trim() || t("torrent.openLink");
  /** Demote the inspect commit once a playable result is visible so the screen keeps a single primary action. */
  const hasPlayableResult = () =>
    !loading() && (linkResult() !== null || (inspection() !== null && videos().length > 0));

  return (
    <Page title={title()} onBack={() => nav.pop()}>
      <PageBody keyboardDismiss>
        <View class="gap-3">
          <Field label={t("torrent.openLink")} error={error()}>
            <View class="flex-row items-center gap-2">
              <TextField
                value={linkInput()}
                onChange={(next) => {
                  linkInput.set(next);
                  error.set(null);
                  if (!next.trim()) {
                    inspection.set(null);
                    torrentBytesBase64.set(null);
                    linkResult.set(null);
                    selectedStream.set(0);
                  }
                }}
                onSubmit={() => void inspectSource()}
                placeholder={t("torrent.linkPlaceholder")}
                accessibilityLabel={t("torrent.openLink")}
                keyboardType="url"
                returnKeyType="go"
                autoCapitalize="none"
                autoCorrect={false}
                clearable
                invalid={!!error()}
                readonly={loading()}
                class="flex-1"
              />
              <IconButton
                icon="paste"
                variant="secondary"
                label={t("common.paste")}
                disabled={loading()}
                onPress={() => void pasteLink()}
              />
            </View>
          </Field>

          {(() => {
            const pickBtn = () => (
              <Button
                label={t("torrent.pickFile")}
                icon="folder"
                variant="secondary"
                size="sm"
                class={touchFill("flex-[3]")}
                disabled={loading()}
                onPress={() => void pickTorrentFile()}
              />
            );
            const inspectBtn = () => (
              <Button
                label={t("torrent.inspect")}
                busyLabel={t("torrent.inspecting")}
                accessibilityLabel={t("torrent.inspect")}
                icon="search"
                variant={hasPlayableResult() ? "secondary" : "primary"}
                size="sm"
                busy={loading()}
                disabled={!linkInput().trim()}
                class={touchFill("flex-[2]")}
                onPress={() => void inspectSource()}
              />
            );
            return (
              <ButtonRow align="start" touchClass="flex-row gap-3">
                {FORM === "desktop" ? (
                  <>
                    {inspectBtn()}
                    {pickBtn()}
                  </>
                ) : (
                  <>
                    {pickBtn()}
                    {inspectBtn()}
                  </>
                )}
              </ButtonRow>
            );
          })()}
        </View>

        <If when={!loading() ? linkResult() : null}>
          {(result) => {
            const favorited = () => isFavorite(result().snapshot);
            const fallbackLabel = () =>
              result().resolverName?.trim() ||
              (result().kind === "web" ? t("torrent.linkWeb") : t("torrent.linkDirect"));
            return (
              <Card padded class="gap-4">
                <View class="flex-row items-start gap-3">
                  <Artwork
                    src={result().poster ?? null}
                    ratio={16 / 9}
                    class="w-28 rounded-(--radius-artwork) border border-border"
                  >
                    <If when={!result().poster}>
                      <View class="absolute inset-0 items-center justify-center">
                        <Icon name={result().kind === "direct" ? "play" : "globe"} size="lg" tone="muted" />
                      </View>
                    </If>
                  </Artwork>
                  <View class="min-w-0 flex-1 gap-2">
                    <Text class="text-[17px] font-semibold text-foreground line-clamp-2">
                      {result().title}
                    </Text>
                    <View class={`flex-row flex-wrap items-center ${GAP.tight}`}>
                      <Badge
                        label={result().kind === "direct" ? t("torrent.linkDirect") : t("torrent.linkWeb")}
                        variant="neutral"
                      />
                      <If when={result().resolverName}>
                        {(name) => <Badge label={name()} variant="outline" />}
                      </If>
                    </View>
                  </View>
                </View>

                <If when={result().resolveError}>
                  {(errText) => <Text class="text-[13px] text-destructive line-clamp-2">{errText()}</Text>}
                </If>
                <If when={!result().resolveError && result().streams.length === 0}>
                  <Text class="text-[13px] text-muted-foreground line-clamp-2">{t("playback.no_resolver")}</Text>
                </If>

                <If when={result().streams.length > 1}>
                  <View class="flex-row flex-wrap gap-2">
                    <Each of={result().streams} key={(s, i) => `${i}-${s.url}`}>
                      {(stream, idx) => (
                        <Chip
                          label={stream().label?.trim() || `${fallbackLabel()} ${idx() + 1}`}
                          selected={isSelectedStream(idx())}
                          onPress={() => selectedStream.set(idx())}
                        />
                      )}
                    </Each>
                  </View>
                </If>

                {/* Result commands: Play full width over a split row on touch, one leading row (Play first) on desktop */}
                <ButtonRow align="start" touchClass="gap-2">
                  <Button
                    label={t("torrent.play")}
                    icon="play"
                    variant="primary"
                    size="md"
                    disabled={result().streams.length === 0}
                    onPress={() => launchDirectLink(result())}
                  />
                  <ButtonRow align="start" touchClass="flex-row gap-2">
                    <Button
                      label={t("library.open_details")}
                      icon="film"
                      variant="secondary"
                      size="md"
                      class={touchFill("flex-1")}
                      onPress={() => openDirectDetails(result())}
                    />
                    <Button
                      label={favorited() ? t("torrent.favorited") : t("torrent.addFavorite")}
                      icon={favorited() ? "star-filled" : "star"}
                      iconTone={favorited() ? "highlight" : "foreground"}
                      variant="secondary"
                      size="md"
                      class={touchFill("flex-1")}
                      onPress={() => toggleFavorite(result().snapshot)}
                    />
                  </ButtonRow>
                </ButtonRow>
              </Card>
            );
          }}
        </If>

        <If when={!loading() ? inspection() : null}>
          {(result) => {
            const snap = () => torrentSnapshotOf(result());
            const favorited = () => isFavorite(snap());
            return (
              <If
                when={videos().length > 0}
                else={<Empty icon="film" title={t("torrent.noVideos")} />}
              >
                <View class="gap-4">
                  <Card padded class="gap-3">
                    <View class="flex-row items-center gap-3">
                      <IconTile icon="film" color="indigo" />
                      <Text class="min-w-0 flex-1 text-[17px] font-semibold text-foreground line-clamp-2">
                        {result().name}
                      </Text>
                      <IconButton
                        icon={favorited() ? "star-filled" : "star"}
                        label={favorited() ? t("torrent.favorited") : t("torrent.addFavorite")}
                        tone={favorited() ? "highlight" : "foreground"}
                        variant="secondary"
                        size="sm"
                        onPress={() => toggleFavorite(snap())}
                      />
                    </View>

                    <View class={`flex-row flex-wrap items-center ${GAP.compact}`}>
                      <Badge label={tn("torrent.videoCount", videos().length)} variant="neutral" />
                      <If when={result().files.length > videos().length}>
                        <Badge label={tn("torrent.fileCount", result().files.length)} variant="neutral" />
                      </If>
                      <If when={result().isPrivate}>
                        <Badge label={t("torrent.privateTorrent")} variant="warning" />
                      </If>
                    </View>

                    <If when={result().isPrivate && torrentSettings().mode === "external"}>
                      <Text class="text-[13px] text-destructive">{t("torrent.unsupportedExternalPrivate")}</Text>
                    </If>
                  </Card>

                  <ListSection title={t("torrent.files")}>
                    <DividedList each={videos()} key={(f) => f.idx}>
                      {(file) => (
                        <ListItem
                          title={formatTorrentEpisodeTitle(file(), videos())}
                          subtitle={formatTorrentFileCaption(file(), result().name)}
                          onPress={() => launchVideo(result(), file().idx)}
                        />
                      )}
                    </DividedList>
                  </ListSection>
                </View>
              </If>
            );
          }}
        </If>
      </PageBody>
    </Page>
  );
}
