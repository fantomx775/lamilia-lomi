/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within, type RenderResult } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const editorMocks = vi.hoisted(() => {
  const uploadMedia = vi.fn();
  return { uploadMedia, uploadMediaWithTus: uploadMedia, routerReplace: vi.fn(), readImageDimensions: vi.fn(), optimizeProductMedia: vi.fn() };
});

vi.mock("@/lib/product-media-optimization", () => ({ optimizeProductMedia: editorMocks.optimizeProductMedia }));

vi.mock("@/lib/image-ratios", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/image-ratios")>();
  return { ...actual, readImageDimensions: editorMocks.readImageDimensions };
});

vi.mock("@/lib/media-upload-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/media-upload-client")>();

  return {
    ...actual,
    uploadMedia: editorMocks.uploadMedia,
    uploadMediaWithTus: editorMocks.uploadMedia,
  };
});

vi.mock("@/app/admin/actions", () => ({
  archiveProductAction: vi.fn(),
  deleteProductAction: vi.fn(),
  saveProductAction: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: editorMocks.routerReplace }),
}));

import { AdminToastProvider } from "@/components/admin/admin-toast";
import { useToast } from "@/components/ui/toast";
import { ProductEditor, productEditorFormSignature, replaceCreatedProductRoute } from "./product-editor";
import { AdminProductEditorHistoryGuard, shouldUseProductEditorNavigationApi } from "@/app/admin/admin-product-editor-history-guard";
import { buildProductFromFormData } from "@/lib/admin-content";
import { ADMIN_ERROR_CODES } from "@/lib/admin-errors";
import { getSeedContentSnapshot } from "@/lib/content-store";
import {
  PRODUCT_SHORT_DESCRIPTION_MAX_LENGTH,
  PRODUCT_TITLE_MAX_LENGTH,
} from "@/lib/product-text";
import type { Product, ProductAsset } from "@/lib/types";

describe("product editor navigation API compatibility", () => {
  it.each([
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.6723.69 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/132.0 Mobile/15E148 Safari/605.1",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) EdgiOS/130.0.2849.80 Mobile/15E148 Safari/605.1",
  ])("uses popstate compatibility for WebKit UA %s", (userAgent) => {
    expect(shouldUseProductEditorNavigationApi(userAgent, true)).toBe(false);
  });

  it("uses Navigation API for Chromium and other supported engines only when available", () => {
    const chromium = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36";
    const firefox = "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0";

    expect(shouldUseProductEditorNavigationApi(chromium, true)).toBe(true);
    expect(shouldUseProductEditorNavigationApi(firefox, true)).toBe(true);
    expect(shouldUseProductEditorNavigationApi(chromium, false)).toBe(false);
  });
});

function productWithGalleryAssets(product: Product, filenames: string[], reverseStateOrder = false): Product {
  const template = product.assets.find((asset) => asset.kind === "gallery");
  if (!template) throw new Error("The seed product needs a gallery asset for the editor fixture.");

  const gallery: ProductAsset[] = filenames.map((filename, index) => ({
    ...template,
    id: `gallery-fixture-${index + 1}`,
    productId: product.id,
    path: `/uploads/${product.id}/gallery/${filename}`,
    storagePath: undefined,
    filename,
    contentType: "image/png",
    sizeBytes: 100 + index,
    title: `Gallery title ${index + 1}`,
    sortOrder: index + 1,
  }));

  return {
    ...product,
    assets: [
      ...product.assets.filter((asset) => asset.kind !== "gallery"),
      ...(reverseStateOrder ? gallery.slice().reverse() : gallery),
    ],
  };
}

function galleryPreviewOrder(view: RenderResult) {
  return view.getAllByRole("img").flatMap((image) => {
    const label = image.getAttribute("aria-label");
    return label?.startsWith("Podgląd image-") ? [label.slice("Podgląd ".length)] : [];
  });
}

function galleryActionOrder(view: RenderResult) {
  return Array.from(view.container.querySelectorAll<HTMLButtonElement>(
    'button[aria-label^="Przenieś image-"][aria-label$=" wyżej"]',
  )).map((button) => button.getAttribute("aria-label")!.slice("Przenieś ".length, -" wyżej".length));
}

function readerArtworkGetResponse(artworks: unknown[] = []) {
  return { ok: true, json: async () => ({ artworks }) };
}

function galleryRow(view: RenderResult, filename: string) {
  const row = view.getByRole("img", { name: `Podgląd ${filename}` }).closest<HTMLDivElement>("div.rounded-xl");
  if (!row) throw new Error(`Missing gallery row for ${filename}.`);
  return within(row);
}

