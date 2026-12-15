"use client";

import { communityArtworkMediaUrl, communityArtworkMediaSrcSet } from "@/lib/community/media-urls";
import { NavigationLink } from "@/components/navigation-link";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { LinkPendingIndicator } from "@/components/link-pending-indicator";
import { CommunityAvatar } from "@/components/community/community-avatar";
import { CommunityHeartControl } from "@/components/community/community-heart-control";
import type { CommunityHeartAccess, CommunityPage, CommunityPublicArtwork, CommunityPublicProductOption } from "@/lib/community/types";
import { trackEvent } from "@/lib/analytics-client";
import { communityShareAction } from "@/lib/community/share-action";
import { clubArtworkReturnUrl } from "@/lib/club-navigation";
import type { Locale } from "@/i18n/routing";
import { useSearchParams } from "next/navigation";

const PAGE_SIZE = 24;
const subscribeToHydration = () => () => {};

export function CommunityGallery({
  initialPage,
  products,
  initialAudience = "",
  initialProductId = "",
  initialSort = "latest",
  heartAccess = "guest",
  shareContext,
}: {
  initialPage: CommunityPage<CommunityPublicArtwork>;
  products: CommunityPublicProductOption[];
  initialAudience?: string;
  initialProductId?: string;
  initialSort?: "latest" | "popular";
  heartAccess?: CommunityHeartAccess;
  shareContext?: { locale: Locale; authenticated: boolean; verified: boolean; unlockedProductIds: string[] };
}) {
  const searchParams = useSearchParams();
  const [, setUrlRevision] = useState(0);
  // Native history updates are reflected in window.location synchronously. Read
  // that URL on each render so controls and derived content do not depend on a
  // possibly stale router snapshot between rapid filter changes.
  const currentQuery = typeof window === "undefined" ? searchParams.toString() : window.location.search.slice(1);
  const filters = parseFilters(currentQuery, products);
  const { audience, productId, sort } = filters;
  const filterKey = filterKeyFor(filters);
  const [page, setPage] = useState(initialPage);
  // Keep SSR controls inert until the client handlers have been committed.
  // Otherwise an option can be selected before hydration and silently reset.
  const mounted = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const failedOperation = useRef<"filter" | "more">("filter");
  const [retryKey, setRetryKey] = useState(0);
  const [appliedFilterKey, setAppliedFilterKey] = useState(() => filterKeyFor({ audience: initialAudience, productId: initialProductId, sort: initialSort }));
  const staleResults = appliedFilterKey !== filterKey;
  const requestGeneration = useRef(0);
  const filterController = useRef<AbortController | null>(null);
  const lastRequestKey = useRef(filterKey);
  const lastRetryKey = useRef(0);

  useEffect(() => { trackEvent("gallery_view"); }, []);

  useEffect(() => {
    const syncUrl = () => setUrlRevision((revision) => revision + 1);
    window.addEventListener("popstate", syncUrl);
    return () => window.removeEventListener("popstate", syncUrl);
  }, []);

  useEffect(() => {
    // A history restore can pair the current URL with an older cached server
    // page. Even if the request key was initialized from that URL, refetch when
    // the rendered page has not yet been applied for it.
    if (filterKey === lastRequestKey.current && retryKey === lastRetryKey.current && !staleResults) return;
    lastRequestKey.current = filterKey;
    lastRetryKey.current = retryKey;
    const [requestedAudience, requestedProductId, requestedSort] = filterKey.split("\n");
    const generation = ++requestGeneration.current;
    filterController.current?.abort();
    const controller = new AbortController();
    filterController.current = controller;
    const params = new URLSearchParams({ limit: String(PAGE_SIZE), sort: requestedSort });
    if (requestedAudience) params.set("audience", requestedAudience);
    if (requestedProductId) params.set("productId", requestedProductId);
    setLoading(true);
    setError(false);
    fetch(`/api/community/artworks?${params}`, { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) throw new Error("Gallery unavailable");
        return await response.json() as { ok: true } & CommunityPage<CommunityPublicArtwork>;
      })
      .then((nextPage) => { if (requestGeneration.current === generation) { setPage(nextPage); setAppliedFilterKey(filterKey); } })
      .catch((cause: unknown) => { if (requestGeneration.current === generation && !(cause instanceof DOMException && cause.name === "AbortError")) setError(true); })
      .finally(() => { if (requestGeneration.current === generation) setLoading(false); });
    return () => controller.abort();
  }, [filterKey, retryKey, staleResults]);

  function replaceCurrentFilters(nextFilters: { audience: string; productId: string; sort: "latest" | "popular" }) {
    const params = new URLSearchParams();
    if (nextFilters.audience) params.set("audience", nextFilters.audience);
    if (nextFilters.productId) params.set("productId", nextFilters.productId);
    if (nextFilters.sort !== "latest") params.set("sort", nextFilters.sort);
    const query = params.toString();
    // Keep the current history entry and Next.js's router payload while syncing URL-derived state.
    window.history.replaceState(window.history.state, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
    setUrlRevision((revision) => revision + 1);
  }

  function readCurrentFilters() {
    return parseFilters(window.location.search.slice(1), products);
  }

  function changeFilters(patch: Partial<{ audience: string; productId: string }>) {
    const current = readCurrentFilters();
    requestGeneration.current += 1;
    filterController.current?.abort();
    replaceCurrentFilters({ ...current, ...patch });
    failedOperation.current = "filter";
    setLoading(true);
    setError(false);
  }

  function changeSort(nextSort: "latest" | "popular") {
    const current = readCurrentFilters();
    if (nextSort === current.sort) return;
    requestGeneration.current += 1;
    filterController.current?.abort();
    replaceCurrentFilters({ ...current, sort: nextSort });
    failedOperation.current = "filter";
    setLoading(true);
    setError(false);
  }

  async function loadMore() {
    if (!page.nextCursor || loading || staleResults) return;
    const generation = requestGeneration.current;
    failedOperation.current = "more";
    setLoading(true);
    setError(false);
    const params = new URLSearchParams({ limit: String(PAGE_SIZE), sort, cursor: page.nextCursor });
    if (audience) params.set("audience", audience);
    if (productId) params.set("productId", productId);
    try {
      const response = await fetch(`/api/community/artworks?${params}`, { cache: "no-store" });
      if (!response.ok) throw new Error("Gallery unavailable");
      const nextPage = await response.json() as { ok: true } & CommunityPage<CommunityPublicArtwork>;
      if (requestGeneration.current === generation) setPage((current) => {
        const knownIds = new Set(current.items.map((item) => item.id));
        return {
          items: [...current.items, ...nextPage.items.filter((item) => !knownIds.has(item.id))],
          nextCursor: nextPage.nextCursor,
        };
      });
    } catch {
      if (requestGeneration.current === generation) setError(true);
    } finally {
      if (requestGeneration.current === generation) setLoading(false);
    }
  }

  const selectedProduct = products.find((product) => product.id.toLowerCase() === productId.toLowerCase());
  const shareAction = shareContext && communityShareAction({
    ...shareContext,
    access: heartAccess,
    productId: selectedProduct?.id,
    productSlug: selectedProduct?.slug,
  });

  return <>
    <div className="mb-7 grid gap-5 rounded-2xl border border-[var(--color-border)] bg-[linear-gradient(135deg,var(--color-bg-alt),white)] p-6 sm:p-9 lg:grid-cols-[1fr_auto] lg:items-end">
      <div className="max-w-3xl">
        <p className="text-sm font-semibold uppercase tracking-[0.16em] text-[var(--color-terracotta)]">Coloring Club</p>
        <h1 className="mt-2 font-serif text-4xl font-semibold leading-tight text-[var(--color-ink)] sm:text-5xl">Coloring, shared with care</h1>
        <p className="mt-3 max-w-2xl text-base leading-7 text-[var(--color-muted)]">Explore approved pages colored by our community. Each creation is shared by its artist and reviewed before it appears here.</p>
      </div>
      {shareAction ? <NavigationLink pendingLabel="Opening page" data-testid="community-gallery-share" href={shareAction.href} className="inline-flex min-h-11 items-center justify-center rounded-md bg-[var(--color-terracotta)] px-5 text-sm font-semibold text-white hover:brightness-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-terracotta)]">{shareAction.label}</NavigationLink> : null}
      {shareContext ? <p className="text-sm leading-6 text-[var(--color-muted)] lg:col-span-2">Sharing needs an account with a verified email, current Coloring Club participation requirements, and an unlocked book. Artwork is reviewed before it appears publicly.</p> : null}
    </div>
    <div className="mb-7 grid grid-cols-1 gap-3 rounded-xl border border-[var(--color-border)] bg-white/75 p-4 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)_minmax(0,1fr)]" aria-label="Gallery filters">
      <label className="grid min-w-0 gap-1.5 text-sm font-medium text-[var(--color-ink)]">
        Audience
        <select data-testid="community-gallery-audience-filter" className={selectClass} value={audience} disabled={!mounted} onChange={(event) => changeFilters({ audience: event.target.value })}>
          <option value="">All audiences</option><option value="kids">Kids</option><option value="adults">Adults</option>
        </select>
      </label>
      <label className="grid min-w-0 gap-1.5 text-sm font-medium text-[var(--color-ink)] sm:col-span-2 lg:col-span-1">
        Book
        <select data-testid="community-gallery-product-filter" className={selectClass} value={productId} disabled={!mounted} onChange={(event) => changeFilters({ productId: event.target.value })}>
          <option value="">All books</option>{products.map((product) => <option key={product.id} value={product.id}>{product.title}</option>)}
        </select>
      </label>
      <label className="grid min-w-0 gap-1.5 text-sm font-medium text-[var(--color-ink)]">
        Sort by
        <select data-testid="community-gallery-sort" className={selectClass} value={sort} disabled={!mounted} onChange={(event) => changeSort(event.target.value as "latest" | "popular")}>
          <option value="latest">Newest first</option><option value="popular">Most loved</option>
        </select>
      </label>
    </div>
    {loading && page.items.length ? <p role="status" className="mb-4 text-sm text-[var(--color-muted)]">Updating artwork… Your current gallery is still here.</p> : null}
    {error && page.items.length ? <div className="mb-4 rounded-md bg-[var(--color-error-bg)] p-3 text-sm text-[var(--color-error)]" role="alert"><p>The gallery could not be updated. Your current gallery is still here.</p><button type="button" className="mt-2 min-h-11 rounded border border-current px-3 font-semibold focus-visible:outline-2 focus-visible:outline-offset-2" onClick={() => { if (failedOperation.current === "more") void loadMore(); else { setLoading(true); setError(false); setRetryKey((key) => key + 1); } }}>Try again</button></div> : null}
    {loading && !page.items.length ? <p className="py-10 text-center text-sm text-[var(--color-muted)]" aria-live="polite">Loading approved artwork…</p> : error && !page.items.length ? <div className="rounded-xl border border-[var(--color-border)] bg-white/75 px-5 py-9 text-center" role="alert"><h2 className="font-serif text-xl font-semibold text-[var(--color-ink)]">The gallery could not be updated</h2><p className="mt-2 text-sm leading-6 text-[var(--color-muted)]">Please try again in a moment.</p><button type="button" onClick={() => { setLoading(true); setError(false); setRetryKey((key) => key + 1); }} className="mt-4 min-h-11 rounded-md border border-[var(--color-border)] bg-white px-4 text-sm font-semibold">Try again</button></div> : page.items.length ? <ul data-testid="community-artwork-grid" aria-busy={loading} className="grid grid-cols-2 gap-3 sm:grid-cols-2 sm:gap-5 lg:grid-cols-4">
      {page.items.map((artwork) => <li key={artwork.id} id={`community-artwork-${artwork.id}`} className="scroll-mt-24"><CommunityArtworkCard artwork={artwork} heartAccess={heartAccess} returnTo={clubArtworkReturnUrl(searchParams.toString(), artwork.id)} /></li>)}
    </ul> : <div className="rounded-2xl border border-dashed border-[var(--color-border)] bg-white/60 px-5 py-12 text-center" data-testid="community-gallery-empty-state">
      <h2 className="font-serif text-2xl font-semibold text-[var(--color-ink)]">No approved artwork here yet</h2>
      <p className="mx-auto mt-2 max-w-lg text-sm leading-6 text-[var(--color-muted)]">Try a different book or audience, or come back as more community creations are approved.</p>
      <NavigationLink pendingLabel="Opening page" className="mt-5 inline-flex min-h-10 items-center rounded-md border border-[var(--color-border)] px-4 text-sm font-medium hover:bg-[var(--color-blush)]" href="/en/products">Browse the books</NavigationLink>
    </div>}
    <div className="mt-8 flex justify-center">
      {page.nextCursor && !staleResults ? <button data-testid="community-gallery-load-more" type="button" disabled={loading} onClick={loadMore} className="min-h-11 rounded-md border border-[var(--color-border)] bg-white px-5 text-sm font-semibold text-[var(--color-ink)] hover:bg-[var(--color-blush)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-terracotta)] disabled:opacity-60">{loading ? "Loading…" : "Load more artwork"}</button> : page.items.length && !staleResults ? <p className="text-sm text-[var(--color-muted)]">You’ve reached the end of the gallery.</p> : null}
    </div>
  </>;
}

