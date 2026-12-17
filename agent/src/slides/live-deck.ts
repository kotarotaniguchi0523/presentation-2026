import {
  createParser,
  formatJsxError,
  type ElementNode,
  type JsxErrorEvent,
  type Parser,
} from "@ingenui/incremental-jsx-parser/core";
import { Deck, flushSync, render, slide, type SlideComponent } from "suraido.js";
import { jsx } from "suraido.js/jsx-runtime";
import {
  collectPostRefs,
  extractDeckFromAst,
  getSlidePath,
  renderSlideNodeToSuraido,
  type AdapterOptions,
} from "./adapter";
import type { PostCard, PostRef } from "./post";
import { createSlideSchemaChecks, type AllowedTheme } from "./schema";
import { applyThemeTokensToRoot } from "./themes";

export interface LiveDeckState {
  revision: number;
  index: number;
  step: number;
  steps: number;
  total: number;
  finalized: boolean;
  theme: AllowedTheme;
  title: string | null;
  errorCount: number;
  errors: string[];
}

/**
 * Thin subclass of suraido.js's built-in `Deck` that accepts incremental slide
 * list updates WITHOUT unmounting the deck or resetting the viewer's current page.
 *
 * Verified against suraido.js@0.5.0 (`packages/suraido/src/deck.tsx` & `dom.ts`):
 * - `dom.ts` patches class components in place when `v.type === inst.type`.
 * - Each slide slot keeps its stable `SlideComponent` class identity across updates,
 *   so appending slide 2, 3, ... never remounts slide 0 or moves `this.state.i`.
 */
class LiveDeckComponent extends Deck {
  syncSlides(nextSlides: SlideComponent[]): void {
    const safeSlides = nextSlides.length > 0 ? nextSlides : this.props.slides;
    this.props = { ...this.props, slides: safeSlides };
    this.paths = safeSlides.map((s) => s.path);

    const maxIndex = Math.max(0, safeSlides.length - 1);
    const clampedIndex = Math.min(this.state.i, maxIndex);
    if (clampedIndex !== this.state.i) {
      this.pos = [clampedIndex, 0];
      this.setState({ i: clampedIndex });
    } else {
      // Trigger pager / overview redraw without touching the mounted current slide class
      this.setState({});
    }
    flushSync();
    this.settle();
  }
}

export interface StreamingDeckController {
  /** Feed a JSX delta chunk for the current revision. */
  write(chunk: string): void;
  /** Mark the current revision stream as complete. */
  end(): void;
  /** Start a new revision while keeping the SAME suraido.js Deck instance mounted. */
  reset(nextRevision: number): void;
  /** Replace the stream from a full snapshot (e.g. after browser reconnect). */
  loadSnapshot(revision: number, jsxText: string, finalized: boolean): void;
  /** Programmatic navigation controls for host UI toolbar. */
  goTo(index: number, step?: number): void;
  move(dir: 1 | -1): void;
  toggleOverview(): void;
  /** Cards for the X posts the deck names; every slide is drawn again with them. */
  setPosts(posts: readonly PostCard[]): void;
  /** Current observable state of the single Deck. */
  getState(): LiveDeckState;
  /** The current slide AST nodes (same array until the AST changes). */
  getSlides(): readonly ElementNode[];
  /** Subscribe to state updates (page changes, slide count growth, errors, finalization). */
  subscribe(listener: (state: LiveDeckState) => void): () => void;
  /** Unmount listeners and clean up. */
  destroy(): void;
}

/**
 * Mounts ONE `suraido.js` Deck into `container` driven by ONE `@ingenui/incremental-jsx-parser/core`
 * incremental AST.
 *
 * Guarantees (Spec §7.1):
 * - 1 JSX stream -> 1 incremental AST -> 1 presentation -> 1 suraido.js Deck.
 * - Slide content streams incrementally inside the active slide via `slide(({ update, signal }))`.
 * - Adding slide 2, 3, ... never remounts the Deck or jumps the user away from their current slide.
 * - Parse/schema errors preserve the last valid slide AST instead of wiping the screen.
 */
