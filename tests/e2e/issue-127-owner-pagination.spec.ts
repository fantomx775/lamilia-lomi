import { expect, test, type Locator, type Page, type Response } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { cleanupPreservingTestFailure, communityFixtures, COMMUNITY_TEST_ORIGIN } from "./helpers/community-fixtures";

test.use({ ignoreHTTPSErrors: true, trace: "off", screenshot: "off", video: "off" });

async function captureOwnerCard(page: Page, card: Locator, filename: string) {
  await card.scrollIntoViewIfNeeded();
  await expect(card).toBeVisible();
  const preview = card.getByTestId("community-artwork-preview");
  await expect(preview).toBeVisible();
  const decoded = await preview.evaluate(async (element) => {
    const image = element as HTMLImageElement;
    await document.fonts.ready;
    await image.decode();
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    return { width: image.naturalWidth, height: image.naturalHeight, currentSrc: image.currentSrc };
  });
  expect(decoded.width).toBeGreaterThan(0);
  expect(decoded.height).toBeGreaterThan(0);
  await expect(card.getByTestId("community-artwork-actions")).toBeVisible();
  await page.mouse.move(0, 0);
  // Bounded visible-card capture avoids unrelated lazy rows and identities.
  // Its real decoded image, timestamp, status, description and actions are unmasked.
  await card.screenshot({ path: filename, animations: "disabled", caret: "hide" });
  return decoded;
}

