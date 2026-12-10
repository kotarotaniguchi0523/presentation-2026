import { Center, Cols, deck, Pad, slide, Step } from "suraido.js";
import "suraido.js/deck.css";
import "suraido.js/themes/olivia.css";
import "./slides.css";
import board from "./images/board-3teams-390.png";
import lobby from "./images/lobby-3teams-390.png";
import result from "./images/result-3teams-390.png";

const Cover = slide({ path: "cover" }, () => (
  <Center class="cover">
    <p class="kicker">React Tokyo / LT</p>
    <h1>
      1企画のために、
      <br />
      割と手の込んだアプリを作った話
    </h1>
    <p class="lead">谷口昂太郎</p>
  </Center>
));

const Background = slide({ path: "background" }, () => (
  <Pad>
    <h2>懇親会で、歌詞当てがやりたかった</h2>
    <ul>
      <li>テレビで見た、歌詞に出るワードを当てる遊び</li>
      <li>チームで「この曲のサビに出るワード」にコインを賭ける</li>
      <li>曲はカラオケで流して、みんなで聞くだけ</li>
      <li>当たったワードは、オッズの倍だけコインが増える</li>
    </ul>
  </Pad>
));

const Screens = slide({ path: "screens" }, () => (
  <Pad>
    <h2>できたもの</h2>
    <div class="phones">
      <figure>
        <img src={lobby} alt="ロビー。チームごとにメンバーが並ぶ" />
        <figcaption>ロビー</figcaption>
      </figure>
      <figure>
        <img src={board} alt="盤面。ワードのカードにチップを積む" />
        <figcaption>盤面</figcaption>
      </figure>
      <figure>
        <img src={result} alt="結果発表。当たったワードとチームの増減" />
        <figcaption>結果発表</figcaption>
      </figure>
    </div>
  </Pad>
));

const Spreadsheet = slide({ path: "spreadsheet" }, () => (
  <Center class="crosshead">
    <h2>スプレッドシートでよくない？</h2>
  </Center>
));

const Together = slide({ path: "together" }, () => (
  <Pad>
    <h2>全員のスマホで、同時に賭けたい</h2>
    <p>押した瞬間にチップが飛ぶ。でも、正しいのはサーバーの台帳1つ。</p>
    <div class="flow">
      <div class="node">
        <b>タップ</b>
        <span>返事を待たずに積む</span>
      </div>
      <div class="arrow">→</div>
      <Step>
        <div class="node mark">
          <b>サーバーが受けた</b>
          <span>そのまま確定</span>
        </div>
      </Step>
      <Step>
        <div class="arrow">or</div>
      </Step>
      <Step>
        <div class="node">
          <b>断られた</b>
          <span>手元に戻す</span>
        </div>
      </Step>
    </div>
  </Pad>
));

const Shape = slide({ path: "shape" }, () => (
  <Pad>
    <h2>形はこう</h2>
    <div class="flow arch">
      <div class="node">
        <b>みんなのスマホ</b>
        <span>React + Jotai</span>
      </div>
      <div class="arrow">⇄</div>
      <div class="node thin">
        <b>WebSocket</b>
        <span>どのワードに、いくら</span>
      </div>
      <div class="arrow">⇄</div>
      <div class="node mark">
        <b>ルーム1つ</b>
        <span>Durable Object + XState v6</span>
      </div>
    </div>
    <p class="note">メッセージの形は Valibot で1か所に書き、端末とサーバーで同じものを使う</p>
  </Pad>
));

const Atoms = slide({ path: "atoms" }, () => (
  <Pad>
    <h2>Jotai は、atom を並べるだけ</h2>
    <Cols ratio="3fr 2fr">
      <pre>
        <code>{`// 使える残高 = 残高 − 返事待ち
const spendable = atom((get) =>
  get(myCoins) - total(get(pendingOps)));

// カードごとのチップの山
const cardStack = atomFamily((wordId) =>
  selectAtom(chipsByWord,
    (byWord) => byWord.get(wordId)));`}</code>
      </pre>
      <ul>
        <li>チップが1枚増えても、描き直すのはそのカードだけ</li>
        <li>返事待ちの分は、届いたら消すだけ</li>
      </ul>
    </Cols>
    <p class="note">src/client/atoms.ts を短くしたもの</p>
  </Pad>
));

const WhoWrote = slide({ path: "who-wrote" }, () => (
  <Center class="crosshead">
    <h2>で、それ全部自分で書いたの？</h2>
  </Center>
));

const Agents = slide({ path: "agents" }, () => (
  <Pad>
    <h2>ほぼ AI に書かせました</h2>
    <ul>
      <li>AGENTS.md に決まりを書いても、守られたり守られなかったり</li>
      <li>XState v6 と頼んでも、v5 の書き方で返ってくる</li>
      <Step>
        <li>
          だから決まりは全部、<b>lint とテストとフック</b>にした
        </li>
      </Step>
      <Step>
        <li>止めたときの文に、なぜと代わりを書く</li>
      </Step>
    </ul>
  </Pad>
));

const NoUseState = slide({ path: "no-usestate" }, () => (
  <Pad>
    <h2>React Tokyo でこれを言うのもなんですが</h2>
    <p>useState は lint で禁止しています。</p>
    <Step>
      <pre class="lint">
        <code>{`[state/no-react-state]
src/components/Board.tsx で react の useState を読み込んだ。
なぜ: 端末の状態は Jotai の atom に集め、テストを atom のファイルで書く。
代わりに: atom を足し、useAtomValue と useSetAtom で読む。`}</code>
      </pre>
    </Step>
    <p class="note">止めたときの文の例。短くしたもの（lint/party.ts）</p>
  </Pad>
));

const Honest = slide({ path: "honest" }, () => (
  <Pad>
    <h2>正直、1晩の遊びには過剰です</h2>
    <ul>
      <li>状態機械、楽観表示、ミューテーションテスト、見た目の差分テスト</li>
      <li>全部、懇親会の1企画のため</li>
      <Step>
        <li>でも、1回きりの遊びは、本気の道具を試すのにいちばん楽しい</li>
      </Step>
    </ul>
  </Pad>
));

const Closing = slide({ path: "closing" }, () => (
  <Center class="crosshead">
    <h2>次の飲み会、作ってみませんか？</h2>
    <p class="meta">github.com/kotarotaniguchi0523/party-game</p>
  </Center>
));

deck([
  Cover,
  Background,
  Screens,
  Spreadsheet,
  Together,
  Shape,
  Atoms,
  WhoWrote,
  Agents,
  NoUseState,
  Honest,
  Closing,
]);
