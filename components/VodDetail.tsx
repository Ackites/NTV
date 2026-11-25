import { Image, resource, Scroll, signal, Text, View } from "nsh";
import { Catalog, type VodDetail } from "ntv-native";
import { errorMessage } from "../lib/error";
import { formatDuration } from "../lib/time";
import { nav } from "../nav";
import { isFavorite, toggleFavorite } from "../store/favorites";
import { historyOf, type ResumeTarget, resumeTarget } from "../store/history";
import { Badge, Button, Chip, Empty, IconButton, Spinner } from "../ui";

const SUMMARY_FOLD_LENGTH = 60;

export interface VodRef {
  api: string;
  id: string;
  title: string;
}

export function loadVodDetail(ref: () => VodRef | null) {
  return resource(
    () => {
      const r = ref();
      return r ? `${r.api}\n${r.id}` : null;
    },
    (key) => {
      const [api, id] = key.split("\n");
      return Catalog.detail(api, id);
    },
  );
}

export type VodDetailResource = ReturnType<typeof loadVodDetail>;

export function FavoriteButton(props: { api: string; id: string; vod: VodDetail | null | undefined }) {
  const favorite = () => isFavorite(props.api, props.id);
  return (
    <If when={props.vod}>
      {(vod) => (
        <IconButton
          icon={favorite() ? "star-filled" : "star"}
          label={favorite() ? "取消收藏" : "收藏"}
          variant="glass"
          tone={favorite() ? "highlight" : undefined}
          onPress={() =>
            toggleFavorite({
              api: props.api,
              vodId: props.id,
              name: vod().summary.name,
              pic: vod().summary.pic ?? null,
              remarks: vod().summary.remarks ?? null,
            })
          }
        />
      )}
    </If>
  );
}

export function VodDetailView(props: { api: string; id: string; detail: VodDetailResource }) {
  const loading = () => {
    const state = props.detail.state();
    return state === "pending" || state === "refreshing";
  };
  const center = (
    <View class="flex-1 items-center justify-center">
      <Spinner />
    </View>
  );
  return (
    <View class="flex-1">
      {loading() ? (
        center
      ) : props.detail.error() ? (
        <Empty icon="alert" title="加载失败" description={errorMessage(props.detail.error())} class="flex-1">
          <Button label="重试" icon="refresh" variant="secondary" onPress={() => props.detail.refetch()} />
        </Empty>
      ) : props.detail() ? (
        <DetailBody vod={props.detail()!} api={props.api} id={props.id} />
      ) : props.detail() === null ? (
        <Empty icon="film" title="资源站上没有这部影片" class="flex-1" />
      ) : (
        center
      )}
    </View>
  );
}

function DetailBody(props: { vod: VodDetail; api: string; id: string }) {
  const lineIndex = signal(0);
  const expanded = signal(false);
  const line = () => props.vod.lines[lineIndex()];
  const meta = () =>
    [props.vod.summary.year, props.vod.summary.area, props.vod.summary.typeName].filter(Boolean).join(" · ");
  const firstPlayable = () => props.vod.lines.findIndex((l) => l.playable);

  const resume = (): ResumeTarget | null => {
    const entry = historyOf(props.api, props.id);
    return entry ? resumeTarget(props.vod.lines, entry) : null;
  };
  const resumeLabel = (r: ResumeTarget) => {
    const name = props.vod.lines[r.line]?.episodes[r.episode]?.name ?? "";
    return r.position > 0 ? `继续播放 ${name} ${formatDuration(r.position)}` : `继续播放 ${name}`;
  };

  const play = (line: number, episode: number, start = 0) =>
    nav.push({
      name: "player",
      api: props.api,
      id: props.id,
      title: props.vod.summary.name,
      pic: props.vod.summary.pic ?? null,
      lines: props.vod.lines,
      line,
      episode,
      start,
    });

  return (
    <Scroll class="flex-1">
      <View class="gap-5 p-4 pb-[env(safe-area-inset-bottom)]">
        <View class="flex-row gap-4">
          <View class="w-28 overflow-hidden rounded-(--radius) bg-muted" style={{ aspectRatio: 2 / 3 }}>
            <If when={props.vod.summary.pic}>
              {(pic) => <Image src={pic()} class="size-full" style={{ objectFit: "cover" }} />}
            </If>
          </View>
          <View class="flex-1 gap-2">
            <Text class="text-xl font-semibold text-foreground">{props.vod.summary.name}</Text>
            <If when={meta()}>
              <Text class="text-sm text-muted-foreground">{meta()}</Text>
            </If>
            <If when={props.vod.summary.remarks}>
              {(remarks) => <Badge label={remarks()} class="self-start" />}
            </If>
            <If when={props.vod.director}>
              {(director) => <Text class="text-sm text-muted-foreground line-clamp-1">{`导演：${director()}`}</Text>}
            </If>
            <If when={props.vod.actor}>
              {(actor) => <Text class="text-sm text-muted-foreground line-clamp-2">{`主演：${actor()}`}</Text>}
            </If>
          </View>
        </View>

        <If
          when={firstPlayable() >= 0}
          else={<Text class="text-sm text-warning">这部影片只有网页播放线路，暂不支持播放。</Text>}
        >
          <If
            when={resume()}
            else={<Button label="立即播放" icon="play" size="lg" class="self-stretch" onPress={() => play(firstPlayable(), 0)} />}
          >
            {(r) => (
              <Button
                label={resumeLabel(r())}
                icon="play"
                size="lg"
                class="self-stretch"
                onPress={() => play(r().line, r().episode, r().position)}
              />
            )}
          </If>
        </If>

        <If when={props.vod.content}>
          {(content) => (
            <View class="gap-1">
              <Text
                class="text-sm text-foreground"
                style={{ numberOfLines: expanded() ? 0 : 3 }}
                onPress={() => expanded.update((e) => !e)}
              >
                {content()}
              </Text>
              {/* 短简介（三行以内放得下）不显示展开 */}
              <If when={content().length > SUMMARY_FOLD_LENGTH}>
                <Text class="text-sm text-primary" onPress={() => expanded.update((e) => !e)}>
                  {expanded() ? "收起" : "展开"}
                </Text>
              </If>
            </View>
          )}
        </If>

        <If when={props.vod.lines.length > 0} else={<Text class="text-sm text-muted-foreground">暂无播放线路</Text>}>
          <View class="gap-3">
            <Text class="text-base font-semibold text-foreground">线路</Text>
            <View class="flex-row flex-wrap gap-2">
              <Each of={props.vod.lines}>
                {(l, index) => (
                  <Chip
                    label={l().playable ? l().name : `${l().name}（网页）`}
                    selected={lineIndex() === index()}
                    onPress={() => lineIndex.set(index())}
                  />
                )}
              </Each>
            </View>
          </View>
          <View class="gap-3">
            <Text class="text-base font-semibold text-foreground">{`选集（${line()?.episodes.length ?? 0}）`}</Text>
            <If
              when={line()?.playable}
              else={<Text class="text-sm text-muted-foreground">该线路是网页播放页，暂不支持播放，请换一条线路。</Text>}
            >
              <View class="flex-row flex-wrap gap-2">
                <Each of={line()?.episodes ?? []}>
                  {(episode, index) => (
                    <Chip
                      label={episode().name}
                      selected={resume()?.line === lineIndex() && resume()?.episode === index()}
                      disabled={!episode().playable}
                      onPress={() => play(lineIndex(), index())}
                    />
                  )}
                </Each>
              </View>
            </If>
          </View>
        </If>
      </View>
    </Scroll>
  );
}
