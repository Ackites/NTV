// The API client: every request goes through the host's `http`, and only to the hosts `@hosts`
// declares (the host refuses the rest, redirects included).
//
// Keep the module top level free of requests: a call runs in a fresh environment, so the top level
// runs again every time. Only constants and functions belong here; anything that must survive a
// call goes into `storage` (on disk) or `cache` (in memory, with a lifetime).

const API = "https://api.example.com";

/** What the API returns for a list. */
interface ApiList {
  items: ApiItem[];
  page: number;
  pages: number;
}

interface ApiItem {
  id: string | number;
  type: string;
  name: string;
  original_name?: string;
  release_year?: string | number;
  score?: number;
  poster?: string;
  note?: string;
}

/** The API's own shape → the media entry the host accepts. */
function toMedia(item: ApiItem): NTV.Media {
  return {
    id: item.id,
    kind: item.type === "series" ? "tv" : "movie",
    title: item.name,
    originalTitle: item.original_name,
    year: item.release_year,
    rating: item.score,
    poster: item.poster,
    subtitle: item.note,
  };
}

/** A GET returning parsed JSON; `util.parseJson` keeps ids larger than 2^53 exact. */
async function getJson<T>(path: string): Promise<T> {
  // A token the user filled in would go here: config.API_KEY, declared with @setting
  const body = await http.get(`${API}${path}`, { Accept: "application/json" });
  return util.parseJson(body) as T;
}

/** One page of a ranking or of a search (`search:<keyword>`). */
export async function fetchList(id: string, page: number): Promise<NTV.Page<NTV.Media>> {
  const keyword = id.startsWith("search:") ? id.slice("search:".length) : "";
  const path = keyword
    ? `/search?q=${encodeURIComponent(keyword)}&page=${page}`
    : `/list/${encodeURIComponent(id)}?page=${page}`;
  const data = await getJson<ApiList>(path);
  return { items: (data.items ?? []).map(toMedia), hasMore: data.page < data.pages };
}

/** A media's detail: the body is whatever sections the plugin decides to show, in its own order. */
export async function fetchDetail(id: string): Promise<NTV.MediaDetail | null> {
  const item = await getJson<ApiItem & { overview?: string; backdrop?: string }>(`/detail/${encodeURIComponent(id)}`);
  if (!item?.id) return null;
  return {
    ...toMedia(item),
    backdrop: item.backdrop,
    sections: [{ id: "synopsis", layout: "text", text: item.overview ?? "" }],
  };
}
