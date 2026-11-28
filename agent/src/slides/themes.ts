import type { AllowedTheme } from "./schema";

export interface SlideThemeTokens {
  bg: string;
  fg: string;
  accent: string;
  muted: string;
  surface: string;
}

export const THEME_TOKENS: Record<AllowedTheme, SlideThemeTokens> = {
  olivia: { bg: "#f3eee8", fg: "#2f2c2a", accent: "#b35a45", muted: "#736a62", surface: "#ebe2d9" },
  noel: { bg: "#f7f8fa", fg: "#1e222a", accent: "#2f6df6", muted: "#5f6775", surface: "#eceff4" },
  nine009: {
    bg: "#f1efe9",
    fg: "#282828",
    accent: "#4b7f52",
    muted: "#686862",
    surface: "#e5e2d9",
  },
  botanical: {
    bg: "#edf2ee",
    fg: "#1e2d24",
    accent: "#2e6f56",
    muted: "#586d60",
    surface: "#dfeae2",
  },
  dolch: { bg: "#22252a", fg: "#eef0f4", accent: "#52b2cf", muted: "#9aa3b2", surface: "#2e323a" },
  laser: { bg: "#17142b", fg: "#f3f1ff", accent: "#ff4f9a", muted: "#a59ec9", surface: "#241f42" },
};

export function applyThemeTokensToRoot(theme: AllowedTheme, target: HTMLElement): void {
  const tokens = THEME_TOKENS[theme];
  target.style.setProperty("--suraido-bg", tokens.bg);
  target.style.setProperty("--suraido-fg", tokens.fg);
  target.style.setProperty("--suraido-accent", tokens.accent);
  target.style.setProperty("--suraido-muted", tokens.muted);
}
