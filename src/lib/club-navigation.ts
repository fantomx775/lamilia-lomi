const CLUB_RETURN_FALLBACK = "/en/club";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function safeClubReturn(value: string | undefined) {
  if (!value || value.length > 2048 || !value.startsWith(CLUB_RETURN_FALLBACK)) return CLUB_RETURN_FALLBACK;
  try {
    const url = new URL(value, "https://club.invalid");
    if (url.origin !== "https://club.invalid" || url.pathname !== CLUB_RETURN_FALLBACK) return CLUB_RETURN_FALLBACK;
    const params = new URLSearchParams();
    const audience = url.searchParams.get("audience");
    const productId = url.searchParams.get("productId");
    const sort = url.searchParams.get("sort");
    if (audience === "kids" || audience === "adults") params.set("audience", audience);
    if (productId && UUID.test(productId)) params.set("productId", productId.toLowerCase());
    if (sort === "popular") params.set("sort", sort);
    const hash = /^#community-artwork-[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(url.hash) ? url.hash : "";
    return `${CLUB_RETURN_FALLBACK}${params.size ? `?${params}` : ""}${hash}`;
  } catch {
    return CLUB_RETURN_FALLBACK;
  }
}

export function clubArtworkReturnUrl(query: string, artworkId: string) {
  const current = new URLSearchParams(query);
  const params = new URLSearchParams();
  for (const key of ["audience", "productId", "sort"]) {
    const value = current.get(key);
    if (value) params.set(key, value);
  }
  const queryString = params.toString();
  return safeClubReturn(`${CLUB_RETURN_FALLBACK}${queryString ? `?${queryString}` : ""}#community-artwork-${artworkId}`);
}