function galleryAssetsFromFormData(formData: FormData) {
  const kinds = formData.getAll("assetKind").map(String);
  const ids = formData.getAll("assetId").map(String);
  const filenames = formData.getAll("assetFilename").map(String);
  const sortOrders = formData.getAll("assetSortOrder").map(String);

  return kinds.flatMap((kind, index) => kind === "gallery"
    ? [{ id: ids[index], filename: filenames[index], sortOrder: sortOrders[index] }]
    : []);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

beforeEach(() => {
  editorMocks.optimizeProductMedia.mockReset().mockImplementation(async (_kind, file: File) => file);
  editorMocks.uploadMedia.mockReset();
  editorMocks.uploadMediaWithTus.mockReset();
  editorMocks.routerReplace.mockReset();
  editorMocks.readImageDimensions.mockReset().mockResolvedValue({ width: 850, height: 1100 });
});

describe("ProductEditor V2", () => {
  it.each([false, true])("resolves a failed Save after successful retry without dismiss, unrelated error=%s", async (unrelated) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(readerArtworkGetResponse()));
    const saveAction = vi.fn().mockResolvedValueOnce({ ok: false, errors: [ADMIN_ERROR_CODES.INTERNAL] })
      .mockResolvedValueOnce({ ok: true, id: product.id });
    function OtherFailure() {
      const { showToast } = useToast();
      return <button onClick={() => showToast("error", "Unrelated upload failed", { scope: "independent-upload" })}>Other failure</button>;
    }
    const user = userEvent.setup();
    const view = render(<AdminToastProvider><OtherFailure /><ProductEditor title="Edit" product={product}
      categories={snapshot.categories} tags={snapshot.tags} saveAction={saveAction} /></AdminToastProvider>);
    await user.click(view.getByRole("button", { name: /^Zapisz/ }));
    await waitFor(() => expect(saveAction).toHaveBeenCalledTimes(1));
    const toastRegion = () => document.querySelector('[data-toast-region]') as HTMLElement;
    await waitFor(() => expect(within(toastRegion()).getByRole("alert")).toBeInTheDocument());
    if (unrelated) await user.click(view.getByRole("button", { name: "Other failure" }));
    await user.type(view.getByLabelText("Tytu\u0142"), " revised");
    await user.click(view.getByRole("button", { name: /^Zapisz/ }));
    await waitFor(() => expect(saveAction).toHaveBeenCalledTimes(2));
    if (unrelated) {
      await waitFor(() => expect(within(toastRegion()).getByRole("alert")).toHaveTextContent("Unrelated upload failed"));
    } else {
      await waitFor(() => expect(within(toastRegion()).getByRole("status")).toHaveTextContent("Zmiany produktu zosta\u0142y zapisane."));
      expect(within(toastRegion()).queryByRole("alert")).toBeNull();
    }
  });

  const snapshot = getSeedContentSnapshot();
  const product = snapshot.products[0];

  it("keeps the dirty baseline stable while the rich text form value initializes", () => {
    const form = document.createElement("form");
    const sortOrder = document.createElement("input");
    sortOrder.name = "sortOrder";
    sortOrder.value = "40";
    const longDescription = document.createElement("input");
    longDescription.type = "hidden";
    longDescription.name = "longDescription";
    longDescription.value = "<p>Existing description</p>";
    longDescription.dataset.richTextFormValue = "true";
    longDescription.disabled = true;
    form.append(sortOrder, longDescription);

    const initialSignature = productEditorFormSignature(form);
    longDescription.disabled = false;
    expect(productEditorFormSignature(form)).toBe(initialSignature);

    longDescription.value = "<p>Edited description</p>";
    expect(productEditorFormSignature(form)).not.toBe(initialSignature);
  });

  it("uses a document replacement after a legacy history traversal", () => {
    const replaceClientRoute = vi.fn();
    const replaceDocumentRoute = vi.fn();
    const href = `/admin/products/${product.id}?saved=1`;

    replaceCreatedProductRoute(href, true, replaceClientRoute, replaceDocumentRoute);

    expect(replaceDocumentRoute).toHaveBeenCalledWith(href);
    expect(replaceClientRoute).not.toHaveBeenCalled();
  });

  it("renders the canonical product content without language tabs or media selectors", () => {
    const view = render(
      <ProductEditor
        title="Edycja produktu"
        product={product}
        categories={snapshot.categories}
        tags={snapshot.tags}
      />,
    );

    expect(view.getByRole("heading", { name: "Podstawowe informacje" })).toBeInTheDocument();
    expect(view.queryByRole("tab")).not.toBeInTheDocument();
    expect(view.getByLabelText("Tytuł")).toHaveValue(product.translations.find((translation) => translation.locale === "en")?.title);
    expect(view.container.querySelector('[name="title_pl"]')).not.toBeInTheDocument();
    expect(view.container.querySelector('[name="assetLocale"]')).not.toBeInTheDocument();
    expect(view.getByText("SEO i wygląd w Google")).toBeInTheDocument();
  });

  it("uses the shared rich text editor only for the long description", () => {
    const view = render(
      <ProductEditor
        title="Edycja produktu"
        product={product}
        categories={snapshot.categories}
        tags={snapshot.tags}
      />,
    );
    const english = product.translations.find((translation) => translation.locale === "en");

    expect(view.getByRole("textbox", { name: "Długi opis" })).toHaveTextContent(english?.longDescription ?? "");
    expect(view.getByLabelText("Krótki opis")).toHaveValue(english?.shortDescription);
    expect(view.getByRole("button", { name: "Rich Text" })).toBeInTheDocument();
    expect(view.getByRole("button", { name: "HTML" })).toBeInTheDocument();
  });

  it("shows five purpose-built media sections without the legacy asset builder", () => {
    const view = render(
      <ProductEditor
        title="Nowy produkt"
        categories={snapshot.categories}
        tags={snapshot.tags}
      />,
    );

    expect(view.getByRole("heading", { name: "Publikacja i organizacja" })).toBeInTheDocument();
    expect(view.queryByRole("heading", { name: "Organizacja" })).not.toBeInTheDocument();
    expect(view.container.querySelector("aside")).not.toBeInTheDocument();
    expect(view.container.querySelector("main")).toHaveClass("max-w-6xl");
    expect(view.getByRole("heading", { name: "Pokolorowane prace czytelniczek" })).toBeInTheDocument();
    const headings = view.getAllByRole("heading").map((heading) => heading.textContent);
    expect(headings.slice(headings.indexOf("Galeria"), headings.indexOf("Galeria") + 3))
      .toEqual(["Galeria", "Pokolorowane prace czytelniczek", "Wideo flipthrough"]);
    expect(view.queryByRole("heading", { name: "Zaawansowane" })).not.toBeInTheDocument();
    expect(view.getByLabelText("Adres produktu")).toHaveValue("");
    expect(view.getByLabelText("Pozycja w katalogu")).toHaveValue(100);
    expect(view.getByLabelText("Przypomnienie o opinii po (dniach)")).toHaveValue(14);
    expect(view.getByLabelText("Segment")).toHaveValue("kids");
    for (const title of ["Okładka", "Galeria", "Wideo flipthrough", "Publiczne pliki do pobrania", "Materiały premium"]) {
      expect(view.getByRole("heading", { name: title })).toBeInTheDocument();
    }
    expect(view.getByTestId("taxonomy-group-categoryIds").querySelector("div"))
      .toHaveClass("sm:grid-cols-2", "lg:grid-cols-3");
    expect(view.getByTestId("taxonomy-group-tagIds").querySelector("div"))
      .toHaveClass("sm:grid-cols-2", "lg:grid-cols-3");
    expect(view.getByRole("heading", { name: "Sprzedaż na Amazon" })).toBeInTheDocument();
    expect(view.getByRole("heading", { name: "Dostęp premium" })).toBeInTheDocument();
    expect(view.getByLabelText("Status")).toHaveValue("draft");
    expect(view.getByText("Nowy produkt nie został jeszcze zapisany")).toBeInTheDocument();
    expect(view.queryByText("Bucket")).not.toBeInTheDocument();
    expect(view.queryByText("Ścieżka / URL")).not.toBeInTheDocument();
    expect(view.queryByRole("button", { name: "Dodaj asset" })).not.toBeInTheDocument();
  });

  it("keeps existing taxonomy, primary Amazon link, and premium code values visible", () => {
    const view = render(
      <ProductEditor
        title="Edycja produktu"
        product={product}
        categories={snapshot.categories}
        tags={snapshot.tags}
        archiveAction={async () => {}}
        deleteAction={async () => {}}
      />,
    );

    expect(view.container.querySelector(".max-w-6xl.mt-8"))
      .toContainElement(view.getByRole("heading", { name: "Strefa niebezpieczna" }));
    expect(view.getByLabelText("Coloring books")).toBeChecked();
    expect(view.getByLabelText("Printable bonus")).toBeChecked();
    expect(view.getAllByRole("radio", { name: "Domyślny" })[0]).toBeChecked();
    expect(view.queryByLabelText("Kod", { exact: true })).not.toBeInTheDocument();
    expect(view.queryByRole("button", { name: "Dodaj kod" })).not.toBeInTheDocument();
  });

  it("hides legacy premium batch generation controls", () => {
    const view = render(
      <ProductEditor
        title="Edycja produktu"
        product={product}
        categories={snapshot.categories}
        tags={snapshot.tags}
        saveAction={vi.fn().mockResolvedValue({ ok: true, id: product.id })}
      />,
    );

    expect(view.queryByLabelText("Liczba kodów w partii")).not.toBeInTheDocument();
    expect(view.queryByRole("button", { name: "Wygeneruj partię" })).not.toBeInTheDocument();
    expect(view.queryByRole("link", { name: "Pobierz CSV z QR" })).not.toBeInTheDocument();
  });

  it("adds each available Amazon market once and then disables the add button", async () => {
    const user = userEvent.setup();
    const view = render(
      <ProductEditor
        title="Nowy produkt"
        categories={snapshot.categories}
        tags={snapshot.tags}
      />,
    );

    const addButton = view.getByRole("button", { name: "Dodaj rynek" });
    await user.click(addButton);
    await user.click(addButton);

    expect(view.getAllByLabelText("Rynek")).toHaveLength(2);
    expect(view.getAllByLabelText("Rynek").map((select) => (select as HTMLSelectElement).value)).toEqual([
      "amazon.com",
      "amazon.de",
    ]);
    expect(addButton).toBeDisabled();
    expect(view.getByText("Dodano wszystkie dostępne rynki.")).toBeInTheDocument();
  });

  it("points the publish requirement at Amazon after removing the last link", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(readerArtworkGetResponse()));
    const saveAction = vi.fn();
    const user = userEvent.setup();
    const editorProduct = {
      ...product,
      status: "published" as const,
      amazonLinks: product.amazonLinks.slice(0, 1),
    };
    const view = render(
      <ProductEditor
        title="Edycja produktu"
        product={editorProduct}
        categories={snapshot.categories}
        tags={snapshot.tags}
        saveAction={saveAction}
      />,
    );
    const amazonSection = view.container.querySelector<HTMLElement>("#product-amazon-links");
    expect(amazonSection).not.toBeNull();

    await user.click(within(amazonSection!).getByRole("button", { name: "Usuń" }));
    await user.click(view.getByRole("button", { name: /Zapisz/ }));

    expect(saveAction).not.toHaveBeenCalled();
    expect(amazonSection).toHaveTextContent("Dodaj link do Amazona, aby opublikować produkt.");
    expect(view.getByLabelText("Status")).not.toHaveAttribute("aria-invalid", "true");

    await user.type(view.getByLabelText("Krótki opis"), " updated");

    expect(view.queryByText("Nie udało się zapisać. Twoje wpisane wartości są zachowane.")).not.toBeInTheDocument();
    expect(amazonSection).not.toHaveTextContent("Dodaj link do Amazona, aby opublikować produkt.");
  });

  it("reveals and collapses SEO details without leaving the native disclosure open", async () => {
    const user = userEvent.setup();
    const view = render(
      <ProductEditor
        title="Edycja produktu"
        product={product}
        categories={snapshot.categories}
        tags={snapshot.tags}
      />,
    );

    const summary = view.getByText("SEO i wygląd w Google").closest("summary");
    const disclosure = summary?.closest("details");

    expect(summary).not.toBeNull();
    expect(disclosure).not.toHaveAttribute("open");

    await user.click(summary!);
    await waitFor(() => expect(disclosure).toHaveAttribute("open"));

    await user.click(summary!);
    await waitFor(() => expect(disclosure).not.toHaveAttribute("open"));
  });

  it("exposes validation feedback inline", () => {
    const view = render(
      <ProductEditor
        title="Nowy produkt"
        categories={snapshot.categories}
        tags={snapshot.tags}
        feedback="English title is required."
      />,
    );

    expect(view.getByRole("alert")).toHaveTextContent("English title is required.");
  });

  it("shows where title and short description are used, counts text, and warns near each limit", () => {
    const view = render(
      <ProductEditor title="Nowy produkt" categories={snapshot.categories} tags={snapshot.tags} />,
    );
    const title = view.getByLabelText("Tytuł");
    const shortDescription = view.getByLabelText("Krótki opis");

    expect(title).toHaveAttribute("maxLength", String(PRODUCT_TITLE_MAX_LENGTH));
    expect(shortDescription.tagName).toBe("TEXTAREA");
    expect(shortDescription).toHaveAttribute("rows", "4");
    expect(shortDescription).toHaveAttribute("maxLength", String(PRODUCT_SHORT_DESCRIPTION_MAX_LENGTH));
    expect(view.getByText("Używany w katalogu i na stronie produktu.")).toBeInTheDocument();
    expect(view.getByText(/Wyświetlany na kartach i w podglądzie produktu/)).toBeInTheDocument();

    fireEvent.change(title, { target: { value: "T".repeat(PRODUCT_TITLE_MAX_LENGTH - 20) } });
    fireEvent.change(shortDescription, { target: { value: "S".repeat(PRODUCT_SHORT_DESCRIPTION_MAX_LENGTH - 20) } });

    expect(view.getByText(`${PRODUCT_TITLE_MAX_LENGTH - 20} / ${PRODUCT_TITLE_MAX_LENGTH} znaków`)).toBeInTheDocument();
    expect(view.getByText(`${PRODUCT_SHORT_DESCRIPTION_MAX_LENGTH - 20} / ${PRODUCT_SHORT_DESCRIPTION_MAX_LENGTH} znaków`)).toBeInTheDocument();
    expect(view.getAllByText("Zbliżasz się do limitu. Pozostało 20 znaków.")).toHaveLength(2);
  });

  it("blocks over-limit text with field-level feedback while preserving both values", async () => {
    const saveAction = vi.fn();
    const user = userEvent.setup();
    const view = render(
      <ProductEditor
        title="Nowy produkt"
        categories={snapshot.categories}
        tags={snapshot.tags}
        saveAction={saveAction}
      />,
    );
    const title = view.getByLabelText("Tytuł");
    const shortDescription = view.getByLabelText("Krótki opis");
    const overlongTitle = "T".repeat(PRODUCT_TITLE_MAX_LENGTH + 1);
    const overlongDescription = "S".repeat(PRODUCT_SHORT_DESCRIPTION_MAX_LENGTH + 1);

    fireEvent.change(title, { target: { value: overlongTitle } });
    fireEvent.change(shortDescription, { target: { value: overlongDescription } });
    await user.click(view.getByRole("button", { name: /Zapisz/ }));

    expect(saveAction).not.toHaveBeenCalled();
    expect(title).toHaveValue(overlongTitle);
    expect(shortDescription).toHaveValue(overlongDescription);
    expect(title).toHaveAttribute("aria-invalid", "true");
    expect(shortDescription).toHaveAttribute("aria-invalid", "true");
    expect(view.container.querySelector("#product-title-error")).toHaveTextContent("Tytuł może mieć maksymalnie 140 znaków.");
    expect(view.container.querySelector("#product-short-description-error")).toHaveTextContent("Krótki opis może mieć maksymalnie 300 znaków.");
  });

  it("submits the single product content fields through the provided server action", async () => {
    const originalNavigation = Object.getOwnPropertyDescriptor(window, "navigation");
    const originalUserAgent = Object.getOwnPropertyDescriptor(navigator, "userAgent");
    Object.defineProperty(window, "navigation", {
      configurable: true,
      value: { addEventListener: vi.fn(), removeEventListener: vi.fn() },
    });
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
    });

    try {
      const saveAction = vi.fn().mockResolvedValue({ ok: true, id: product.id });
      const user = userEvent.setup();
      const view = render(
        <AdminProductEditorHistoryGuard>
          <ProductEditor
            title="Nowy produkt"
            categories={snapshot.categories}
            tags={snapshot.tags}
            saveAction={saveAction}
          />
        </AdminProductEditorHistoryGuard>,
      );

      const title = view.container.querySelector<HTMLInputElement>("#product-title");
      expect(title).not.toBeNull();
      await user.type(title!, "Ocean Calm");
      await user.click(screen.getByRole("button", { name: /Zapisz/ }));

      await waitFor(() => expect(saveAction).toHaveBeenCalled());
      const formData = saveAction.mock.calls[0][0] as FormData;
      expect(formData.get("title")).toBe("Ocean Calm");
      expect(formData.has("title_pl")).toBe(false);
      await waitFor(() => expect(editorMocks.routerReplace).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^/admin/products/${product.id}\\?toast=[0-9a-f-]{36}$`))));
    } finally {
      if (originalNavigation) Object.defineProperty(window, "navigation", originalNavigation);
      else Reflect.deleteProperty(window, "navigation");
      if (originalUserAgent) Object.defineProperty(navigator, "userAgent", originalUserAgent);
      else Reflect.deleteProperty(navigator, "userAgent");
    }
  });

  it("keeps entered values and points to the title after a server validation error", async () => {
    const saveAction = vi.fn().mockResolvedValue({
      ok: false,
      errors: ["admin.validation.product_title_required"],
    });
    const user = userEvent.setup();
    const view = render(
      <ProductEditor title="Nowy produkt" categories={snapshot.categories} tags={snapshot.tags} saveAction={saveAction} />,
    );
    const title = view.getByLabelText("Tytuł");
    const shortDescription = view.getByLabelText("Krótki opis");
    fireEvent.change(title, { target: { value: "Draft with retained fields" } });
    fireEvent.change(shortDescription, { target: { value: "This value must remain after the failed save." } });
    await user.click(screen.getByRole("button", { name: /Zapisz/ }));

    await waitFor(() => expect(view.getByText("Nie udało się zapisać. Twoje wpisane wartości są zachowane.")).toBeInTheDocument());
    expect(title).toHaveValue("Draft with retained fields");
    expect(shortDescription).toHaveValue("This value must remain after the failed save.");
    expect(title).toHaveAttribute("aria-invalid", "true");
    expect(view.getAllByText("Tytuł produktu po angielsku jest wymagany.").length).toBeGreaterThan(0);
  });

  it("clears a title-required summary after the missing title is corrected", async () => {
    const saveAction = vi.fn();
    const user = userEvent.setup();
    const view = render(
      <ProductEditor
        title="Nowy produkt"
        categories={snapshot.categories}
        tags={snapshot.tags}
        saveAction={saveAction}
      />,
    );

    await user.click(view.getByRole("button", { name: /Zapisz/ }));
    expect(saveAction).not.toHaveBeenCalled();
    expect(view.getByText("Nie udało się zapisać. Twoje wpisane wartości są zachowane.")).toBeInTheDocument();
    expect(view.getByLabelText("Tytuł")).toHaveAttribute("aria-invalid", "true");

    await user.type(view.getByLabelText("Tytuł"), "Nowy tytuł");

    expect(view.queryByText("Nie udało się zapisać. Twoje wpisane wartości są zachowane.")).not.toBeInTheDocument();
    expect(view.getByLabelText("Tytuł")).not.toHaveAttribute("aria-invalid", "true");
  });

  it("warns before internal navigation and browser reload while edits are unsaved", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const view = render(
      <ProductEditor title="Nowy produkt" categories={snapshot.categories} tags={snapshot.tags} />,
    );
    const title = view.getByLabelText("Tytuł");
    fireEvent.change(title, { target: { value: "Unsaved draft" } });

    const backLink = view.getByRole("link", { name: "Produkty" });
    const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    backLink.dispatchEvent(clickEvent);

    expect(confirm).toHaveBeenCalledWith("Masz niezapisane zmiany. Opuścić edytor i je odrzucić?");
    expect(clickEvent.defaultPrevented).toBe(true);
    expect(title).toHaveValue("Unsaved draft");

    const unloadEvent = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unloadEvent);
    expect(unloadEvent.defaultPrevented).toBe(true);
  });

  it("unregisters its popstate guard after the editor unmounts", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const forward = vi.spyOn(window.history, "forward").mockImplementation(() => {});
    const view = render(
      <AdminProductEditorHistoryGuard>
        <ProductEditor title="Nowy produkt" categories={snapshot.categories} tags={snapshot.tags} />
      </AdminProductEditorHistoryGuard>,
    );

    fireEvent.change(view.getByLabelText("Tytuł"), { target: { value: "Unsaved before unmount" } });
    view.rerender(<AdminProductEditorHistoryGuard>{null}</AdminProductEditorHistoryGuard>);
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));

    expect(confirm).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it("registers a fresh guard after remount and keeps Back/Forward protection active", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const forward = vi.spyOn(window.history, "forward").mockImplementation(() => {});
    const editor = (
      <AdminProductEditorHistoryGuard>
        <ProductEditor title="Nowy produkt" categories={snapshot.categories} tags={snapshot.tags} />
      </AdminProductEditorHistoryGuard>
    );
    const view = render(editor);

    fireEvent.change(view.getByLabelText("Tytuł"), { target: { value: "First mount" } });
    view.rerender(<AdminProductEditorHistoryGuard>{null}</AdminProductEditorHistoryGuard>);
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    expect(confirm).not.toHaveBeenCalled();

    view.rerender(editor);
    fireEvent.change(view.getByLabelText("Tytuł"), { target: { value: "Second mount" } });
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it("does not let an older editor's cleanup unregister the newer editor", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const forward = vi.spyOn(window.history, "forward").mockImplementation(() => {});
    const newerEditor = (
      <ProductEditor key="newer" title="Nowszy produkt" categories={snapshot.categories} tags={snapshot.tags} />
    );
    const view = render(
      <AdminProductEditorHistoryGuard>
        <>
          <ProductEditor key="older" title="Starszy produkt" categories={snapshot.categories} tags={snapshot.tags} />
          {newerEditor}
        </>
      </AdminProductEditorHistoryGuard>,
    );

    const titles = view.container.querySelectorAll<HTMLInputElement>("#product-title");
    expect(titles).toHaveLength(2);
    fireEvent.change(titles[1], { target: { value: "Newer editor" } });
    view.rerender(
      <AdminProductEditorHistoryGuard>
        <>{newerEditor}</>
      </AdminProductEditorHistoryGuard>,
    );
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledTimes(1);

    view.rerender(<AdminProductEditorHistoryGuard>{null}</AdminProductEditorHistoryGuard>);
    window.dispatchEvent(new PopStateEvent("popstate", { state: null }));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it("updates the visible status badge as the product status changes", async () => {
    const user = userEvent.setup();
    const view = render(
      <ProductEditor title="Nowy produkt" categories={snapshot.categories} tags={snapshot.tags} />,
    );

    await user.selectOptions(view.getByLabelText("Status"), "archived");
    expect(view.getByLabelText("Status")).toHaveValue("archived");
    expect(view.getAllByText("Zarchiwizowany")).toHaveLength(2);
  });

  it("moves the selected gallery thumbnail exactly one position and enforces both boundaries", async () => {
    const names = ["image-a.png", "image-b.png", "image-c.png", "image-d.png"];
    const editorProduct = productWithGalleryAssets(product, names);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(readerArtworkGetResponse()));
    const user = userEvent.setup();
    const view = render(
      <ProductEditor title="Edycja produktu" product={editorProduct} categories={snapshot.categories} tags={snapshot.tags} />,
    );
    const move = async (filename: string, direction: "wyżej" | "niżej") => {
      await user.click(galleryRow(view, filename).getByRole("button", { name: `Przenieś ${filename} ${direction}` }));
    };

    expect(galleryPreviewOrder(view)).toEqual(names);
    expect(galleryRow(view, names[0]).getByRole("button", { name: `Przenieś ${names[0]} wyżej` })).toBeDisabled();
    expect(galleryRow(view, names[3]).getByRole("button", { name: `Przenieś ${names[3]} niżej` })).toBeDisabled();

    await move(names[0], "niżej");
    expect(galleryPreviewOrder(view)).toEqual([names[1], names[0], names[2], names[3]]);
    await move(names[0], "niżej");
    expect(galleryPreviewOrder(view)).toEqual([names[1], names[2], names[0], names[3]]);
    await move(names[0], "wyżej");
    expect(galleryPreviewOrder(view)).toEqual([names[1], names[0], names[2], names[3]]);

    await move(names[3], "wyżej");
    expect(galleryPreviewOrder(view)).toEqual([names[1], names[0], names[3], names[2]]);
    await move(names[3], "wyżej");
    expect(galleryPreviewOrder(view)).toEqual([names[1], names[3], names[0], names[2]]);
    await move(names[3], "wyżej");
    expect(galleryPreviewOrder(view)).toEqual([names[3], names[1], names[0], names[2]]);
    expect(galleryRow(view, names[3]).getByRole("button", { name: `Przenieś ${names[3]} wyżej` })).toBeDisabled();

    await move(names[3], "niżej");
    expect(galleryPreviewOrder(view)).toEqual([names[1], names[3], names[0], names[2]]);
    await move(names[3], "niżej");
    expect(galleryPreviewOrder(view)).toEqual([names[1], names[0], names[3], names[2]]);
    await move(names[3], "niżej");
    expect(galleryPreviewOrder(view)).toEqual([names[1], names[0], names[2], names[3]]);
    expect(galleryRow(view, names[3]).getByRole("button", { name: `Przenieś ${names[3]} niżej` })).toBeDisabled();
  }, 15_000);

  it("loads existing images by sort order and preserves reordered IDs and metadata through save and reload", async () => {
    const names = ["image-a.png", "image-b.png", "image-c.png", "image-d.png"];
    const editorProduct = productWithGalleryAssets(product, names, true);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(readerArtworkGetResponse()));
    const saveAction = vi.fn().mockResolvedValue({ ok: true, id: editorProduct.id });
    const user = userEvent.setup();
    const view = render(
      <ProductEditor title="Edycja produktu" product={editorProduct} categories={snapshot.categories} tags={snapshot.tags} saveAction={saveAction} />,
    );
    const moveUp = async (filename: string) => {
      await user.click(galleryRow(view, filename).getByRole("button", { name: `Przenieś ${filename} wyżej` }));
    };

    expect(galleryPreviewOrder(view)).toEqual(names);
    await moveUp(names[3]);
    expect(galleryPreviewOrder(view)).toEqual([names[0], names[1], names[3], names[2]]);
    await moveUp(names[3]);
    expect(galleryPreviewOrder(view)).toEqual([names[0], names[3], names[1], names[2]]);
    await moveUp(names[3]);
    expect(galleryPreviewOrder(view)).toEqual([names[3], names[0], names[1], names[2]]);

    await user.click(screen.getByRole("button", { name: /Zapisz/ }));
    await waitFor(() => expect(saveAction).toHaveBeenCalled());
    const formData = saveAction.mock.calls[0][0] as FormData;
    const submittedGallery = galleryAssetsFromFormData(formData);
    expect(submittedGallery.map(({ filename }) => filename)).toEqual([names[3], names[0], names[1], names[2]]);
    expect(submittedGallery.map(({ sortOrder }) => sortOrder)).toEqual(["1", "2", "3", "4"]);

    const savedProduct = buildProductFromFormData(formData, {
      existing: editorProduct,
      snapshot,
      now: new Date("2026-09-27T12:00:00.000Z"),
    }).product;
    const savedGallery = savedProduct.assets.filter((asset) => asset.kind === "gallery");
    expect(savedGallery.map(({ filename }) => filename)).toEqual([names[3], names[0], names[1], names[2]]);
    expect(savedGallery.map(({ id }) => id)).toEqual([
      "gallery-fixture-4",
      "gallery-fixture-1",
      "gallery-fixture-2",
      "gallery-fixture-3",
    ]);
    expect(savedGallery.map(({ title }) => title)).toEqual([
      "Gallery title 4",
      "Gallery title 1",
      "Gallery title 2",
      "Gallery title 3",
    ]);

    view.unmount();
    const reloaded = render(
      <ProductEditor title="Edycja produktu" product={savedProduct} categories={snapshot.categories} tags={snapshot.tags} />,
    );
    expect(galleryPreviewOrder(reloaded)).toEqual([names[3], names[0], names[1], names[2]]);
  });

  it("keeps order after adding an image and moving images after a removal", async () => {
    const names = ["image-a.png", "image-b.png"];
    const editorProduct = productWithGalleryAssets(product, names);
    const uploadResponses = [
      {
        status: 415,
        ok: false,
        json: async () => ({ error: "Lokalny upload wymaga przesłania pliku." }),
      },
      {
        status: 200,
        ok: true,
        json: async () => ({ asset: {
          id: "gallery-uploaded-c",
          productId: editorProduct.id,
          kind: "gallery",
          bucket: "public-media",
          path: `/uploads/${editorProduct.id}/gallery/image-c.png`,
          filename: "image-c.png",
          contentType: "image/png",
          sizeBytes: 5,
          title: "Uploaded gallery title",
          sortOrder: 100,
          isPublic: true,
          isActive: true,
          uploaded: true,
        } }),
      },
    ];
    const fetchMock = vi.fn().mockImplementation((url: string) => Promise.resolve(
      url.endsWith("/reader-artworks") ? readerArtworkGetResponse() : uploadResponses.shift(),
    ));
    vi.stubGlobal("fetch", fetchMock);
    const saveAction = vi.fn().mockResolvedValue({ ok: true, id: editorProduct.id });
    const user = userEvent.setup();
    const view = render(
      <ProductEditor title="Edycja produktu" product={editorProduct} categories={snapshot.categories} tags={snapshot.tags} saveAction={saveAction} />,
    );

    const input = view.container.querySelector<HTMLInputElement>("#media-upload-gallery");
    expect(input).not.toBeNull();
    await user.upload(input!, new File(["new image"], "image-c.png", { type: "image/png" }));
    await waitFor(() => expect(editorMocks.readImageDimensions).toHaveBeenCalled());
    expect(view.queryByRole("alert")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenCalledWith(`/api/admin/products/${encodeURIComponent(editorProduct.id)}/reader-artworks`, { cache: "no-store" });
    expect(view.container.textContent).toContain("image-c.png");
    await waitFor(() => expect(galleryPreviewOrder(view)).toContain("image-c.png"));
    expect(galleryPreviewOrder(view)).toEqual([...names, "image-c.png"]);

    await user.click(galleryRow(view, "image-c.png").getByRole("button", { name: "Przenieś image-c.png wyżej" }));
    expect(galleryPreviewOrder(view)).toEqual([names[0], "image-c.png", names[1]]);
    await user.click(galleryRow(view, names[0]).getByRole("button", { name: "Usuń" }));
    expect(galleryPreviewOrder(view)).toEqual(["image-c.png", names[1]]);

    await user.click(galleryRow(view, names[1]).getByRole("button", { name: `Przenieś ${names[1]} wyżej` }));
    expect(galleryPreviewOrder(view)).toEqual([names[1], "image-c.png"]);
    await user.click(screen.getByRole("button", { name: /Zapisz/ }));
    await waitFor(() => expect(saveAction).toHaveBeenCalled());

    const savedProduct = buildProductFromFormData(saveAction.mock.calls[0][0] as FormData, {
      existing: editorProduct,
      snapshot,
      now: new Date("2026-09-27T12:00:00.000Z"),
    }).product;
    const savedGallery = savedProduct.assets.filter((asset) => asset.kind === "gallery");
    expect(savedGallery.map(({ filename }) => filename)).toEqual([names[1], "image-c.png"]);
    expect(savedGallery[0].id).toBe("gallery-fixture-2");
    expect(savedGallery[1].id).toBe("gallery-uploaded-c");
  });

  it("preserves an intentional order when multiple uploads finish in reverse order", async () => {
    const filenames = ["image-a.png", "image-b.png", "image-c.png"];
    const finishers = new Map<string, () => void>();
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (_url, init) => {
      const body = JSON.parse(init.body as string) as { productId: string; filename: string; sizeBytes: number; contentType: string };
      const storagePath = `products/${body.productId}/gallery/${body.filename}`;
      const id = `asset-${body.filename}`;

      return {
        status: 200,
        ok: true,
        json: async () => ({
          asset: {
            id,
            productId: body.productId,
            kind: "gallery",
            bucket: "public-media",
            path: `/api/media/${id}`,
            storagePath,
            filename: body.filename,
            contentType: body.contentType,
            sizeBytes: body.sizeBytes,
            title: body.filename,
            sortOrder: 100,
            isPublic: true,
            isActive: true,
            uploaded: false,
          },
          upload: {
            endpoint: "https://project.storage.supabase.co/storage/v1/upload/resumable",
            token: `signed-${body.filename}`,
            bucket: "public-media",
            path: storagePath,
          },
        }),
      };
    }));
    editorMocks.uploadMedia.mockImplementation((file: File) => new Promise<void>((resolve) => {
      finishers.set(file.name, () => resolve());
    }));

    const user = userEvent.setup();
    const saveAction = vi.fn().mockResolvedValue({ ok: true, id: product.id });
    const view = render(<ProductEditor title="Nowy produkt" categories={snapshot.categories} tags={snapshot.tags} saveAction={saveAction} />);
    const input = view.container.querySelector<HTMLInputElement>("#media-upload-gallery");
    expect(input).not.toBeNull();

    await user.upload(input!, filenames.map((filename) => new File([filename], filename, { type: "image/png" })));
    await waitFor(() => expect(editorMocks.uploadMedia).toHaveBeenCalledTimes(3));
    expect(galleryActionOrder(view)).toEqual(filenames);

    await user.click(view.getByRole("button", { name: "Przenieś image-c.png wyżej" }));
    expect(galleryActionOrder(view)).toEqual(["image-a.png", "image-c.png", "image-b.png"]);

    const uploaded = new Set<string>();
    const expectedOrder = ["image-a.png", "image-c.png", "image-b.png"];
    for (const filename of filenames.slice().reverse()) {
      finishers.get(filename)?.();
      await waitFor(() => expect(view.getByRole("img", { name: `Podgląd ${filename}` })).toBeInTheDocument());
      uploaded.add(filename);
      expect(galleryActionOrder(view)).toEqual(expectedOrder);
      expect(galleryPreviewOrder(view)).toEqual(expectedOrder.filter((name) => uploaded.has(name)));
    }
  });

  it("uploads the optimized file with its converted metadata", async () => {
    editorMocks.optimizeProductMedia.mockResolvedValue(new File(["webp"], "moon-garden-cover.webp", { type: "image/webp" }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ asset: {
        id: "asset-uploaded-cover",
        productId: "product-upload",
        kind: "cover",
        bucket: "public-media",
        path: "/uploads/product-upload/cover/moon-garden-cover.webp",
        storagePath: "/uploads/product-upload/cover/moon-garden-cover.webp",
        filename: "moon-garden-cover.webp",
        contentType: "image/webp",
        sizeBytes: 4,
        title: "moon-garden-cover.webp",
        sortOrder: 1,
        isPublic: true,
        isActive: true,
        uploaded: true,
      } }),
    }));
    const user = userEvent.setup();
    const view = render(
      <ProductEditor
        title="Nowy produkt"
        categories={snapshot.categories}
        tags={snapshot.tags}
      />,
    );

    const input = view.container.querySelector<HTMLInputElement>("#media-upload-cover");
    expect(input).not.toBeNull();
    await user.upload(input!, new File(["cover"], "moon-garden-cover.jpg", { type: "image/jpeg" }));

    await waitFor(() => expect(view.getByText("moon-garden-cover.webp")).toBeInTheDocument());
    expect(fetch).toHaveBeenCalledWith("/api/admin/assets", expect.objectContaining({
      method: "POST",
      body: expect.stringContaining('"filename":"moon-garden-cover.webp","sizeBytes":4,"contentType":"image/webp"'),
    }));
    expect(view.getByText("Przesłano")).toBeInTheDocument();

    await user.click(view.getByRole("button", { name: "Usuń" }));
    await waitFor(() => expect(view.queryByText("moon-garden-cover.webp")).not.toBeInTheDocument());
    expect(fetch).toHaveBeenCalledWith("/api/admin/assets", expect.objectContaining({ method: "DELETE" }));
  });

  it("rejects unsupported image proportions before upload", async () => {
    editorMocks.readImageDimensions.mockResolvedValue({ width: 600, height: 1200 });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    const view = render(
      <ProductEditor title="Nowy produkt" categories={snapshot.categories} tags={snapshot.tags} />,
    );
    const input = view.container.querySelector<HTMLInputElement>("#media-upload-cover");

    await user.upload(input!, new File(["image"], "too-tall.png", { type: "image/png" }));

    expect(await view.findByRole("alert")).toHaveTextContent("8.5:11");
    expect(editorMocks.uploadMedia).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("retains an uploaded asset path when server cleanup fails so the user can retry deletion", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ asset: {
          id: "asset-cleanup-retry",
          productId: "product-upload",
          kind: "cover",
          bucket: "public-media",
          path: "/uploads/product-upload/cover/cover-cleanup-retry.jpg",
          storagePath: "/uploads/product-upload/cover/cover-cleanup-retry.jpg",
          filename: "cover-cleanup-retry.jpg",
          contentType: "image/jpeg",
          sizeBytes: 12,
          title: "cover-cleanup-retry.jpg",
          sortOrder: 1,
          isPublic: true,
          isActive: true,
          uploaded: true,
        } }),
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    const saveAction = vi.fn().mockResolvedValue({
      ok: false,
      errors: [ADMIN_ERROR_CODES.INTERNAL],
      mediaCleanupFailures: [{
        assetId: "asset-cleanup-retry",
        kind: "cover",
        storagePath: "/uploads/product-upload/cover/cover-cleanup-retry.jpg",
      }],
    });
    const view = render(
      <ProductEditor
        title="Nowy produkt"
        categories={snapshot.categories}
        tags={snapshot.tags}
        saveAction={saveAction}
      />,
    );
    const input = view.container.querySelector<HTMLInputElement>("#media-upload-cover");

    await user.type(view.getByLabelText("Tytuł"), "Draft with an uploaded cover");
    await user.upload(input!, new File(["cover"], "cover-cleanup-retry.jpg", { type: "image/jpeg" }));
    await waitFor(() => expect(view.getByText("Przesłano")).toBeInTheDocument());
    await user.click(view.getByRole("button", { name: /Zapisz/ }));

    expect(await view.findByText("Nie udało się usunąć niezapisanego pliku. Możesz ponowić zapis albo użyć Usuń, aby ponowić sprzątanie.")).toBeInTheDocument();
    expect(view.container.querySelector<HTMLInputElement>('input[name="assetPath"]')).toHaveValue("/uploads/product-upload/cover/cover-cleanup-retry.jpg");
    await user.click(view.getByRole("button", { name: "Usuń" }));
    await waitFor(() => expect(view.queryByText("cover-cleanup-retry.jpg")).not.toBeInTheDocument());
    expect(fetchMock).toHaveBeenLastCalledWith("/api/admin/assets", expect.objectContaining({ method: "DELETE" }));
  });

  it.each(["retained", "unknown", "deleted"] as const)("uses the explicit %s save outcome for an uploaded asset", async (state) => {
    const id = "retry-asset";
    const storagePath = "/uploads/retry/cover/book.jpg";
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ asset: {
      id, kind: "cover", bucket: "public-media", path: storagePath, storagePath,
      filename: "book.jpg", contentType: "image/jpeg", sizeBytes: 4, sortOrder: 1,
    } }) });
    vi.stubGlobal("fetch", fetchMock);
    const saveAction = vi.fn()
      .mockResolvedValueOnce({ ok: false, errors: [ADMIN_ERROR_CODES.INTERNAL], mediaOutcomes: [{ assetId: id, state }] })
      .mockResolvedValue({ ok: true, id: "retry-product" });
    const user = userEvent.setup();
    const view = render(<ProductEditor title="Nowy produkt" categories={snapshot.categories} tags={snapshot.tags} saveAction={saveAction} />);
    await user.type(view.getByLabelText("Tytuł"), "Book");
    await user.upload(view.container.querySelector<HTMLInputElement>("#media-upload-cover")!, new File(["book"], "book.jpg", { type: "image/jpeg" }));
    await waitFor(() => expect(view.getByText("Przesłano")).toBeInTheDocument());
    await user.click(view.getByRole("button", { name: /Zapisz/ }));
    await waitFor(() => expect(saveAction).toHaveBeenCalledTimes(1));
    if (state === "deleted") {
      expect(await view.findByText("Produkt nie został zapisany. Prześlij ten plik ponownie przed kolejną próbą.")).toBeInTheDocument();
      expect(view.container.querySelector('input[name="assetId"]')).toBeNull();
    } else {
      await waitFor(() => expect(view.getByRole("button", { name: /Zapisz/ })).toBeEnabled());
      expect(view.container.querySelector('input[name="assetId"]')).toHaveValue(id);
      await user.type(view.getByLabelText("Tytuł"), " revised");
      await user.click(view.getByRole("button", { name: /Zapisz/ }));
      await waitFor(() => expect(saveAction).toHaveBeenCalledTimes(2));
      expect(saveAction.mock.calls[1][0].get("assetId")).toBe(id);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it("blocks Save during asynchronous dimensions preflight and rejects drops during Save", async () => {
    let finishDimensions!: (size: { width: number; height: number }) => void;
    editorMocks.readImageDimensions.mockImplementation(() => new Promise((resolve) => { finishDimensions = resolve; }));
    let finishSave!: (result: { ok: true; id: string }) => void;
    const saveAction = vi.fn().mockImplementation(() => new Promise((resolve) => { finishSave = resolve; }));
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ asset: {
      id: "preflight-asset", kind: "cover", bucket: "public-media", path: "/uploads/preflight/cover/book.jpg",
      filename: "book.jpg", contentType: "image/jpeg", sizeBytes: 4, sortOrder: 1,
    } }) });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup();
    const view = render(<ProductEditor title="Nowy produkt" categories={snapshot.categories} tags={snapshot.tags} saveAction={saveAction} />);
    await user.type(view.getByLabelText("Tytuł"), "Book");
    await user.upload(view.container.querySelector<HTMLInputElement>("#media-upload-cover")!, new File(["book"], "book.jpg", { type: "image/jpeg" }));
    expect(view.getByRole("button", { name: /Zapisz/ })).toBeDisabled();
    fireEvent.submit(view.container.querySelector("form")!);
    expect(saveAction).not.toHaveBeenCalled();
    finishDimensions({ width: 850, height: 1100 });
    await waitFor(() => expect(view.getByText("Przesłano")).toBeInTheDocument());
    await user.click(view.getByRole("button", { name: /Zapisz/ }));
    await waitFor(() => expect(saveAction).toHaveBeenCalledTimes(1));
    const zone = view.container.querySelector('[role="button"][aria-controls="media-upload-gallery"]')!;
    fireEvent.drop(zone, { dataTransfer: { files: [new File(["later"], "later.jpg", { type: "image/jpeg" })] } });
    expect(editorMocks.readImageDimensions).toHaveBeenCalledTimes(1);
    finishSave({ ok: true, id: "saved" });
    await waitFor(() => expect(view.getByText("Zapisano. Zmiany są aktualne.")).toBeInTheDocument());
    expect(saveAction.mock.calls[0][0].getAll("assetId")).toEqual(["preflight-asset"]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("a newer valid cover claims preflight ownership and late dimensions cannot replace it or hold Save", async () => {
    let finishOldDimensions!: (size: { width: number; height: number }) => void;
    editorMocks.readImageDimensions.mockImplementation((file: File) => file.name === "cover-a.jpg"
      ? new Promise((resolve) => { finishOldDimensions = resolve; })
      : Promise.resolve({ width: 850, height: 1100 }));
    const fetchMock = vi.fn().mockImplementation(async (_input, init?: RequestInit) => {
      if (!init?.method) return readerArtworkGetResponse();
      const body = JSON.parse(String(init.body));
      const id = `asset-${body.filename}`;
      const storagePath = `products/${body.productId}/cover/${id}`;
      return { ok: true, json: async () => ({ asset: {
        id, kind: "cover", bucket: "public-media", path: storagePath, storagePath,
        filename: body.filename, contentType: body.contentType, sizeBytes: body.sizeBytes, sortOrder: 1,
      }, upload: { driver: "supabase-tus", endpoint: "https://storage.test/upload/resumable", token: "test-signature",
        bucket: "public-media", path: storagePath } }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    const saveAction = vi.fn(async (data: FormData) => ({ ok: true as const, id: String(data.get("id")) }));
    const user = userEvent.setup();
    const view = render(<ProductEditor title="Cover race" categories={snapshot.categories} tags={snapshot.tags} saveAction={saveAction} />);
    const cover = view.container.querySelector("#media-section-cover") as HTMLElement;
    const input = view.container.querySelector<HTMLInputElement>("#media-upload-cover")!;

    await user.type(view.getByLabelText("Tytuł"), "Book");
    await user.upload(input, new File(["A"], "cover-a.jpg", { type: "image/jpeg" }));
    await user.upload(input, new File(["B"], "cover-b.jpg", { type: "image/jpeg" }));
    await within(cover).findByText("Przesłano", { exact: true });

    expect(view.getByRole("button", { name: /^Zapisz/ })).toBeEnabled();
    expect(cover.querySelectorAll('input[name="assetId"]')).toHaveLength(1);
    expect(cover.querySelector('input[name="assetId"]')).toHaveValue("asset-cover-b.jpg");
    await user.click(view.getByRole("button", { name: /^Zapisz/ }));
    await waitFor(() => expect(saveAction).toHaveBeenCalledTimes(1));
    expect(saveAction.mock.calls[0][0].getAll("assetId")).toEqual(["asset-cover-b.jpg"]);

    await act(async () => { finishOldDimensions({ width: 850, height: 1100 }); });
    await waitFor(() => expect(editorMocks.readImageDimensions).toHaveBeenCalledTimes(2));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(cover.querySelector('input[name="assetId"]')).toHaveValue("asset-cover-b.jpg");
    expect(view.getByTestId("product-save-bar")).toHaveTextContent("Zapisano. Zmiany są aktualne.");
  });

  it("an invalid cover replacement preserves the prior asset and does not abort an accepted upload", async () => {
    editorMocks.readImageDimensions.mockImplementation((file: File) => file.name === "invalid-cover.jpg"
      ? Promise.resolve({ width: 100, height: 100 })
      : Promise.resolve({ width: 850, height: 1100 }));
    let uploadSignal: AbortSignal | undefined;
    let finishUpload!: () => void;
    editorMocks.uploadMedia.mockImplementation((_file, _target, _contentType, _progress, signal: AbortSignal) => {
      uploadSignal = signal;
      return new Promise<void>((resolve) => { finishUpload = resolve; });
    });
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (_input, init?: RequestInit) => {
      if (!init?.method) return readerArtworkGetResponse();
      const body = JSON.parse(String(init.body));
      const storagePath = `products/${body.productId}/cover/accepted-cover`;
      return { ok: true, json: async () => ({ asset: {
        id: "accepted-cover", kind: "cover", bucket: "public-media", path: storagePath, storagePath,
        filename: body.filename, contentType: body.contentType, sizeBytes: body.sizeBytes, sortOrder: 1,
      }, upload: { driver: "supabase-tus", endpoint: "https://storage.test/upload/resumable", token: "test-signature",
        bucket: "public-media", path: storagePath } }) };
    }));
    const saveAction = vi.fn(async (data: FormData) => ({ ok: true as const, id: String(data.get("id")) }));
    const user = userEvent.setup();
    const view = render(<ProductEditor title="Keep accepted cover" product={{ ...product, status: "draft" }}
      categories={snapshot.categories} tags={snapshot.tags} saveAction={saveAction} />);
    const cover = view.container.querySelector("#media-section-cover") as HTMLElement;
    const input = view.container.querySelector<HTMLInputElement>("#media-upload-cover")!;
    const originalCoverId = product.assets.find((asset) => asset.kind === "cover")!.id;

    await user.upload(input, new File(["accepted"], "accepted-cover.jpg", { type: "image/jpeg" }));
    await waitFor(() => expect(editorMocks.uploadMedia).toHaveBeenCalledTimes(1));
    expect(uploadSignal?.aborted).toBe(false);
    expect(cover.querySelectorAll('input[name="assetId"]')).toHaveLength(product.assets.filter((asset) => asset.kind === "cover").length);
    expect(Array.from(cover.querySelectorAll<HTMLInputElement>('input[name="assetId"]')).map((item) => item.value)).toContain(originalCoverId);

    await user.upload(input, new File(["invalid"], "invalid-cover.jpg", { type: "image/jpeg" }));
    await within(cover).findByText(/Wybrany obraz jest za mały\./);
    expect(uploadSignal?.aborted).toBe(false);
    expect(Array.from(cover.querySelectorAll<HTMLInputElement>('input[name="assetId"]')).map((item) => item.value)).toContain(originalCoverId);
    expect(view.getByRole("button", { name: /^Zapisz/ })).toBeDisabled();

    await act(async () => { finishUpload(); });
    await waitFor(() => expect(Array.from(cover.querySelectorAll<HTMLInputElement>('input[name="assetId"]')).map((item) => item.value)).toContain("accepted-cover"));
    expect(cover.querySelector('input[name="assetRemove"]')).toHaveValue(originalCoverId);
    expect(within(cover).getByText(/Wybrany obraz jest za mały\./)).toBeInTheDocument();
    await user.click(view.getByRole("button", { name: /^Zapisz/ }));
    await waitFor(() => expect(saveAction).toHaveBeenCalledTimes(1));
    expect(saveAction.mock.calls[0][0].getAll("assetId")).toContain("accepted-cover");
    expect(saveAction.mock.calls[0][0].getAll("assetRemove")).toContain(originalCoverId);
  });

  it("replacing a video aborts the hidden preparation and saves only the accepted replacement", async () => {
    let oldSignal: AbortSignal | undefined;
    editorMocks.optimizeProductMedia.mockImplementation(async (_kind, file: File, signal: AbortSignal) => {
      if (file.name === "old.webm") {
        oldSignal = signal;
        return new Promise<File>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true });
        });
      }
      return file;
    });
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (_input, init?: RequestInit) => {
      if (!init?.method) return readerArtworkGetResponse();
      const body = JSON.parse(String(init?.body));
      const storagePath = `/uploads/${body.productId}/${body.kind}/${body.filename}`;
      return { ok: true, json: async () => ({ asset: {
        id: "replacement-video", kind: body.kind, bucket: "public-videos", path: storagePath, storagePath,
        filename: body.filename, contentType: body.contentType, sizeBytes: body.sizeBytes, sortOrder: 1,
      } }) };
    }));
    const saveAction = vi.fn(async (data: FormData) => ({ ok: true as const, id: String(data.get("id")) }));
    const user = userEvent.setup();
    const view = render(<ProductEditor title="Replacement" product={{ ...product, status: "draft", assets: [] }}
      categories={snapshot.categories} tags={snapshot.tags} saveAction={saveAction} />);
    const input = view.container.querySelector<HTMLInputElement>("#media-upload-video")!;
    const video = view.container.querySelector("#media-section-video") as HTMLElement;

    await user.upload(input, new File(["old"], "old.webm", { type: "video/webm" }));
    await within(video).findByText("Przygotowywanie filmu…");
    await user.upload(input, new File(["replacement"], "replacement.mp4", { type: "video/mp4" }));
    await within(video).findByText("Przesłano", { exact: true });

    expect(oldSignal?.aborted).toBe(true);
    expect(view.getByRole("button", { name: /^Zapisz/ })).toBeEnabled();
    expect(view.container.querySelectorAll('#media-section-video input[name="assetId"]')).toHaveLength(1);
    expect(view.container.querySelector('#media-section-video input[name="assetId"]')).toHaveValue("replacement-video");
    await user.click(view.getByRole("button", { name: /^Zapisz/ }));
    await waitFor(() => expect(saveAction).toHaveBeenCalledTimes(1));
    expect(saveAction.mock.calls[0][0].getAll("assetId")).toEqual(["replacement-video"]);
  });

  it("keeps a completed PDF save clean when an animation frame precedes fieldset release", async () => {
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (_input, init?: RequestInit) => {
      if (!init?.method) return readerArtworkGetResponse();
      return { ok: true, json: async () => ({ asset: { id: "timed-pdf", kind: "public_download", bucket: "public-media",
        path: "/uploads/controlled/public_download/read.pdf", storagePath: "/uploads/controlled/public_download/read.pdf",
        filename: "read.pdf", contentType: "application/pdf", sizeBytes: 12, sortOrder: 1 } }) };
    }));
    let completeSave!: (result: { ok: true; id: string }) => void;
    const saveAction = vi.fn<(formData: FormData) => Promise<{ ok: true; id: string }>>(() => new Promise((resolve) => { completeSave = resolve; }));
    const user = userEvent.setup();
    const view = render(<ProductEditor title="Save timing" product={{ ...product, status: "draft", assets: [] }}
      categories={snapshot.categories} tags={snapshot.tags} saveAction={saveAction} />);
    const form = view.container.querySelector<HTMLFormElement>("#product-editor-form")!;
    const queuedFrames: FrameRequestCallback[] = [];
    let frameBeforeRelease = false;
    const runFrame = (callback: FrameRequestCallback) => {
      frameBeforeRelease ||= Boolean(form.querySelector<HTMLFieldSetElement>("fieldset")?.disabled);
      callback(0);
    };
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      if (form.querySelector<HTMLFieldSetElement>("fieldset")?.disabled) runFrame(callback);
      else queuedFrames.push(callback);
      return 1;
    });
    await user.upload(view.container.querySelector<HTMLInputElement>("#media-upload-public_download")!, new File(["%PDF-fixture"], "read.pdf", { type: "application/pdf" }));
    await waitFor(() => expect(view.container.querySelector('#media-section-public_download input[name="assetId"]')).toHaveValue("timed-pdf"));
    await user.click(view.getByRole("button", { name: /^Zapisz/ }));
    expect(form.querySelector("fieldset")).toBeDisabled();
    expect(saveAction.mock.calls[0][0].getAll("assetId")).toEqual(["timed-pdf"]);
    // Real dirty refresh callbacks queued during upload can run while Save has
    // disabled its fieldset, before the server result and React release commit.
    expect(queuedFrames.length).toBeGreaterThan(0);
    act(() => { queuedFrames.splice(0).forEach(runFrame); });
    await act(async () => { completeSave({ ok: true, id: product.id }); });
    expect(frameBeforeRelease).toBe(true);
    await waitFor(() => expect(view.getByTestId("product-save-bar")).toHaveTextContent("Zapisano. Zmiany s\u0105 aktualne."));
    expect(form.querySelector("fieldset")).not.toBeDisabled();
    expect(view.container.querySelector('#media-section-public_download input[name="assetId"]')).toHaveValue("timed-pdf");
  });

  async function cancelledMediaSavedElsewhere(newProduct = false) {
    const original = new File(["original-video"], "cancelled-video.webm", { type: "video/webm" });
    let videoAttempts = 0;
    editorMocks.optimizeProductMedia.mockImplementation(async (kind, file: File, signal: AbortSignal) => {
      if (kind !== "video") return file;
      videoAttempts += 1;
      if (videoAttempts === 1) return new Promise<File>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true });
      });
      return new File(["prepared-video"], "cancelled-video.mp4", { type: "video/mp4" });
    });
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async (_input, init?: RequestInit) => {
      if (!init?.method) return readerArtworkGetResponse();
      const body = JSON.parse(String(init.body));
      const storagePath = `/uploads/${body.productId}/${body.kind}/${body.filename}`;
      return { ok: true, json: async () => ({ asset: { id: `recovery-${body.kind}`, kind: body.kind,
        bucket: body.kind === "video" ? "public-videos" : "public-media", path: storagePath, storagePath,
        filename: body.filename, contentType: body.contentType, sizeBytes: body.sizeBytes, sortOrder: 1 } }) };
    }));
    const saveAction = vi.fn(async (data: FormData) => ({ ok: true as const, id: String(data.get("id")) }));
    const user = userEvent.setup();
    const view = render(<ProductEditor title="Recovery" product={newProduct ? undefined : { ...product, status: "draft", assets: [] }}
      categories={snapshot.categories} tags={snapshot.tags} saveAction={saveAction} />);
    const title = view.getByLabelText("Tytu\u0142");
    await user.clear(title);
    await user.type(title, "Keep this draft after video cancellation");
    await user.upload(view.container.querySelector<HTMLInputElement>("#media-upload-gallery")!, new File(["gallery"], "kept-gallery.png", { type: "image/png" }));
    const gallery = view.container.querySelector("#media-section-gallery") as HTMLElement;
    await waitFor(() => expect(within(gallery).getByText("Przes\u0142ano", { exact: true })).toBeInTheDocument());
    await user.upload(view.container.querySelector<HTMLInputElement>("#media-upload-video")!, original);
    const video = view.container.querySelector("#media-section-video") as HTMLElement;
    await within(video).findByText("Przygotowywanie filmu\u2026");
    await user.click(within(video).getByRole("button", { name: "Przerwij" }));
    await within(video).findByText("Przerwano przygotowanie lub przesy\u0142anie. Mo\u017cesz ponowi\u0107 albo usun\u0105\u0107 plik.");
    await user.click(view.getByRole("button", { name: /^Zapisz/ }));
    await waitFor(() => expect(saveAction).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(view.getByRole("button", { name: /^Zapisz/ })).toBeEnabled());
    expect(saveAction.mock.calls[0][0].getAll("assetId")).toEqual(["recovery-gallery"]);
    expect(title).toHaveValue("Keep this draft after video cancellation");
    expect(view.container.querySelector('#media-section-gallery input[name="assetId"]')).toHaveValue("recovery-gallery");
    return { user, view, original, video, saveAction };
  }

  it("cancelled media Save recovery does not label an unsubmitted draft as all saved", async () => {
    const { view } = await cancelledMediaSavedElsewhere();
    await waitFor(() => expect(view.getByTestId("product-save-bar")).toHaveTextContent("Niezapisane zmiany"));
    expect(view.queryByText("Zapisano. Zmiany s\u0105 aktualne.")).toBeNull();
  });

  it("cancelled media Save recovery retries the exact original File without reselection", async () => {
    const { user, original, video, view, saveAction } = await cancelledMediaSavedElsewhere();
    await user.click(within(video).getByRole("button", { name: "Pon\u00f3w" }));
    await waitFor(() => expect(editorMocks.optimizeProductMedia.mock.calls.filter(([kind]) => kind === "video")).toHaveLength(2));
    const attempts = editorMocks.optimizeProductMedia.mock.calls.filter(([kind]) => kind === "video");
    expect(attempts[0][1]).toBe(original);
    expect(attempts[1][1]).toBe(original);
    await within(video).findByText("Przes\u0142ano", { exact: true });
    await user.click(view.getByRole("button", { name: /^Zapisz/ }));
    await waitFor(() => expect(saveAction).toHaveBeenCalledTimes(2));
    expect(saveAction.mock.calls[1][0].getAll("assetId")).toEqual(["recovery-gallery", "recovery-video"]);
    await waitFor(() => expect(view.getByTestId("product-save-bar")).toHaveTextContent("Zapisano. Zmiany s\u0105 aktualne."));
  });

  it.each([false, true])("cancelled media Save recovery becomes clean only after its unsubmitted file is deliberately removed, new=%s", async (newProduct) => {
    const { user, video, view, saveAction } = await cancelledMediaSavedElsewhere(newProduct);
    await waitFor(() => expect(view.getByTestId("product-save-bar")).toHaveTextContent("Niezapisane zmiany"));
    await user.click(within(video).getByRole("button", { name: "Usu\u0144" }));
    await waitFor(() => expect(view.getByTestId("product-save-bar")).toHaveTextContent("Wszystkie zmiany s\u0105 zapisane"));
    expect(within(video).queryByText("cancelled-video.webm")).toBeNull();
    expect(saveAction).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector('#media-section-gallery input[name="assetId"]')).toHaveValue("recovery-gallery");
  });

  it("cancelled media Save recovery keeps a new editor in place until its retained file is resolved", async () => {
    const { view } = await cancelledMediaSavedElsewhere(true);
    expect(editorMocks.routerReplace).not.toHaveBeenCalled();
    await waitFor(() => expect(view.getByTestId("product-save-bar")).toHaveTextContent("Niezapisane zmiany"));
  });

  it("shows preparation without a transfer percentage and lets one operation be cancelled", async () => {
    editorMocks.optimizeProductMedia.mockImplementation((_kind, _file, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Cancelled", "AbortError")), { once: true });
    }));
    const user = userEvent.setup();
    const view = render(<ProductEditor title="Nowy produkt" categories={snapshot.categories} tags={snapshot.tags} saveAction={vi.fn()} />);
    await user.type(view.getByLabelText("Tytuł"), "Keep my draft");
    await user.upload(view.container.querySelector<HTMLInputElement>("#media-upload-video")!, new File(["video"], "movie.mp4", { type: "video/mp4" }));
    expect(await view.findByText("Przygotowywanie filmu…")).toBeInTheDocument();
    expect(view.queryByRole("progressbar")).toBeNull();
    await user.click(view.getByRole("button", { name: "Przerwij" }));
    expect(await view.findByText("Przerwano przygotowanie lub przesyłanie. Możesz ponowić albo usunąć plik.")).toBeInTheDocument();
    expect(view.getByLabelText("Tytuł")).toHaveValue("Keep my draft");
    expect(view.getByRole("button", { name: /Zapisz/ })).toBeEnabled();
  });

  it("falls back to multipart upload for the local backend", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce({
        status: 415,
        ok: false,
        json: async () => ({ error: "Lokalny upload wymaga przesłania pliku." }),
      })
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        json: async () => ({ asset: {
          id: "asset-local-cover",
          productId: "product-upload",
          kind: "cover",
          bucket: "public-media",
          path: "/uploads/product-upload/cover/cover.jpg",
          storagePath: "/uploads/product-upload/cover/cover.jpg",
          filename: "cover.jpg",
          contentType: "image/jpeg",
          sizeBytes: 5,
          title: "cover.jpg",
          sortOrder: 1,
          isPublic: true,
          isActive: true,
          uploaded: true,
        } }),
      });
    vi.stubGlobal("fetch", fetch);
    const user = userEvent.setup();
    const view = render(<ProductEditor title="Nowy produkt" categories={snapshot.categories} tags={snapshot.tags} />);
    const input = view.container.querySelector<HTMLInputElement>("#media-upload-cover");

    await user.upload(input!, new File(["cover"], "cover.jpg", { type: "image/jpeg" }));

    await waitFor(() => expect(view.getByText("cover.jpg")).toBeInTheDocument());
    expect(fetch).toHaveBeenNthCalledWith(2, "/api/admin/assets", expect.objectContaining({ method: "POST", body: expect.any(FormData) }));
  });

  it("keeps Save disabled until a signed resumable upload completes", async () => {
    let finishUpload!: () => void;
    editorMocks.uploadMedia.mockImplementation(() => new Promise<void>((resolve) => {
      finishUpload = resolve;
    }));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        asset: {
          id: "11111111-1111-4111-8111-111111111199",
          productId: "11111111-1111-4111-8111-111111111111",
          kind: "cover",
          bucket: "public-media",
          path: "/api/media/11111111-1111-4111-8111-111111111199",
          storagePath: "products/11111111-1111-4111-8111-111111111111/cover/11111111-1111-4111-8111-111111111199-cover.jpg",
          filename: "cover.jpg",
          contentType: "image/jpeg",
          sizeBytes: 5,
          title: "cover.jpg",
          sortOrder: 1,
          isPublic: true,
          isActive: true,
          uploaded: false,
        },
        upload: {
          endpoint: "https://project.storage.supabase.co/storage/v1/upload/resumable",
          token: "signed-token",
          bucket: "public-media",
          path: "products/11111111-1111-4111-8111-111111111111/cover/11111111-1111-4111-8111-111111111199-cover.jpg",
        },
      }),
    }));
    const user = userEvent.setup();
    const saveAction = vi.fn().mockResolvedValue({ ok: true, id: product.id });
    const view = render(<ProductEditor title="Nowy produkt" categories={snapshot.categories} tags={snapshot.tags} saveAction={saveAction} />);
    const input = view.container.querySelector<HTMLInputElement>("#media-upload-cover");

    await user.upload(input!, new File(["cover"], "cover.jpg", { type: "image/jpeg" }));
    await waitFor(() => expect(screen.getByRole("button", { name: /Zapisz/ })).toBeDisabled());
    expect(view.getByText("Zapis produktu będzie dostępny po zakończeniu przesyłania plików.")).toBeInTheDocument();

    finishUpload();
    await waitFor(() => expect(view.getByText("Przesłano")).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: /Zapisz/ })).not.toBeDisabled());
  });

  it("preserves the existing cover when a replacement upload fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ error: "Nie udało się przesłać pliku. Spróbuj ponownie." }),
    }));
    const user = userEvent.setup();
    const view = render(<ProductEditor title="Edycja produktu" product={product} categories={snapshot.categories} tags={snapshot.tags} />);
    const input = view.container.querySelector<HTMLInputElement>("#media-upload-cover");

    await user.upload(input!, new File(["cover"], "replacement.jpg", { type: "image/jpeg" }));
    await waitFor(() => expect(view.getByText("Nie udało się przesłać pliku. Spróbuj ponownie.")).toBeInTheDocument());
    expect(view.getByText("moon-garden.svg")).toBeInTheDocument();
  });

  it("shows a friendly message when TUS returns a raw Storage error", async () => {
    editorMocks.uploadMedia.mockRejectedValue(new Error(
      "tus: unexpected response while creating upload, response code: 400, response text: Invalid key: products/example/gallery/Zdjęcie cyfrowe 1.webp",
    ));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        asset: {
          id: "asset-uploaded-gallery",
          productId: "product-upload",
          kind: "gallery",
          bucket: "public-media",
          path: "/api/media/asset-uploaded-gallery",
          storagePath: "products/product-upload/gallery/asset-uploaded-gallery-Zdjecie-cyfrowe-1.webp",
          filename: "Zdjęcie cyfrowe 1.webp",
          contentType: "image/webp",
          sizeBytes: 12,
          title: "Zdjęcie cyfrowe 1.webp",
          sortOrder: 1,
          isPublic: true,
          isActive: true,
          uploaded: false,
        },
        upload: {
          endpoint: "https://project.storage.supabase.co/storage/v1/upload/resumable",
          token: "signed-token",
          bucket: "public-media",
          path: "products/product-upload/gallery/asset-uploaded-gallery-Zdjecie-cyfrowe-1.webp",
        },
      }),
    }));
    const user = userEvent.setup();
    const view = render(<ProductEditor title="Nowy produkt" categories={snapshot.categories} tags={snapshot.tags} />);
    const input = view.container.querySelector<HTMLInputElement>("#media-upload-gallery");

    await user.upload(input!, new File(["image"], "Zdjęcie cyfrowe 1.webp", { type: "image/webp" }));

    const friendlyError = "Nie udało się przesłać pliku. Spróbuj ponownie.";
    await waitFor(() => expect(view.getByText(friendlyError)).toBeInTheDocument());
    expect(view.container.textContent).not.toContain("tus: unexpected response");
    expect(view.container.textContent).not.toContain("Invalid key");
  });

  it("uses a retry action icon for a failed upload", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: false,
      json: async () => ({ error: "Nie udało się przesłać pliku. Spróbuj ponownie." }),
    }));
    const user = userEvent.setup();
    const view = render(<ProductEditor title="Nowy produkt" categories={snapshot.categories} tags={snapshot.tags} />);
    const input = view.container.querySelector<HTMLInputElement>("#media-upload-cover");

    await user.upload(input!, new File(["cover"], "cover.jpg", { type: "image/jpeg" }));
    const retry = await view.findByRole("button", { name: "Ponów" });

    expect(retry.querySelector("svg")?.getAttribute("class")).toContain("lucide-rotate-ccw");
    expect(retry.querySelector("svg")?.getAttribute("class")).not.toContain("lucide-loader-circle");
  });

  it("rejects a gallery selection above the twenty-image limit before uploading", async () => {
    const user = userEvent.setup();
    const view = render(
      <ProductEditor title="Nowy produkt" categories={snapshot.categories} tags={snapshot.tags} />,
    );
    const input = view.container.querySelector<HTMLInputElement>("#media-upload-gallery");
    const files = Array.from({ length: 21 }, (_, index) => new File(["image"], `page-${index}.png`, { type: "image/png" }));

    await user.upload(input!, files);

    expect(view.getByRole("alert")).toHaveTextContent("maksymalnie 20");
  });
});
