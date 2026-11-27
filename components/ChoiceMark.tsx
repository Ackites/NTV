// The state at the right of a row in a choice list (the home source, the theme): a tick when selected, or "需要配置" when the plugin's required settings are incomplete and it cannot be chosen.
import { isConfigured } from "../store/settings";
import type { Plugin } from "../store/plugins";
import { Badge, Icon } from "../ui";

export function ChoiceMark(props: { plugin: Plugin | null; chosen: boolean }) {
  return (
    <If when={props.plugin && !isConfigured(props.plugin)} else={<If when={props.chosen}><Icon name="check" tone="highlight" /></If>}>
      <Badge label="需要配置" variant="warning" />
    </If>
  );
}
