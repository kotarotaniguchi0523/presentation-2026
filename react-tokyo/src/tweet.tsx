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

/** 読み込み中の widgets.js。読み込みは1回だけにする。 */
let loading: Promise<Widgets> | undefined;

/** widgets.js を1回だけ読み、twttr.widgets を返す。読めなければ失敗する。 */
function loadWidgets(): Promise<Widgets> {
  loading ??= readWidgets();
  loading.catch(() => {
    // 失敗したら次に呼ばれたときに読み直す
    loading = undefined;
  });
  return loading;
}

/**
 * デッキを開いたときに widgets.js を先に読んでおく。
 * 18枚目に来てから読むと、札から埋め込みに変わるまでの間が長くなる。
 */
export function preloadTweets(): void {
  loadWidgets().catch(() => {
    // 電波がないときは札を残す
  });
}

function readWidgets(): Promise<Widgets> {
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

/** 埋め込みを広げる上限の倍率。X の埋め込みは幅550px まで。 */
const MAX_SCALE = 1.4;

/** 見出しの下で埋め込みに使える高さ（1080px のステージの中の px）。 */
const ROOM = 720;

/**
 * 埋め込みを、列の幅と ROOM の高さに収まる大きさまで広げる。
 * 埋め込みの高さは読み込みのあとで変わるので、変わるたびに測り直す。
 * transform は場所を取らないので、広げたぶんの高さを host に持たせる。
 */
function fit(host: HTMLElement, tweet: HTMLElement, signal: AbortSignal): void {
  const resize = () => {
    const height = tweet.offsetHeight;
    const width = tweet.offsetWidth;
    if (height === 0 || width === 0) return;
    const scale = Math.min(MAX_SCALE, ROOM / height, host.clientWidth / width);
    tweet.style.transformOrigin = "top center";
    tweet.style.transform = `scale(${scale})`;
    host.style.height = `${height * scale}px`;
  };
  const observer = new ResizeObserver(resize);
  observer.observe(tweet);
  signal.addEventListener("abort", () => observer.disconnect());
  resize();
}

/**
 * スライドの中の投稿を埋め込む。スライドの setup で `drawTweets(self)` と呼ぶ。
 * 埋め込みが出たら代わりの札を外す。出なければ札を残す。描いた印（data-drawn）で、二重に描かない。
 */
export function drawTweets({ after, signal }: Pick<Self, "after" | "signal">): void {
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
          if (!tweet) return;
          for (const el of fallback) el.remove();
          fit(host, tweet, signal);
        })
        .catch(() => {
          // 電波がないときは札を残す
        });
    }
  });
}
