import { Center, Cols, deck, Pad, slide, Step } from "suraido.js";
import "suraido.js/deck.css";
import "suraido.js/themes/olivia.css";
import "./slides.css";
import system from "./diagrams/system.drawio?raw";
import { Drawio } from "./drawio";
import board from "./images/board-3teams.png";
import lobby from "./images/lobby-teams.png";
import jotaiLogo from "./images/logos/jotai.svg";
import oxcLogo from "./images/logos/oxc.svg";
import tanstackLogo from "./images/logos/tanstack.svg";
import xstateMark from "./images/logos/xstate-mark.svg";
import xstateLogo from "./images/logos/xstate.svg";
import analyticsIcon from "./icons/cloudflare/analytics.svg";
import logsIcon from "./icons/cloudflare/logs.svg";
import qr from "./images/qr-party-game.svg";
import singing from "./images/singing-board.png";
import { drawMermaid, Mermaid } from "./mermaid";
import { drawTweets, preloadTweets, Tweet } from "./tweet";

// 話す言葉は Script.md にある（suraido.js 0.4.0 にはスピーカーノートがない）

/** 本番の URL（cloudflare.config.ts の workersDev と、アカウントの workers.dev のサブドメイン）。 */
const SITE = "party-game.r02takako.workers.dev";

/** 15枚目の元にした @poteto さんの投稿（2026-12-03）。追跡用のクエリは外してある。 */
const POTETO_POST = "https://x.com/poteto/status/2128595523787431957";

/** 投稿の ID（POTETO_POST の status/ のあと）。 */
const POTETO_POST_ID = "2128595523787431957";

/**
 * 投稿の札。15枚目は X の公式の埋め込みで投稿を見せ、会場の電波がなくて埋め込みが読めないときだけ、
 * この札が代わりに残る。札を押すと投稿が開く。
 */
const PotetoSource = () => (
  <a class="post-card" href={POTETO_POST}>
    <span class="post-head">
      <b>poteto</b>
      <span>@poteto · 2026-12-03</span>
    </span>
    <span class="post-link">{POTETO_POST.replace("https://", "")}</span>
  </a>
);

/**
 * ライブラリのロゴ。文字の高さで置く。出どころと使い方の決まりは images/logos/README.md。
 * 名前の入ったロゴ（Jotai・XState）は名前の代わりに置き、name を読み上げる。
 * 印だけのロゴは名前のすぐ前に置き、名前は文字で書くので読み上げには出さない。
 */
const Logo = ({ src, name = "" }: { src: string; name?: string }) => (
  <img class={name ? "logo word" : "logo"} src={src} alt={name} />
);

/**
 * Cloudflare の製品アイコン（src/icons/cloudflare/、CC BY 4.0）。構成図と同じオレンジで塗る。
 * 名前は横に文字で書くので、読み上げには出さない。
 */
const ProductIcon = ({ src }: { src: string }) => (
  <span class="product-icon" style={`--icon: url("${src}")`} aria-hidden="true" />
);

/** デモ動画。public/demo.mp4 に置くと流れる。置くまでは盤面の画面写真を出す。 */
const DEMO_VIDEO = "./demo.mp4";

const Cover = slide({ path: "cover" }, () => (
  <Pad class="cover cover-photo">
    <div class="cover-text">
      <p class="kicker">React Tokyo / LT</p>
      <h1>
        1企画のために
        <br />
        割と手の込んだ
        <br />
        アプリを作った話
      </h1>
      <p class="sub">
        AI が書いたコードの手直しを
        <br />
        機械で減らす仕組み
      </p>
      <p class="lead">谷口昂太郎</p>
    </div>
  </Pad>
));

const Background = slide({ path: "background" }, () => (
  <Pad>
    <h2>忘年会で TUBE カジノをやりたかった</h2>
    <ul>
      <li>元ネタは「水曜日のダウンタウン」の TUBE カジノ</li>
      <li>歌手ごとに使いがちな言葉がある（TUBE なら湘南・夏・海）</li>
      <li>曲は「青と夏」「高嶺の花子さん」「トリセツ」</li>
      <li>20代前半〜30代後半が知っている歌手から選んだ</li>
      <li>音源はゲームに入れられないので 企画チームが生で歌う</li>
    </ul>
  </Pad>
));

