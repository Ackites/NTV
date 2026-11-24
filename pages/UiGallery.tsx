import { type JSX, Scroll, setColorScheme, signal, Text, View } from "nsh";
import { NavPage } from "nsh/base";
import { nav } from "../nav";
import {
  Badge,
  Button,
  Chip,
  Empty,
  Field,
  Icon,
  ICON_NAMES,
  IconButton,
  ListItem,
  ListSection,
  Separator,
  Skeleton,
  Spinner,
  PageHeader,
  TextField,
} from "../ui";

const SCHEMES = [
  { id: "system", label: "跟随系统" },
  { id: "light", label: "浅色" },
  { id: "dark", label: "深色" },
] as const;

/** One section of the gallery. */
function Section(props: { title: string; children: JSX.Element }) {
  return (
    <View class="gap-3">
      <Text class="text-lg font-semibold text-foreground">{props.title}</Text>
      {props.children}
    </View>
  );
}

export function UiGallery() {
  const scheme = signal<(typeof SCHEMES)[number]["id"]>("system");
  const query = signal("");
  const url = signal("ftp://x");
  const episode = signal(1);
  const favorite = signal(false);
  const busy = signal(false);

  const startBusy = () => {
    busy.set(true);
    setTimeout(() => busy.set(false), 1500);
  };

  return (
    <NavPage title="组件展示" header={<PageHeader title="组件展示" onBack={() => nav.pop()} />}>
    <Scroll class="flex-1 bg-background">
      <View class="gap-8 p-4 pb-[env(safe-area-inset-bottom)]">
        <View class="gap-3">
          <View class="flex-row flex-wrap gap-2">
            <Each of={[...SCHEMES]} key={(s) => s.id}>
              {(s) => (
                <Chip
                  label={s().label}
                  selected={scheme() === s().id}
                  onPress={() => {
                    scheme.set(s().id);
                    setColorScheme(s().id);
                  }}
                />
              )}
            </Each>
          </View>
        </View>

        <Section title="按钮">
          <View class="flex-row flex-wrap gap-2">
            <Button label="播放" icon="play" onPress={() => {}} />
            <Button label="次要" variant="secondary" onPress={() => {}} />
            <Button label="描边" variant="outline" onPress={() => {}} />
            <Button label="轻量" variant="ghost" onPress={() => {}} />
            <Button label="删除" icon="trash" variant="danger" onPress={() => {}} />
          </View>
          <View class="flex-row flex-wrap items-center gap-2">
            <Button label="小" size="sm" onPress={() => {}} />
            <Button label="中" size="md" onPress={() => {}} />
            <Button label="大" size="lg" onPress={() => {}} />
          </View>
          <View class="flex-row flex-wrap gap-2">
            <Button label={busy() ? "测试中" : "测试连接"} icon="refresh" busy={busy()} onPress={startBusy} />
            <Button label="不可用" disabled onPress={() => {}} />
          </View>
          <Button label="整行按钮" size="lg" class="self-stretch" onPress={() => {}} />
        </Section>

        <Section title="图标按钮">
          <View class="flex-row flex-wrap items-center gap-2">
            <IconButton icon="back" label="返回" onPress={() => {}} />
            <IconButton
              icon={favorite() ? "star-filled" : "star"}
              label={favorite() ? "取消收藏" : "收藏"}
              tone={favorite() ? "primary" : undefined}
              onPress={() => favorite.update((f) => !f)}
            />
            <IconButton icon="search" label="搜索" variant="secondary" onPress={() => {}} />
            <IconButton icon="play" label="播放" variant="primary" size="lg" onPress={() => {}} />
            <View class="rounded-(--radius) bg-muted p-2">
              <IconButton icon="fullscreen" label="全屏" variant="overlay" onPress={() => {}} />
            </View>
            <IconButton icon="trash" label="不可用" disabled onPress={() => {}} />
          </View>
        </Section>

        <Section title="选集芯片">
          <View class="flex-row flex-wrap gap-2">
            <Each of={[1, 2, 3, 4, 5, 6, 7, 8]}>
              {(n) => (
                <Chip
                  label={`第${String(n()).padStart(2, "0")}集`}
                  selected={episode() === n()}
                  disabled={n() === 8}
                  onPress={() => episode.set(n())}
                />
              )}
            </Each>
          </View>
        </Section>

        <Section title="输入框">
          <TextField
            value={query()}
            onChange={(v) => query.set(v)}
            placeholder="搜索片名"
            icon="search"
            clearable
            returnKeyType="search"
          />
          <Field label="接口地址" hint="苹果 CMS V10 采集接口" error={url().startsWith("http") ? null : "地址需以 http:// 或 https:// 开头"}>
            <TextField
              value={url()}
              onChange={(v) => url.set(v)}
              placeholder="https://…/api.php/provide/vod/"
              keyboardType="url"
              autoCapitalize="none"
              autoCorrect={false}
              invalid={!url().startsWith("http")}
            />
          </Field>
          <TextField value="只读内容" onChange={() => {}} disabled />
        </Section>

        <Section title="徽章">
          <View class="flex-row flex-wrap gap-2">
            <Badge label="更新至第8集" />
            <Badge label="HD" variant="primary" />
            <Badge label="可用" variant="success" />
            <Badge label="超时" variant="warning" />
            <Badge label="不可播放" variant="danger" />
          </View>
        </Section>

        <Section title="列表">
          <ListSection title="资源站">
            <ListItem
              title="量子资源"
              subtitle="https://cj.lziapi.com/api.php/provide/vod/"
              leading={<Icon name="server" tone="muted" />}
              trailing={<Badge label="可用" variant="success" />}
            />
            <Separator inset />
            <ListItem title="播放历史" leading={<Icon name="history" tone="muted" />} onPress={() => {}} />
            <Separator inset />
            <ListItem title="删除全部源" destructive onPress={() => {}} chevron={false} />
          </ListSection>
        </Section>

        <Section title="加载">
          <View class="flex-row items-center gap-4">
            <Spinner size="sm" />
            <Spinner />
            <Spinner size="lg" tone="muted" />
          </View>
          <View class="flex-row gap-3">
            <Skeleton class="h-36 w-24" />
            <View class="flex-1 gap-2">
              <Skeleton class="h-5 w-3/4" />
              <Skeleton class="h-4 w-1/2" />
              <Skeleton class="h-4 w-2/3" />
            </View>
          </View>
        </Section>

        <Section title="空状态">
          <Empty icon="film" title="还没有添加资源站" description="添加一个苹果 CMS 采集接口后即可浏览影片">
            <Button label="添加资源站" icon="plus" onPress={() => {}} />
          </Empty>
        </Section>

        <Section title="图标">
          <View class="flex-row flex-wrap gap-4">
            <Each of={ICON_NAMES}>
              {(name) => (
                <View class="w-16 items-center gap-1">
                  <Icon name={name()} size="lg" />
                  <Text class="text-xs text-muted-foreground line-clamp-1">{name()}</Text>
                </View>
              )}
            </Each>
          </View>
        </Section>
      </View>
    </Scroll>
    </NavPage>
  );
}