export function CommunityArtworkCard({ artwork, heartAccess = "guest", returnTo }: { artwork: CommunityPublicArtwork; heartAccess?: CommunityHeartAccess; returnTo?: string }) {
  const detailHref = `/en/club/artworks/${artwork.id}${returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : ""}`;
  return <article data-testid="community-artwork-card" className="h-full overflow-hidden rounded-xl border border-[var(--color-border)] bg-white shadow-sm">
    <div className="relative">
      <NavigationLink pendingLabel="Opening page" href={detailHref} showPendingBar={false} aria-label={`View artwork by @${artwork.creator.username}`} className="group relative block aspect-[4/5] active:brightness-90 overflow-hidden bg-[var(--color-bg-alt)] focus-visible:outline-2 focus-visible:outline-offset-[-3px] focus-visible:outline-[var(--color-terracotta)]">
        <LinkPendingIndicator label="Opening artwork" />
        {/* Authenticated, revocable responsive variants are served by our media route. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={communityArtworkMediaUrl(artwork.id, 480)} srcSet={communityArtworkMediaSrcSet(artwork.id, artwork.imageDimensions)} alt={artwork.description ? `Coloring by @${artwork.creator.username}: ${artwork.description}` : `Coloring by @${artwork.creator.username}`} loading="lazy" sizes="(max-width: 639px) 48vw, (max-width: 1023px) 46vw, 24vw" className="absolute inset-0 size-full object-contain transition-transform duration-300 group-hover:scale-[1.02] motion-reduce:transition-none" />
      </NavigationLink>
      <div className="absolute bottom-2 right-2"><CommunityHeartControl artworkId={artwork.id} likesCount={artwork.likesCount} likedByMe={artwork.likedByMe} access={heartAccess} compact /></div>
    </div>
    <div className="grid gap-2 p-3 sm:gap-3 sm:p-4">
      {artwork.description ? <p className="line-clamp-2 min-h-[2.5rem] break-words text-sm leading-5 text-[var(--color-ink)]">{artwork.description}</p> : <p className="min-h-[2.5rem] text-sm text-[var(--color-muted)]">A coloring-club creation</p>}
      <div className="flex min-w-0 items-center gap-2">
        <NavigationLink pendingLabel="Opening page" href={`/en/club/creators/${encodeURIComponent(artwork.creator.username)}`} aria-label={`View @${artwork.creator.username}’s profile`} className="flex min-h-11 min-w-0 items-center gap-2 rounded-sm focus-visible:outline-2 focus-visible:outline-[var(--color-terracotta)]">
          <CommunityAvatar username={artwork.creator.username} seed={artwork.creator.avatarSeed} photoSrc={artwork.creator.photoSrc} className="size-8 text-xs" />
          <span className="truncate text-sm font-medium text-[var(--color-ink)]">@{artwork.creator.username}</span>
        </NavigationLink>
      </div>
      <div className="min-w-0 border-t border-[var(--color-border)] pt-2 text-xs leading-5 text-[var(--color-muted)]">
        <NavigationLink pendingLabel="Opening page" href={`/en/products/${encodeURIComponent(artwork.product.slug)}`} className="inline-flex min-h-11 items-center break-words hover:text-[var(--color-ink)]">{artwork.product.title}</NavigationLink>
        <time className="mt-1 block" dateTime={artwork.publishedAt}>{new Intl.DateTimeFormat("en", { dateStyle: "medium" }).format(new Date(artwork.publishedAt))}</time>
      </div>
    </div>
  </article>;
}

const selectClass = "min-h-11 w-full min-w-0 rounded-md border border-[var(--color-border)] bg-white px-3 text-sm text-[var(--color-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-terracotta)] disabled:opacity-70";

function parseFilters(query: string, products: CommunityPublicProductOption[]) {
  const params = new URLSearchParams(query);
  const audience = params.get("audience");
  const productId = params.get("productId");
  const sort = params.get("sort");
  return {
    audience: audience === "kids" || audience === "adults" ? audience : "",
    productId: products.some((product) => product.id.toLowerCase() === productId?.toLowerCase()) ? productId!.toLowerCase() : "",
    sort: sort === "popular" ? "popular" as const : "latest" as const,
  };
}

function filterKeyFor(filters: { audience: string; productId: string; sort: "latest" | "popular" }) {
  return `${filters.audience}\n${filters.productId}\n${filters.sort}`;
}
