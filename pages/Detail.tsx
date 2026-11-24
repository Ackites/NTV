import { View } from "nsh";
import { NavPage } from "nsh/base";
import { FavoriteButton, loadVodDetail, VodDetailView } from "../components/VodDetail";
import { nav } from "../nav";
import { PageHeader } from "../ui";

export function Detail(props: { api: string; id: string; title: string }) {
  const detail = loadVodDetail(() => ({ api: props.api, id: props.id, title: props.title }));
  const title = () => detail()?.summary.name ?? props.title;
  const favorite = () => <FavoriteButton api={props.api} id={props.id} vod={detail()} />;

  return (
    <NavPage
      title={title()}
      header={<PageHeader title={title()} onBack={() => nav.pop()} trailing={favorite()} />}
      headerRight={favorite()}
    >
      <View class="flex-1 bg-background">
        <VodDetailView api={props.api} id={props.id} detail={detail} />
      </View>
    </NavPage>
  );
}
