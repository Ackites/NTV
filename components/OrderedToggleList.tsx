// Ordered list page with per-row enable toggle, optional warning badge and long-press reorder menu (shared by Sources and Resolvers).
import { type JSX, View } from "nsh";
import { t } from "../lib/i18n";
import { type Move, moveLabel, movesAt } from "../lib/order";
import { nav } from "../nav";
import {
  Badge,
  Button,
  Centered,
  DividedList,
  Empty,
  HoldMenu,
  type IconName,
  IconTile,
  ListItem,
  ListSection,
  Page,
  PageBody,
  type TileColor,
  Toggle,
} from "../ui";

export function OrderedToggleList<T>(props: {
  title: string;
  actions?: JSX.Element;
  sectionTitle?: string;
  items: readonly T[];
  keyOf: (item: T) => string;
  icon: IconName;
  activeColor: TileColor;
  itemTitle: (item: T) => string;
  itemSubtitle: (item: T) => string;
  enabled: (item: T) => boolean;
  /** Non-null string renders a warning badge and dims the icon tile. */
  warning: (item: T) => string | null;
  onToggle: (item: T, enabled: boolean) => void;
  onMove: (item: T, move: Move) => void;
  onPress: (item: T) => void;
  emptyTitle: string;
  emptyActionLabel: string;
  onEmptyAction: () => void;
}) {
  return (
    <Page title={props.title} onBack={() => nav.pop()} actions={props.actions}>
      <View class="flex-1">
        <If
          when={props.items.length > 0}
          else={
            <Centered>
              <Empty icon={props.icon} title={props.emptyTitle}>
                <Button label={props.emptyActionLabel} icon="plus" onPress={props.onEmptyAction} />
              </Empty>
            </Centered>
          }
        >
          <PageBody>
            <ListSection title={props.sectionTitle}>
              <DividedList each={props.items} key={props.keyOf} inset>
                {(item, index) => {
                  const warn = () => props.warning(item());
                  const on = () => props.enabled(item());
                  return (
                    <HoldMenu
                      actions={movesAt(index(), props.items.length).map((m) => ({ id: m, label: moveLabel(m) }))}
                      onSelect={(move) => props.onMove(item(), move as Move)}
                    >
                      <ListItem
                        title={props.itemTitle(item())}
                        subtitle={props.itemSubtitle(item())}
                        leading={<IconTile icon={props.icon} color={!warn() && on() ? props.activeColor : "gray"} />}
                        trailing={
                          <View class="flex-row items-center gap-3">
                            <If when={warn()}>{(label) => <Badge label={label()} variant="warning" />}</If>
                            <Toggle
                              checked={on()}
                              onChange={(checked) => props.onToggle(item(), checked)}
                              label={t("common.enable_label", { name: props.itemTitle(item()) })}
                            />
                          </View>
                        }
                        onPress={() => props.onPress(item())}
                        chevron={false}
                      />
                    </HoldMenu>
                  );
                }}
              </DividedList>
            </ListSection>
          </PageBody>
        </If>
      </View>
    </Page>
  );
}
