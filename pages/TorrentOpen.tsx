// Direct `magnet:` URI & `.torrent` file opener:
// inspects magnet links, picked `.torrent` files (<= 16 MiB), or OS deep-link / file-open launches,
// auto-launches single-video torrents straight into `Player`, and presents a naturally sorted
// episode picker for multi-file season packs with cooperative cancellation on unmount.
import { batch, Clipboard, computed, Picker, type PickedFile, signal, Text, untracked, View } from "nsh";
import { Torrent, type TorrentInspection } from "ntv-torrent";
import {
  buildDirectTorrentRoute,
  bytesToBase64,
  formatTorrentEpisodeTitle,
  formatTorrentFileCaption,
  isMagnetUri,
  MAX_TORRENT_FILE_BYTES,
  sortTorrentVideoFiles,
} from "../lib/direct-torrent";
import { errorMessage } from "../lib/error";
import { t, tn } from "../lib/i18n";
import { nav } from "../nav";
import { torrentSettings } from "../store/torrent";
import {
  Badge,
  Button,
  Card,
  DividedList,
  Empty,
  Field,
  IconButton,
  IconTile,
  ListItem,
  ListSection,
  Page,
  PageBody,
  pageSignal,
  Spinner,
  TextField,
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
  const reason = errorMessage(err);
  if (/16\s*mib|size limit/i.test(reason)) {
    return t("torrent.fileTooLarge");
  }
  return t("torrent.inspectFailed", { reason });
}

