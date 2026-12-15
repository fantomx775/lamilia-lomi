/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/image", async (importOriginal) => ({
  ...await importOriginal<typeof import("next/image")>(),
  default: ({ src, alt, loading, className, onLoad, onError, fetchPriority, sizes }: React.ImgHTMLAttributes<HTMLImageElement>) =>
    createElement("img", { src, alt, loading, className, onLoad, onError, fetchPriority, sizes }),
}));

import { ProductImageGallery } from "@/components/product-image-gallery";
import { ReaderArtworkGallery } from "@/components/reader-artwork-gallery";
import type { CommunityPublicArtwork } from "@/lib/community/types";

const images = [
  {
    id: "page-one",
    path: "/page-one.svg",
    alt: "Stars and little houses",
    caption: "Stars and little houses",
    unoptimized: false,
  },
  {
    id: "page-two",
    path: "/page-two.svg",
    alt: "Sleepy flower page",
    caption: "Sleepy flower page",
    unoptimized: false,
  },
];

const labels = {
  openImages: ["Open image 1", "Open image 2"],
  previewTitle: "Image preview",
  closePreview: "Close image preview",
  previousImage: "Previous image",
  nextImage: "Next image",
  imagePositions: ["1 of 2", "2 of 2"],
  moreImages: "more",
  viewAllImages: "View all {count} pages",
};

function makeImages(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `page-${index + 1}`,
    path: `/page-${index + 1}.svg`,
    alt: `Page ${index + 1}`,
    caption: null,
    unoptimized: false,
  }));
}

function makeLabels(count: number) {
  return {
    ...labels,
    openImages: Array.from({ length: count }, (_, index) => `Open image ${index + 1}`),
    imagePositions: Array.from({ length: count }, (_, index) => `${index + 1} of ${count}`),
  };
}

function loadVisibleThumbnails() {
  for (const image of screen.getAllByRole("img")) {
    if (!(image instanceof HTMLImageElement)) continue;
    Object.defineProperty(image, "currentSrc", { configurable: true, value: image.getAttribute("src") });
    fireEvent.load(image);
  }
}

let showModalDescriptor: PropertyDescriptor | undefined;
let closeDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  const dialogPrototype = HTMLDialogElement.prototype;
  showModalDescriptor = Object.getOwnPropertyDescriptor(dialogPrototype, "showModal");
  closeDescriptor = Object.getOwnPropertyDescriptor(dialogPrototype, "close");

  Object.defineProperty(dialogPrototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
  Object.defineProperty(dialogPrototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.removeAttribute("open");
      this.dispatchEvent(new Event("close"));
    },
  });
});

afterEach(() => {
  cleanup();
  const dialogPrototype = HTMLDialogElement.prototype;
  if (showModalDescriptor) {
    Object.defineProperty(dialogPrototype, "showModal", showModalDescriptor);
  } else {
    Reflect.deleteProperty(dialogPrototype, "showModal");
  }
  if (closeDescriptor) {
    Object.defineProperty(dialogPrototype, "close", closeDescriptor);
  } else {
    Reflect.deleteProperty(dialogPrototype, "close");
  }
});