test("F29 owner reaches tied-timestamp artwork 52 and persists edit/delete with access isolation", async ({ page, browser }, testInfo) => {
  test.skip(process.env.RUN_ISSUE_127_OWNER_E2E !== "1", "Requires guarded exclusive local Supabase/Auth/Storage and upload flags ON.");
  test.setTimeout(240_000);
  const fixture = await communityFixtures(testInfo);
  let cleanupReceipt: Awaited<ReturnType<typeof fixture.cleanup>> | null = null;
  const runId = `ux127-owner-${testInfo.project.name}-${randomUUID().slice(0, 8)}`;
  const screenshotBase = `owner-${testInfo.project.name}-${runId}`;
  const directory = path.resolve("docs/verification/issue-127");
  const screenshots: Array<{ path: string; testedSha: string; runId: string; phase: string; decodedPreview: { width: number; height: number; currentSrc: string } }> = [];
  const manifestDirectory = path.resolve(".task/ux127/runtime-manifests");
  const testedSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const webkitMediaResponses: Array<{
    artworkId: string; method: string; resourceType: string; path: string; query: string;
    status: number; contentType: string | null; contentLength: string | null;
    bodyLength: number | null; bodyMatchesFixture: boolean | null; bodyError?: string;
  }> = [];
  const webkitMediaResponseTasks: Promise<void>[] = [];
  const webkitAuthenticatedMediaReceipts: Array<{
    artworkId: string; status: number; contentType: string | null; contentLength: string | null;
    transferEncoding: string | null; bodyLength: number; bodyMatchesFixture: boolean; browserHeaderMissing: true;
  }> = [];
  let webkitAbortedMediaRequests = 0;
  const directMediaIds = new Set<string>();
  let bodyFailed = false;
  let bodyFailure: unknown;
  try {
    const owner = await fixture.actor("owner-pages", { username: `owner_${randomUUID().slice(0, 8)}` });
    const outsider = await fixture.actor("owner-stranger", { username: `other_${randomUUID().slice(0, 8)}` });
    const admin = await fixture.actor("owner-admin", { admin: true });
    const book = await fixture.product("Owner pagination book");
    await fixture.unlock(owner.id, book.id);
    const image = await sharp({ create: { width: 120, height: 160, channels: 3, background: "#a4b49c" } }).webp().toBuffer();
    const timestamp = new Date().toISOString();
    const ids = Array.from({ length: 52 }, () => randomUUID()).sort().reverse();
    const fixtureMediaIds = new Set<string>(ids);
    // Direct fixture creation deliberately bypasses upload pacing, not application authorization.
    for (const id of ids) {
      const storagePath = `community/${owner.id}/${id}`;
      expect((await fixture.service.storage.from("collection-media").upload(storagePath, image, { contentType: "image/webp" })).error).toBeNull();
    }
    expect((await fixture.service.from("community_artworks").insert(ids.map((id, index) => ({ id, author_id: owner.id, product_id: book.id,
      storage_path: `community/${owner.id}/${id}`, storage_provider: "supabase", content_type: "image/webp", size_bytes: image.length,
      description: `Owner page ${index + 1}`, status: "pending", revision: 1, created_at: timestamp, updated_at: timestamp })))).error).toBeNull();
    const reviewedMediaIds = new Set<string>(ids.slice(50));
    if (testInfo.project.name === "webkit-mobile") {
      // Local Linux WebKit intermittently crashes while loading a batch of
      // valid artwork images, reproduced on a static page. Restrict this
      // accommodation to the 52 owned fixture IDs; only reviewed targets are
      // eligible for direct loading during their screenshot phases.
      page.on("response", (response) => {
        const url = new URL(response.url());
        const id = url.pathname.match(/^\/api\/community\/artworks\/([a-f0-9-]+)\/media$/i)?.[1];
        if (url.origin !== COMMUNITY_TEST_ORIGIN || !id || !reviewedMediaIds.has(id)) return;
        const request = response.request();
        if (request.method() !== "GET" || request.resourceType() !== "image" || url.search !== "") return;
        webkitMediaResponseTasks.push((async () => {
          try {
            const [headers, body] = await Promise.all([response.allHeaders(), response.body()]);
            webkitMediaResponses.push({ artworkId: id, method: request.method(), resourceType: request.resourceType(),
              path: url.pathname, query: url.search, status: response.status(), contentType: headers["content-type"] ?? null,
              contentLength: headers["content-length"] ?? null, bodyLength: body.byteLength, bodyMatchesFixture: body.equals(image) });
          } catch (error) {
            webkitMediaResponses.push({ artworkId: id, method: request.method(), resourceType: request.resourceType(),
              path: url.pathname, query: url.search, status: response.status(), contentType: null, contentLength: null,
              bodyLength: null, bodyMatchesFixture: null, bodyError: error instanceof Error ? error.name : typeof error });
          }
        })());
      });
      await page.route((value) => {
        const url = new URL(value);
        const id = url.pathname.match(/^\/api\/community\/artworks\/([a-f0-9-]+)\/media$/i)?.[1];
        return url.origin === COMMUNITY_TEST_ORIGIN && Boolean(id) && fixtureMediaIds.has(id!) && !directMediaIds.has(id!);
      }, async (route) => {
        webkitAbortedMediaRequests += 1;
        await route.abort();
      });
    }
    const verifyReviewedMediaReceipt = async (artworkId: string) => {
      await Promise.all(webkitMediaResponseTasks);
      const responses = webkitMediaResponses.filter((response) => response.artworkId === artworkId
        && response.method === "GET" && response.resourceType === "image"
        && response.path === `/api/community/artworks/${artworkId}/media` && response.query === "");
      expect(responses.some((response) => response.status === 200 && response.contentType === "image/webp"
        && response.bodyLength === image.byteLength && response.bodyMatchesFixture === true)).toBe(true);
      expect(responses.every((response) => response.contentLength === null
        || response.contentLength === String(image.byteLength))).toBe(true);
      const browserHeaderMissing = !responses.some((response) => response.contentLength === String(image.byteLength));
      if (browserHeaderMissing) {
        const receipt = await page.request.get(`${COMMUNITY_TEST_ORIGIN}/api/community/artworks/${artworkId}/media`);
        const [headers, body] = [receipt.headers(), await receipt.body()];
        const evidence = { artworkId, status: receipt.status(), contentType: headers["content-type"] ?? null,
          contentLength: headers["content-length"] ?? null, transferEncoding: headers["transfer-encoding"] ?? null,
          bodyLength: body.byteLength, bodyMatchesFixture: body.equals(image), browserHeaderMissing: true as const };
        webkitAuthenticatedMediaReceipts.push(evidence);
        expect(evidence.status).toBe(200);
        expect(evidence.contentType).toBe("image/webp");
        expect(evidence.bodyLength).toBe(image.byteLength);
        expect(evidence.bodyMatchesFixture).toBe(true);
        // The patched Next Node sender strips the route's framing headers.
        // Verify the wire framing alongside the exact original payload.
        if (evidence.contentLength === null) expect(evidence.transferEncoding).toBe("chunked");
        else expect(evidence.contentLength).toBe(String(image.byteLength));
      }
    };
    const expectDecodedOwnerMediaIdentity = (decoded: { currentSrc: string }, artworkId: string) => {
      const currentSrc = new URL(decoded.currentSrc);
      expect(currentSrc.origin).toBe(COMMUNITY_TEST_ORIGIN);
      expect(currentSrc.pathname).toBe(`/api/community/artworks/${artworkId}/media`);
      expect(currentSrc.search).toBe("");
    };
    await fixture.login(page, owner);
    await expect(page.getByTestId("community-artwork-card")).toHaveCount(50);
    const firstPage = await page.request.get(`${COMMUNITY_TEST_ORIGIN}/api/community/my-artworks`);
    expect(firstPage.status()).toBe(200);
    const cursor = (await firstPage.json()).nextCursor as string;
    expect(cursor).toBeTruthy();
    const isCursorRequest = (response: Response) => {
      const responseUrl = new URL(response.url());
      return response.request().method() === "GET" && responseUrl.origin === COMMUNITY_TEST_ORIGIN
        && responseUrl.pathname === "/api/community/my-artworks" && responseUrl.searchParams.get("cursor") === cursor;
    };
    let injectedFailure = false;
    await page.route("**/api/community/my-artworks?cursor=*", async (route) => {
      if (!injectedFailure) { injectedFailure = true; await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false }) }); }
      else await route.continue();
    });
    const failureResponsePromise = page.waitForResponse(isCursorRequest, { timeout: 15_000 });
    await page.getByTestId("community-my-artworks-more").click();
    const failureResponse = await failureResponsePromise;
    expect(failureResponse.status()).toBe(503);
    await expect(page.getByRole("alert").filter({ hasText: "Your older artworks could not be loaded" })).toBeVisible();
    await expect(page.getByTestId("community-artwork-card")).toHaveCount(50);
    const retryResponsePromise = page.waitForResponse(isCursorRequest, { timeout: 15_000 });
    await page.getByTestId("community-my-artworks-more").click();
    const retryResponse = await retryResponsePromise;
    const retryPayload = await retryResponse.json() as { items?: unknown[]; nextCursor?: unknown };
    await testInfo.attach("f29-pagination-retry", { body: Buffer.from(JSON.stringify({
      status: retryResponse.status(), itemCount: Array.isArray(retryPayload.items) ? retryPayload.items.length : null,
      hasNextCursor: typeof retryPayload.nextCursor === "string", firstFailureStatus: failureResponse.status(),
      injectedFailureObserved: injectedFailure,
    }, null, 2)), contentType: "application/json" });
    expect(retryResponse.status()).toBe(200);
    expect(injectedFailure).toBe(true);
    expect(retryPayload.items).toHaveLength(2);
    await expect(page.getByTestId("community-artwork-card")).toHaveCount(52);
    await expect(page.getByTestId("community-my-artworks-more")).toHaveCount(0);
    expect(await page.getByTestId("community-artwork-card").evaluateAll((nodes) => nodes.map((node) => node.id.replace("creation-", "")))).toEqual(ids);
    const oldest = page.locator(`#creation-${ids[51]}`);
    await oldest.getByTestId("community-artwork-actions").click();
    await oldest.getByTestId("community-artwork-edit-description").click();
    await oldest.getByTestId("community-artwork-description").fill("Oldest artwork edited on real backend");
    const savedDescription = page.waitForResponse((response) => {
      const target = new URL(response.url());
      return response.request().method() === "PATCH" && target.origin === COMMUNITY_TEST_ORIGIN
        && target.pathname === `/api/community/artworks/${ids[51]}`;
    });
    await oldest.getByTestId("community-artwork-save-description").click();
    const savedResponse = await savedDescription;
    expect(savedResponse.status()).toBe(200);
    const savedPayload = await savedResponse.json();
    expect(savedPayload.ok).toBe(true);
    expect(savedPayload.artwork).toMatchObject({ id: ids[51], description: "Oldest artwork edited on real backend", revision: 2 });
    // A textarea already contains its draft before PATCH finishes. The editor
    // must close on the confirmed response before rendered text or DB proves save.
    await expect(oldest.getByTestId("community-artwork-description")).toHaveCount(0);
    await expect(oldest.getByTestId("community-artwork-save-description")).toHaveCount(0);
    await expect(oldest).toContainText("Oldest artwork edited on real backend");
    const readback = await fixture.service.from("community_artworks").select("description,revision").eq("id", ids[51]).single();
    expect(readback.error).toBeNull();
    expect(readback.data).toMatchObject({ description: "Oldest artwork edited on real backend", revision: 2 });
    if (testInfo.project.name === "webkit-mobile") directMediaIds.add(ids[51]);
    await page.reload();
    await page.getByTestId("community-my-artworks-more").click();
    await expect(oldest).toContainText("Oldest artwork edited on real backend");
    // Tie pagination and the real edit/reload were asserted above before changing
    // only this owned fixture's display dates through the guarded helper.
    await fixture.normalizeDisplayTimestamps({ artworkIds: [ids[51]] });
    await page.reload();
    await page.getByTestId("community-my-artworks-more").click();
    await expect(page.getByTestId("community-artwork-card")).toHaveCount(52);
    await expect(oldest).toContainText("Oldest artwork edited on real backend");
    await mkdir(directory, { recursive: true });
    const editedPath = `docs/verification/issue-127/${screenshotBase}-edited-reloaded.png`;
    const editedPreview = await captureOwnerCard(page, oldest, path.resolve(editedPath));
    screenshots.push({ path: editedPath, testedSha, runId, phase: "oldest-52-edited-reloaded", decodedPreview: editedPreview });
    if (testInfo.project.name === "webkit-mobile") {
      expectDecodedOwnerMediaIdentity(editedPreview, ids[51]);
      await verifyReviewedMediaReceipt(ids[51]);
    }
    await oldest.getByTestId("community-artwork-actions").click();
    await oldest.getByTestId("community-artwork-delete").click();
    await page.getByTestId("community-artwork-confirm-delete").click();
    await expect(oldest).toHaveCount(0);
    const deleted = await fixture.service.from("community_artworks").select("deleted_at").eq("id", ids[51]).single();
    expect(deleted.data?.deleted_at).toBeTruthy();
    await page.reload();
    await page.getByTestId("community-my-artworks-more").click();
    await expect(page.getByTestId("community-artwork-card")).toHaveCount(51);
    await expect(oldest).toHaveCount(0);
    for (const actor of [outsider, admin]) {
      const otherPage = await fixture.newPage(browser);
      await fixture.login(otherPage, actor);
      const response = await otherPage.request.get(`${COMMUNITY_TEST_ORIGIN}/api/community/my-artworks?cursor=${encodeURIComponent(cursor)}`);
      expect(response.status()).toBe(200);
      expect((await response.json()).items).toEqual([]);
    }
    const anonymous = await fixture.newPage(browser);
    expect((await anonymous.request.get(`${COMMUNITY_TEST_ORIGIN}/api/community/my-artworks?cursor=${encodeURIComponent(cursor)}`)).status()).toBe(401);
    // The original oldest artwork is already proven deleted after DB + reload,
    // and every denial check has passed. Capture the next oldest remaining card.
    await fixture.normalizeDisplayTimestamps({ artworkIds: [ids[50]] });
    if (testInfo.project.name === "webkit-mobile") directMediaIds.add(ids[50]);
    await page.reload();
    await page.getByTestId("community-my-artworks-more").click();
    await expect(page.getByTestId("community-artwork-card")).toHaveCount(51);
    await expect(oldest).toHaveCount(0);
    const remainingOldest = page.locator(`#creation-${ids[50]}`);
    await expect(remainingOldest).toContainText("Owner page 51");
    const deletedPath = `docs/verification/issue-127/${screenshotBase}-deleted-reloaded.png`;
    const remainingPreview = await captureOwnerCard(page, remainingOldest, path.resolve(deletedPath));
    screenshots.push({ path: deletedPath, testedSha, runId, phase: "next-oldest-after-52-deleted-reloaded", decodedPreview: remainingPreview });
    if (testInfo.project.name === "webkit-mobile") {
      expectDecodedOwnerMediaIdentity(remainingPreview, ids[50]);
      await verifyReviewedMediaReceipt(ids[50]);
      expect(webkitAbortedMediaRequests).toBeGreaterThan(0);
    }
  } catch (error) {
    bodyFailed = true;
    bodyFailure = error;
    throw error;
  } finally {
    await testInfo.attach("f29-media-runtime", { body: Buffer.from(JSON.stringify({
      fixtureMediaRequestsAborted: webkitAbortedMediaRequests, reviewedMediaResponses: webkitMediaResponses,
      authenticatedMediaReceipts: webkitAuthenticatedMediaReceipts,
    }, null, 2)), contentType: "application/json" }).catch(() => undefined);
    cleanupReceipt = await cleanupPreservingTestFailure(testInfo, fixture.cleanup, bodyFailed, bodyFailure,
      "f29-deferred-cleanup-after-test-failure") ?? null;
  }
  // A failed assertion or failed cleanup bypasses this success record entirely.
  if (!cleanupReceipt || cleanupReceipt.status !== "complete") throw new Error("F29 fixture cleanup was not confirmed.");
  await mkdir(manifestDirectory, { recursive: true });
  await writeFile(path.join(manifestDirectory, `${runId}.json`), JSON.stringify({ testedSha, runId, status: "PASS", browser: testInfo.project.name,
    viewport: page.viewportSize(),
    checks: ["52 tied timestamps without duplicate or omission", "failed page keeps 50 rows", "real PATCH200 payload and revision readback", "reload", "real delete and reload", "owner/stranger/admin/anonymous isolation", "fixture cleanup completed"],
    mediaPolicy: testInfo.project.name === "webkit-mobile"
      ? "Local WebKit loader limitation: abort fixture media requests until the oldest edited and next-oldest post-delete previews are reviewed. Those two direct authenticated responses must be 200 image/webp and decode before screenshots."
      : "All artwork media requests use the direct authenticated local API endpoint.",
    cleanupReadback: cleanupReceipt,
    fixtureMediaRequestsAborted: webkitAbortedMediaRequests,
    reviewedMediaResponses: webkitMediaResponses,
    authenticatedMediaReceipts: webkitAuthenticatedMediaReceipts,
    screenshotPolicy: "Stable per-project bounded visible-card captures, actual image decode before capture; no status/action/description/timestamp mask. Only each captured owned fixture display timestamp is normalized after its functional persistence assertions through the existing owner/plausibility guard. No username is rendered inside the owner card projection.",
    screenshots }, null, 2));
});
