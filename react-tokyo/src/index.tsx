import { Center, Cols, deck, Pad, slide, Step } from "suraido.js";
import "suraido.js/deck.css";
import "suraido.js/themes/olivia.css";
import "./slides.css";
import system from "./diagrams/system.drawio?raw";
import { Drawio } from "./drawio";
import board from "./images/board-3teams.png";
import lobby from "./images/lobby-3teams.png";
import qr from "./images/qr-party-game.svg";
import qrPoteto from "./images/qr-poteto.svg";
import result from "./images/result-3teams.png";
import singing from "./images/singing-3teams.png";
import { drawMermaid, Mermaid } from "./mermaid";

// 話す言葉は Script.md にある（suraido.js 0.4.0 にはスピーカーノートがない）

/** 本番の URL（cloudflare.config.ts の workersDev と、アカウントの workers.dev のサブドメイン）。 */
const SITE = "party-game.r02takako.workers.dev";

/** 17・18枚目の元にした @poteto さんの投稿（2026-12-03）。追跡用のクエリは外してある。 */
const POTETO_POST = "https://x.com/poteto/status/2128595523787431957";

/** 投稿の出典。画面の下に、読める URL と会場から読み取れる QR コードを並べる。 */
const PotetoSource = () => (
  <aside class="source">
    <img
      class="qr-small"
      src={qrPoteto}
      width="220"
      height="220"
      alt="@poteto さんの投稿への QR コード"
    />
    <p>
      <span>出典: @poteto さんの投稿（2026-12-03）</span>
      <a href={POTETO_POST}>{POTETO_POST.replace("https://", "")}</a>
    </p>
  </aside>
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
      <p class="lead">谷口昂太郎</p>
    </div>
  </Pad>
));

const Background = slide({ path: "background" }, () => (
  <Pad>
    <h2>忘年会で TUBE カジノをやりたかった</h2>
    <ul>
      <li>元ネタは「水曜日のダウンタウン」の TUBE カジノ</li>
      <li>歌手には使いがちな歌詞がある。TUBE なら湘南・夏・海</li>
      <li>曲は青と夏・高嶺の花子さん・トリセツ。20代前半〜30代後半が知っている歌手から選んだ</li>
      <li>音源は個人利用でもゲームに入れられないので、企画チームが生で歌う</li>
    </ul>
  </Pad>
));

