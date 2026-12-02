// The third-party notices the app shows (About → open source licenses): every component it ships with its license texts, generated
// into assets/licenses.json by tools/licenses.mjs from the build's dependency graph. The file is about 1 MB, so it is read only when
// the page opens, once per run.
import licensesUrl from "../assets/licenses.json?url";

/** Where a component comes from: native libraries, Android (Java) libraries and Rust crates. */
export type ComponentGroup = "native" | "android" | "rust";

export interface Component {
  group: ComponentGroup;
  name: string;
  version: string;
  /** An SPDX expression such as `MIT OR Apache-2.0`. */
  license: string;
  url: string;
  /** How the component is built into the app and where its source is, when its license asks for that (LGPL). */
  note?: string;
  /** Indices into `Notices.texts`. */
  texts: number[];
}

export interface Notices {
  components: Component[];
  /** The license texts, each kept once. */
  texts: string[];
}

let loading: Promise<Notices> | null = null;

/** The notices, read from the bundled file the first time; a failed read is tried again next time. */
export function loadNotices(): Promise<Notices> {
  loading ??= fetch(licensesUrl)
    .then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json() as Promise<Notices>;
    })
    .catch((error: unknown) => {
      loading = null;
      throw error;
    });
  return loading;
}
