import { devices, expect, test, webkit, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

import { getSeedContentSnapshot } from "../../src/lib/local-content";
import { serializeRichTextDocument } from "../../src/lib/rich-text";
import type { ProductAsset } from "../../src/lib/types";
import frog from "./fixtures/issue-60/frog-prince-public.json";
import { acquireLocalContentStoreLock } from "./local-content-store-lock";
import { isLocalDemoAppTarget } from "./local-target";

test.setTimeout(180_000);

type BrowserDiagnostics = {
  engine: string;
  consoleErrors: string[];
  controlledMediaConsoleErrors: string[];
  pageErrors: string[];
  failedResponses: Array<{ url: string; status: number }>;
  controlledMediaFailures: Array<{ path: string; status: number }>;
  failedRequests: Array<{ method: string; url: string; error: string | null; range: string | null }>;
};

test("Issue 67 shows a native cover poster and plays the bundled local video", async ({ page }, testInfo) => {
  test.skip(!(await isLocalDemoAppTarget(page, testInfo.project.use.baseURL)), "The real public video fixture runs against disposable local content.");

  const release = await acquireLocalContentStoreLock();
  const store = path.resolve("data/lamilialomi-content.local.json");
  const originalStore = fs.existsSync(store) ? fs.readFileSync(store) : null;
  const evidenceDirectory = path.resolve(process.env.ISSUE_67_SCREENSHOT_DIR ?? "test-results/issue-67-screenshots");
  const runId = process.env.ISSUE_67_RUN_ID ?? `issue-67-${Date.now()}`;
  const mediaRunId = `${runId}-${testInfo.project.name}`.replace(/[^a-zA-Z0-9_-]/g, "_");
  const mediaDirectory = path.resolve("public/uploads", `issue-67-browser-${mediaRunId}`);
  const productId = "67676767-6767-4676-8676-676767676767";
  const videoDirectory = path.resolve("public/uploads", productId, "video");
  const videoFile = path.join(videoDirectory, "source.mp4");
  const controlledMediaPath = "/api/media/issue-67-video";
  const diagnostics: BrowserDiagnostics[] = [];
  let webkitBrowser: Awaited<ReturnType<typeof webkit.launch>> | undefined;
  let ownsMediaDirectory = false;
  let ownsVideoDirectory = false;
  const controlledMediaFailureActive = true;
  const videoResponseLog: Array<{ engine: string; status: number; retry: "initial" | string; range: string | null }> = [];

  const recordDiagnostics = (target: Page, engine: string) => {
    const result: BrowserDiagnostics = {
      engine,
      consoleErrors: [],
      controlledMediaConsoleErrors: [],
      pageErrors: [],
      failedResponses: [],
      controlledMediaFailures: [],
      failedRequests: [],
    };
    diagnostics.push(result);
    target.on("console", (message) => {
      if (message.type() === "error") {
        if (controlledMediaFailureActive && /failed to load resource:.*404/i.test(message.text())) result.controlledMediaConsoleErrors.push("controlled local video 404");
        else result.consoleErrors.push(message.text());
      }
    });
    target.on("pageerror", (error) => result.pageErrors.push(error.message));
    target.on("response", (response) => {
      const url = new URL(response.url());
      if (url.pathname === controlledMediaPath) videoResponseLog.push({ engine, status: response.status(), retry: url.searchParams.get("retry") ?? "initial", range: response.request().headers()["range"] ?? null });
      if (response.status() >= 400) {
        const pathOnly = url.origin + url.pathname;
        if (controlledMediaFailureActive && url.pathname === controlledMediaPath && response.status() === 404) result.controlledMediaFailures.push({ path: url.pathname, status: 404 });
        else result.failedResponses.push({ url: pathOnly, status: response.status() });
      }
    });
    target.on("requestfailed", (request) => {
      result.failedRequests.push({
        method: request.method(),
        url: new URL(request.url()).origin + new URL(request.url()).pathname,
        error: request.failure()?.errorText ?? null,
        range: request.headers()["range"] ?? null,
      });
    });
    return result;
  };

  const saveScreenshot = async (target: Page, name: string) => {
    fs.mkdirSync(evidenceDirectory, { recursive: true });
    await target.addStyleTag({ content: "nextjs-portal { display: none; }" });
    await target.screenshot({
      path: path.join(evidenceDirectory, `${name}.png`),
      fullPage: false,
      animations: "disabled",
    });
  };

  try {
    if (!frog.video) throw new Error("The public Frog Prince fixture has no video asset.");

    const snapshot = getSeedContentSnapshot();
    const sourceProduct = structuredClone(snapshot.products[0]);
    const product = {
      ...sourceProduct,
      id: productId,
      slug: "issue-67-frog-prince-video",
      status: "published" as const,
      categoryIds: [],
      tagIds: [],
      premiumCodes: [],
      coverAssetId: "issue-67-cover",
      videoAssetId: "issue-67-video",
      translations: [{
        locale: "en" as const,
        title: frog.title,
        shortDescription: frog.shortDescription,
        longDescription: serializeRichTextDocument({ type: "doc", content: [] }),
      }],
      assets: [] as ProductAsset[],
    };

    if (fs.existsSync(mediaDirectory)) throw new Error("The unique Issue 67 media fixture directory already exists.");
    if (fs.existsSync(videoDirectory)) throw new Error("The unique Issue 67 video fixture directory already exists.");
    fs.mkdirSync(mediaDirectory, { recursive: true });
    fs.mkdirSync(videoDirectory, { recursive: true });
    ownsMediaDirectory = true;
    ownsVideoDirectory = true;
    const fixtureDirectory = path.resolve("tests/e2e/fixtures/issue-60/assets");
    const coverFile = path.join(mediaDirectory, "cover.svg");
    fs.copyFileSync(path.join(fixtureDirectory, "cover.svg"), coverFile);
    const fixtureVideoFile = path.resolve("tests/e2e/fixtures/issue-127/flower.mp4");

    const galleryAssets: ProductAsset[] = [];
    for (const [index, image] of frog.images.entries()) {
      const filename = `page-${index + 1}.svg`;
      const imageFile = path.join(mediaDirectory, filename);
      fs.copyFileSync(path.join(fixtureDirectory, `page-${index + 1}.svg`), imageFile);

      galleryAssets.push({
        id: `issue-67-gallery-${index + 1}`,
        productId,
        kind: "gallery",
        bucket: "public-media",
        path: `/uploads/${path.basename(mediaDirectory)}/${filename}`,
        filename: image.alt ?? filename,
        contentType: "image/svg+xml",
        sortOrder: index + 1,
        isPublic: true,
        title: image.alt,
      });
    }

    const localPosterPath = `/uploads/${path.basename(mediaDirectory)}/cover.svg`;
    const posterAsset: ProductAsset = {
      id: "issue-67-cover",
      productId,
      kind: "cover",
      bucket: "public-media",
      path: localPosterPath,
      filename: frog.cover.alt ?? "cover.svg",
      contentType: "image/svg+xml",
      sortOrder: 0,
      isPublic: true,
      title: frog.cover.alt,
    };

    const videoAsset: ProductAsset = {
      id: "issue-67-video",
      productId,
      kind: "video",
      bucket: "public-media",
      path: controlledMediaPath,
      storagePath: `/uploads/${productId}/video/source.mp4`,
      filename: frog.video.title,
      contentType: "video/mp4",
      sortOrder: 0,
      isPublic: true,
      title: frog.video.title,
    };
    product.assets = [posterAsset, ...galleryAssets, videoAsset];
    snapshot.products.push(product);
    fs.mkdirSync(path.dirname(store), { recursive: true });
    const saveProduct = () => fs.writeFileSync(store, JSON.stringify(snapshot));
    saveProduct();

    await page.addInitScript(() => localStorage.setItem("ll_cookie_consent", JSON.stringify({ essential: true, analytics: false })));
    if (testInfo.project.name === "chromium") await page.setViewportSize({ width: 1440, height: 900 });
    const desktopOrPixelDiagnostics = recordDiagnostics(page, testInfo.project.name);
    await page.goto(`/en/products/${product.slug}`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { level: 1, name: frog.title })).toBeVisible();
    await page.evaluate(async () => { await document.fonts.ready; });

    const video = page.locator("video");
    const insideBook = page.locator('section[aria-labelledby="inside-book-title"]');
    const bothMediaLayout = insideBook.getByTestId("product-media-layout");
    await expect(bothMediaLayout).toHaveAttribute("data-layout", "gallery-video");
    await expect(bothMediaLayout.getByRole("button", { name: /Open image/ })).toHaveCount(4);
    await expect.poll(() => bothMediaLayout.locator("img").evaluateAll((images) =>
      images.every((image) => (image as HTMLImageElement).naturalWidth > 0),
    ), { timeout: 45_000 }).toBe(true);
    const expectedColumnCount = testInfo.project.name === "chromium" ? 2 : 1;
    await expect.poll(() => bothMediaLayout.evaluate((element) =>
      getComputedStyle(element).gridTemplateColumns.trim().split(/\s+/).length,
    )).toBe(expectedColumnCount);
    await expect(video).toHaveAttribute("controls", "");
    await expect(video).toHaveAttribute("playsinline", "");
    // F17 selectively prepares metadata as this one player approaches the viewport.
    await video.scrollIntoViewIfNeeded();
    await expect(video).toHaveAttribute("preload", "metadata");
    await expect.poll(async () => {
      const poster = await video.getAttribute("poster");
      if (!poster) return null;
      const parsed = new URL(poster, String(testInfo.project.use.baseURL));
      return `${parsed.pathname}|${parsed.searchParams.get("url")}`;
    }).toBe(`/_next/image|${localPosterPath}`);
    await expect(page.getByText("Flip-through · 8 sec", { exact: true })).toHaveCount(0);

    const posterResponse = await page.request.get(new URL(localPosterPath, String(testInfo.project.use.baseURL)).toString());
    expect(posterResponse.status()).toBe(200);
    expect(posterResponse.headers()["content-type"]).toContain("image/svg+xml");
    await video.evaluate(async (element) => {
      const posterImage = new Image();
      posterImage.src = (element as HTMLVideoElement).poster;
      await posterImage.decode();
    });
    expect(await video.evaluate((element) => (element as HTMLVideoElement).paused && (element as HTMLVideoElement).currentTime === 0)).toBe(true);

    const playerBounds = await video.boundingBox();
    expect(playerBounds).not.toBeNull();
    expect(playerBounds!.width / playerBounds!.height).toBeCloseTo(16 / 9, 1);
    await video.scrollIntoViewIfNeeded();
    await saveScreenshot(page, `video-poster-${testInfo.project.name}`);

    await expect(page.getByRole("button", { name: "Retry video" })).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => desktopOrPixelDiagnostics.controlledMediaFailures.length).toBeGreaterThan(0);
    fs.copyFileSync(fixtureVideoFile, videoFile);
    await page.getByRole("button", { name: "Retry video" }).click();
    try {
      await expect.poll(() => video.evaluate((element) => (element as HTMLVideoElement).currentTime), { timeout: 20_000 }).toBeGreaterThan(0.2);
    } catch (error) {
      const playerState = await video.evaluate((element) => {
        const player = element as HTMLVideoElement;
        return { currentTime: player.currentTime, readyState: player.readyState, networkState: player.networkState, errorCode: player.error?.code ?? null, paused: player.paused, source: new URL(player.currentSrc).pathname };
      }).catch(() => null);
      await testInfo.attach("local-video-retry-diagnostic", { body: JSON.stringify({ playerState, videoResponseLog }, null, 2), contentType: "application/json" });
      throw error;
    }
    const desktopVideoResponses = videoResponseLog.filter((item) => item.engine === testInfo.project.name);
    expect(desktopVideoResponses.some((item) => item.status === 404 && item.retry === "initial")).toBe(true);
    const firstControlledFailure = desktopVideoResponses.findIndex((item) => item.status === 404 && item.retry === "initial");
    expect(firstControlledFailure).toBeGreaterThanOrEqual(0);
    expect(desktopVideoResponses.slice(firstControlledFailure + 1).some((item) => [200, 206].includes(item.status) && item.retry === "initial")).toBe(true);
    await expect.poll(() => video.evaluate((element) => (element as HTMLVideoElement).seekable.length), { timeout: 20_000 }).toBeGreaterThan(0);
    await saveScreenshot(page, `video-playing-${testInfo.project.name}`);
    await video.evaluate((element) => (element as HTMLVideoElement).pause());
    await video.evaluate(async (element) => {
      const player = element as HTMLVideoElement;
      const targetTime = Math.min(1, player.duration / 2);
      await new Promise<void>((resolve) => {
        player.addEventListener("seeked", () => resolve(), { once: true });
        player.currentTime = targetTime;
      });
    });
    expect(await video.evaluate((element) => (element as HTMLVideoElement).currentTime)).toBeGreaterThan(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    product.assets = product.assets.filter((asset) => asset.kind !== "video");
    product.videoAssetId = "";
    saveProduct();
    await page.reload({ waitUntil: "domcontentloaded" });
    const imagesOnlyLayout = page.getByTestId("product-media-layout");
    await expect(imagesOnlyLayout).toHaveAttribute("data-layout", "gallery");
    await expect(imagesOnlyLayout).not.toHaveClass(/grid/);
    await expect(imagesOnlyLayout.getByRole("button", { name: /Open image/ })).toHaveCount(4);
    await expect(imagesOnlyLayout.locator("video")).toHaveCount(0);

    product.assets = product.assets.filter((asset) => asset.kind !== "gallery");
    product.assets.push(videoAsset);
    product.videoAssetId = videoAsset.id;
    saveProduct();
    await page.reload({ waitUntil: "domcontentloaded" });
    const videoOnlyLayout = page.getByTestId("product-media-layout");
    await expect(videoOnlyLayout).toHaveAttribute("data-layout", "video");
    await expect(videoOnlyLayout).not.toHaveClass(/grid/);
    await expect(videoOnlyLayout.locator("video")).toBeVisible();
    await expect(videoOnlyLayout.getByRole("button", { name: /Open image/ })).toHaveCount(0);

    product.assets = product.assets.filter((asset) => asset.kind !== "video");
    product.videoAssetId = "";
    saveProduct();
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator('section[aria-labelledby="inside-book-title"]')).toHaveCount(0);
    await expect(page.getByTestId("product-media-layout")).toHaveCount(0);

    product.assets = [posterAsset, ...galleryAssets, videoAsset];
    product.videoAssetId = videoAsset.id;
    saveProduct();

    if (testInfo.project.name === "chromium") {
      webkitBrowser = await webkit.launch();
      const webkitContext = await webkitBrowser.newContext({ ...devices["iPhone 13"] });
      const webkitPage = await webkitContext.newPage();
      const webkitDiagnostics = recordDiagnostics(webkitPage, "webkit-iphone-13");
      await webkitPage.addInitScript(() => localStorage.setItem("ll_cookie_consent", JSON.stringify({ essential: true, analytics: false })));
      await webkitPage.goto(new URL(`/en/products/${product.slug}`, String(testInfo.project.use.baseURL)).toString(), { waitUntil: "domcontentloaded" });
      await webkitPage.evaluate(async () => { await document.fonts.ready; });
      const webkitMediaLayout = webkitPage.getByTestId("product-media-layout");
      await expect(webkitMediaLayout).toHaveAttribute("data-layout", "gallery-video");
      await webkitMediaLayout.scrollIntoViewIfNeeded();
      await expect.poll(() => webkitMediaLayout.locator("img").evaluateAll((images) =>
        images.every((image) => (image as HTMLImageElement).naturalWidth > 0),
      ), { timeout: 45_000 }).toBe(true);
      const webkitVideo = webkitPage.locator("video");
      await expect.poll(async () => {
        const poster = await webkitVideo.getAttribute("poster");
        if (!poster) return null;
        const parsed = new URL(poster, String(testInfo.project.use.baseURL));
        return `${parsed.pathname}|${parsed.searchParams.get("url")}`;
      }).toBe(`/_next/image|${localPosterPath}`);
      await expect(webkitVideo).toHaveAttribute("controls", "");
      await expect(webkitPage.getByText("Flip-through · 8 sec", { exact: true })).toHaveCount(0);
      await webkitVideo.evaluate(async (element) => {
        const posterImage = new Image();
        posterImage.src = (element as HTMLVideoElement).poster;
        await posterImage.decode();
      });
      expect(await webkitVideo.evaluate((element) => (element as HTMLVideoElement).paused && (element as HTMLVideoElement).currentTime === 0)).toBe(true);
      await webkitVideo.scrollIntoViewIfNeeded();
      await saveScreenshot(webkitPage, "video-poster-webkit-iphone");
      await expect(webkitPage.getByTestId("product-video-play")).toBeVisible();
      await webkitPage.getByTestId("product-video-play").click();
      await expect.poll(() => webkitVideo.evaluate((element) => (element as HTMLVideoElement).currentTime), { timeout: 20_000 }).toBeGreaterThan(0.2);
      expect(await webkitVideo.evaluate((element) => (element as HTMLVideoElement).error)).toBeNull();
      expect(await webkitVideo.evaluate((element) => (element as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(2);
      const webkitVideoResponses = videoResponseLog.filter((item) => item.engine === "webkit-iphone-13");
      expect(webkitVideoResponses.some((item) => [200, 206].includes(item.status) && item.retry === "initial")).toBe(true);
      await saveScreenshot(webkitPage, "video-playing-webkit-iphone");
      await webkitVideo.evaluate((element) => (element as HTMLVideoElement).pause());
      expect(await webkitPage.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await webkitContext.close();
      expect(webkitDiagnostics.consoleErrors).toEqual([]);
      expect(webkitDiagnostics.pageErrors).toEqual([]);
      expect(webkitDiagnostics.failedResponses).toEqual([]);
      const expectedWebkitMediaCancellation = (request: BrowserDiagnostics["failedRequests"][number]) => request.method === "GET" && request.url.endsWith(controlledMediaPath) && request.error === "Load request cancelled" && (request.range === null || /^bytes=\d+-\d*$/.test(request.range));
      expect(webkitDiagnostics.failedRequests.filter((request) => !expectedWebkitMediaCancellation(request))).toEqual([]);
    }

    expect(desktopOrPixelDiagnostics.consoleErrors).toEqual([]);
    expect(desktopOrPixelDiagnostics.pageErrors).toEqual([]);
    expect(desktopOrPixelDiagnostics.failedResponses).toEqual([]);
    expect(desktopOrPixelDiagnostics.controlledMediaFailures.length).toBeGreaterThan(0);
    expect(desktopOrPixelDiagnostics.controlledMediaFailures.every((item) => item.path === controlledMediaPath && item.status === 404)).toBe(true);
    expect(desktopOrPixelDiagnostics.controlledMediaConsoleErrors.length).toBeGreaterThan(0);
    expect(desktopOrPixelDiagnostics.failedRequests.filter((item) => !item.error?.includes("ERR_ABORTED"))).toEqual([]);
  } finally {
    if (webkitBrowser) await webkitBrowser.close();
    if (ownsMediaDirectory) fs.rmSync(mediaDirectory, { recursive: true, force: true });
    if (ownsVideoDirectory) fs.rmSync(videoDirectory, { recursive: true, force: true });
    if (originalStore) fs.writeFileSync(store, originalStore);
    else if (fs.existsSync(store)) fs.unlinkSync(store);
    fs.mkdirSync(path.dirname(evidenceDirectory), { recursive: true });
    fs.mkdirSync("test-results", { recursive: true });
    fs.writeFileSync(path.join("test-results", `issue-67-diagnostics-${runId}-${testInfo.project.name}.json`), JSON.stringify({ runId, diagnostics, videoResponseLog }, null, 2));
    release();
  }
});
