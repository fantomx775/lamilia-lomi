import { describe, expect, it } from "vitest";
import { canonicalProductHref, catalogGridClass, safeCatalogReturn } from "./catalog-navigation";

describe("catalog result context", () => {
  it("preserves search, all filters and a safe result-card anchor", () => {
    expect(safeCatalogReturn("/en/products?q=flowers&audience=kids&type=coloring-book&category=nature&tag=quiet&sort=az#catalog-product-book-1", "en")).toBe("/en/products?q=flowers&audience=kids&type=coloring-book&category=nature&tag=quiet&sort=az#catalog-product-book-1");
  });
  it.each([undefined, "https://evil.test/en/products", "//evil.test/en/products", "/en/products/other", "/en/products/../login", "/en/products%2f..%2flogin", "javascript:alert(1)", "/en/products\\evil.test"])("rejects foreign or non-catalog return %s", (value) => {
    expect(safeCatalogReturn(value, "en")).toBe("/en/products");
  });
  it("does not propagate secrets, arbitrary query targets or unvalidated fragments", () => {
    expect(safeCatalogReturn("/en/products?q=flowers&code=private&returnTo=https://evil.test#premium", "en")).toBe("/en/products?q=flowers");
  });
  it("preserves only validated catalog context through a canonical product redirect", () => {
    expect(canonicalProductHref("en", "spring-flowers", {
      catalog: "/en/products?q=flowers&category=nature&sort=az#catalog-product-book-1", step: "email", unlock: "yes", unlocked: "true",
    })).toBe("/en/products/spring-flowers?step=email&unlock=yes&unlocked=true&catalog=%2Fen%2Fproducts%3Fq%3Dflowers%26category%3Dnature%26sort%3Daz%23catalog-product-book-1");
    expect(canonicalProductHref("en", "spring-flowers", { catalog: "https://evil.test/en/products?q=private" }))
      .toBe("/en/products/spring-flowers?catalog=%2Fen%2Fproducts");
  });
  it.each([3, 4, 5] as const)("shares the final responsive geometry for %s desktop columns", (columns) => {
    expect(catalogGridClass(columns)).toContain(`xl:grid-cols-${columns}`);
    expect(catalogGridClass(columns)).toContain("lg:grid-cols-3");
    expect(catalogGridClass(columns)).toContain("sm:grid-cols-2");
  });
});
