import { Center, Cols, deck, Pad, slide, Step } from "suraido.js";
import "suraido.js/deck.css";
import "suraido.js/themes/olivia.css";
import "./slides.css";
import board from "./images/board-3teams-390.webp";
import cover from "./images/cover-izakaya.webp";
import lobby from "./images/lobby-3teams-390.webp";
import qr from "./images/qr-party-game.svg";
import result from "./images/result-3teams-390.webp";

// 話す言葉は Script.md にある（suraido.js 0.4.0 にはスピーカーノートがない）

/** 本番の URL（cloudflare.config.ts の workersDev と、アカウントの workers.dev のサブドメイン）。 */
const SITE = "party-game.r02takako.workers.dev";

/** デモ動画。public/demo.mp4 に置くと流れる。置くまでは盤面の画面写真を出す。 */
const DEMO_VIDEO = "./demo.mp4";

const Cover = slide({ path: "cover" }, () => (
  <Pad class="cover cover-photo">
    <img class="cover-bg" src={cover} alt="" width="1920" height="1080" decoding="async" />
    <div class="cover-text">
      <p class="kicker">React Tokyo / LT</p>
      <h1>
        1企画のために、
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
    <h2>懇親会で、歌詞当てがやりたかった</h2>
    <ul>
      <li>チームで「この曲の歌詞に出るワード」にコインを賭ける</li>
      <li>曲はカラオケで流して、みんなで聞くだけ</li>
      <li>当たったワードは、オッズの倍だけコインが増える</li>
      <li>使うのは1回。飲み会の余興</li>
    </ul>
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
        <img src={result} width="390" height="1358" alt="結果発表。当たったワードとチームの増減" />
      </div>
    </Cols>
    <p id="demo-description" class="visually-hidden">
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

const Shape = slide({ path: "shape" }, () => (
  <Pad>
    <h2>正しい状態はサーバーの1か所にだけ置く</h2>
    <div class="flow arch">
      <div class="node">
        <b>みんなのスマホ</b>
        <span>Jotai の atom + 最小の React</span>
      </div>
      <div class="arrow" aria-hidden="true">
        ⇄
      </div>
      <div class="node thin">
        <b>WebSocket</b>
        <span>Valibot で形を確かめる</span>
      </div>
      <div class="arrow" aria-hidden="true">
        ⇄
      </div>
      <div class="node mark">
        <b>ルーム1つ</b>
        <span>Durable Object + XState v6</span>
      </div>
    </div>
    <p class="note">AI が間違えたら、人より先に機械が気づくようにする</p>
  </Pad>
));

const Machine = slide({ path: "machine" }, () => (
  <Pad>
    <h2>サーバー: 局面は状態機械で決める</h2>
    <ol class="flow states">
      <li class="node">ロビー</li>
      <li class="node">曲名表示</li>
      <li class="node mark">受付中</li>
      <li class="node">受付終了</li>
      <li class="node">結果発表</li>
      <li class="node">最終結果</li>
    </ol>
    <ul>
      <li>XState v6 の機械を、Durable Object の中で動かす</li>
      <li>締切は時計で動く。猶予3秒を過ぎたら、次の操作かアラームで締める</li>
    </ul>
  </Pad>
));

const Model = slide({ path: "model" }, () => (
  <Pad>
    <h2>要件から書いたモデルと、本物を突き合わせる</h2>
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
      <li>@mizchi/mutator が、差分のコードを少しずつ書き換える</li>
      <li>書き換えても全テストが通ればテストに穴がある</li>
      <li>プッシュの前に流し、生き残りが1つでもあれば止める</li>
      <li>動きが同じ書き換えは、理由を書いて受け入れる（82件）</li>
    </ul>
  </Pad>
));

const Atoms = slide({ path: "atoms" }, () => (
  <Pad>
    <h2>端末: 状態は atom、React は描くだけ</h2>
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
    <h2>TanStack Router で端末を先に使う</h2>
    <ul>
      <li>トップはビルド時に事前生成（prerender）</li>
      <li>ゲームの画面は ssr: false。PixiJS と WebSocket は端末でしか動かない</li>
      <li>loader も端末で動き、localStorage の参加証を読む</li>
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
    <h2>文書を消して、規則にする（poteto 式）</h2>
    <Cols>
      <div>
        <h3>エージェント向けの文を棚卸し</h3>
        <ul>
          <li>コードの言い換えは消す</li>
          <li>機械で確かめられる決まりは、lint・型・テストへ</li>
          <li>判断だけ短く残す</li>
        </ul>
        <p class="meta">@poteto さんのプロンプト（2026-12-03）</p>
      </div>
      <div class="big">
        <b>-86%</b>
        <span>文書 398KB → 57KB</span>
      </div>
    </Cols>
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
  Demo,
  Question,
  Shape,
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
