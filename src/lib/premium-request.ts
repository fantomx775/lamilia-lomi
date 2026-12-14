import "server-only";

import { getBackendMode, getRequiredSupabaseEnv } from "./config";
import { getContentSnapshot, saveContentSnapshot } from "./content-store";
import { getSupabaseAuthContext, getDemoSession, setDemoSession } from "./session.server";
import { createSignedR2ReadUrl } from "./media-r2";
import { mediaBucketForKind, mediaFilenameForDisplay } from "./media-upload";
import { getAssetByIdForRequest, getProductByIdForRequest } from "./products-request";
import type { DemoSession, ProductAsset } from "./types";
import { getProductBySlug } from "./products";
import {
  canDownloadPremiumAsset,
  normalizePremiumCode,
  verifySignedDownloadUrl,
} from "./premium-core";
import { normalizePremiumCodeForRequest } from "./premium-code";

export type PremiumRedemptionResult =
  | {
      ok: true;
      status: "success" | "already_unlocked";
      productId: string;
      premiumCodeId: string;
      normalizedCode: string;
    }
  | {
      ok: false;
      status:
        | "auth_required"
        | "email_unverified"
        | "invalid_code"
        | "inactive_code"
        | "already_used"
        | "wrong_product"
        | "product_not_found";
    };

export async function redeemPremiumCodeForRequest(input: {
  productSlug: string;
  productId: string;
  code: string | null | undefined;
}): Promise<PremiumRedemptionResult> {
  const normalizedCode = normalizePremiumCodeForRequest(input.code);

  if (getBackendMode() === "local") {
    const session = await getDemoSession();

    if (!session) {
      return { ok: false, status: "auth_required" };
    }

    if (!session.emailVerified) {
      return { ok: false, status: "email_unverified" };
    }

    const product = getProductBySlug(input.productSlug);

    if (!product || product.id !== input.productId) {
      return { ok: false, status: "product_not_found" };
    }

    const snapshot = getContentSnapshot();
    const matchingCode = snapshot
      .products
      .flatMap((item) => item.premiumCodes)
      .find((item) => normalizePremiumCode(item.code) === normalizedCode);

    if (!normalizedCode || !matchingCode) {
      return { ok: false, status: "invalid_code" };
    }

    if (matchingCode.productId !== product.id) {
      return { ok: false, status: "wrong_product" };
    }

    const alreadyUnlocked = session.unlockedProductIds.includes(product.id);

    if (alreadyUnlocked) {
      return {
        ok: true,
        status: "already_unlocked",
        productId: product.id,
        premiumCodeId: matchingCode.id,
        normalizedCode,
      };
    }

    const redeemerId = localRedeemerId(session);

    if (!redeemerId) {
      return { ok: false, status: "auth_required" };
    }

    const existingRedemption = snapshot.products
      .find((item) => item.id === product.id)
      ?.premiumCodes.find(
        (code) => (code.redeemedAt && code.redeemedBy === redeemerId) || code.redeemedByUsers?.includes(redeemerId),
      );

    if (existingRedemption) {
      await setDemoSession({
        ...session,
        unlockedProductIds: [...new Set([...session.unlockedProductIds, product.id])],
      });

      return {
        ok: true,
        status: "already_unlocked",
        productId: product.id,
        premiumCodeId: matchingCode.id,
        normalizedCode,
      };
    }

    if (matchingCode.codeType !== "shared" && matchingCode.redeemedAt) {
      return { ok: false, status: "already_used" };
    }

    if (!matchingCode.active) {
      return { ok: false, status: "inactive_code" };
    }

    const redeemedAt = new Date().toISOString();
    saveContentSnapshot({
      ...snapshot,
      products: snapshot.products.map((item) =>
        item.id !== product.id
          ? item
          : {
              ...item,
              premiumCodes: item.premiumCodes.map((code) =>
                code.id === matchingCode.id
                  ? code.codeType === "shared"
                    ? { ...code, redeemedByUsers: [...new Set([...(code.redeemedByUsers ?? []), redeemerId])] }
                    : { ...code, redeemedAt, redeemedBy: redeemerId }
                  : code,
              ),
            },
      ),
    });

    await setDemoSession({
      ...session,
      unlockedProductIds: [...new Set([...session.unlockedProductIds, product.id])],
    });

    return {
      ok: true,
      status: "success",
      productId: product.id,
      premiumCodeId: matchingCode.id,
      normalizedCode,
    };
  }

  const { supabase, user } = await getSupabaseAuthContext();

  if (!supabase || !user) {
    return { ok: false, status: "auth_required" };
  }

  const { data, error } = await supabase.rpc("redeem_premium_code", {
    requested_product_id: input.productId,
    requested_code: normalizedCode,
  });

  if (error) {
    throw new Error(`Supabase premium redemption failed: ${error.message}`);
  }

  return mapPremiumRedemptionResult(data, normalizedCode, input.productId);
}

function localRedeemerId(session: Pick<DemoSession, "email" | "userId">) {
  const userId = session.userId?.trim();

  if (userId) {
    return `user:${userId}`;
  }

  const email = session.email.trim().toLowerCase();
  return email ? `email:${email}` : "";
}

