/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/image", () => ({ default: (props: { src: string; alt: string; loading?: string; className?: string }) => createElement("img", props) }));
const navigation = vi.hoisted(() => ({ searchParamsSnapshot: null as string | null }));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(navigation.searchParamsSnapshot ?? window.location.search) }));

import { CommunityGallery } from "./community-gallery";
import type { CommunityPublicArtwork, CommunityPublicProductOption } from "@/lib/community/types";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); navigation.searchParamsSnapshot = null; window.history.replaceState(null, "", "/en/club"); });

const product: CommunityPublicProductOption = { id: "11111111-1111-4111-8111-111111111111", slug: "spring-flowers", title: "Spring Flowers", audience: "kids" };
const artwork: CommunityPublicArtwork = {
  id: "22222222-2222-4222-8222-222222222222",
  product,
  creator: { username: "garden_artist", avatarSeed: "garden" },
  contentType: "image/webp",
  description: "A spring garden",
  publishedAt: "2026-10-25T12:00:00.000Z",
  likesCount: 2,
  likedByMe: false,
};

describe("public Coloring Club gallery", () => {
  it("keeps gallery filters within their responsive columns when book titles are long", () => {
    render(<CommunityGallery initialPage={{ items: [], nextCursor: null }} products={[{ ...product, title: "A Very Long Coloring Book Title That Should Not Expand the Filter" }]} />);
    expect(screen.getByTestId("community-gallery-audience-filter")).toHaveClass("w-full", "min-w-0");
    expect(screen.getByTestId("community-gallery-product-filter")).toHaveClass("w-full", "min-w-0");
    expect(screen.getByTestId("community-gallery-sort")).toHaveClass("w-full", "min-w-0");
  });

  it("keeps SSR filters disabled until mounted, then sends the selected sort request", async () => {
    const props = { initialPage: { items: [], nextCursor: null }, products: [product] };
    const html = renderToString(<CommunityGallery {...props} />);
    expect(html).toContain('data-testid="community-gallery-sort" class="');
    expect(html).toMatch(/data-testid="community-gallery-sort"[^>]*disabled/);

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      void input;
      return new Response(JSON.stringify({ ok: true, items: [], nextCursor: null }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<CommunityGallery {...props} />);
    const sort = screen.getByTestId("community-gallery-sort");
    await waitFor(() => expect(sort).toBeEnabled());
    await userEvent.setup().selectOptions(sort, "popular");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(new URL(String(fetchMock.mock.calls[0][0]), "http://localhost").searchParams.get("sort")).toBe("popular");
  });

  it("renders approved cards with only gated app media paths and synchronized initial filters", () => {
    window.history.replaceState(null, "", `/en/club?audience=kids&productId=${product.id}`);
    render(<CommunityGallery initialPage={{ items: [artwork], nextCursor: null }} products={[product]} initialAudience="kids" initialProductId={product.id} />);
    expect(screen.getByTestId("community-gallery-audience-filter")).toHaveValue("kids");
    expect(screen.getByTestId("community-gallery-product-filter")).toHaveValue(product.id);
    expect(screen.getByTestId("community-artwork-grid")).toHaveClass("grid-cols-2", "lg:grid-cols-4");
    expect(screen.getByRole("img", { name: "Coloring by @garden_artist: A spring garden" })).toHaveAttribute("src", `/api/community/artworks/${artwork.id}/media?width=480`);
    expect(screen.getByRole("link", { name: "View artwork by @garden_artist" })).toHaveAttribute("href", `/en/club/artworks/${artwork.id}?returnTo=${encodeURIComponent(`/en/club?audience=kids&productId=${product.id}#community-artwork-${artwork.id}`)}`);
  });

  it("applies audience and book filters to the public latest endpoint", async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (...args: [RequestInfo | URL, RequestInit?]) => {
      requestedUrls.push(String(args[0]));
      return new Response(JSON.stringify({ ok: true, items: [], nextCursor: null }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<CommunityGallery initialPage={{ items: [], nextCursor: null }} products={[product]} />);
    await user.selectOptions(screen.getByTestId("community-gallery-audience-filter"), "kids");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const url = new URL(requestedUrls[0], "http://localhost");
    expect(url.pathname).toBe("/api/community/artworks");
    expect(url.searchParams.get("audience")).toBe("kids");
    expect(url.searchParams.get("sort")).toBe("latest");
    await user.selectOptions(screen.getByTestId("community-gallery-product-filter"), product.id);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(new URL(requestedUrls[1], "http://localhost").searchParams.get("productId")).toBe(product.id);
  });

  it("keeps URL, controls, cards, and guest share CTA aligned through quick changes and clearing", async () => {
    const adultProduct: CommunityPublicProductOption = { id: "33333333-3333-4333-8333-333333333333", slug: "quiet-mandalas", title: "Quiet Mandalas", audience: "adults" };
    const adultArtwork: CommunityPublicArtwork = { ...artwork, id: "44444444-4444-4444-8444-444444444444", product: adultProduct, description: "A quiet mandala" };
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      requests.push(url.toString());
      const audience = url.searchParams.get("audience");
      const productId = url.searchParams.get("productId");
      const items = [artwork, adultArtwork].filter((item) => (!audience || item.product.audience === audience) && (!productId || item.product.id === productId));
      return new Response(JSON.stringify({ ok: true, items, nextCursor: null }), { status: 200 });
    }));
    // Model a router search-param snapshot that has not advanced yet after native replaceState.
    navigation.searchParamsSnapshot = "";
    render(<CommunityGallery initialPage={{ items: [artwork, adultArtwork], nextCursor: null }} products={[product, adultProduct]}
      shareContext={{ locale: "en", authenticated: false, verified: false, unlockedProductIds: [] }} />);

    fireEvent.change(screen.getByTestId("community-gallery-audience-filter"), { target: { value: "adults" } });
    await waitFor(() => {
      expect(screen.getByTestId("community-gallery-audience-filter")).toHaveValue("adults");
      expect(screen.getByTestId("community-artwork-grid")).toHaveTextContent("A quiet mandala");
      expect(screen.getByTestId("community-artwork-grid")).not.toHaveTextContent("A spring garden");
    });
    expect(window.location.search).toBe("?audience=adults");

    fireEvent.change(screen.getByTestId("community-gallery-product-filter"), { target: { value: adultProduct.id } });
    fireEvent.change(screen.getByTestId("community-gallery-sort"), { target: { value: "popular" } });
    await waitFor(() => {
      expect(screen.getByTestId("community-gallery-product-filter")).toHaveValue(adultProduct.id);
      expect(screen.getByTestId("community-gallery-sort")).toHaveValue("popular");
      expect(screen.getByTestId("community-gallery-share")).toHaveAttribute("href", `/en/login?returnTo=${encodeURIComponent(`/en/library/creations?productId=${adultProduct.id}`)}`);
    });
    expect(window.location.search).toBe(`?audience=adults&productId=${adultProduct.id}&sort=popular`);

    fireEvent.change(screen.getByTestId("community-gallery-audience-filter"), { target: { value: "" } });
    fireEvent.change(screen.getByTestId("community-gallery-product-filter"), { target: { value: "" } });
    fireEvent.change(screen.getByTestId("community-gallery-sort"), { target: { value: "latest" } });
    await waitFor(() => {
      expect(screen.getByTestId("community-gallery-audience-filter")).toHaveValue("");
      expect(screen.getByTestId("community-gallery-product-filter")).toHaveValue("");
      expect(screen.getByTestId("community-gallery-sort")).toHaveValue("latest");
      expect(screen.getByTestId("community-artwork-grid")).toHaveTextContent("A spring garden");
      expect(screen.getByTestId("community-artwork-grid")).toHaveTextContent("A quiet mandala");
      expect(screen.getByTestId("community-gallery-share")).toHaveAttribute("href", `/en/login?returnTo=${encodeURIComponent("/en/library/creations")}`);
    });
    expect(window.location.search).toBe("");
    expect(new URL(requests.at(-1)!).searchParams.has("audience")).toBe(false);
    expect(new URL(requests.at(-1)!).searchParams.has("productId")).toBe(false);
  });

  it("restores URL filters after browser traversal and keeps the empty result, controls, and share CTA aligned", async () => {
    const secondProduct: CommunityPublicProductOption = { id: "33333333-3333-4333-8333-333333333333", slug: "ocean-animals", title: "Ocean Animals", audience: "adults" };
    const requestedUrls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      requestedUrls.push(String(input));
      return new Response(JSON.stringify({ ok: true, items: [], nextCursor: null }), { status: 200 });
    }));
    render(<CommunityGallery initialPage={{ items: [], nextCursor: null }} products={[product, secondProduct]}
      shareContext={{ locale: "en", authenticated: false, verified: false, unlockedProductIds: [] }} />);

    window.history.replaceState(null, "", `/en/club?audience=adults&productId=${secondProduct.id}&sort=popular`);
    window.dispatchEvent(new PopStateEvent("popstate"));
    await waitFor(() => expect(screen.getByTestId("community-gallery-product-filter")).toHaveValue(secondProduct.id));
    await waitFor(() => expect(screen.getByTestId("community-gallery-sort")).toHaveValue("popular"));
    await waitFor(() => expect(screen.getByTestId("community-gallery-empty-state")).toBeVisible());
    expect(screen.getByTestId("community-gallery-audience-filter")).toHaveValue("adults");
    expect(screen.getByTestId("community-gallery-share")).toHaveAttribute("href", `/en/login?returnTo=${encodeURIComponent(`/en/library/creations?productId=${secondProduct.id}`)}`);
    const request = new URL(requestedUrls.at(-1)!, "http://localhost").searchParams;
    expect(request.get("audience")).toBe("adults");
    expect(request.get("productId")).toBe(secondProduct.id);
    expect(request.get("sort")).toBe("popular");
    expect(window.location.search).toBe(`?audience=adults&productId=${secondProduct.id}&sort=popular`);
  });

  it("re-fetches when Back restores a filtered URL with a stale cached server page", async () => {
    const adultProduct: CommunityPublicProductOption = { id: "33333333-3333-4333-8333-333333333333", slug: "quiet-mandalas", title: "Quiet Mandalas", audience: "adults" };
    const requested: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      requested.push(String(input));
      return new Response(JSON.stringify({ ok: true, items: [], nextCursor: null }), { status: 200 });
    }));
    window.history.replaceState(null, "", `/en/club?audience=adults&productId=${adultProduct.id}&sort=popular`);
    render(<CommunityGallery initialPage={{ items: [artwork], nextCursor: null }} products={[product, adultProduct]}
      shareContext={{ locale: "en", authenticated: false, verified: false, unlockedProductIds: [] }} />);

    await waitFor(() => expect(requested).toHaveLength(1));
    await waitFor(() => expect(screen.getByTestId("community-gallery-empty-state")).toBeVisible());
    expect(screen.getByTestId("community-gallery-audience-filter")).toHaveValue("adults");
    expect(screen.getByTestId("community-gallery-product-filter")).toHaveValue(adultProduct.id);
    expect(screen.getByTestId("community-gallery-sort")).toHaveValue("popular");
    expect(screen.getByTestId("community-gallery-share")).toHaveAttribute("href", `/en/login?returnTo=${encodeURIComponent(`/en/library/creations?productId=${adultProduct.id}`)}`);
    const params = new URL(requested[0], "http://localhost").searchParams;
    expect(params.get("audience")).toBe("adults");
    expect(params.get("productId")).toBe(adultProduct.id);
    expect(params.get("sort")).toBe("popular");
  });

  it("keeps the share action in sync with the selected book and leaves audience/sort-only changes alone", async () => {
    const secondProduct: CommunityPublicProductOption = { id: "33333333-3333-4333-8333-333333333333", slug: "ocean-animals", title: "Ocean Animals", audience: "kids" };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, items: [], nextCursor: null }), { status: 200 })));
    const guestProps = { initialPage: { items: [], nextCursor: null }, products: [product, secondProduct], initialProductId: product.id,
      shareContext: { locale: "en" as const, authenticated: false, verified: false, unlockedProductIds: [] } };
    window.history.replaceState(null, "", `/en/club?productId=${product.id}`);
    const { unmount } = render(<CommunityGallery {...guestProps} />);
    const share = screen.getByTestId("community-gallery-share");
    const returnTo = `/${"en"}/library/creations?productId=${product.id}`;
    expect(share).toHaveAttribute("href", `/en/login?returnTo=${encodeURIComponent(returnTo)}`);
    await userEvent.setup().selectOptions(screen.getByTestId("community-gallery-product-filter"), secondProduct.id);
    expect(share).toHaveAttribute("href", `/en/login?returnTo=${encodeURIComponent(`/en/library/creations?productId=${secondProduct.id}`)}`);
    await userEvent.setup().selectOptions(screen.getByTestId("community-gallery-sort"), "popular");
    expect(share).toHaveAttribute("href", `/en/login?returnTo=${encodeURIComponent(`/en/library/creations?productId=${secondProduct.id}`)}`);
    unmount();

    window.history.replaceState(null, "", `/en/club?productId=${secondProduct.id}`);
    render(<CommunityGallery {...guestProps} initialProductId={secondProduct.id} heartAccess="member"
      shareContext={{ locale: "en", authenticated: true, verified: true, unlockedProductIds: [secondProduct.id] }} />);
    expect(screen.getByTestId("community-gallery-share")).toHaveTextContent("Share your art");
    await userEvent.setup().selectOptions(screen.getByTestId("community-gallery-product-filter"), product.id);
    expect(screen.getByTestId("community-gallery-share")).toHaveTextContent("Unlock a book to share your art");
    expect(screen.getByTestId("community-gallery-share")).toHaveAttribute("href", "/en/products/spring-flowers#premium");
    await userEvent.setup().selectOptions(screen.getByTestId("community-gallery-product-filter"), "");
    expect(screen.getByTestId("community-gallery-share")).toHaveTextContent("Share your art");
  });

  it("requests popular ordering and removes duplicates when live counts shift across pages", async () => {
    const repeatedArtwork = { ...artwork, description: "Repeated item" };
    const newArtwork = { ...artwork, id: "33333333-3333-4333-8333-333333333333", description: "New item" };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      void input;
      return new Response(JSON.stringify({ ok: true, items: [repeatedArtwork, newArtwork], nextCursor: null }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    window.history.replaceState(null, "", "/en/club?sort=popular");
    render(<CommunityGallery initialPage={{ items: [artwork], nextCursor: "continuation" }} products={[product]} initialSort="popular" />);
    expect(screen.getByTestId("community-gallery-sort")).toHaveValue("popular");
    await user.click(screen.getByTestId("community-gallery-load-more"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(new URL(String(fetchMock.mock.calls[0][0]), "http://localhost").searchParams.get("sort")).toBe("popular");
    expect(await screen.findByText("New item")).toBeVisible();
  });

  it("ignores a late load-more response after filters change", async () => {
    let releaseLoadMore!: (response: Response) => void;
    const latePage = new Promise<Response>((resolve) => { releaseLoadMore = resolve; });
    const filteredArtwork = { ...artwork, id: "33333333-3333-4333-8333-333333333333", description: "Filtered result" };
    const fetchMock = vi.fn()
      .mockImplementationOnce(() => latePage)
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, items: [filteredArtwork], nextCursor: null }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<CommunityGallery initialPage={{ items: [artwork], nextCursor: "continuation" }} products={[product]} />);
    await user.click(screen.getByTestId("community-gallery-load-more"));
    await user.selectOptions(screen.getByTestId("community-gallery-audience-filter"), "kids");
    expect(await screen.findByText("Filtered result")).toBeVisible();
    releaseLoadMore(new Response(JSON.stringify({ ok: true, items: [{ ...artwork, id: "44444444-4444-4444-8444-444444444444", description: "Stale result" }], nextCursor: null }), { status: 200 }));
    await waitFor(() => expect(screen.queryByText("Stale result")).not.toBeInTheDocument());
    expect(screen.getByText("Filtered result")).toBeVisible();
  });

  it("retains current cards on filter failure and lets the visitor retry", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("{}", { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, items: [artwork], nextCursor: null }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<CommunityGallery initialPage={{ items: [artwork], nextCursor: null }} products={[product]} />);
    await user.selectOptions(screen.getByTestId("community-gallery-audience-filter"), "kids");
    expect(await screen.findByRole("alert")).toHaveTextContent("could not be updated");
    expect(screen.queryByRole("heading", { name: "No approved artwork here yet" })).not.toBeInTheDocument();
    expect(screen.getByText("A spring garden")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("A spring garden")).toBeVisible();
  });

  it("keeps current cards and exposes a retry when loading the next page fails", async () => {
    const extraArtwork = { ...artwork, id: "33333333-3333-4333-8333-333333333333", description: "Next page result" };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response("{}", { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, items: [extraArtwork], nextCursor: null }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    render(<CommunityGallery initialPage={{ items: [artwork], nextCursor: "continuation" }} products={[product]} />);
    await user.click(screen.getByTestId("community-gallery-load-more"));
    expect(await screen.findByRole("alert")).toHaveTextContent("current gallery is still here");
    expect(screen.getByText("A spring garden")).toBeVisible();
    await user.click(screen.getByTestId("community-gallery-load-more"));
    expect(await screen.findByText("Next page result")).toBeVisible();
    expect(screen.getByText("A spring garden")).toBeVisible();
  });
  it("retains geometry while three rapid filters ignore out-of-order responses", async () => {
    const releases: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => releases.push(resolve)));
    vi.stubGlobal("fetch", fetchMock);
    render(<CommunityGallery initialPage={{ items: [artwork], nextCursor: "old-cursor" }} products={[product]} />);
    fireEvent.change(screen.getByTestId("community-gallery-audience-filter"), { target: { value: "kids" } });
    fireEvent.change(screen.getByTestId("community-gallery-product-filter"), { target: { value: product.id } });
    fireEvent.change(screen.getByTestId("community-gallery-sort"), { target: { value: "popular" } });
    expect(screen.getByTestId("community-artwork-grid")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByText("A spring garden")).toBeVisible();
    expect(screen.queryByTestId("community-gallery-load-more")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const response = (description: string) => new Response(JSON.stringify({ items: [{ ...artwork, description }], nextCursor: null }), { status: 200 });
    await act(async () => { releases[2](response("Correct newest filters")); });
    await act(async () => { releases[0](response("Stale first filters")); releases[1](response("Stale middle filters")); });
    expect(screen.getByText("Correct newest filters")).toBeVisible();
    expect(screen.queryByText("Stale first filters")).toBeNull();
    expect(screen.queryByText("Stale middle filters")).toBeNull();
    expect(screen.getByTestId("community-artwork-grid")).toHaveAttribute("aria-busy", "false");
    expect(window.location.search).toContain("sort=popular");
    expect(window.location.search).toContain(`productId=${product.id}`);
  });

  it("keeps only the newest A → B → A book response", async () => {
    const secondProduct: CommunityPublicProductOption = { id: "33333333-3333-4333-8333-333333333333", slug: "ocean-animals", title: "Ocean Animals", audience: "kids" };
    const releases: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => releases.push(resolve)));
    vi.stubGlobal("fetch", fetchMock);
    render(<CommunityGallery initialPage={{ items: [], nextCursor: null }} products={[product, secondProduct]} />);
    fireEvent.change(screen.getByTestId("community-gallery-product-filter"), { target: { value: product.id } });
    fireEvent.change(screen.getByTestId("community-gallery-product-filter"), { target: { value: secondProduct.id } });
    fireEvent.change(screen.getByTestId("community-gallery-product-filter"), { target: { value: product.id } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    const response = (description: string) => new Response(JSON.stringify({ items: [{ ...artwork, description }], nextCursor: null }), { status: 200 });
    await act(async () => { releases[2](response("Final A result")); });
    await act(async () => { releases[0](response("Stale first A result")); releases[1](response("Stale B result")); });
    expect(await screen.findByText("Final A result")).toBeVisible();
    expect(screen.queryByText("Stale first A result")).toBeNull();
    expect(screen.queryByText("Stale B result")).toBeNull();
    expect(screen.getByTestId("community-gallery-product-filter")).toHaveValue(product.id);
    expect(new URL(window.location.href).searchParams.get("productId")).toBe(product.id);
  });

  it("replaces filter URL state without destroying the router history payload", async () => {
    history.replaceState({ __NA: true, preserved: "router" }, "", "/en/club");
    const replace = vi.spyOn(history, "replaceState");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ items: [], nextCursor: null }), { status: 200 })));
    render(<CommunityGallery initialPage={{ items: [], nextCursor: null }} products={[product]} />);
    fireEvent.change(screen.getByTestId("community-gallery-audience-filter"), { target: { value: "adults" } });
    expect(replace).toHaveBeenCalledWith({ __NA: true, preserved: "router" }, "", "/en/club?audience=adults");
    await waitFor(() => expect(screen.getByTestId("community-gallery-empty-state")).toBeVisible());
    replace.mockRestore();
  });

});