const Rules = slide({ path: "rules" }, () => (
  <Pad>
    <h2>1曲の遊び方</h2>
    <Cols ratio="3fr 2fr">
      <ol class="rules">
        <li>
          <b>盤面が出る</b>
          <span>歌手名と16のワード（うち11が当たり） 曲名はまだ出ない</span>
        </li>
        <Step>
          <li>
            <b>30秒で賭ける</b>
            <span>オッズは歌手のイメージに応じた×2〜×20の5段階</span>
          </li>
        </Step>
        <Step>
          <li>
            <b>締め切ると曲名が出る</b>
            <span>ここで初めて答えの曲がわかる</span>
          </li>
        </Step>
        <Step>
          <li>
            <b>企画チームが歌う</b>
            <span>歌われたワードがみんなのスマホで光る</span>
          </li>
        </Step>
        <Step>
          <li>
            <b>答えを開示</b>
            <span>配当は賭け額×オッズ（何回歌われても1回ぶん）</span>
          </li>
        </Step>
      </ol>
      <img
        class="shot-phone"
        src={singing}
        width="1170"
        height="1412"
        alt="歌っている間の盤面。歌われた「君」と「笑顔」のカードが光っている"
      />
    </Cols>
  </Pad>
));

const Demo = slide({ path: "demo" }, () => (
  <Pad>
    <h2>できたもの</h2>
    <div class="phones demo">
      <video
        src={DEMO_VIDEO}
        poster={board}
        preload="auto"
        autoplay
        muted
        loop
        playsinline
        aria-describedby="demo-description"
      />
      <img
        src={lobby}
        width="1170"
        height="1475"
        alt="ロビー。部屋番号の下にチームごとにメンバーが並ぶ"
      />
    </div>
    <p id="demo-description" hidden>
      音のない動画。司会者がルームを作り、参加者がそれぞれのスマホから入ってワードにチップを置く。曲のあとの結果発表で、当たりとチームの増減が出るまで。
    </p>
  </Pad>
));

const Question = slide({ path: "question" }, () => (
  <Center class="crosshead">
    <h2>
      AI が書いたコードの
      <br />
      手直しを減らすには？
    </h2>
  </Center>
));

/** 状態の置き場。ルーム（Durable Object）にだけ状態があり、スマホは届いた状態を atom に入れて描く。 */
const ARCHITECTURE = `flowchart LR
  subgraph phone[みんなのスマホ]
    atom[atom] --> view[React]
  end
  room[ルーム<br/>Durable Object]
  room -->|状態を配る| atom
  view -->|操作を送る| room
  classDef mark fill:#b35a45,stroke:#b35a45,color:#ffffff
  class room mark`;

const Architecture = slide({ path: "architecture" }, (self) => {
  drawMermaid(self);
  return () => (
    <Pad>
      <h2>状態はサーバーの1か所にだけ置く</h2>
      <Mermaid source={ARCHITECTURE} font={40} />
      <ul class="under">
        <li>
          スマホは届いた状態を <Logo src={jotaiLogo} name="Jotai" /> の atom に入れ 画面を描くだけ
        </li>
        <li>
          ルームでは <Logo src={xstateLogo} name="XState" /> v6 が局面を決める
        </li>
      </ul>
    </Pad>
  );
});

const System = slide({ path: "system" }, () => (
  <Pad>
    <h2>Cloudflare の無料プランで動かす</h2>
    <Drawio
      xml={system}
      label="システム構成図。スマホは静的アセットから画面を読み、WebSocket で Worker につなぐ。Worker はルームの Durable Object へつなぎ、Rate Limiting、Analytics Engine、Workers Logs を使う。Workers Builds が Worker をデプロイする。インフラは AI が Cloudflare の MCP で作り、人は承認だけする。"
    />
  </Pad>
));

const Observe = slide({ path: "observe" }, () => (
  <Pad>
    <h2>数は Analytics Engine に 中身は Workers Logs に</h2>
    <Cols>
      <div>
        <h3>
          <ProductIcon src={analyticsIcon} />
          Workers Analytics Engine
        </h3>
        <ul>
          <li>画面のエラーとルームへの接続を数える</li>
          <li>1件1点で 間引かずに書く</li>
          <li>エラーの数 ÷ 接続の数で割合を出す</li>
          <li>部屋番号と端末の名前は書かない</li>
        </ul>
      </div>
      <div>
        <h3>
          <ProductIcon src={logsIcon} />
          Workers Logs
        </h3>
        <ul>
          <li>エラーの文とスタックを読む</li>
          <li>同じ原因は1分に3行まで書く</li>
          <li>画面が使えなくなったときだけ メールが来る</li>
        </ul>
      </div>
    </Cols>
    <Step>
      <p class="note">
        100台が同じエラーを出しても Logs は1分に3行
        <br />
        無料枠を超えても捨てられるだけで 払いは起きない
      </p>
    </Step>
  </Pad>
));