export function mountStreamingDeck(
  container: HTMLElement,
  opts: AdapterOptions & {
    onStateChange?: (state: LiveDeckState) => void;
    /** The X posts the slides name, each time that list changes (see collectPostRefs). */
    onPostRefs?: (refs: PostRef[]) => void;
  } = {},
): StreamingDeckController {
  const checks = createSlideSchemaChecks();
  const renderOpts: AdapterOptions = {
    allowedImageHosts: opts.allowedImageHosts,
    posts: opts.posts,
    openPost: opts.openPost,
  };
  let postRefsKey = "";
  const notifyPostRefs = (): void => {
    if (!opts.onPostRefs) return;
    const refs = collectPostRefs(currentSlides);
    const key = refs.map((ref) => ref.id).join(",");
    if (key === postRefsKey) return;
    postRefsKey = key;
    opts.onPostRefs(refs);
  };
  let revision = 0;
  let finalized = false;
  let theme: AllowedTheme = "olivia";
  let title: string | null = null;
  let errors: string[] = [];

  // Per-slide AST cache (keeps last valid slide tree if syntax errors appear mid-stream)
  let currentSlides: readonly ElementNode[] = [];
  // Stable SlideComponent constructors indexed by slide slot (0, 1, 2, ...)
  const slotComponents: SlideComponent[] = [];
  // Per-slot listeners registered by mounted slide instances (`slide(({ update, signal }))`)
  const slotUpdaters = new Map<number, Set<() => void>>();
  const stateListeners = new Set<(state: LiveDeckState) => void>();
  if (opts.onStateChange) stateListeners.add(opts.onStateChange);

  const ensureSlotComponent = (slotIndex: number, path?: string): SlideComponent => {
    const existing = slotComponents[slotIndex];
    if (existing) {
      if (path) existing.path = path;
      return existing;
    }

    const Comp = slide({ path: path ?? `slide-${slotIndex + 1}` }, ({ update, signal }) => {
      let set = slotUpdaters.get(slotIndex);
      if (!set) {
        set = new Set();
        slotUpdaters.set(slotIndex, set);
      }
      set.add(update);
      signal.addEventListener("abort", () => {
        slotUpdaters.get(slotIndex)?.delete(update);
      });

      return () => renderSlideNodeToSuraido(currentSlides[slotIndex], renderOpts);
    });

    slotComponents[slotIndex] = Comp;
    return Comp;
  };

  // Mount the single Deck with a placeholder slot 0 so the Deck exists from frame 0
  const initialSlots = [ensureSlotComponent(0, "slide-1")];
  const mounted = render(jsx(LiveDeckComponent, { slides: initialSlots }), container);
  const deckComp = mounted.comp as LiveDeckComponent;

  const getState = (): LiveDeckState => {
    const snap = deckComp.snapshot();
    return {
      revision,
      index: snap.index,
      step: snap.step,
      steps: snap.steps,
      total: currentSlides.length,
      finalized,
      theme,
      title,
      errorCount: errors.length,
      errors: errors.slice(-20),
    };
  };

  const emitState = (): void => {
    const state = getState();
    for (const listener of [...stateListeners]) {
      listener(state);
    }
  };

  const onDeckMove = (): void => {
    emitState();
  };
  deckComp.listeners.add(onDeckMove);

  let parser: Parser;
  let unsubscribeParser: (() => void) | null = null;

  const resetToPlaceholder = (): void => {
    deckComp.syncSlides([ensureSlotComponent(0, "slide-1")]);
    const updaters = slotUpdaters.get(0);
    if (updaters) {
      for (const fn of [...updaters]) fn();
    }
    flushSync();
  };

  const applyAstUpdate = (): void => {
    const extracted = extractDeckFromAst(parser.getTree());
    if (extracted.theme !== theme) {
      theme = extracted.theme;
      applyThemeTokensToRoot(theme, container.ownerDocument.documentElement);
    }
    if (extracted.title !== null) title = extracted.title;

    // Keep last valid slide tree if a broken chunk produces an empty parse while slides already exist
    if (extracted.slides.length === 0 && currentSlides.length > 0 && errors.length > 0) {
      emitState();
      return;
    }

    const prevSlides = currentSlides;
    currentSlides = extracted.slides;
    notifyPostRefs();

    const targetCount = Math.max(1, currentSlides.length);
    const activeSlides: SlideComponent[] = [];
    for (let i = 0; i < targetCount; i++) {
      activeSlides.push(ensureSlotComponent(i, getSlidePath(currentSlides[i], i)));
    }

    const countChanged =
      deckComp.props.slides.length !== activeSlides.length ||
      activeSlides.some((s, i) => deckComp.props.slides[i] !== s);

    if (countChanged) {
      deckComp.syncSlides(activeSlides);
    }

    // Update ONLY slides whose AST node reference actually changed (ingenui freezes closed nodes)
    for (let i = 0; i < targetCount; i++) {
      if (prevSlides[i] !== currentSlides[i]) {
        const updaters = slotUpdaters.get(i);
        if (updaters) {
          for (const fn of [...updaters]) fn();
        }
      }
    }

    // Sync steps on the active slide if a <Step> arrived while streaming
    flushSync();
    deckComp.settle();
    emitState();
  };

  const createFreshParser = (): void => {
    unsubscribeParser?.();
    parser = createParser({
      mismatchedTag: "autoclose",
      checks,
      onJsxError(event: JsxErrorEvent) {
        errors.push(formatJsxError(event));
        if (errors.length > 50) {
          errors = errors.slice(-50);
        }
      },
    });
    unsubscribeParser = parser.subscribe(applyAstUpdate);
  };

  createFreshParser();

  return {
    write(chunk: string): void {
      if (!chunk) return;
      finalized = false;
      parser.write(chunk);
    },
    end(): void {
      finalized = true;
      parser.end();
      emitState();
    },
    reset(nextRevision: number): void {
      revision = nextRevision;
      finalized = false;
      errors = [];
      currentSlides = [];
      title = null;
      if (theme !== "olivia") {
        theme = "olivia";
        applyThemeTokensToRoot(theme, container.ownerDocument.documentElement);
      }
      createFreshParser();
      // Keep the single Deck alive; refresh slot 0 to waiting state until new slides stream in
      resetToPlaceholder();
      notifyPostRefs();
      emitState();
    },
    loadSnapshot(nextRevision: number, jsxText: string, isFinalized: boolean): void {
      revision = nextRevision;
      finalized = isFinalized;
      errors = [];
      currentSlides = [];
      title = null;
      if (theme !== "olivia") {
        theme = "olivia";
        applyThemeTokensToRoot(theme, container.ownerDocument.documentElement);
      }
      createFreshParser();
      if (jsxText.trim()) {
        parser.write(jsxText);
        if (isFinalized) {
          parser.end();
        }
      } else {
        resetToPlaceholder();
        notifyPostRefs();
      }
      emitState();
    },
    goTo(index: number, step = 0): void {
      const clamped = Math.max(0, Math.min(index, Math.max(0, deckComp.props.slides.length - 1)));
      deckComp.go([clamped, step]);
    },
    move(dir: 1 | -1): void {
      deckComp.move(dir);
    },
    toggleOverview(): void {
      deckComp.show(!deckComp.state.over);
      emitState();
    },
    setPosts(posts: readonly PostCard[]): void {
      renderOpts.posts = new Map(posts.map((post) => [post.id, post]));
      for (const updaters of slotUpdaters.values()) {
        for (const fn of [...updaters]) fn();
      }
      flushSync();
      emitState();
    },
    getState,
    getSlides: () => currentSlides,
    subscribe(listener: (state: LiveDeckState) => void): () => void {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    destroy(): void {
      unsubscribeParser?.();
      deckComp.listeners.delete(onDeckMove);
      deckComp.unmounted();
      stateListeners.clear();
      slotUpdaters.clear();
    },
  };
}