export async function authorizePremiumDownloadForRequest(
  assetId: string,
  input: { token?: string | null; expires?: string | null } = {},
) {
  if (getBackendMode() === "local") {
    const session = await getDemoSession();
    const asset = await getAssetByIdForRequest(assetId);
    const product = asset ? await getProductByIdForRequest(asset.productId) : null;

    if (!session || !asset || !product) {
      return {
        ok: false as const,
        decision: canDownloadPremiumAsset({ session, asset, product }),
      };
    }

    return verifySignedDownloadUrl({
      asset,
      product,
      session,
      token: input.token,
      expires: input.expires,
    });
  }

  const { supabase, user } = await getSupabaseAuthContext();

  if (!supabase || !user) {
    return {
      ok: false as const,
      decision: { allowed: false as const, reason: "guest" as const },
    };
  }

  if (!user.email_confirmed_at) {
    return {
      ok: false as const,
      decision: { allowed: false as const, reason: "unverified" as const },
    };
  }

  const { data: assetRow, error: assetError } = await supabase
    .from("product_assets")
    .select("id, product_id, kind, bucket, path, filename, content_type, size_bytes, locale, title, sort_order, is_public, is_active, storage_provider")
    .eq("id", assetId)
    .eq("kind", "premium_download")
    .eq("is_public", false)
    .eq("is_active", true)
    .maybeSingle();

  if (assetError) {
    throw new Error(`Supabase premium asset authorization failed: ${assetError.message}`);
  }

  if (!assetRow) {
    return {
      ok: false as const,
      decision: { allowed: false as const, reason: "locked" as const },
    };
  }

  const { data: productRow, error: productError } = await supabase
    .from("products")
    .select("id, status")
    .eq("id", assetRow.product_id)
    .eq("status", "published")
    .maybeSingle();

  if (productError) {
    throw new Error(`Supabase premium product authorization failed: ${productError.message}`);
  }

  if (!productRow) {
    return {
      ok: false as const,
      decision: { allowed: false as const, reason: "wrong_asset" as const },
    };
  }

  if (
    assetRow.bucket !== mediaBucketForKind("premium_download") ||
    typeof assetRow.path !== "string" ||
    !assetRow.path.startsWith(`products/${assetRow.product_id}/premium_download/`)
  ) {
    return {
      ok: false as const,
      decision: { allowed: false as const, reason: "wrong_asset" as const },
    };
  }

  const asset = {
    id: assetRow.id,
    productId: assetRow.product_id,
    kind: assetRow.kind,
    bucket: assetRow.bucket,
    path: assetRow.path,
    filename: assetRow.filename,
    contentType: assetRow.content_type,
    sizeBytes: assetRow.size_bytes ?? undefined,
    locale: assetRow.locale ?? undefined,
    title: assetRow.title ?? undefined,
    sortOrder: assetRow.sort_order,
    isPublic: assetRow.is_public,
    isActive: assetRow.is_active,
  } satisfies ProductAsset;

  const expiresIn = 10 * 60;
  let url: string;
  if (assetRow.storage_provider === "r2_private") {
    url = await createSignedR2ReadUrl(asset.path, expiresIn);
  } else {
    const { data: signedUrl, error: signedUrlError } = await supabase.storage
      .from(asset.bucket)
      .createSignedUrl(asset.path, expiresIn, {
        download: mediaFilenameForDisplay(asset.filename),
      });

    if (signedUrlError || !signedUrl?.signedUrl) {
      throw new Error(
        `Supabase premium asset signing failed: ${signedUrlError?.message ?? "missing signed URL"}`,
      );
    }

    if (
      !isTrustedSupabaseSignedUrl(
        signedUrl.signedUrl,
        getRequiredSupabaseEnv().url,
        asset.bucket,
      )
    ) {
      throw new Error("Supabase premium asset signing returned an untrusted URL.");
    }
    url = signedUrl.signedUrl;
  }

  const { data: eventId, error: eventError } = await supabase.rpc("record_download_event", {
    requested_asset_id: asset.id,
  });

  if (eventError || !eventId) {
    throw new Error(
      `Supabase download event write failed: ${eventError?.message ?? "authorization was rejected"}`,
    );
  }

  return {
    ok: true as const,
    url,
    expiresAt: new Date(Date.now() + expiresIn * 1000),
  };
}

function mapPremiumRedemptionResult(
  data: unknown,
  normalizedCode: string,
  productId: string,
): PremiumRedemptionResult {
  const row = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  const status = row.status;

  if (status === "success" || status === "already_unlocked") {
    return {
      ok: true,
      status,
      productId: stringValue(row.product_id) || productId,
      premiumCodeId: stringValue(row.premium_code_id),
      normalizedCode,
    };
  }

  if (
    status === "auth_required" ||
    status === "email_unverified" ||
    status === "invalid_code" ||
    status === "inactive_code" ||
    status === "already_used" ||
    status === "wrong_product" ||
    status === "product_not_found"
  ) {
    return { ok: false, status };
  }

  throw new Error("Supabase premium redemption returned an unknown result.");
}

function stringValue(value: unknown) {
  return typeof value === "string" ? value : "";
}

function isTrustedSupabaseSignedUrl(
  value: string,
  supabaseUrl: string,
  bucket: string,
) {
  try {
    const candidate = new URL(value);
    const expectedOrigin = new URL(supabaseUrl).origin;

    return (
      candidate.origin === expectedOrigin &&
      candidate.pathname.startsWith(`/storage/v1/object/sign/${bucket}/`) &&
      candidate.searchParams.has("token") &&
      !candidate.username &&
      !candidate.password &&
      !candidate.hash
    );
  } catch {
    return false;
  }
}
