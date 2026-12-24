/**
 * The same page at a phone's, a tablet's and a desktop's width. The labels carry the width, so that the same moment of
 * two runs can be laid side by side. Widths only: touch input and a phone's user agent are not imitated.
 */
import type { BrowserSession, EvidenceItem } from "../execution/types.ts";

export interface Viewport { name: string; width: number; height: number }

/** The desktop comes last: the browser is left at it. */
export const RESPONSIVE_VIEWPORTS: readonly Viewport[] = [
  { name: "phone", width: 360, height: 740 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "desktop", width: 1280, height: 800 },
];

export async function captureViewports(browser: BrowserSession, label: string, viewports: readonly Viewport[] = RESPONSIVE_VIEWPORTS): Promise<EvidenceItem[]> {
  const shots: EvidenceItem[] = [];
  for (const { name, width, height } of viewports) {
    await browser.setViewport(width, height);
    shots.push(await browser.screenshot(`${label} @ ${name} ${width}x${height}`));
  }
  return shots;
}
