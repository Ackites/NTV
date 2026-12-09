// The component gallery: every ui layer component's variants, sizes and states for checking the look against the design ("我的" → component gallery).
import { type JSX, signal, Text, View } from "nsh";
import { nav } from "../nav";
import {
  Artwork,
  Badge,
  Button,
  Chip,
  createLightboxPrefix,
  Empty,
  Field,
  GlassGroup,
  Icon,
  ICON_NAMES,
  IconButton,
  IconTile,
  LightboxImage,
  ListItem,
  ListSection,
  ListSkeleton,
  Page,
  PageBody,
  Panel,
  PosterSkeleton,
  ProgressRing,
  SearchField,
  SectionHeader,
  SelectRow,
  Separator,
  showToast,
  showUndoToast,
  SidebarItem,
  SidebarSection,
  Skeleton,
  Spinner,
  TABULAR,
  TextField,
  Toggle,
} from "../ui";

/** A Douban poster and still (The Shawshank Redemption) to check the loading of images needing a Referer. */
const DOUBAN_REFERER = "https://m.douban.com/";
const DOUBAN_POSTER = "https://img3.doubanio.com/view/photo/m_ratio_poster/public/p2936346968.jpg";
const DOUBAN_STILL = "https://img3.doubanio.com/view/photo/l/public/p490576110.jpg";

/** One section of the gallery. */
function Section(props: { title: string; children: JSX.Element }) {
  return (
    <View class="gap-3">
      <SectionHeader title={props.title} class="px-0" />
      {props.children}
    </View>
  );
}

/** Frosted glass only shows over a picture with content, so a colored gradient with a few blocks stands in for one. */
function Backdrop(props: { children: JSX.Element }) {
  return (
    <View class="h-40 justify-center overflow-hidden rounded-(--radius) bg-linear-to-br from-tile-indigo via-tile-pink to-tile-orange">
      <View class="absolute left-6 top-4 size-20 rounded-full bg-tile-teal" />
      <View class="absolute bottom-3 right-10 h-10 w-32 rounded-(--radius) bg-tile-green" />
      <View class="flex-row items-center justify-around px-4">{props.children}</View>
    </View>
  );
}

