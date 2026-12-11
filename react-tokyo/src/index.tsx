import { Center, Cols, deck, Pad, slide, Step } from "suraido.js";
import "suraido.js/deck.css";
import "suraido.js/themes/olivia.css";
import "./slides.css";
import machine from "./diagrams/machine.drawio?raw";
import system from "./diagrams/system.drawio?raw";
import { Code } from "./code";
import { Drawio } from "./drawio";
import board from "./images/board-3teams.png";
import lobby from "./images/lobby-teams.png";
import jotaiLogo from "./images/logos/jotai.svg";
import oxcLogo from "./images/logos/oxc.svg";
import reactLogo from "./images/logos/react.svg";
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

/** 18枚目の元にした @poteto さんの投稿（2026-12-03）。追跡用のクエリは外してある。 */
const POTETO_POST = "https://x.com/poteto/status/2128595523787431957";

/** 投稿の ID（POTETO_POST の status/ のあと）。 */
const POTETO_POST_ID = "2128595523787431957";

/**
 * 投稿の札。18枚目は X の公式の埋め込みで投稿を見せ、会場の電波がなくて埋め込みが読めないときだけ、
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

const Features = slide({ path: "features" }, () => (
  <Pad>
    <h2>余興のわりに機能は多い</h2>
    <Cols>
      <ul>
        <li>4桁の部屋番号で入る インストールは要らない</li>
        <li>司会は1人 誰でも代われる</li>
        <li>司会が取り消すと1つ前の局面に戻る</li>
        <li>つなぎ直すと同じ局面に戻る</li>
      </ul>
      <ul>
        <li>歌とのずれは±1秒・±5秒で直す</li>
        <li>答えは開示まで端末に送らない</li>
        <li>点数は端末で計算する</li>
        <li>歌詞の全文と音源はどこにも置かない</li>
      </ul>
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

/** 1曲の流れ。要件定義書の「1ラウンドの流れ」と、usecase/commands.ts・room.snapshot のとおり。 */
const SEQUENCE = `%%{init: {"sequence": {"mirrorActors": false, "messageMargin": 22}}}%%
sequenceDiagram
  participant H as 司会
  participant R as ルーム
  participant P as みんなのスマホ
  H->>R: 盤面を出す
  R-->>P: 歌手名と16のワード
  H->>R: BETスタート
  P->>R: チップを置く
  R-->>P: 全チームの賭け
  Note over R: 締切+3秒のアラーム
  R-->>P: 締切と曲名
  H->>R: 同期開始
  R-->>P: 歌われたワードを光らせる
  H->>R: 答えを開示
  R-->>P: 当たりと増減`;

