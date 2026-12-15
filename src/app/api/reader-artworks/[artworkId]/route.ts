import { NextResponse } from "next/server";
import sharp from "sharp";
import { hasAdminAccess } from "@/lib/auth";
import { getBackendMode } from "@/lib/config";
import { readCollectionImage } from "@/lib/collection-image-storage";
import { getReaderArtwork, getProductStatus } from "@/lib/reader-artworks";
import { getDemoSession } from "@/lib/session.server";
import { getCurrentAccessToken } from "@/lib/supabase/server";
import { READER_ARTWORK_MEDIA_WIDTHS, type ReaderArtworkMediaWidth } from "@/lib/reader-artwork-media";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET(request: Request, context: { params: Promise<{ artworkId: string }> }) {
  const { artworkId } = await context.params;
  let admin = false;
  try { admin = hasAdminAccess(await getDemoSession()); } catch { /* Public access is checked below. */ }
  try {
    const artwork = await getReaderArtwork(artworkId, admin);
    if (!artwork) return notFound();
    if (!admin && (await getProductStatus(artwork.productId)) !== "published") return notFound();
    const requestedWidth = new URL(request.url).searchParams.get("width");
    const width = Number(requestedWidth) as ReaderArtworkMediaWidth;
    if (requestedWidth !== null && !READER_ARTWORK_MEDIA_WIDTHS.includes(width)) return notFound();
    const authorizationToken = getBackendMode() === "supabase" ? await getCurrentAccessToken().catch(() => null) : null;
    const original = await readCollectionImage({ collectionId: artwork.productId, storagePath: artwork.storagePath, provider: artwork.storageProvider, authorizationToken });
    const bytes = requestedWidth === null ? original : await sharp(Buffer.from(original), { failOn: "warning", limitInputPixels: 40_000_000 })
      .rotate().resize({ width, withoutEnlargement: true }).webp({ quality: 82, effort: 4 }).toBuffer();
    return new Response(Uint8Array.from(bytes), { headers: {
      "Content-Type": requestedWidth === null ? artwork.contentType : "image/webp",
      "Content-Length": String(bytes.byteLength),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Vary": "Cookie",
    } });
  } catch { return notFound(); }
}

function notFound() { return NextResponse.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": "private, no-store" } }); }
