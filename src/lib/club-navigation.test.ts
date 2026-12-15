import { describe, expect, it } from "vitest";
import { clubArtworkReturnUrl, safeClubReturn } from "./club-navigation";

const id = "11111111-1111-4111-8111-111111111111";

describe("Coloring Club return context", () => {
  it("keeps validated filters and the selected artwork anchor", () => {
    expect(clubArtworkReturnUrl(`audience=adults&productId=${id}&sort=popular`, id))
      .toBe(`/en/club?audience=adults&productId=${id}&sort=popular#community-artwork-${id}`);
  });

  it.each(["https://evil.test/en/club", "//evil.test/en/club", "/en/club/other", "/en/club\\evil.test", "/en/club?returnTo=https://evil.test"]) (
    "falls back for unsafe destination %s", (value) => {
      expect(safeClubReturn(value)).toBe("/en/club");
    },
  );

  it("drops unapproved query values and fragments", () => {
    expect(safeClubReturn(`/en/club?audience=adults&productId=${id}&secret=hidden#premium`))
      .toBe(`/en/club?audience=adults&productId=${id}`);
  });
});