const Sequence = slide({ path: "sequence" }, (self) => {
  drawMermaid(self);
  return () => (
    <Pad>
      <h2>1曲の流れ</h2>
      <Mermaid source={SEQUENCE} font={37} class="sequence" />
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

const Machine = slide({ path: "machine" }, () => (
  <Pad>
    <h2>局面は状態機械で決める</h2>
    <Drawio
      xml={machine}
      label="ルームの状態遷移。ロビーからゲーム開始で待機、盤面を出すで盤面表示、BETスタートで受付中へ進む。受付中は制限時間が来ると人が押さずに締切になり、曲名が出る。同期開始で歌唱中、答えを開示で開示に進む。開示からは次の曲で盤面表示、歌手を変えるで待機、終了で結果発表に移り、閉じると閉室になる。取り消しと中断は灰色の点線で、盤面表示か直前の局面に戻る。デモはロビーと曲の合間から入る、本番とは別の練習。"
    />
  </Pad>
));

const Atoms = slide({ path: "atoms" }, () => (
  <Pad>
    <h2>端末の状態は atom に置く</h2>
    <div class="big">
      <b>0</b>
      <span>useState の数（lint で禁止）</span>
    </div>
    <p class="point">
      <Logo src={reactLogo} />
      React のコンポーネントを描画せずに状態のテストが書ける
    </p>
    <Code
      source={`export const cardStack = atomFamily((wordId: string) =>
  selectAtom(chipsByWord, (all) => all[wordId] ?? [], sameChips),
);`}
    />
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

const Model = slide({ path: "model" }, () => (
  <Pad>
    <h2>要件から書いたモデルで実装を確かめる</h2>
    <Cols>
      <div>
        <h3>モデルベースのテスト</h3>
        <p class="pkg">
          <Logo src={xstateMark} />
          <code>@xstate/test</code>
        </p>
        <ul>
          <li>モデルは要件定義書から書く</li>
          <li>実装は見ない</li>
          <li>全部の遷移を通ったかも確かめる</li>
        </ul>
      </div>
      <div>
        <h3>オラクル</h3>
        <p class="pkg">
          <Logo src={tanstackLogo} />
          <code>@tanstack/oracles</code>
        </p>
        <ul>
          <li>ランダムな操作を実装に送る</li>
          <li>「残高が負にならない」などの法則を確かめる</li>
        </ul>
      </div>
    </Cols>
    <Step>
      <p class="note">
        コードをわざと壊してもテストが落ちない箇所（gaps）が
        <br />
        1つでもあればプッシュを止める
      </p>
    </Step>
  </Pad>
));

const Gaps = slide({ path: "gaps" }, () => (
  <Pad>
    <h2>機械が見つけたテストの抜け</h2>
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

const Lint = slide({ path: "lint" }, () => (
  <Pad>
    <h2>lint の例外を人に判断させない</h2>
    <ul>
      <li>
        <Logo src={oxcLogo} />
        oxlint の全カテゴリ（nursery まで）をエラーにし 独自の規則も足した
      </li>
      <li>最初は lint を無効にするたびに人の承認を待つ仕組みだった</li>
    </ul>
    <blockquote>人に判断させたら意味ないだろ</blockquote>
    <ul>
      <li>無効にしていた21か所はコードを直してなくし 例外は1行だけにした</li>
    </ul>
  </Pad>
));

const Lock = slide({ path: "lock" }, () => (
  <Pad>
    <h2>AI は lint の設定を変えられない</h2>
    <ul>
      <li>lint の設定はロックファイル（lint/config-lock.json）に控えてある</li>
      <li>AI がロックファイルを変えると コミットとプッシュのフックが止める</li>
      <li>曲名を画面に出さない規則を足したとき ロックファイルの更新は AI ではできなかった</li>
      <li>その1行だけ自分でコミットした</li>
    </ul>
    <pre class="lint">
      {`  "party/form-action": "error",
+ "party/song-title": "error"`}
    </pre>
    <Step>
      <p class="note">
        lint の判断は機械がする
        <br />
        lint の設定とインフラの変更は人が承認する
      </p>
    </Step>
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
    </Pad>
  );
});

const Honest = slide({ path: "honest" }, () => (
  <Pad>
    <h2>差は測れなかった</h2>
    <ul class="lead">
      <li>要件定義書を含めた文書の量を3通りにして 同じ課題を6回ずつ解かせた</li>
      <li>どの条件で解いたかは採点する側に伏せた</li>
      <li>Skill（作業の手順書）は1回も開かれなかった</li>
    </ul>
    <Cols>
      <table class="result">
        <thead>
          <tr>
            <th scope="col">条件</th>
            <th scope="col">文書の総量</th>
            <th scope="col">点数</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">減らす前</th>
            <td>581KB</td>
            <td>6回とも満点</td>
          </tr>
          <tr>
            <th scope="row">減らした後</th>
            <td>125KB</td>
            <td>6回とも満点</td>
          </tr>
          <tr>
            <th scope="row">最小</th>
            <td>73KB</td>
            <td>6回とも満点</td>
          </tr>
        </tbody>
      </table>
      <p class="conclusion">
        減らして良くなったとは言えない
        <br />
        消しても困らなかったとは言える
      </p>
    </Cols>
  </Pad>
));

const Closing = slide({ path: "closing" }, () => (
  <Pad>
    <Cols ratio="3fr 2fr">
      <div>
        <h2>
          機械が止めるので
          <br />
          AI がそのまま直せる
        </h2>
        <p>AI の間違いは 型・lint・テストで見つかる</p>
        <p>盤面は前日の夜に決め 今朝 8:24 に本番に出した</p>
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
  Features,
  Demo,
  Question,
  Architecture,
  Sequence,
  System,
  Observe,
  Machine,
  Atoms,
  Router,
  Model,
  Gaps,
  Lint,
  Lock,
  Docs,
  Honest,
  Closing,
]);