export function UiGallery() {
  const query = signal("");
  const url = signal("ftp://x");
  const episode = signal(1);
  const favorite = signal(false);
  const busy = signal(false);
  const enabled = signal(true);
  const region = signal("cn");
  const panel = signal<"right" | "bottom" | null>(null);
  const draft = signal("");
  const expanded = signal(false);
  const side = signal("history");
  const lightboxPrefix = createLightboxPrefix();
  const lightboxImages = [DOUBAN_STILL, DOUBAN_POSTER];

  const startBusy = () => {
    busy.set(true);
    setTimeout(() => busy.set(false), 1500);
  };

  return (
    <Page title="组件展示" onBack={() => nav.pop()}>
      <PageBody class="gap-8">
        <Section title="文字层级">
          <SectionHeader title="今日热门" class="px-0" onAction={() => {}} />
          <Text class="text-[17px] text-foreground">正文 17：一场谋杀案使银行家安迪蒙冤入狱。</Text>
          <Text class="text-[15px] text-foreground">卡片标题 15：肖申克的救赎</Text>
          <Text class="text-[13px] text-muted-foreground">说明 13：1994 · 剧情 犯罪</Text>
        </Section>

        <Section title="影视图片">
          <Text class="text-[13px] text-muted-foreground">
            豆瓣图片不带 Referer 会被拒绝：剧照与第一张海报带 Referer；第二张不带、第三张没有地址，都应是空白占位
          </Text>
          <LightboxImage
            images={lightboxImages}
            index={0}
            referer={DOUBAN_REFERER}
            prefix={lightboxPrefix}
            ratio={16 / 9}
            radius="card"
            accessibilityLabel="剧照 1 / 2"
            class="w-full"
          />
          <View class="flex-row gap-3">
            <Artwork src={DOUBAN_POSTER} referer={DOUBAN_REFERER} ratio={2 / 3} class="w-24 rounded-(--radius-artwork)" />
            <Artwork src={DOUBAN_POSTER} ratio={2 / 3} class="w-24 rounded-(--radius-artwork)" />
            <Artwork src="" ratio={2 / 3} class="w-24 rounded-(--radius-artwork)" />
          </View>
        </Section>

        <Section title="按钮">
          <Button label="播放" icon="play" size="lg" class="self-stretch" onPress={() => {}} />
          <Button label="继续播放 00:12:34" icon="play" size="lg" progress={0.3} class="self-stretch" onPress={() => {}} />
          <View class="flex-row flex-wrap gap-2">
            <Button label="次要" variant="secondary" onPress={() => {}} />
            <Button label="轻量" variant="ghost" onPress={() => {}} />
            <Button label="删除" icon="trash" variant="danger" onPress={() => {}} />
            <Button label="不可用" disabled onPress={() => {}} />
          </View>
          <View class="flex-row flex-wrap items-center gap-2">
            <Button label="小" size="sm" onPress={() => {}} />
            <Button label="中" variant="secondary" onPress={() => {}} />
            <Button label="保存" busyLabel="保存中" busy={busy()} onPress={startBusy} />
          </View>
        </Section>

        <Section title="毛玻璃">
          <Backdrop>
            <IconButton icon="back" label="返回" variant="glass" onPress={() => {}} />
            <IconButton icon="pause" label="暂停" variant="glass" size="lg" onPress={() => {}} />
            <GlassGroup>
              <IconButton icon="list" label="排序" onPress={() => {}} />
              <IconButton icon="refresh" label="刷新" onPress={() => {}} />
            </GlassGroup>
            <Button label="详情" variant="glass" size="sm" onPress={() => {}} />
          </Backdrop>
        </Section>

        <Section title="图标按钮">
          <View class="flex-row flex-wrap items-center gap-2">
            <IconButton icon="more" label="更多" variant="secondary" onPress={() => {}} />
            <IconButton
              icon={favorite() ? "star-filled" : "star"}
              label={favorite() ? "取消收藏" : "收藏"}
              variant="secondary"
              tone={favorite() ? "highlight" : undefined}
              onPress={() => favorite.update((f) => !f)}
            />
            <IconButton icon="search" label="搜索" onPress={() => {}} />
            <IconButton icon="trash" label="不可用" variant="secondary" disabled onPress={() => {}} />
          </View>
        </Section>

        <Section title="芯片">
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

        <Section title="面板">
          <View class="flex-row gap-2">
            <Button label="右侧" size="sm" variant="secondary" onPress={() => panel.set("right")} />
            <Button label="底部" size="sm" variant="secondary" onPress={() => panel.set("bottom")} />
          </View>
          <Panel open={panel() !== null} side={panel() ?? "bottom"} title="播放设置" onClose={() => panel.set(null)}>
            <View class="flex-row flex-wrap gap-2 px-4">
              <Each of={["0.5×", "1×", "1.5×", "2×"]}>{(rate) => <Chip label={rate()} selected={rate() === "1×"} onPress={() => {}} />}</Each>
            </View>
          </Panel>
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
          <Field label="接口地址" error={url().startsWith("http") ? null : "地址需以 http:// 或 https:// 开头"}>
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
        </Section>

        <Section title="展开的搜索框">
          <View class="flex-row items-center gap-3">
            <SearchField
              value={draft()}
              onChange={(v) => {
                expanded.set(true);
                draft.set(v);
              }}
              onSubmit={() => {}}
              expanded={expanded()}
              onExpand={() => expanded.set(true)}
              label="搜索"
              placeholder="电影、剧集、综艺"
              accessibilityLabel="展开的搜索框"
            />
            <If when={expanded()} else={<View class="flex-1" />}>
              <Button
                label="取消"
                variant="ghost"
                size="sm"
                onPress={() => {
                  draft.set("");
                  expanded.set(false);
                }}
              />
            </If>
          </View>
        </Section>

        <Section title="徽章">
          <View class="flex-row flex-wrap items-center gap-2">
            <Badge label="更新至第8集" />
            <Badge label="TV-14" variant="outline" />
            <Badge label="当前" variant="highlight" />
            <Badge label="可用" variant="success" />
            <Badge label="超时" variant="warning" />
            <Badge label="不可播放" variant="danger" />
          </View>
        </Section>

        <Section title="分组列表">
          <ListSection title="播放源">
            <ListItem
              title="示例资源站"
              subtitle="https://cj.site56.example/api.php/provide/vod/"
              leading={<IconTile icon="server" color="green" />}
              trailing={<Badge label="可用" variant="success" />}
              onPress={() => {}}
            />
            <Separator inset />
            <ListItem title="播放历史" leading={<IconTile icon="history" color="blue" />} onPress={() => {}} />
            <Separator inset />
            <ListItem title="收藏" leading={<IconTile icon="star" color="orange" />} onPress={() => {}} />
          </ListSection>
          <ListSection>
            <ListItem title="删除全部源" destructive onPress={() => {}} chevron={false} />
          </ListSection>
          <ListSection title="开关与选项">
            <ListItem title="启用" trailing={<Toggle checked={enabled()} onChange={(v) => enabled.set(v)} label="启用" />} />
            <Separator />
            <SelectRow
              label="地区"
              value={region()}
              options={[
                { value: "cn", label: "中国大陆" },
                { value: "us", label: "美国" },
              ]}
              onChange={(v) => region.set(v)}
            />
          </ListSection>
        </Section>

        <Section title="分栏左栏">
          <View class="gap-6 rounded-(--radius) bg-card p-4">
            <SidebarSection title="内容">
              <SidebarItem icon="history" color="blue" title="播放历史" value="12 部" selected={side() === "history"} onPress={() => side.set("history")} />
              <SidebarItem icon="star" color="orange" title="收藏" value="暂无" selected={side() === "favorites"} onPress={() => side.set("favorites")} />
            </SidebarSection>
            <SidebarSection title="功能">
              <SidebarItem icon="film" color="indigo" title="首页来源" value="豆瓣" selected={side() === "catalogs"} onPress={() => side.set("catalogs")} />
              <SidebarItem icon="server" color="green" title="播放源" value="3 个" selected={side() === "sources"} onPress={() => side.set("sources")} />
            </SidebarSection>
          </View>
        </Section>

        <Section title="加载">
          <View class="flex-row items-center gap-4">
            <Spinner size="sm" />
            <Spinner />
            <Spinner size="lg" tone="muted" />
          </View>
          <View class="flex-row items-center gap-4">
            <Each of={[0, 0.25, 0.6, 1]}>
              {(value) => (
                <View class="size-14 items-center justify-center rounded-full bg-secondary">
                  <ProgressRing value={value()} />
                  <Icon name="play" size="lg" />
                </View>
              )}
            </Each>
          </View>
          <View class="flex-row gap-3">
            <Skeleton class="h-36 w-24" />
            <View class="flex-1 gap-2">
              <Skeleton class="h-5 w-3/4" />
              <Skeleton class="h-4 w-1/2" />
            </View>
          </View>
          {/* The two shapes a page actually loads in: poster cells and grouped list rows */}
          <View class="flex-row gap-3">
            <Each of={[0, 1, 2]}>{(i) => <PosterSkeleton class="w-24" />}</Each>
          </View>
          <ListSkeleton rows={3} leading title />
        </Section>

        <Section title="轻提示">
          <View class="flex-row flex-wrap gap-3">
            <Button label="状态" variant="secondary" onPress={() => showToast("已复制", { icon: "check" })} />
            <Button label="撤销" variant="secondary" onPress={() => showUndoToast("已移除", () => showToast("已恢复"))} />
          </View>
        </Section>

        <Section title="等宽数字">
          <View class="flex-row gap-6">
            <View class="gap-1">
              <Text class="text-[13px] text-muted-foreground">默认</Text>
              <Text class="text-[17px] text-foreground">12:34:56</Text>
              <Text class="text-[17px] text-foreground">45%</Text>
            </View>
            <View class="gap-1">
              <Text class="text-[13px] text-muted-foreground">TABULAR</Text>
              <Text class="text-[17px] text-foreground" style={TABULAR}>12:34:56</Text>
              <Text class="text-[17px] text-foreground" style={TABULAR}>45%</Text>
            </View>
          </View>
        </Section>

        <Section title="空状态">
          <Empty icon="film" title="还没有播放源">
            <Button label="添加播放源" icon="plus" onPress={() => {}} />
          </Empty>
          <Empty mini icon="search" title="没有找到">
            <Button label="重试" size="sm" variant="secondary" onPress={() => {}} />
          </Empty>
        </Section>

        <Section title="图标">
          <View class="flex-row flex-wrap gap-4">
            <Each of={ICON_NAMES}>
              {(name) => (
                <View class="w-16 items-center gap-1">
                  <Icon name={name()} size="lg" />
                  <Text class="text-[11px] text-muted-foreground line-clamp-1">{name()}</Text>
                </View>
              )}
            </Each>
          </View>
        </Section>
      </PageBody>
    </Page>
  );
}
