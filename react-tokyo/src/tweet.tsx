import type { Child, Self } from "suraido.js";

/** X の公式の埋め込みの読み込み口（https://developer.x.com/en/docs/x-for-websites/embedded-tweets）。 */
const WIDGETS = "https://platform.twitter.com/widgets.js";

type Widgets = {
  createTweet: (
    id: string,
    target: HTMLElement,
    options?: Record<string, string | number | boolean>,
  ) => Promise<HTMLElement | undefined>;
};

type TwitterWindow = Window & { twttr?: { widgets?: Widgets } };

type Props = {
  /** 投稿の ID（URL の status/ のあとの数字）。 */
  id: string;
  /** 埋め込みが出ないときに代わりに見せる中身。 */
  children: Child;
};

/**
 * X の投稿を埋め込む場所。中身は、スライドの `after` で `drawTweets` が X の公式の埋め込みに置き換える。
 * 会場の電波がなくて埋め込みが読めないときは、children（投稿のプレビューの札）がそのまま残る。
 */
export function Tweet({ id, children }: Props) {
  return (
    <div class="tweet" data-tweet={id}>
      {children}
    </div>
  );
}

/** widgets.js を1回だけ読み、twttr.widgets を返す。読めなければ失敗する。 */
function loadWidgets(): Promise<Widgets> {
  const win = window as TwitterWindow;
  return new Promise((resolve, reject) => {
    const ready = win.twttr?.widgets;
    if (ready) {
      resolve(ready);
      return;
    }
    const found = document.querySelector<HTMLScriptElement>(`script[src="${WIDGETS}"]`);
    const script =
      found ?? Object.assign(document.createElement("script"), { src: WIDGETS, async: true });
    script.addEventListener("load", () => {
      const widgets = win.twttr?.widgets;
      if (widgets) resolve(widgets);
      else reject(new Error("twttr.widgets がない"));
    });
    script.addEventListener("error", () => reject(new Error("widgets.js を読めない")));
    if (!found) document.head.append(script);
  });
}

/**
 * スライドの中の投稿を埋め込む。スライドの setup で `drawTweets(self)` と呼ぶ。
 * 埋め込みが出たら代わりの札を外す。出なければ札を残す。描いた印（data-drawn）で、二重に描かない。
 */
export function drawTweets({ after }: Pick<Self, "after">): void {
  after(() => {
    for (const host of document.querySelectorAll<HTMLElement>("[data-tweet]:not([data-drawn])")) {
      const id = host.dataset.tweet ?? "";
      host.dataset.drawn = "1";
      const fallback = [...host.children];
      loadWidgets()
        .then((widgets) =>
          widgets.createTweet(id, host, {
            lang: "ja",
            dnt: true,
            conversation: "none",
            align: "center",
          }),
        )
        .then((tweet) => {
          if (tweet) for (const el of fallback) el.remove();
        })
        .catch(() => {
          // 電波がないときは札を残す
        });
    }
  });
}