const Rules = slide({ path: "rules" }, () => (
  <Pad>
    <h2>1曲ぶんの遊び方</h2>
    <Cols ratio="3fr 1fr">
      <ol class="rules">
        <Step>
          <li>
            <b>盤面が出る</b>
            <span>歌手名と16のワード。当たりは11で、曲名はまだ出ない</span>
          </li>
        </Step>
        <Step>
          <li>
            <b>30秒で賭ける</b>
            <span>オッズは歌手のイメージで×2〜×20の5段階</span>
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
            <span>当たりは賭け額×オッズ。何回歌われても1回ぶん</span>
          </li>
        </Step>
      </ol>
      <img
        class="shot-phone"
        src={singing}
        width="390"
        height="844"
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
        <li>4桁の部屋番号で入る。インストールは要らない</li>
        <li>司会は1人。誰でも代われる</li>
        <li>取り消すと1つ前の局面に戻る</li>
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
    <Cols ratio="3fr 2fr">
      <video
        class="demo"
        src={DEMO_VIDEO}
        poster={board}
        preload="metadata"
        controls
        muted
        loop
        playsinline
        aria-describedby="demo-description"
      />
      <div class="phones small">
        <img src={lobby} width="390" height="844" alt="ロビー。チームごとにメンバーが並ぶ" />
        <img
          src={result}
          width="390"
          height="844"
          alt="ラウンドの結果。当たったワードとチームの増減"
        />
      </div>
    </Cols>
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

/** 端末とルームの層。コードの置き場（src/routes・src/state と、src/server/room の infra → service → usecase → workflow → domain）のとおり。 */
const ARCHITECTURE = `flowchart LR
  subgraph phone[みんなのスマホ]
    route[Router] --> atom[atom] --> view[React]
  end
  subgraph room[ルーム = Durable Object]
    infra[infra] --> service[service] --> usecase[usecase] --> workflow[workflow] --> domain[domain]
  end
  atom <-->|WebSocket| infra`;

const Architecture = slide({ path: "architecture" }, (self) => {
  drawMermaid(self);
  return () => (
    <Pad>
      <h2>状態はサーバーの1か所にだけ置く</h2>
      <Mermaid source={ARCHITECTURE} font={36} />
      <ul class="under">
        <li>スマホは届いた状態を Jotai の atom に入れ、React と PixiJS は描くだけ</li>
        <li>ルームでは XState v6 が局面を決め、Valibot が値の形を確かめる</li>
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
  R-->>P: 締め切りと曲名
  H->>R: 同期開始
  R-->>P: 歌われたワードを光らせる
  H->>R: 答えを開示
  R-->>P: 当たりと増減`;

/** SEQUENCE の文（メッセージと注記）ごとの段。 */
const SEQUENCE_PHASES = [1, 1, 2, 2, 2, 3, 3, 4, 4, 5, 5];

const Sequence = slide({ path: "sequence" }, (self) => {
  drawMermaid(self);
  return () => (
    <Pad>
      <h2>1曲の流れ</h2>
      <Mermaid source={SEQUENCE} font={37} phases={SEQUENCE_PHASES} class="sequence" />
      {[1, 2, 3, 4, 5].map((k) => (
        <Step n={k}>
          <i class="phase" data-phase={String(k)} />
        </Step>
      ))}
    </Pad>
  );
});

const System = slide({ path: "system" }, () => (
  <Pad>
    <h2>Cloudflare の無料プランで動かす</h2>
    <Drawio
      xml={system}
      label="システム構成図。スマホは静的アセットから画面を読み、WebSocket で Worker につなぐ。Worker はルームの Durable Object へつなぎ、Rate Limiting と Analytics Engine を使う。ログは Workers Logs に集まる。GitHub の main にマージすると Workers Builds が Worker をデプロイする。インフラは AI が Cloudflare の MCP で作り、人は承認だけする。"
    />
  </Pad>
));

const Machine = slide({ path: "machine" }, () => (
  <Pad>
    <h2>局面は状態機械で決める</h2>
    <ol class="flow states">
      <li class="node">ロビー</li>
      <li class="node">曲待ち</li>
      <li class="node">盤面</li>
      <li class="node mark">受付中</li>
      <li class="node">締切</li>
      <li class="node">開示</li>
      <li class="node">最終結果</li>
    </ol>
    <ul>
      <li>XState v6 の機械を Durable Object の中で動かす</li>
      <li>締切は時計で決まる。締切+3秒のアラームか、次の操作の前に締める</li>
      <li>歌っている間は締切の局面のまま同期の時計が進む</li>
    </ul>
  </Pad>
));

const Atoms = slide({ path: "atoms" }, () => (
  <Pad>
    <h2>端末の状態は atom に置く</h2>
    <div class="big">
      <b>0</b>
      <span>useState の数（lint で禁止）</span>
    </div>
    <pre>
      <code>{`export const cardStack = atomFamily((wordId: string) =>
  selectAtom(chipsByWord, (all) => all[wordId] ?? [], sameChips),
);`}</code>
    </pre>
  </Pad>
));

const Router = slide({ path: "router" }, () => (
  <Pad>
    <h2>TanStack Start を選んだ理由</h2>
    <blockquote>
      server function と
      <br />
      クライアントファーストなルーターを使いたかった
      <br />
      会場の電波が弱いかもしれないから
    </blockquote>
    <ul class="under">
      <li>server function はルームを作る・のぞく・入るの3つだけ</li>
      <li>トップはビルドのときに作っておく。ゲームの画面は ssr: false で端末だけで動く</li>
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
        <p>
          @xstate/test。モデルは要件定義書から書き、実装は見ない。全部の遷移を通ったかも確かめる
        </p>
      </div>
      <div>
        <h3>オラクル</h3>
        <p>
          @tanstack/oracles。ランダムな操作を実装に送り、法則（残高は負にならない、など）が成り立つかを確かめる
        </p>
      </div>
    </Cols>
    <Step>
      <p class="note">どの法則でも見つからない書き換え（gaps）が1つでもあれば、プッシュを止める</p>
    </Step>
  </Pad>
));

const Gaps = slide({ path: "gaps" }, () => (
  <Pad>
    <h2>機械が見つけたテストの抜け</h2>
    <ul>
      <li>司会の操作は24種あるのに、テストの乱数は21種からしか選んでいなかった</li>
      <li>あとから足した歌唱中の3種は一度も試していなかった</li>
      <li>プッシュの前の検査が抜けを16件見つけて止めた</li>
    </ul>
    <Step>
      <p class="note">
        CI でだけ落ちた画面テストもあった。見えない入力を force で押し、別の歌手を選んでいた
      </p>
    </Step>
  </Pad>
));

const Lint = slide({ path: "lint" }, () => (
  <Pad>
    <h2>lint の例外を人に判断させない</h2>
    <ul>
      <li>oxlint の全カテゴリ（nursery まで）をエラーにし、独自の規則も足した</li>
      <li>最初は lint を外すたびに人の承認を待つ仕組みだった</li>
    </ul>
    <blockquote>人に判断させたら意味ないだろ</blockquote>
    <ul>
      <li>外していた21か所をコードで書き換え、外してよい行は1つだけにした</li>
    </ul>
  </Pad>
));

const Lock = slide({ path: "lock" }, () => (
  <Pad>
    <h2>AI は lint の設定を変えられない</h2>
    <ul>
      <li>lint の設定は lint/config-lock.json に写しを取ってある</li>
      <li>AI のコミットがこの写しを変えたら、コミットとプッシュのフックが止める</li>
      <li>曲名を画面に出さない規則を足したとき、写しの更新は AI ではできなかった</li>
      <li>その1行だけ谷口の名前でコミットした</li>
    </ul>
    <Step>
      <p class="note">lint の判断は機械がする。lint の設定とインフラの変更は人が承認する</p>
    </Step>
  </Pad>
));

const Docs = slide({ path: "docs" }, () => (
  <Pad>
    <h2>文書を消して規則にする（poteto 式）</h2>
    <Cols>
      <div>
        <h3>エージェント向けの文を見直す</h3>
        <ul>
          <li>コードの言い換えは消す</li>
          <li>機械で確かめられる決まりは lint・型・テストへ</li>
          <li>判断だけ短く残す</li>
        </ul>
      </div>
      <div class="big">
        <b>-86%</b>
        <span>文書 398KB → 57KB</span>
      </div>
    </Cols>
    <PotetoSource />
  </Pad>
));

const Honest = slide({ path: "honest" }, () => (
  <Pad>
    <h2>差は測れなかった</h2>
    <ul>
      <li>全部・減らした・最小の3条件で、同じ課題を目隠しで18回解かせた</li>
      <li>18回とも満点で、条件の間に差が出なかった</li>
      <li>Skill は1回も開かれなかった</li>
    </ul>
    <p class="note">文書を減らして良くなったとは言えない。消しても困らなかったとは言える</p>
    <PotetoSource />
  </Pad>
));

const Closing = slide({ path: "closing" }, () => (
  <Pad>
    <Cols ratio="3fr 2fr">
      <div>
        <h2>まとめ</h2>
        <p>
          AI が間違えると型・lint・テストが止めるので、
          <br />
          AI がそのまま直せる
        </p>
        <p>盤面は前日の夜に決め、当日の朝 8:24 に本番に出した</p>
        <p class="meta">https://{SITE}/</p>
      </div>
      <img class="qr" src={qr} width="520" height="520" alt={`${SITE} への QR コード`} />
    </Cols>
  </Pad>
));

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
