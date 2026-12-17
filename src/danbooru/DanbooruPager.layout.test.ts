import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ListPager } from "../components/ListNavigation";
import navigation from "../components/ListNavigation.css?raw";
import { describe, expect, it } from "vitest";
import { auditLayouts, layoutBrowser } from "../test/offlineLayoutBrowser";
import base from "../styles.css?raw";
import ink from "../atsumi-ink.css?raw";

const scenes = [0, 1, 40].map(count => ({
  name: count ? count === 1 ? "short" : "scroll" : "empty",
  html: `<main class="danbooru-workspace" style="height:100vh;width:min(100vw,860px)">
    <header></header><div class="danbooru-overview"></div>
    <section class="danbooru-content" data-check-danbooru-pager="${count === 1 ? "single" : "multi"}">
      ${count ? `<div class="danbooru-grid" style="--danbooru-card-width:180px">
        ${'<article class="danbooru-card"><button class="danbooru-card-preview"><span class="danbooru-rating is-g">General</span></button></article>'.repeat(count)}
      </div>` : '<div class="empty-state">검색 결과가 없습니다</div>'}
      ${renderToStaticMarkup(createElement(ListPager, {
        className: "danbooru-pager", ariaLabel: "Danbooru 탐색 페이지",
        page: count === 1 ? 1 : 2, hasMore: count > 1, pageLimit: 1000, onPageChange: () => {},
      }))}
    </section></main>`,
}));

describe.skipIf(!layoutBrowser)("Danbooru pagination", () => {
  it.each([[860, 600], [1280, 900]])("keeps the controls after the last card without obscuring ratings at %ix%i", async (width, height) => {
    const results = await auditLayouts(scenes, base + ink + navigation, width, height, "danbooru-pager");
    expect(results).toHaveLength(scenes.length);
    expect(results.flatMap(r => r.issues.map(message => r.name + " " + message))).toEqual([]);
  }, 60_000);
});
