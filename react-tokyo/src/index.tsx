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
    <h2>忘年会で TUBE カジノがやりたかった</h2>
    <ul>
      <li>元ネタは「水曜日のダウンタウン」の TUBE カジノ</li>
      <li>歌手ごとに使いがちな歌詞がある。TUBE なら湘南・夏・海</li>
      <li>曲は青と夏・高嶺の花子さん・トリセツ。20代前半〜30代後半が知っている歌手から</li>
      <li>音源をゲームに入れるのは個人利用でも許されない。だから企画チームが生で歌う</li>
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
            <span>歌手名と16のワード。当たりは11で曲名はまだ出ない</span>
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
        <li>取り消しで1つ前の局面に戻せる</li>
        <li>つなぎ直すと同じ局面に戻る</li>
      </ul>
      <ul>
        <li>歌のずれは±1秒・±5秒で直す</li>
        <li>答えは開示まで端末に渡さない</li>
        <li>弱い Wi-Fi でも点数は端末で計算</li>
        <li>歌詞の全文と音源はどこにも持たない</li>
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
      音のない動画。司会者がルームを作り、参加者が各自のスマホから入り、ワードにチップを積み、曲のあとに結果発表で当たりとチームの増減が出るまで。
    </p>
  </Pad>
));

const Question = slide({ path: "question" }, () => (
  <Center class="crosshead">
    <h2>
      コードはほぼ AI が書く。
      <br />
      手直しを少なくするには？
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
      <h2>正しい状態はサーバーの1か所にだけ置く</h2>
      <Mermaid source={ARCHITECTURE} font={36} />
      <ul class="under">
        <li>スマホでは Router と Jotai の atom が状態を持ち、React と PixiJS は描くだけ</li>
        <li>ルームでは workflow の XState v6 が局面を決め、Valibot が形を確かめる</li>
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
    <h2>システム構成: Cloudflare の無料プランで動く</h2>
    <Drawio
      xml={system}
      label="システム構成図。スマホは静的アセットから画面を読み、WebSocket で Worker につなぐ。Worker はルームの Durable Object へつなぎ、Rate Limiting と Analytics Engine を使う。ログは Workers Logs に集まる。GitHub の main にマージすると Workers Builds が Worker をデプロイする。"
    />
  </Pad>
));

const Machine = slide({ path: "machine" }, () => (
  <Pad>
    <h2>サーバー: 局面は状態機械で決める</h2>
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
      <li>歌っている間は締切の局面の中で同期の時計が進む</li>
    </ul>
  </Pad>
));

const Model = slide({ path: "model" }, () => (
  <Pad>
    <h2>要件から書いたモデルと本物を突き合わせる</h2>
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
          @tanstack/oracles。ランダムな操作の履歴を本物に流し、法則（残高は負にならない、など）を確かめる
        </p>
      </div>
    </Cols>
    <Step>
      <p class="note">どの法則も気づかない書き換え（gaps）が1つでもあれば、プッシュを止める</p>
    </Step>
  </Pad>
));

const Mutation = slide({ path: "mutation" }, () => (
  <Pad>
    <h2>テストのテスト: わざとコードを壊す</h2>
    <ul>
      <li>@mizchi/mutator が差分のコードを少しずつ書き換える</li>
      <li>書き換えても全テストが通ればテストに穴がある</li>
      <li>プッシュの前に流し、生き残りが1つでもあれば止める</li>
      <li>動きが同じ書き換えは理由を書いて受け入れる（82件）</li>
    </ul>
  </Pad>
));

const Atoms = slide({ path: "atoms" }, () => (
  <Pad>
    <h2>端末: 状態は atom に置き React は描くだけ</h2>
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
      <li>トップはビルド時に事前生成。ゲームの画面は ssr: false で端末だけで動く</li>
      <li>部屋番号を打っている間に、先に loader を流す（preloadRoute）</li>
    </ul>
  </Pad>
));

const E2e = slide({ path: "e2e" }, () => (
  <Pad>
    <h2>Playwright: 何台ものスマホで遊ぶ</h2>
    <table>
      <caption class="visually-hidden">Playwright のテストの種類と数</caption>
      <thead>
        <tr>
          <th scope="col">種類</th>
          <th scope="col">中身</th>
          <th scope="col">テスト</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <th scope="row">流れ</th>
          <td>司会、参加、賭け、つなぎ直し</td>
          <td>14</td>
        </tr>
        <tr>
          <th scope="row">演出</th>
          <td>コインが降る、こぼれる</td>
          <td>4</td>
        </tr>
        <tr>
          <th scope="row">見た目</th>
          <td>画面の写真を比べる（30枚）</td>
          <td>6</td>
        </tr>
      </tbody>
    </table>
  </Pad>
));

const Lint = slide({ path: "lint" }, () => (
  <Pad>
    <h2>lint はガチガチ。外すのも禁止</h2>
    <ul>
      <li>oxlint の全カテゴリ（nursery まで）をエラーに。独自の規則も足す</li>
      <li>外してよい行は1つだけ。設定を緩めたら、フックが止める</li>
    </ul>
    <pre class="lint">
      <code>{`[state/no-react-state] src/components/X.tsx で react の useState を読み込んだ。
なぜ: 端末の状態は Jotai の atom に集め、テストを atom のファイルで書く。
代わりに: atom を足し、useAtomValue と useSetAtom で読む。`}</code>
    </pre>
  </Pad>
));

const Docs = slide({ path: "docs" }, () => (
  <Pad>
    <h2>文書を消して規則にする（poteto 式）</h2>
    <Cols>
      <div>
        <h3>エージェント向けの文を棚卸し</h3>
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
    <h2>実情: 差は測れなかった</h2>
    <ul>
      <li>全部・減らした・最小の3条件で、同じ課題を目隠しで18回解かせた</li>
      <li>18回とも満点。採点表が天井に張りついた</li>
      <li>Skill は1回も開かれなかった</li>
    </ul>
    <p class="note">「効いた」とは言えない。「消しても困らなかった」までは言える</p>
    <PotetoSource />
  </Pad>
));

const Closing = slide({ path: "closing" }, () => (
  <Pad>
    <Cols ratio="3fr 2fr">
      <div>
        <h2>気づける仕組みが手直しを減らす</h2>
        <p>型、lint、テストが止めるので、AI が自分で直す</p>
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
  Model,
  Mutation,
  Atoms,
  Router,
  E2e,
  Lint,
  Docs,
  Honest,
  Closing,
]);