describe("ProductImageGallery", () => {
  it("opens a large preview and navigates with controls and arrow keys", async () => {
    const user = userEvent.setup();
    render(<ProductImageGallery images={images} labels={labels} />);
    loadVisibleThumbnails();

    await user.click(screen.getByRole("button", { name: "Open image 1" }));

    const dialog = screen.getByRole("dialog", { name: "Image preview" });
    expect(dialog).toHaveAttribute("open");
    expect(within(dialog).queryByText("Image preview")).not.toBeInTheDocument();
    expect(within(dialog).getByRole("img", { name: "Stars and little houses" })).toBeVisible();
    expect(within(dialog).getByText("1 of 2")).toBeVisible();

    await user.click(within(dialog).getByRole("button", { name: "Next image" }));
    expect(within(dialog).getByRole("img", { name: "Sleepy flower page" })).toBeVisible();
    expect(within(dialog).getByText("2 of 2")).toBeVisible();

    await user.keyboard("{ArrowLeft}");
    expect(within(dialog).getByRole("img", { name: "Stars and little houses" })).toBeVisible();
    expect(within(dialog).getByText("1 of 2")).toBeVisible();

    await user.click(within(dialog).getByRole("button", { name: "Close image preview" }));
    await waitFor(() => expect(dialog).not.toHaveAttribute("open"));
  });

  it("uses the loaded thumbnail URL for the first frame of the preview", async () => {
    const user = userEvent.setup();
    render(<ProductImageGallery images={images} labels={labels} />);
    const thumbnail = screen.getByRole("img", { name: images[0].alt });
    const selectedSource = "/_next/image?url=%2Fpage-one.png&w=640&q=75";
    Object.defineProperty(thumbnail, "currentSrc", { value: selectedSource });
    fireEvent.load(thumbnail);

    await user.click(screen.getByRole("button", { name: "Open image 1" }));
    const dialog = screen.getByRole("dialog", { name: "Image preview" });
    expect(within(dialog).getByRole("img", { name: images[0].alt })).toHaveAttribute("src", selectedSource);
  });

  it("does not initiate unknown thumbnail fallbacks for active or adjacent previews", async () => {
    const user = userEvent.setup();
    const pages = makeImages(3).map((image, index) => ({ ...image, path: `/thumb-${index}.webp?width=480`, detailPath: `/detail-${index}.webp?width=2048`, unoptimized: true }));
    render(<ProductImageGallery images={pages} labels={makeLabels(3)} />);
    await user.click(screen.getByRole("button", { name: "Open image 1" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector("[data-gallery-display][src]")).toBeNull();
    expect(dialog.querySelectorAll("[data-gallery-display]")).toHaveLength(3);
    for (const display of dialog.querySelectorAll("[data-gallery-display]")) {
      expect(display).not.toHaveAttribute("src");
      expect(display).toHaveAttribute("aria-hidden", "true");
      expect(display).toHaveClass("invisible");
    }
    expect(dialog.querySelector('img[src*="480"]')).toBeNull();
    expect(within(dialog).getByRole("status")).toHaveTextContent("Loading larger preview");
    const preloads = Array.from(dialog.querySelectorAll('img[alt=""]'));
    expect(preloads.map(image => image.getAttribute("src"))).toEqual(pages.map(image => image.detailPath));
    expect(preloads.map(image => image.getAttribute("loading"))).toEqual(["eager", "eager", "eager"]);
    expect(preloads.map(image => image.getAttribute("fetchpriority"))).toEqual(["high", "low", "low"]);
  });

  it("uses only the active known thumbnail and retains a neighboring decode across rapid navigation", async () => {
    const user = userEvent.setup();
    const pages = makeImages(3).map((image, index) => ({ ...image, path: `/thumb-${index}.webp?width=480`, detailPath: `/detail-${index}.webp?width=2048`, unoptimized: true }));
    render(<ProductImageGallery images={pages} labels={makeLabels(3)} />);
    const thumbnail = screen.getByRole("img", { name: "Page 1" });
    Object.defineProperty(thumbnail, "currentSrc", { value: "/actually-loaded-thumbnail.webp" });
    fireEvent.load(thumbnail);
    await user.click(screen.getByRole("button", { name: "Open image 1" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelectorAll("[data-gallery-display][src]")).toHaveLength(1);
    expect(within(dialog).getByRole("img", { name: "Page 1" })).toHaveAttribute("src", "/actually-loaded-thumbnail.webp");
    const neighbor = dialog.querySelector('img[src="/detail-1.webp?width=2048"]') as HTMLImageElement;
    let resolveDecode!: () => void;
    const decode = vi.fn(() => new Promise<void>(resolve => { resolveDecode = resolve; }));
    Object.defineProperty(neighbor, "decode", { value: decode });
    Object.defineProperty(neighbor, "currentSrc", { value: "/decoded-neighbor.webp" });
    fireEvent.load(neighbor);
    await user.click(within(dialog).getByRole("button", { name: "Next image" }));
    expect(dialog.querySelector("[data-gallery-display][src]")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Previous image" }));
    await act(async () => resolveDecode());
    expect(dialog.querySelector('img[src="/detail-1.webp?width=2048"]')).toBe(neighbor);
    const inactiveDecoded = dialog.querySelector('[data-gallery-display][src="/decoded-neighbor.webp"]');
    expect(inactiveDecoded).toHaveAttribute("aria-hidden", "true");
    expect(inactiveDecoded?.parentElement).toHaveClass("invisible");
    expect(within(dialog).getByRole("img", { name: "Page 1" })).toHaveAttribute("src", "/actually-loaded-thumbnail.webp");
    await user.click(within(dialog).getByRole("button", { name: "Next image" }));
    expect(within(dialog).getByRole("img", { name: "Page 2" })).toHaveAttribute("src", "/decoded-neighbor.webp");
    expect(within(dialog).queryByRole("status")).toBeNull();
    expect(decode).toHaveBeenCalledTimes(1);
    expect(dialog.querySelector('img[src*="480"]')).toBeNull();
  });

  it("fills the same hidden neighboring display only after its real detail decodes", async () => {
    const user = userEvent.setup();
    const pages = makeImages(3).map((image, index) => ({ ...image, path: `/thumb-${index}.webp?width=480`, detailPath: `/detail-${index}.webp?width=2048`, unoptimized: true }));
    render(<ProductImageGallery images={pages} labels={makeLabels(3)} />);
    await user.click(screen.getByRole("button", { name: "Open image 1" }));
    const dialog = screen.getByRole("dialog");
    const detail = dialog.querySelector('img[alt=""][src="/detail-1.webp?width=2048"]') as HTMLImageElement;
    const display = detail.parentElement?.querySelector("[data-gallery-display]");
    expect(display).toBeInstanceOf(HTMLImageElement);
    expect(display).not.toHaveAttribute("src");
    expect(display).toHaveAttribute("aria-hidden", "true");
    expect(display?.parentElement).toHaveClass("invisible");
    let resolveDecode!: () => void;
    const decodedSource = "/actual-selected-detail.webp?width=2048";
    Object.defineProperty(detail, "currentSrc", { value: decodedSource });
    Object.defineProperty(detail, "decode", { value: () => new Promise<void>(resolve => { resolveDecode = resolve; }) });
    fireEvent.load(detail);
    expect(display).not.toHaveAttribute("src");
    await act(async () => resolveDecode());
    expect(detail.parentElement?.querySelector("[data-gallery-display]")).toBe(display);
    expect(display).toHaveAttribute("src", decodedSource);
    expect(display).toHaveAttribute("aria-hidden", "true");
    expect(display?.parentElement).toHaveClass("invisible");
    expect(dialog.querySelector('img[src*="480"]')).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Next image" }));
    expect(within(dialog).getByRole("img", { name: "Page 2" })).toBe(display);
    expect(display).toHaveAttribute("src", decodedSource);
  });

  it("keeps the thumbnail until detail decode completes, and retries a failed detail", async () => {
    const user = userEvent.setup();
    render(<ProductImageGallery images={[{ ...images[0], detailPath: "/detail.webp", unoptimized: true }]} labels={makeLabels(1)} />);
    const thumbnail = screen.getByRole("img", { name: images[0].alt });
    Object.defineProperty(thumbnail, "currentSrc", { value: "/thumb.webp" });
    fireEvent.load(thumbnail);
    await user.click(screen.getByRole("button", { name: "Open image 1" }));
    const dialog = screen.getByRole("dialog");
    const display = within(dialog).getByRole("img", { name: images[0].alt });
    const detail = dialog.querySelector('img[src="/detail.webp"]') as HTMLImageElement;
    fireEvent.error(detail);
    expect(within(dialog).getByRole("alert")).toHaveTextContent("larger preview could not be loaded");
    expect(display).toHaveAttribute("src", "/thumb.webp");
    await user.click(within(dialog).getByRole("button", { name: "Retry image" }));
    const retried = dialog.querySelector('img[src="/detail.webp"]') as HTMLImageElement;
    expect(retried).not.toBe(detail);
    let resolveDecode!: () => void;
    Object.defineProperty(retried, "decode", { value: () => new Promise<void>((resolve) => { resolveDecode = resolve; }) });
    Object.defineProperty(retried, "currentSrc", { value: "/detail.webp" });
    fireEvent.load(retried);
    expect(display).toHaveAttribute("src", "/thumb.webp");
    await act(async () => resolveDecode());
    expect(display).toHaveAttribute("src", "/detail.webp");
    expect(within(dialog).queryByRole("alert")).toBeNull();
  });

  it.each([[100, 100], [600, 900], [850, 1100]])("keeps a stable presentation frame after decoding %s by %s", (width, height) => {
    render(<ProductImageGallery images={[images[0]]} labels={makeLabels(1)} />);
    const thumbnail = screen.getByRole("img", { name: images[0].alt });
    const frame = thumbnail.parentElement!;
    const before = frame.getAttribute("style");
    Object.defineProperties(thumbnail, { naturalWidth: { value: width }, naturalHeight: { value: height } });
    fireEvent.load(thumbnail);
    expect(frame.getAttribute("style")).toBe(before);
    expect(frame).toHaveClass("aspect-[8.5/11]");
    expect(thumbnail).toHaveClass("object-contain");
  });

  it("supports touch swiping and wraps around the image sequence", async () => {
    const user = userEvent.setup();
    render(<ProductImageGallery images={images} labels={labels} />);
    loadVisibleThumbnails();

    await user.click(screen.getByRole("button", { name: "Open image 1" }));

    const dialog = screen.getByRole("dialog", { name: "Image preview" });
    const frame = within(dialog).getByTestId("product-gallery-preview-frame");
    const nextPreload = frame.querySelector('img[alt=""][src="/page-two.svg"]') as HTMLImageElement;
    expect(nextPreload).toHaveAttribute("loading", "eager");
    expect(nextPreload).toHaveClass("invisible");
    await act(async () => fireEvent.load(nextPreload));
    fireEvent.pointerDown(frame, { pointerType: "touch", clientX: 280 });
    fireEvent.pointerUp(frame, { pointerType: "touch", clientX: 80 });

    expect(within(dialog).getByRole("img", { name: "Sleepy flower page" })).toBeVisible();
    expect(frame.querySelector('img[alt=""][src="/page-two.svg"]')).toBe(nextPreload);
    await user.click(within(dialog).getByRole("button", { name: "Next image" }));
    expect(within(dialog).getByRole("img", { name: "Stars and little houses" })).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "Close image preview" }));
    await waitFor(() => expect(dialog).not.toHaveAttribute("open"));
  });

  it("keeps the real display target connected from pointerup through native touchend bubbling", async () => {
    const user = userEvent.setup();
    render(<ProductImageGallery images={makeImages(3)} labels={makeLabels(3)} />);
    loadVisibleThumbnails();
    await user.click(screen.getByRole("button", { name: "Open image 1" }));
    const dialog = screen.getByRole("dialog");
    const frame = within(dialog).getByTestId("product-gallery-preview-frame");
    const target = within(dialog).getByRole("img", { name: "Page 1" });
    expect(target).toHaveAttribute("data-gallery-display");
    const documentTouchEnd = vi.fn();
    const directTouchEnd = vi.fn();
    const capture = (event: Event) => { if (event.target === target) documentTouchEnd(); };
    document.addEventListener("touchend", capture, true);
    target.addEventListener("touchend", directTouchEnd);
    try {
      fireEvent.pointerDown(target, { pointerType: "touch", pointerId: 5, clientX: 280 });
      fireEvent.pointerUp(target, { pointerType: "touch", pointerId: 5, clientX: 80 });
      expect(within(dialog).getByText("2 of 3")).toBeVisible();
      // Dispatch on the original native target, even if React detached it. A frame retarget would mask the bug.
      fireEvent.touchEnd(target, { touches: [], changedTouches: [{ identifier: 0, target }] });
      expect({
        directTouchEndCount: directTouchEnd.mock.calls.length,
        documentTouchEndCount: documentTouchEnd.mock.calls.length,
        originalTargetConnected: target.isConnected,
        retainedDisplayIdentity: Array.from(frame.querySelectorAll("[data-gallery-display]")).includes(target),
      }).toEqual({ directTouchEndCount: 1, documentTouchEndCount: 1, originalTargetConnected: true, retainedDisplayIdentity: true });
      expect(target).not.toHaveAttribute("src");
      expect(target).toHaveAttribute("aria-hidden", "true");
      await user.click(within(dialog).getByRole("button", { name: "Previous image" }));
      expect(within(dialog).getByRole("img", { name: "Page 1" })).toBe(target);
      expect(target).toHaveAttribute("src", "/page-1.svg");
    } finally {
      document.removeEventListener("touchend", capture, true);
      target.removeEventListener("touchend", directTouchEnd);
    }
  });

  it("renders no gallery for an empty image list", () => {
    const { container } = render(<ProductImageGallery images={[]} labels={makeLabels(0)} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows each reader credit once in a full-width collection layout and keeps all images in the viewer", async () => {
    const user = userEvent.setup();
    const artworks = ["Mira", "Jo", "Lee"].map((displayName, index) => ({
      id: `work-${index + 1}`,
      displayName,
      description: `Colorful page ${index + 1}`,
      sortOrder: index,
      src: `/api/reader-artworks/public-${index + 1}`,
    }));
    const { container } = render(<ReaderArtworkGallery artworks={artworks} />);
    loadVisibleThumbnails();

    expect(screen.getByRole("heading", { name: "Colored by Our Readers" })).toBeVisible();
    expect(screen.getByText("Colored by Mira")).toBeVisible();
    expect(screen.getAllByText("Colored by Mira")).toHaveLength(1);
    const grid = screen.getByTestId("reader-artwork-grid");
    expect(grid).toHaveClass("grid-cols-2", "lg:grid-cols-4");
    expect(container.textContent).not.toContain("storagePath");
    const thumbnail = screen.getByRole("img", { name: "Colorful page 1" });
    expect(thumbnail).toHaveAttribute("src", "/api/reader-artworks/work-1?width=480");
    expect(thumbnail).toHaveAttribute("srcset", "/api/reader-artworks/work-1?width=480 480w, /api/reader-artworks/work-1?width=960 960w");

    await user.click(screen.getByRole("button", { name: "Open artwork 1 by Mira" }));
    const dialog = screen.getByRole("dialog", { name: "Reader artwork preview" });
    expect(within(dialog).getByText("Colored by Mira")).toBeVisible();
    expect(Array.from(dialog.querySelectorAll('img[alt=""]')).map((image) => image.getAttribute("src")))
      .toContain("/api/reader-artworks/public-1");
    await user.click(within(dialog).getByRole("button", { name: "Next artwork" }));
    expect(within(dialog).getByRole("img", { name: "Colorful page 2" })).toBeVisible();
    expect(within(dialog).getByText("2 of 3")).toBeVisible();
  });

  it("shows the approved community description both under the photo and in its preview", async () => {
    const user = userEvent.setup();
    const communityArtwork: CommunityPublicArtwork = {
      id: "community-work-id",
      product: { id: "product-id", slug: "spring-flowers", title: "Spring Flowers", audience: "kids" },
      creator: { username: "garden_artist", avatarSeed: "seed", photoSrc: "/api/community/avatars/test-photo" },
      contentType: "image/webp",
      description: "A bright spring page",
      publishedAt: "2026-10-25T12:00:00.000Z",
      likesCount: 3,
      likedByMe: false,
    };
    render(<ReaderArtworkGallery artworks={[{ id: "curated-id", displayName: "Mira", description: "Blue flowers", sortOrder: 1, src: "/curated.webp" }]} communityArtworks={[communityArtwork]} productSlug="spring-flowers" />);
    expect(screen.getAllByRole("heading", { name: "Colored by Our Readers" })).toHaveLength(1);
    expect(screen.getByText("Colored by Mira")).toBeVisible();
    expect(screen.getByText("Colored by @garden_artist")).toBeVisible();
    const authorLink = screen.getByRole("link", { name: /Colored by @garden_artist/ });
    expect(authorLink).toHaveAttribute("href", "/en/club/creators/garden_artist");
    expect(within(authorLink).getByRole("img", { name: "Profile photo for @garden_artist" }).querySelector("img")).toHaveAttribute("src", "/api/community/avatars/test-photo");
    expect(screen.getByRole("img", { name: "Blue flowers" })).toHaveAttribute("src", "/api/reader-artworks/curated-id?width=480");
    expect(screen.getByRole("img", { name: "Colored by @garden_artist" })).toHaveAttribute("src", "/api/community/artworks/community-work-id/media?width=480");
    expect(screen.getByTestId("colored-by-our-readers-view-all")).toHaveAttribute("href", "/en/club?productId=product-id");
    expect(screen.getByText("A bright spring page")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Open community artwork 1 by @garden_artist" }));
    expect(within(screen.getByRole("dialog")).getByText("A bright spring page")).toBeVisible();
  });

  it("keeps a single image usable without carousel controls", async () => {
    const user = userEvent.setup();
    render(<ProductImageGallery images={makeImages(1)} labels={makeLabels(1)} />);
    loadVisibleThumbnails();

    const thumbnail = screen.getByRole("button", { name: "Open image 1" });
    expect(thumbnail.querySelector("img")).toHaveAttribute("loading", "lazy");
    expect(thumbnail.firstElementChild).toHaveClass("aspect-[8.5/11]");
    await user.click(thumbnail);

    const dialog = screen.getByRole("dialog", { name: "Image preview" });
    expect(within(dialog).getByRole("img", { name: "Page 1" })).toBeVisible();
    expect(within(dialog).getByTestId("product-gallery-preview-frame"))
      .toHaveClass("touch-pan-y", "overflow-hidden");
    expect(within(dialog).getByRole("button", { name: "Close image preview" }))
      .toHaveClass("size-11");
    expect(within(dialog).queryByRole("button", { name: "Next image" })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "Previous image" })).not.toBeInTheDocument();
  });

  it("shows up to four portrait thumbnails and indicates the remaining images", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ProductImageGallery images={makeImages(4)} labels={makeLabels(4)} />,
    );

    expect(screen.getAllByRole("button", { name: /^Open image/ })).toHaveLength(4);
    expect(screen.queryByText(/^\+/)).not.toBeInTheDocument();

    rerender(<ProductImageGallery images={makeImages(6)} labels={makeLabels(6)} />);

    expect(screen.getAllByRole("button", { name: /^Open image/ })).toHaveLength(4);
    expect(screen.getAllByRole("img")).toHaveLength(4);
    expect(screen.getByText("+2 more")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open image 2" }).querySelector("img"))
      .toHaveAttribute("loading", "lazy");
    const lastThumbnail = screen.getByRole("button", { name: "Open image 4, View all 6 pages" });
    expect(lastThumbnail.firstElementChild)
      .toHaveClass("aspect-[8.5/11]");

    loadVisibleThumbnails();
    await user.click(lastThumbnail);
    const dialog = screen.getByRole("dialog", { name: "Image preview" });
    const frame = within(dialog).getByTestId("product-gallery-preview-frame");
    expect(within(dialog).getByRole("img", { name: "Page 4" })).toBeVisible();
    expect(Array.from(frame.querySelectorAll("img[data-gallery-display][src]"), (image) => image.getAttribute("src")))
      .toEqual(["/page-4.svg"]);
    expect(Array.from(frame.querySelectorAll('img[alt=""]'), (image) => image.getAttribute("src")))
      .toEqual(["/page-4.svg", "/page-5.svg", "/page-3.svg"]);
    await act(async () => fireEvent.load(frame.querySelector('img[alt=""][src="/page-5.svg"]')!));
    await user.click(within(dialog).getByRole("button", { name: "Next image" }));
    expect(within(dialog).getByRole("img", { name: "Page 5" })).toBeVisible();
  });

  it("restores focus to the thumbnail that opened the viewer", async () => {
    const user = userEvent.setup();
    render(<ProductImageGallery images={images} labels={labels} />);

    const opener = screen.getByRole("button", { name: "Open image 2" });
    await user.click(opener);
    const dialog = screen.getByRole("dialog", { name: "Image preview" });
    expect(within(dialog).getByRole("button", { name: "Close image preview" })).toHaveFocus();

    await user.click(within(dialog).getByRole("button", { name: "Close image preview" }));
    expect(opener).toHaveFocus();
  });

  it("wraps Tab focus inside the open dialog in both directions", async () => {
    const user = userEvent.setup();
    render(<ProductImageGallery images={images} labels={labels} />);
    await user.click(screen.getByRole("button", { name: "Open image 1" }));

    const dialog = screen.getByRole("dialog", { name: "Image preview" });
    expect(dialog).toHaveClass("h-dvh", "w-screen", "overflow-hidden");
    const closeButton = within(dialog).getByRole("button", { name: "Close image preview" });
    const frame = within(dialog).getByTestId("product-gallery-preview-frame");
    const previousButton = within(dialog).getByRole("button", { name: "Previous image" });
    const nextButton = within(dialog).getByRole("button", { name: "Next image" });
    expect(frame).not.toContainElement(previousButton);
    expect(frame).not.toContainElement(nextButton);
    expect(previousButton).toHaveAttribute("data-gallery-previous");
    expect(nextButton).toHaveAttribute("data-gallery-next");

    await user.click(nextButton);
    expect(nextButton).toHaveFocus();
    await user.tab();
    expect(closeButton).toHaveFocus();

    await user.tab({ shift: true });
    expect(nextButton).toHaveFocus();
  });
});