const Router = slide({ path: "router" }, () => (
  <Pad>
    <h2>
      <Logo src={tanstackLogo} />
      TanStack Start を選んだ理由
    </h2>
    <blockquote>
      server function と
      <br />
      client-first なルーターを使いたかった
      <br />
      会場の電波が弱いかもしれないから
    </blockquote>
    <ul class="under">
      <li>server function はルームの作成・確認・参加の3つだけ</li>
      <li>トップ画面はビルドのときに作っておく</li>
      <li>ゲームの画面は ssr: false で端末だけで動く</li>
      <li>部屋番号を打っている間に loader を先に呼ぶ（preloadRoute）</li>
    </ul>
  </Pad>
));

const Checks = slide({ path: "checks" }, () => (
  <Pad>
    <h2>4つの検査は見るものが違う</h2>
    <table class="checks">
      <thead>
        <tr>
          <th scope="col">検査</th>
          <th scope="col">正しさの元</th>
          <th scope="col">見つけるもの</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <th scope="row">
            <Logo src={xstateMark} />
            XState のモデル
          </th>
          <td>要件から描いた状態機械</td>
          <td>通っていない遷移と画面の食い違い</td>
        </tr>
        <tr>
          <th scope="row">
            <Logo src={tanstackLogo} />
            オラクル
          </th>
          <td>要件から書いた純粋な関数</td>
          <td>法則の破れと弱い法則</td>
        </tr>
        <tr>
          <th scope="row">mutator</th>
          <td>今あるテスト</td>
          <td>コードの変化に気づかないテスト</td>
        </tr>
        <tr>
          <th scope="row">Tear</th>
          <td>守るべき決まり</td>
          <td>届く順と同時の操作で起きるバグ</td>
        </tr>
      </tbody>
    </table>
  </Pad>
));

const Mutator = slide({ path: "mutator" }, () => (
  <Pad>
    <h2>mutator は変えた行だけを壊して試す</h2>
    <p class="pkg">
      <code>@mizchi/mutator</code>
    </p>
    <ul>
      <li>変えた行を少しずつ壊し そのたびにテストを流す</li>
      <li>テストが通ったら その変化に気づかないテストが残っている</li>
    </ul>
    <div class="big stack">
      <b>43.9% → 51.6%</b>
      <span>壊したコードにテストが気づいた割合（入れた日 → テストを足したあと）</span>
    </div>
    <Step>
      <p class="note">
        全体で回すと CI が8分半かかった
        <br />
        コミット前に45秒 プッシュ前に240秒だけ回す
      </p>
    </Step>
  </Pad>
));

const Gaps = slide({ path: "gaps" }, () => (
  <Pad>
    <h2>オラクルの検査が見つけたテストの抜け</h2>
    <div class="big">
      <b>21 / 24</b>
      <span>ランダムテストが試していた司会の操作</span>
    </div>
    <ul>
      <li>あとから足した歌唱中の3種は一度も試していなかった</li>
      <li>プッシュ前の検査が抜けを16件見つけて止めた</li>
    </ul>
    <Step>
      <p class="note">
        CI でだけ落ちた画面テストもあった
        <br />
        見えないラジオボタンを force: true で押して 別の歌手を選んでいた
      </p>
    </Step>
  </Pad>
));

const Tear = slide({ path: "tear" }, () => (
  <Pad>
    <h2>Tear は届く順を変えて競合を探す</h2>
    <p class="pkg">
      <code>@anomaly/tear</code>
      OpenCode の開発者が作った
    </p>
    <ul>
      <li>本物のルームと端末3台を偽の WebSocket でつなぐ</li>
      <li>届く順 切断 つなぎ直し 時計を Tear が選ぶ</li>
      <li>同じ番に2つの操作を起こす</li>
    </ul>
    <div class="big">
      <b>15 / 400</b>
      <span>手持ちのチップが 0 より下になった回</span>
    </div>
    <Step>
      <p class="note">
        同じチームの2台が同時に賭けると起きた
        <br />
        手持ちを 0 で止めて直し 直す前に落ちるテストも足した
      </p>
    </Step>
  </Pad>
));

const Lint = slide({ path: "lint" }, () => (
  <Pad>
    <h2>lint の判断は機械に 設定の変更は人に</h2>
    <ul>
      <li>
        <Logo src={oxcLogo} />
        oxlint の全カテゴリをエラーにし 独自の規則も足した
      </li>
      <li>lint を無効にしていた21か所はコードを直してなくした</li>
    </ul>
    <blockquote>人に判断させたら意味ないだろ</blockquote>
    <ul>
      <li>lint の設定はロックファイルに控え AI のコミットでは変えられない</li>
    </ul>
  </Pad>
));