export function TorrentOpen(props: TorrentOpenProps) {
  const initialUri = untracked(() => props.uri?.trim() ?? "");
  const initialFilePath = untracked(() => props.filePath?.trim() ?? "");

  const magnetInput = signal(initialUri);
  const inspection = signal<TorrentInspection | null>(null);
  const torrentBytesBase64 = signal<string | null>(null);
  const loading = signal(false);
  const error = signal<string | null>(null);

  const videos = computed(() => {
    const current = inspection();
    return current ? sortTorrentVideoFiles(current.files) : [];
  });

  const sig = pageSignal();
  let activeToken: string | null = null;
  let inspectGen = 0;

  const cancelActive = () => {
    inspectGen += 1;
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

  const applyInspection = (result: TorrentInspection, bytesBase64: string | null) => {
    const sortedVideos = sortTorrentVideoFiles(result.files);
    if (sortedVideos.length === 1) {
      batch(() => {
        error.set(null);
        loading.set(false);
      });
      if (!sig.aborted) {
        nav.replace(buildDirectTorrentRoute(result, sortedVideos[0].idx, bytesBase64));
      }
      return;
    }
    batch(() => {
      inspection.set(result);
      torrentBytesBase64.set(bytesBase64);
      error.set(null);
      loading.set(false);
    });
  };

  const inspectMagnet = async (overrideUri?: string) => {
    const target = (overrideUri ?? untracked(magnetInput)).trim();
    if (!target || !isMagnetUri(target)) {
      cancelActive();
      batch(() => {
        inspection.set(null);
        torrentBytesBase64.set(null);
        loading.set(false);
        error.set(t("torrent.invalidSource"));
      });
      return;
    }

    cancelActive();
    const gen = ++inspectGen;
    const token = `torrent-open-magnet-${nextInspectTicket++}`;
    activeToken = token;
    batch(() => {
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
      batch(() => {
        inspection.set(null);
        torrentBytesBase64.set(null);
        loading.set(false);
        error.set(formatInspectError(err));
      });
    }
  };

  const inspectFilePath = async (rawPath: string) => {
    const target = rawPath.trim();
    if (!target) {
      cancelActive();
      batch(() => {
        inspection.set(null);
        torrentBytesBase64.set(null);
        loading.set(false);
        error.set(t("torrent.invalidSource"));
      });
      return;
    }

    cancelActive();
    const gen = ++inspectGen;
    batch(() => {
      loading.set(true);
      error.set(null);
    });

    try {
      const result = await Torrent.inspectTorrentPath(target);
      if (sig.aborted || gen !== inspectGen) return;
      applyInspection(result, null);
    } catch (err) {
      if (sig.aborted || gen !== inspectGen) return;
      batch(() => {
        inspection.set(null);
        torrentBytesBase64.set(null);
        loading.set(false);
        error.set(formatInspectError(err));
      });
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
      batch(() => {
        inspection.set(null);
        torrentBytesBase64.set(null);
        loading.set(false);
        error.set(t("torrent.fileTooLarge"));
      });
      return;
    }
    if (!entry.file) {
      cancelActive();
      batch(() => {
        inspection.set(null);
        torrentBytesBase64.set(null);
        loading.set(false);
        error.set(t("torrent.invalidSource"));
      });
      return;
    }

    cancelActive();
    const gen = ++inspectGen;
    batch(() => {
      loading.set(true);
      error.set(null);
    });

    try {
      const bytes = await readPickedFileBytes(entry.file);
      if (sig.aborted || gen !== inspectGen) return;
      if (bytes.byteLength === 0) {
        batch(() => {
          inspection.set(null);
          torrentBytesBase64.set(null);
          loading.set(false);
          error.set(t("torrent.invalidSource"));
        });
        return;
      }
      if (bytes.byteLength > MAX_TORRENT_FILE_BYTES) {
        batch(() => {
          inspection.set(null);
          torrentBytesBase64.set(null);
          loading.set(false);
          error.set(t("torrent.fileTooLarge"));
        });
        return;
      }

      const base64 = bytesToBase64(bytes);
      const result = await Torrent.inspectTorrentBytes(base64);
      if (sig.aborted || gen !== inspectGen) return;
      magnetInput.set("");
      applyInspection(result, base64);
    } catch (err) {
      if (sig.aborted || gen !== inspectGen) return;
      batch(() => {
        inspection.set(null);
        torrentBytesBase64.set(null);
        loading.set(false);
        error.set(formatInspectError(err));
      });
    }
  };

  const pasteMagnet = async () => {
    if (untracked(loading)) return;
    try {
      const text = (await Clipboard.readText()).trim();
      if (sig.aborted) return;
      if (!text) {
        error.set(t("common.clipboard_empty"));
        return;
      }
      magnetInput.set(text);
      error.set(null);
      void inspectMagnet(text);
    } catch (err) {
      if (!sig.aborted) error.set(errorMessage(err));
    }
  };

  const launchVideo = (result: TorrentInspection, fileIdx: number) => {
    const route = buildDirectTorrentRoute(result, fileIdx, untracked(torrentBytesBase64));
    nav.push(route);
  };

  if (initialUri) {
    void inspectMagnet(initialUri);
  } else if (initialFilePath) {
    void inspectFilePath(initialFilePath);
  }

  const title = () => props.title?.trim() || t("torrent.openTitle");

  return (
    <Page title={title()} onBack={() => nav.pop()}>
      <PageBody class="gap-5" keyboardDismiss>
        <View class="gap-3">
          <Field label={t("torrent.open")} error={error()}>
            <View class="flex-row items-center gap-2">
              <TextField
                value={magnetInput()}
                onChange={(next) => {
                  magnetInput.set(next);
                  error.set(null);
                  if (!next.trim()) {
                    inspection.set(null);
                    torrentBytesBase64.set(null);
                  }
                }}
                onSubmit={() => void inspectMagnet()}
                placeholder={t("torrent.magnetPlaceholder")}
                accessibilityLabel={t("torrent.open")}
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
                onPress={() => void pasteMagnet()}
              />
            </View>
          </Field>

          <View class="flex-row gap-3">
            <Button
              label={t("torrent.pickFile")}
              icon="folder"
              variant="secondary"
              size="md"
              class="flex-1"
              disabled={loading()}
              onPress={() => void pickTorrentFile()}
            />
            <Button
              label={t("torrent.inspect")}
              busyLabel={t("torrent.inspecting")}
              accessibilityLabel={t("torrent.inspect")}
              icon="search"
              variant="primary"
              size="md"
              busy={loading()}
              disabled={!magnetInput().trim()}
              class="flex-1"
              onPress={() => void inspectMagnet()}
            />
          </View>
        </View>

        <If when={loading()}>
          <View class="items-center py-8">
            <Spinner />
          </View>
        </If>

        <If when={!loading() ? inspection() : null}>
          {(result) => (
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
                  </View>

                  <View class="flex-row flex-wrap items-center gap-1.5">
                    <Badge label={tn("torrent.videoCount", videos().length)} variant="highlight" />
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
          )}
        </If>
      </PageBody>
    </Page>
  );
}
