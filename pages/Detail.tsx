import { loadVodDetail, FavoriteButton, VodDetailView } from "../components/VodDetail";
import { nav } from "../nav";
import { Page } from "../ui";

export function Detail(props: { api: string; id: string; title: string }) {
  const detail = loadVodDetail(() => ({ api: props.api, id: props.id, title: props.title }));
  const title = () => detail()?.summary.name ?? props.title;
  return (
    <Page
      title={title()}
      onBack={() => nav.pop()}
      actions={<FavoriteButton api={props.api} id={props.id} vod={detail()} />}
    >
      <VodDetailView api={props.api} id={props.id} detail={detail} />
    </Page>
  );
}