const Docs = slide({ path: "docs" }, (self) => {
  drawTweets(self);
  return () => (
    <Pad>
      <h2>AI 向けの文書を消して規則にする（poteto 式）</h2>
      <Cols>
        <div>
          <h3>エージェント向けの文書を見直す</h3>
          <ul>
            <li>コードの言い換えは消す</li>
            <li>機械で確かめられる決まりは lint・型・テストへ</li>
            <li>判断だけ短く残す</li>
          </ul>
          <div class="big stack">
            <b>-86%</b>
            <span>設計と運用の文書 398KB → 57KB</span>
          </div>
        </div>
        <Tweet id={POTETO_POST_ID}>
          <PotetoSource />
        </Tweet>
      </Cols>
      <Step>
        <p class="note">
          同じ課題を18回解かせても点は同じ
          <br />
          減らしても困らなかった
        </p>
      </Step>
    </Pad>
  );
});

const Measure = slide({ path: "measure" }, () => (
  <Pad>
    <h2>Chrome DevTools MCP で遅い所を見つける</h2>
    <table class="perf">
      <thead>
        <tr>
          <th scope="col">見つけた所</th>
          <th scope="col">計測した値</th>
          <th scope="col">条件</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <th scope="row">トップの表示（LCP）</th>
          <td>
            <b>3.0秒</b>
            <br />
            絵を先に読むと 1.6秒
          </td>
          <td>Fast 3G と CPU 4倍の遅さ</td>
        </tr>
        <tr>
          <th scope="row">演出ごとの WebSocket 送信量</th>
          <td>
            <b>ルーム全体で約45KB</b>
            <br />
            賭けを集計すると約3KB
            <br />
            差分だけ送れば約60B
          </td>
          <td>296回賭けたあと</td>
        </tr>
        <tr>
          <th scope="row">操作のたびに増える DOM</th>
          <td>
            直す前 <b>228個 → 589個</b>
            <br />
            直したあと 203個 → 131個
            <br />
            原因はルーターのスクロール復元
          </td>
          <td>
            選ぶ操作20回の前と後
            <br />
            CPU 4倍の遅さ
          </td>
        </tr>
      </tbody>
    </table>
    <Step>
      <p class="note">
        1.6秒は 本番の画面に先読みを差し込んで確かめた値
        <br />
        直したあとの DOM は 12/11 にマージした直しを手元で測った値
      </p>
    </Step>
  </Pad>
));

const BuildReport = slide({ path: "build-report" }, () => (
  <Pad>
    <h2>Rolldown の Build Report で JS の中身を見る</h2>
    <ul>
      <li>ビルドの中身と時間を Markdown と JSON に書き出す</li>
      <li>コーディングエージェントが読む前提で作られている</li>
      <li>最初に読む JS は react-dom 45% react-aria 13% TanStack Router 13%</li>
      <li>エラー画面が参加フォームごと最初の JS に入っていた</li>
    </ul>
    <div class="big stack">
      <b>147KB → 137KB</b>
      <span>エラー画面を分けたあとの最初の JS（gzip）</span>
    </div>
  </Pad>
));

const PerfKit = slide({ path: "perf-kit" }, () => (
  <Pad>
    <h2>perf-kit で残す変更を数字で決める</h2>
    <p class="pkg">
      <code>@rolldown/perf-kit</code>
    </p>
    <ul>
      <li>最初の計測を基準にして 毎回それと比べる</li>
      <li>ぶれより速くなった変更だけを残す</li>
      <li>画面の見た目が変わったら その計測は数えない</li>
    </ul>
    <div class="big stack">
      <b>1.77秒 → 1.07秒</b>
      <span>トップの LCP（手元の計測）</span>
    </div>
    <Step>
      <p class="note">この変更と React Compiler の Oxc 版は 12/11 にマージした</p>
    </Step>
  </Pad>
));

const Closing = slide({ path: "closing" }, () => (
  <Pad>
    <Cols ratio="3fr 2fr">
      <div>
        <h2>
          機械が止めて 機械が測るので
          <br />
          AI がそのまま直せる
        </h2>
        <p>AI の間違いは 型・lint・テストで見つかる</p>
        <p>遅いところは 計測の道具が数字で示す</p>
        <p class="meta">https://{SITE}/</p>
        <p class="meta">GitHub: kotarotaniguchi0523</p>
      </div>
      <img class="qr" src={qr} width="520" height="520" alt={`${SITE} への QR コード`} />
    </Cols>
  </Pad>
));

preloadTweets();

deck([
  Cover,
  Background,
  Rules,
  Demo,
  Question,
  Architecture,
  System,
  Observe,
  Router,
  Checks,
  Mutator,
  Gaps,
  Tear,
  Lint,
  Docs,
  Measure,
  BuildReport,
  PerfKit,
  Closing,
]);
