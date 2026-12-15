import { beforeEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";

const mocks = vi.hoisted(() => ({ artwork: null as { id: string; productId: string; storagePath: string; storageProvider: "local"; contentType: string } | null, status: "published", read: vi.fn(async () => new Uint8Array([1, 2, 3])) }));
vi.mock("@/lib/auth", () => ({ hasAdminAccess: () => false }));
vi.mock("@/lib/session.server", () => ({ getDemoSession: vi.fn(async () => null) }));
vi.mock("@/lib/config", () => ({ getBackendMode: () => "local" }));
vi.mock("@/lib/supabase/server", () => ({ getCurrentAccessToken: vi.fn(async () => null) }));
vi.mock("@/lib/reader-artworks", () => ({ getReaderArtwork: async () => mocks.artwork, getProductStatus: async () => mocks.status }));
vi.mock("@/lib/collection-image-storage", () => ({ readCollectionImage: mocks.read }));

import { GET } from "./route";

describe("public reader artwork proxy", () => {
  beforeEach(() => { mocks.artwork = { id: "public-id", productId: "product-id", storagePath: "reader-artworks/private-key/image/x.png", storageProvider: "local", contentType: "image/png" }; mocks.status = "published"; mocks.read.mockClear(); });
  it("streams the original on request without exposing the private object key or redirecting", async () => {
    const response = await GET(new Request("http://local"), { params: Promise.resolve({ artworkId: "public-id" }) });
    expect(response.status).toBe(200);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(await response.arrayBuffer()).toEqual(Uint8Array.from([1, 2, 3]).buffer);
  });
  it("serves bounded WebP thumbnails and preserves no-store visibility checks", async () => {
    const original = new Uint8Array(await sharp({ create: { width: 1536, height: 2048, channels: 3, background: "#e8a8b8" } }).jpeg().toBuffer());
    mocks.read.mockResolvedValueOnce(original);
    const response = await GET(new Request("http://local?width=480"), { params: Promise.resolve({ artworkId: "public-id" }) });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/webp");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toBe("Cookie");
    const derivative = Buffer.from(await response.arrayBuffer());
    const metadata = await sharp(derivative).metadata();
    expect(metadata.width).toBe(480);
    expect(derivative.byteLength).toBeLessThan(original.byteLength);
    expect((await GET(new Request("http://local?width=481"), { params: Promise.resolve({ artworkId: "public-id" }) })).status).toBe(404);
  });
  it("hides artwork unless its product is published", async () => {
    mocks.status = "draft";
    expect((await GET(new Request("http://local"), { params: Promise.resolve({ artworkId: "public-id" }) })).status).toBe(404);
    expect(mocks.read).not.toHaveBeenCalled();
  });
  it("refuses a withdrawn or unpublished artwork before reading its source or derivative", async () => {
    mocks.artwork = null;
    const response = await GET(new Request("http://local?width=480"), { params: Promise.resolve({ artworkId: "public-id" }) });
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.read).not.toHaveBeenCalled();
  });
});
