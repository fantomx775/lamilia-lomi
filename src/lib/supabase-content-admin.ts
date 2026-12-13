import "server-only";

import { createHash, randomUUID } from "node:crypto";

import { getBackendMode } from "@/lib/config";
import { createClient, getCurrentAccessToken } from "@/lib/supabase/server";

import {
  archiveProduct,
  buildProductFromFormData,
  buildCollectionFromFormData,
  buildCategoryFromFormData,
  buildTagFromFormData,
  buildStaticPagesFromFormData,
  deleteCategory,
  deleteCollection,
  deleteProduct,
  deleteTag,
  saveCategoryFromFormData,
  updateCategoryImageInSnapshot,
  saveCollectionFromFormData,
  saveProductFromFormData,
  validateProductAssetSubmission,
  validateProductMediaSubmission,
  validateCollectionDraft,
  saveStaticPageFromFormData,
  saveStaticPagesFromFormData,
  saveTagFromFormData,
} from "./admin-content";
import { getContentSnapshot, saveContentSnapshot } from "./content-store";
import { getAdminContentSnapshot } from "./content-repository";
import { beginLocalCommunityProductDeletion, withLocalCommunityProductSave, CommunityConflictError } from "./community/repository";
import { assertCollectionImageExists, removeCollectionImage } from "./collection-image-storage";
import { deleteReaderArtwork, listReaderArtworks } from "./reader-artworks";
import {
  hasDuplicateAboutProductIds,
  normalizeAboutPageSettings,
  parseAboutPageSettingsFormData,
} from "./about-settings";
import {
  cleanupNewMediaFromFormData,
  cleanupPersistedMedia,
  finalizeR2MediaUploads,
  reconcileR2Publication,
  revokeR2PublicAssetsBeforeMutation,
} from "./media-storage";
import { assertR2PrivateObject } from "./media-r2";
import { isMediaKind, mediaBucketForKind, validateMediaFile } from "./media-upload";
import { removeCategoryImageStorage, storeCategoryImage } from "./category-image-storage";
import { validateImageUploadBytes } from "./image-upload-validation";
import { createServiceRoleClient } from "./supabase/admin";
import {
  ADMIN_ERROR_CODES,
  AdminApplicationError,
  AdminDatabaseError,
  mapAdminError,
  type AdminMutationResult,
  type DatabaseErrorLike,
} from "./admin-errors";
import {
  blocksStaleRichTextWrite,
  RICH_TEXT_EDITOR_VERSION_FIELD_SUFFIX,
} from "./rich-text";
import type { AboutPageSettings, CategoryImage, CatalogDesktopColumns, Collection, Product } from "./types";

export async function saveProductForRequest(formData: FormData): Promise<AdminMutationResult> {
  const outcomes = new Map<string, "retained" | "deleted" | "unknown">();
  formData.getAll("assetId").forEach((value, index) => {
    if (typeof value === "string" && value && formData.getAll("assetUploaded")[index] === "1") {
      outcomes.set(value, "unknown");
    }
  });
  const cleanup = async (data: FormData, token?: string | null) => {
    const failures = await cleanupNewMediaFromFormData(data, token);
    const failedIds = new Set(failures.map((failure) => failure.assetId));
    const eligible = new Set(data.getAll("assetId").flatMap((value, index) =>
      typeof value === "string" && stringField(data, "id") && isMediaKind(String(data.getAll("assetKind")[index]))
        && String(data.getAll("assetPath")[index] ?? "") ? [value] : []));
    outcomes.forEach((_, id) => outcomes.set(id,
      getBackendMode() !== "local" ? "retained" : failedIds.has(id) || !eligible.has(id) ? "unknown" : "deleted"));
    return failures;
  };
  const result = await saveProductWithMediaOutcomes(formData, cleanup);
  return result.ok || !outcomes.size ? result : {
    ...result,
    mediaOutcomes: [...outcomes].map(([assetId, state]) => ({ assetId, state })),
  };
}

async function saveProductWithMediaOutcomes(
  formData: FormData,
  cleanupNewMediaFromFormData: typeof import("./media-storage").cleanupNewMediaFromFormData,
): Promise<AdminMutationResult> {
  let storageAuthorizationToken: string | null | undefined;
  let savedProduct: Product | undefined;
  let previousAssets: Product["assets"] = [];
  let productSaveOutcomeUnknown = false;

  try {
    const backendMode = getBackendMode();
    storageAuthorizationToken = backendMode === "supabase"
      ? await getCurrentAccessToken()
      : undefined;
    const mediaErrors = validateProductMediaSubmission(formData);

    if (mediaErrors.length) {
      const mediaCleanupFailures = await cleanupNewMediaFromFormData(formData, storageAuthorizationToken);
      return { ok: false, errors: mediaErrors, ...(mediaCleanupFailures.length ? { mediaCleanupFailures } : {}) };
    }

    if (backendMode === "local") {
      const snapshot = getContentSnapshot();
      const existing = snapshot.products.find((product) => product.id === stringField(formData, "id"));
      const { product, errors } = buildProductFromFormData(formData, { existing, snapshot });
      const assetErrors = validateProductAssetSubmission(formData, product, existing);

      if (errors.length || assetErrors.length) {
        const mediaCleanupFailures = await cleanupNewMediaFromFormData(formData, storageAuthorizationToken);
        return { ok: false, errors: [...errors, ...assetErrors], ...(mediaCleanupFailures.length ? { mediaCleanupFailures } : {}) };
      }

      try {
        return await withLocalCommunityProductSave(product.id, async () => {
          const result = saveProductFromFormData(formData);
          if (!result.ok) {
            const mediaCleanupFailures = await cleanupNewMediaFromFormData(formData, storageAuthorizationToken);
            return mediaCleanupFailures.length ? { ...result, mediaCleanupFailures } : result;
          }
          await cleanupPersistedMedia({ previous: existing?.assets ?? [], next: product.assets });
          return result;
        });
      } catch (error) {
        if (error instanceof CommunityConflictError) return { ok: false, errors: [ADMIN_ERROR_CODES.CONFLICT_COMMUNITY_ARTWORK] };
        throw error;
      }
    }

    const snapshot = await getAdminContentSnapshot();
    const existing = snapshot.products.find((product) => product.id === stringField(formData, "id"));
    const { product: parsedProduct, errors } = buildProductFromFormData(formData, { existing, snapshot });
    let product = parsedProduct;
    previousAssets = existing?.assets ?? [];
    const assetErrors = validateProductAssetSubmission(formData, product, existing);

    if (errors.length || assetErrors.length) {
      const mediaCleanupFailures = await cleanupNewMediaFromFormData(formData, storageAuthorizationToken);
      return { ok: false, errors: [...errors, ...assetErrors], ...(mediaCleanupFailures.length ? { mediaCleanupFailures } : {}) };
    }

    assertUuidSet(product.id);
    if (product.coverAssetId) {
      assertUuidSet(product.coverAssetId);
    }
    if (product.videoAssetId) {
      assertUuidSet(product.videoAssetId);
    }
    product.assets.forEach((asset) => assertUuidSet(asset.id));
    product.amazonLinks.forEach((link) => assertUuidSet(link.id));
    product.premiumCodes.forEach((code) => assertUuidSet(code.id));

    const supabase = await createClient();
    const uploadedIds = new Set(
      formData.getAll("assetId").flatMap((value, index) =>
        typeof value === "string" && formData.getAll("assetUploaded")[index] === "1"
          ? [value.trim()]
          : [],
      ),
    );
    const newAssetIds = new Set(
      product.assets
        .filter((asset) => !existing?.assets.some((previous) => previous.id === asset.id))
        .map((asset) => asset.id),
    );
    const imageAssetIdsToValidate = new Set([...newAssetIds, ...uploadedIds]);
    const validatedImageSha256ByAssetId = await assertSupabaseUploadsExist(
      product.assets.filter((asset) =>
        (product.status === "published" && asset.isActive !== false) || imageAssetIdsToValidate.has(asset.id),
      ),
      storageAuthorizationToken,
      imageAssetIdsToValidate,
    );
    await finalizeR2MediaUploads(product.assets, uploadedIds, validatedImageSha256ByAssetId);
    const revokedPublicAssetIds = await revokeR2PublicAssetsBeforeMutation({
      previousAssets,
      nextAssets: product.assets,
      status: product.status,
    });
    if (revokedPublicAssetIds.size) {
      product = {
        ...product,
        assets: product.assets.map((asset) => revokedPublicAssetIds.has(asset.id)
          ? { ...asset, storageProvider: "r2_private" as const }
          : asset),
      };
    }
    savedProduct = product;
    const usesStorageProviderMetadata =
      process.env.MEDIA_STORAGE_PROVIDER?.trim().toLowerCase() === "r2" ||
      product.assets.some((asset) => asset.storageProvider !== undefined && asset.storageProvider !== "supabase") ||
      previousAssets.some((asset) => asset.storageProvider !== undefined && asset.storageProvider !== "supabase");
    let saveResult: Awaited<ReturnType<typeof supabase.rpc>>;
    try {
      const preservePremiumCodes = formData.get("preservePremiumCodes") === "1";
      saveResult = await supabase.rpc(
        usesStorageProviderMetadata ? "save_product_with_storage_provider" : "save_product",
        {
          product_state: buildProductMutationPayload(
            // The database preserves omitted codes under its product lock.
            preservePremiumCodes ? { ...product, premiumCodes: [] } : product,
            preservePremiumCodes ? [] : formData.getAll("premiumCodeRemove").flatMap((value) =>
              typeof value === "string" && value.trim() ? [value.trim()] : [],
            ),
            formData.get(`longDescription${RICH_TEXT_EDITOR_VERSION_FIELD_SUFFIX}`) === "2",
          ),
        },
      );
    } catch (error) {
      productSaveOutcomeUnknown = true;
      throw error;
    }

    const { data, error } = saveResult;

    if (error) {
      productSaveOutcomeUnknown = !isDefinitivePostgresFailure(error);
      throw new AdminDatabaseError("product mutation", error);
    }

    if (!data || typeof data !== "object" || data.status !== "success") {
      productSaveOutcomeUnknown = true;
      throw new AdminApplicationError(ADMIN_ERROR_CODES.INTERNAL);
    }
  } catch (error) {
    let mediaCleanupFailures: Awaited<ReturnType<typeof cleanupNewMediaFromFormData>> = [];
    if (productSaveOutcomeUnknown) {
      console.error("Product save outcome is unknown; uploaded media was retained for recovery.");
    } else {
      mediaCleanupFailures = await cleanupNewMediaFromFormData(formData, storageAuthorizationToken);
    }
    return {
      ok: false,
      errors: [mapAdminError(error, "product mutation")],
      ...(mediaCleanupFailures.length ? { mediaCleanupFailures } : {}),
    };
  }

  if (!savedProduct) {
    return { ok: false, errors: [ADMIN_ERROR_CODES.INTERNAL] };
  }

  await cleanupPersistedMedia({
    previous: previousAssets,
    next: savedProduct.assets,
  });
  await reconcileR2Publication({
    assets: savedProduct.assets,
    previousAssets,
    status: savedProduct.status,
  });

  return { ok: true, id: savedProduct.id };
}

export function buildProductMutationPayload(
  product: Product,
  premiumCodeRemovals: string[] = [],
  usesRichTextV2Editor = false,
) {
  return {
    richTextEditorVersion: usesRichTextV2Editor ? "2" : null,
    id: product.id,
    slug: product.slug,
    status: product.status,
    audience: product.audience,
    productType: product.productType,
    collectionId: product.collectionId ?? null,
    coverAssetId: product.coverAssetId || null,
    videoAssetId: product.videoAssetId || null,
    reviewDelayDays: product.reviewDelayDays,
    sortOrder: product.sortOrder,
    updatedAt: product.updatedAt,
    translations: product.translations.map((translation) => ({
      locale: translation.locale,
      title: translation.title,
      shortDescription: translation.shortDescription,
      longDescription: translation.longDescription,
      seoTitle: translation.seoTitle ?? null,
      seoDescription: translation.seoDescription ?? null,
    })),
    categoryIds: product.categoryIds,
    tagIds: product.tagIds,
    assets: product.assets.map((asset) => ({
      id: asset.id,
      kind: asset.kind,
      bucket: mediaBucketForKind(asset.kind),
      path: asset.storagePath ?? asset.path,
      storageProvider: asset.storageProvider ?? "supabase",
      filename: asset.filename,
      contentType: asset.contentType,
      sizeBytes: asset.sizeBytes ?? null,
      locale: asset.locale ?? null,
      title: asset.title ?? null,
      sortOrder: asset.sortOrder,
    })),
    amazonLinks: product.amazonLinks.map((link) => ({
      id: link.id,
      market: link.market,
      url: link.url,
      isPrimary: link.isPrimary,
    })),
    premiumCodes: product.premiumCodes.map((code) => ({
      id: code.id,
      code: code.code,
      active: code.active,
    })),
    premiumCodeRemovals,
  };
}

export async function deleteProductForRequest(productId: string): Promise<AdminMutationResult> {
  return runAdminMutation("product deletion", async () => {
    if (getBackendMode() === "local") {
      const previous = getContentSnapshot().products.find((product) => product.id === productId);
      if (!previous) return { ok: false, errors: [ADMIN_ERROR_CODES.NOT_FOUND_PRODUCT] };
      if (!await beginLocalCommunityProductDeletion(productId)) {
        return { ok: false, errors: [ADMIN_ERROR_CODES.CONFLICT_COMMUNITY_ARTWORK] };
      }
      for (const artwork of previous?.readerArtworks ?? []) {
        await removeCollectionImage({ collectionId: productId, storagePath: artwork.storagePath, provider: artwork.storageProvider });
      }
      const result = deleteProduct(productId);
      if (result.ok) {
        await cleanupPersistedMedia({ previous: previous?.assets ?? [], next: [] });
      }
      return result;
    }

    const snapshot = await getAdminContentSnapshot();
    let previous = snapshot.products.find((product) => product.id === productId);
    if (!previous) {
      return { ok: false, errors: [ADMIN_ERROR_CODES.NOT_FOUND_PRODUCT] };
    }

    const supabase = await createClient();
    const { data: deletionStart, error: deletionStartError } = await supabase.rpc("community_begin_product_deletion", {
      requested_product_id: productId,
    });
    if (deletionStartError) throw new AdminDatabaseError("product deletion preflight", deletionStartError);
    const deletionState = typeof deletionStart === "object" && deletionStart !== null && "state" in deletionStart
      ? String(deletionStart.state)
      : "";
    if (deletionState === "community_references") {
      return { ok: false, errors: [ADMIN_ERROR_CODES.CONFLICT_COMMUNITY_ARTWORK] };
    }
    if (deletionState === "not_found") {
      return { ok: false, errors: [ADMIN_ERROR_CODES.NOT_FOUND_PRODUCT] };
    }
    if (deletionState !== "deleting") throw new Error("Product deletion could not be prepared.");

    const fencedSnapshot = await getAdminContentSnapshot();
    previous = fencedSnapshot.products.find((product) => product.id === productId);
    if (!previous) return { ok: false, errors: [ADMIN_ERROR_CODES.NOT_FOUND_PRODUCT] };

    const previousReaderArtworks = await listReaderArtworks(productId, true);
    for (const artwork of previousReaderArtworks) {
      await removeCollectionImage({ collectionId: productId, storagePath: artwork.storagePath, provider: artwork.storageProvider });
      if (!await deleteReaderArtwork(productId, artwork.id)) {
        throw new Error(`Reader artwork metadata cleanup failed for ${artwork.id}.`);
      }
    }

    await revokeR2PublicAssetsBeforeMutation({
      previousAssets: previous.assets,
      nextAssets: [],
      status: "archived",
    });
    await cleanupPersistedMedia({ previous: previous.assets, next: [] });
    const { data, error } = await supabase.rpc("community_finalize_product_deletion", {
      requested_product_id: productId,
    });
    if (error) throw new AdminDatabaseError("product deletion", error);
    if (data !== true) {
      return { ok: false, errors: [ADMIN_ERROR_CODES.NOT_FOUND_PRODUCT] };
    }
    return { ok: true, id: productId };
  });
}

export async function archiveProductForRequest(productId: string): Promise<AdminMutationResult> {
  return runAdminMutation("product archive", async () => {
    if (getBackendMode() === "local") {
      try {
        return await withLocalCommunityProductSave(productId, () => archiveProduct(productId));
      } catch (error) {
        if (error instanceof CommunityConflictError) return { ok: false, errors: [ADMIN_ERROR_CODES.CONFLICT_COMMUNITY_ARTWORK] };
        throw error;
      }
    }

    const snapshot = await getAdminContentSnapshot();
    const previous = snapshot.products.find((product) => product.id === productId);
    if (!previous) {
      return { ok: false, errors: [ADMIN_ERROR_CODES.NOT_FOUND_PRODUCT] };
    }

    const supabase = await createClient();
    await revokeR2PublicAssetsBeforeMutation({
      previousAssets: previous.assets,
      nextAssets: previous.assets,
      status: "archived",
    });
    const { data, error } = await supabase.rpc("archive_product", {
      requested_product_id: productId,
    });
    if (error) throw new AdminDatabaseError("product archive", error);
    if (data !== true) return { ok: false, errors: [ADMIN_ERROR_CODES.NOT_FOUND_PRODUCT] };
    return { ok: true, id: productId };
  });
}

export async function saveCategoryForRequest(formData: FormData): Promise<AdminMutationResult> {
  return runAdminMutation("category", async () => {
    if (getBackendMode() === "local") {
      return saveCategoryFromFormData(formData);
    }

    const snapshot = await getAdminContentSnapshot();
    const existing = snapshot.categories.find((category) => category.id === stringField(formData, "id"));
    const category = buildCategoryFromFormData(formData, snapshot, existing);
    const english = category.translations.find((translation) => translation.locale === "en");

    if (!english?.name) {
      return { ok: false, errors: [ADMIN_ERROR_CODES.VALIDATION_CATEGORY_NAME_REQUIRED] };
    }

    assertUuidSet(category.id);
    const supabase = await createClient();
    await run(supabase.from("categories").upsert({ id: category.id, slug: category.slug, sort_order: category.sortOrder }), "category");
    await run(supabase.from("category_translations").upsert({
      category_id: category.id,
      locale: "en",
      name: english.name,
      description: english.description ?? null,
    }, { onConflict: "category_id,locale" }), "category translation");
    return { ok: true, id: category.id };
  });
}

export async function saveCategoryImageForRequest(input: {
  categoryId: string;
  imageId: string;
  filename: string;
  contentType: string;
  bytes: Uint8Array;
}): Promise<AdminMutationResult> {
  return runAdminMutation("category image", async () => {
    const backendMode = getBackendMode();
    const authorizationToken = backendMode === "supabase" ? await getCurrentAccessToken() : undefined;
    const snapshot = await getAdminContentSnapshot();
    const existing = snapshot.categories.find((category) => category.id === input.categoryId);
    if (!existing) return { ok: false, errors: [ADMIN_ERROR_CODES.NOT_FOUND_RESOURCE] };

    const image = await storeCategoryImage({
      ...input,
      authorizationToken,
    });

    try {
      if (backendMode === "local") {
        const result = updateCategoryImageInSnapshot(input.categoryId, image);
        if (!result.ok) {
          const cleanedUp = await removeCategoryImageStorage({ categoryId: input.categoryId, image });
          return cleanedUp ? result : {
            ...result,
            cleanupDeferred: true,
            id: input.categoryId,
            cleanupImageId: image.id,
          };
        }
      } else {
        const supabase = await createClient();
        const { data, error } = await supabase
          .from("categories")
          .update(categoryImageDatabaseFields(image))
          .eq("id", input.categoryId)
          .select("id")
          .maybeSingle();
        if (error) throw new AdminDatabaseError("category image update", error);
        if (!data) {
          const cleanedUp = await cleanupCategoryImageSafely({ categoryId: input.categoryId, image, authorizationToken });
          return cleanedUp
            ? { ok: false, errors: [ADMIN_ERROR_CODES.NOT_FOUND_RESOURCE] }
            : {
              ok: false,
              errors: [ADMIN_ERROR_CODES.NOT_FOUND_RESOURCE],
              cleanupDeferred: true,
              id: input.categoryId,
              cleanupImageId: image.id,
            };
        }
      }
    } catch (error) {
      if (
        backendMode === "local" ||
        (error instanceof AdminDatabaseError && isDefinitivePostgresFailure(error.databaseError))
      ) {
        await cleanupCategoryImageSafely({ categoryId: input.categoryId, image, authorizationToken });
      }
      throw error;
    }

    const cleanupDeferred = existing.image
      ? !await cleanupCategoryImageSafely({ categoryId: input.categoryId, image: existing.image, authorizationToken })
      : false;
    return { ok: true, id: input.categoryId, categoryImage: image, cleanupDeferred };
  });
}

export async function removeCategoryImageForRequest(categoryId: string): Promise<AdminMutationResult> {
  return runAdminMutation("category image removal", async () => {
    const backendMode = getBackendMode();
    const authorizationToken = backendMode === "supabase" ? await getCurrentAccessToken() : undefined;
    const snapshot = await getAdminContentSnapshot();
    const existing = snapshot.categories.find((category) => category.id === categoryId);
    if (!existing) return { ok: false, errors: [ADMIN_ERROR_CODES.NOT_FOUND_RESOURCE] };
    if (!existing.image) return { ok: true, id: categoryId, cleanupDeferred: false };

    if (backendMode === "local") {
      const result = updateCategoryImageInSnapshot(categoryId, undefined);
      if (!result.ok) return result;
    } else {
      const supabase = await createClient();
      const { data, error } = await supabase
        .from("categories")
        .update(categoryImageDatabaseFields(null))
        .eq("id", categoryId)
        .select("id")
        .maybeSingle();
      if (error) throw new AdminDatabaseError("category image removal", error);
      if (!data) throw new AdminApplicationError(ADMIN_ERROR_CODES.NOT_FOUND_RESOURCE);
    }

    const cleanupDeferred = !await cleanupCategoryImageSafely({
      categoryId,
      image: existing.image,
      authorizationToken,
    });
    return { ok: true, id: categoryId, cleanupDeferred };
  });
}

export async function deleteCategoryForRequest(categoryId: string): Promise<AdminMutationResult> {
  return runAdminMutation("category deletion", async () => {
    const backendMode = getBackendMode();
    const authorizationToken = backendMode === "supabase" ? await getCurrentAccessToken() : undefined;
    const snapshot = await getAdminContentSnapshot();
    const category = snapshot.categories.find((entry) => entry.id === categoryId);
    if (!category) {
      return { ok: false, errors: [ADMIN_ERROR_CODES.NOT_FOUND_RESOURCE] };
    }

    if (backendMode === "local") {
      const result = deleteCategory(categoryId);
      if (!result.ok) return result;
    } else {
      const supabase = await createClient();
      await run(supabase.from("categories").delete().eq("id", categoryId), "category deletion");
    }

    const cleanupDeferred = category.image
      ? !await cleanupCategoryImageSafely({
        categoryId,
        image: category.image,
        authorizationToken,
      })
      : false;
    return { ok: true, id: categoryId, cleanupDeferred };
  });
}

export async function saveCollectionForRequest(formData: FormData): Promise<AdminMutationResult> {
  return runAdminMutation("collection", async () => {
    const backendMode = getBackendMode();
    const authorizationToken = backendMode === "supabase" ? await getCurrentAccessToken() : undefined;
    const snapshot = await getAdminContentSnapshot();
    const existing = snapshot.collections.find((collection) => collection.id === stringField(formData, "id"));
    const expectedUpdatedAt = stringField(formData, "expectedUpdatedAt");
    if (
      (existing && expectedUpdatedAt !== existing.updatedAt) ||
      (!existing && expectedUpdatedAt)
    ) {
      return { ok: false, errors: [ADMIN_ERROR_CODES.CONFLICT_DATA] };
    }
    const collection = buildCollectionFromFormData(formData, snapshot, existing);
    const errors = validateCollectionDraft(collection, snapshot.collections, collection.id);
    if (errors.length) return { ok: false, errors };

    if (
      (backendMode === "local" && collection.imagePath && collection.imageStorageProvider !== "local") ||
      (backendMode === "supabase" && collection.imagePath && collection.imageStorageProvider === "local")
    ) {
      return { ok: false, errors: [ADMIN_ERROR_CODES.VALIDATION_COLLECTION_IMAGE] };
    }

    if (collection.imagePath && collection.imageStorageProvider && collection.imagePath !== existing?.imagePath) {
      await assertCollectionImageExists({
        collectionId: collection.id,
        storagePath: collection.imagePath,
        provider: collection.imageStorageProvider,
        contentType: collection.imageContentType ?? "",
        sizeBytes: collection.imageSizeBytes ?? 0,
        authorizationToken,
      });
    }

    if (backendMode === "local") {
      const result = saveCollectionFromFormData(formData);
      if (!result.ok) return result;
      let cleanupDeferred = false;
      if (existing?.imagePath && existing.imagePath !== collection.imagePath && existing.imageStorageProvider) {
        cleanupDeferred = !await cleanupCollectionImageIfUnreferenced(existing, collection.id);
      }
      return {
        ...result,
        cleanupDeferred,
        cleanupImagePath: cleanupDeferred ? existing?.imagePath : undefined,
      };
    }

    assertUuidSet(collection.id);
    const supabase = await createClient();
    const collectionRow = {
      id: collection.id,
      name: collection.name,
      slug: collection.slug,
      image_path: collection.imagePath ?? null,
      image_storage_provider: collection.imageStorageProvider ?? null,
      image_filename: collection.imageFilename ?? null,
      image_content_type: collection.imageContentType ?? null,
      image_size_bytes: collection.imageSizeBytes ?? null,
      sort_order: collection.sortOrder,
      updated_at: collection.updatedAt,
    };
    if (existing) {
      const { data, error } = await supabase
        .from("collections")
        .update(collectionRow)
        .eq("id", collection.id)
        .eq("updated_at", expectedUpdatedAt)
        .select("id")
        .maybeSingle();
      if (error) throw new AdminDatabaseError("collection save", error);
      if (!data) return { ok: false, errors: [ADMIN_ERROR_CODES.CONFLICT_DATA] };
    } else {
      await run(supabase.from("collections").insert(collectionRow), "collection");
    }

    const cleanupDeferred = existing?.imagePath && existing.imagePath !== collection.imagePath && existing.imageStorageProvider
      ? !await cleanupCollectionImageIfUnreferenced(existing, collection.id, authorizationToken)
      : false;
    return {
      ok: true,
      id: collection.id,
      cleanupDeferred,
      cleanupImagePath: cleanupDeferred ? existing?.imagePath : undefined,
    };
  });
}

export async function deleteCollectionForRequest(
  collectionId: string,
  expectedUpdatedAt: string,
): Promise<AdminMutationResult> {
  return runAdminMutation("collection deletion", async () => {
    const snapshot = await getAdminContentSnapshot();
    const existing = snapshot.collections.find((collection) => collection.id === collectionId);
    if (!existing) return { ok: false, errors: [ADMIN_ERROR_CODES.NOT_FOUND_RESOURCE] };
    if (expectedUpdatedAt !== existing.updatedAt) {
      return { ok: false, errors: [ADMIN_ERROR_CODES.CONFLICT_DATA] };
    }

    const backendMode = getBackendMode();
    const authorizationToken = backendMode === "supabase" ? await getCurrentAccessToken() : undefined;
    if (backendMode === "local") {
      const result = deleteCollection(collectionId, expectedUpdatedAt);
      if (result.ok && existing.imagePath && existing.imageStorageProvider) {
        const cleanupDeferred = !await cleanupCollectionImageIfUnreferenced(existing, collectionId);
        return {
          ...result,
          cleanupDeferred,
          cleanupImagePath: cleanupDeferred ? existing.imagePath : undefined,
        };
      }
      return result;
    }

    const supabase = await createClient();
    const { data, error } = await supabase
      .from("collections")
      .delete()
      .eq("id", collectionId)
      .eq("updated_at", expectedUpdatedAt)
      .select("id")
      .maybeSingle();
    if (error) throw new AdminDatabaseError("collection deletion", error);
    if (!data) return { ok: false, errors: [ADMIN_ERROR_CODES.CONFLICT_DATA] };
    const cleanupDeferred = existing.imagePath && existing.imageStorageProvider
      ? !await cleanupCollectionImageIfUnreferenced(existing, collectionId, authorizationToken)
      : false;
    return {
      ok: true,
      id: collectionId,
      cleanupDeferred,
      cleanupImagePath: cleanupDeferred ? existing.imagePath : undefined,
    };
  });
}

export async function saveTagForRequest(formData: FormData): Promise<AdminMutationResult> {
  return runAdminMutation("tag", async () => {
    if (getBackendMode() === "local") {
      return saveTagFromFormData(formData);
    }

    const snapshot = await getAdminContentSnapshot();
    const existing = snapshot.tags.find((tag) => tag.id === stringField(formData, "id"));
    const tag = buildTagFromFormData(formData, snapshot, existing);
    const english = tag.translations.find((translation) => translation.locale === "en");

    if (!english?.name) {
      return { ok: false, errors: [ADMIN_ERROR_CODES.VALIDATION_TAG_NAME_REQUIRED] };
    }

    assertUuidSet(tag.id);
    const supabase = await createClient();
    await run(supabase.from("tags").upsert({ id: tag.id, slug: tag.slug }), "tag");
    await run(supabase.from("tag_translations").upsert({
      tag_id: tag.id,
      locale: "en",
      name: english.name,
      description: english.description ?? null,
    }, { onConflict: "tag_id,locale" }), "tag translation");
    return { ok: true, id: tag.id };
  });
}

export async function deleteTagForRequest(tagId: string): Promise<AdminMutationResult> {
  return runAdminMutation("tag deletion", async () => {
    if (getBackendMode() === "local") {
      return deleteTag(tagId);
    }

    const snapshot = await getAdminContentSnapshot();
    if (!snapshot.tags.some((tag) => tag.id === tagId)) {
      return { ok: false, errors: [ADMIN_ERROR_CODES.NOT_FOUND_RESOURCE] };
    }

    const supabase = await createClient();
    await run(supabase.from("tags").delete().eq("id", tagId), "tag deletion");
    return { ok: true, id: tagId };
  });
}

export async function savePagesForRequest(
  formData: FormData,
  slug: "privacy" | "terms",
): Promise<AdminMutationResult> {
  return runAdminMutation("static page", async () => {
    if (getBackendMode() === "local") {
      return saveStaticPagesFromFormData(formData, slug);
    }

    const snapshot = await getAdminContentSnapshot();
    const existingBody = snapshot.staticPages.find((page) => page.slug === slug && page.locale === "en")?.body ?? "";
    if (blocksStaleRichTextWrite(formData, "body", existingBody)) {
      return { ok: false, errors: [ADMIN_ERROR_CODES.RICH_TEXT_CLIENT_OUTDATED] };
    }
    const { pages } = buildStaticPagesFromFormData(formData, snapshot, slug);
    const supabase = await createClient();

    for (const page of pages) {
      const pageId = isUuid(page.id) ? page.id : randomUUID();
      const previousPage = snapshot.staticPages.find((record) =>
        record.slug === page.slug && record.locale === page.locale,
      );
      const pagePayload = {
        id: pageId,
        slug: page.slug,
        locale: page.locale,
        title: page.title,
        body: page.body,
        updated_at: page.updatedAt,
      };

      if (
        formData.get(`body${RICH_TEXT_EDITOR_VERSION_FIELD_SUFFIX}`) !== "2" &&
        previousPage
      ) {
        const { data, error } = await supabase
          .from("static_pages")
          .update(pagePayload)
          .eq("id", pageId)
          .eq("body", previousPage.body)
          .select("id")
          .maybeSingle();

        if (error) {
          throw new AdminDatabaseError("static page", error);
        }
        if (!data) {
          return { ok: false, errors: [ADMIN_ERROR_CODES.RICH_TEXT_CLIENT_OUTDATED] };
        }
        continue;
      }

      await run(
        supabase.from("static_pages").upsert(pagePayload, { onConflict: "slug,locale" }),
        "static page",
      );
    }

    return { ok: true, id: slug };
  });
}

export async function saveCatalogSettingsForRequest(
  desktopColumns: CatalogDesktopColumns,
): Promise<AdminMutationResult> {
  return runAdminMutation("catalog settings", async () => {
    if (getBackendMode() === "local") {
      const snapshot = getContentSnapshot();
      saveContentSnapshot({
        ...snapshot,
        catalogSettings: { desktopColumns },
      });

      return { ok: true, id: "global" };
    }

    const supabase = await createClient();
    const { data, error } = await supabase
      .from("catalog_settings")
      .update({ desktop_columns: desktopColumns })
      .eq("id", "global")
      .select("id")
      .maybeSingle();

    if (error) {
      throw new AdminDatabaseError("catalog settings", error);
    }

    return data
      ? { ok: true, id: "global" }
      : { ok: false, errors: [ADMIN_ERROR_CODES.NOT_FOUND_RESOURCE] };
  });
}

export async function saveAboutPageSettingsForRequest(
  formData: FormData,
): Promise<AdminMutationResult> {
  return runAdminMutation("About page settings", async () => {
    const settings = parseAboutPageSettingsFormData(formData);
    if (!settings || hasDuplicateAboutProductIds(settings)) {
      return { ok: false, errors: [ADMIN_ERROR_CODES.VALIDATION_INVALID_INPUT] };
    }

    if (getBackendMode() === "local") {
      const snapshot = getContentSnapshot();
      if (blocksStaleRichTextWrite(
        formData,
        "aboutIntro",
        snapshot.aboutPageSettings.intro,
      )) {
        return { ok: false, errors: [ADMIN_ERROR_CODES.RICH_TEXT_CLIENT_OUTDATED] };
      }
      const validationError = validateAboutPageProductSelections(
        settings,
        snapshot.products,
        snapshot.aboutPageSettings,
      );

      if (validationError) {
        return { ok: false, errors: [validationError] };
      }

      saveContentSnapshot({ ...snapshot, aboutPageSettings: settings });
      return { ok: true, id: "global" };
    }

    const supabase = await createClient();
    const { data: existingRow, error: readError } = await supabase
      .from("catalog_settings")
      .select("about_intro, favorite_coloring_book_ids, favorite_picture_book_ids")
      .eq("id", "global")
      .maybeSingle();

    if (readError) {
      throw new AdminDatabaseError("About page settings read", readError);
    }

    if (!existingRow) {
      return { ok: false, errors: [ADMIN_ERROR_CODES.NOT_FOUND_RESOURCE] };
    }

    const existingSettings = normalizeAboutPageSettings({
      intro: existingRow.about_intro,
      favoriteColoringBookIds: existingRow.favorite_coloring_book_ids,
      favoritePictureBookIds: existingRow.favorite_picture_book_ids,
    });
    const usesRichTextV2Editor =
      formData.get(`aboutIntro${RICH_TEXT_EDITOR_VERSION_FIELD_SUFFIX}`) === "2";
    if (blocksStaleRichTextWrite(formData, "aboutIntro", existingSettings.intro)) {
      return { ok: false, errors: [ADMIN_ERROR_CODES.RICH_TEXT_CLIENT_OUTDATED] };
    }
    const selectedIds = getAboutProductIds(settings);
    const products = selectedIds.length
      ? await loadAboutProducts(supabase, selectedIds)
      : [];
    const validationError = validateAboutPageProductSelections(
      settings,
      products,
      existingSettings,
    );

    if (validationError) {
      return { ok: false, errors: [validationError] };
    }

    let updateQuery = supabase
      .from("catalog_settings")
      .update({
        about_intro: settings.intro,
        favorite_coloring_book_ids: settings.favoriteColoringBookIds,
        favorite_picture_book_ids: settings.favoritePictureBookIds,
      })
      .eq("id", "global");

    if (!usesRichTextV2Editor) {
      updateQuery = updateQuery.eq("about_intro", existingSettings.intro);
    }

    const { data, error } = await updateQuery.select("id").maybeSingle();

    if (error) {
      throw new AdminDatabaseError("About page settings", error);
    }

    return data
      ? { ok: true, id: "global" }
      : {
          ok: false,
          errors: [usesRichTextV2Editor
            ? ADMIN_ERROR_CODES.NOT_FOUND_RESOURCE
            : ADMIN_ERROR_CODES.RICH_TEXT_CLIENT_OUTDATED],
        };
  });
}

async function loadAboutProducts(
  supabase: Awaited<ReturnType<typeof createClient>>,
  productIds: string[],
): Promise<Array<Pick<Product, "id" | "productType" | "status">>> {
  const { data, error } = await supabase
    .from("products")
    .select("id, product_type, status")
    .in("id", productIds);

  if (error) {
    throw new AdminDatabaseError("About page products", error);
  }

  return (data ?? []).map((row) => ({
    id: row.id,
    productType: row.product_type,
    status: row.status,
  }));
}

function getAboutProductIds(settings: AboutPageSettings) {
  return Array.from(new Set([
    ...settings.favoriteColoringBookIds,
    ...settings.favoritePictureBookIds,
  ].filter(Boolean)));
}

function validateAboutPageProductSelections(
  settings: AboutPageSettings,
  products: readonly Pick<Product, "id" | "productType" | "status">[],
  existingSettings: AboutPageSettings,
) {
  if (hasDuplicateAboutProductIds(settings)) {
    return ADMIN_ERROR_CODES.VALIDATION_INVALID_INPUT;
  }

  const productsById = new Map(products.map((product) => [product.id, product]));
  const previousColoringBookIds = new Set(existingSettings.favoriteColoringBookIds.filter(Boolean));
  const previousPictureBookIds = new Set(existingSettings.favoritePictureBookIds.filter(Boolean));
  const selections = [
    ...settings.favoriteColoringBookIds.map((id) => [id, "coloring-book"] as const),
    ...settings.favoritePictureBookIds.map((id) => [id, "picture-book"] as const),
  ];

  for (const [id, expectedType] of selections) {
    if (!id) continue;
    const previouslySelected = expectedType === "coloring-book"
      ? previousColoringBookIds.has(id)
      : previousPictureBookIds.has(id);
    const product = productsById.get(id);
    if (product && product.productType !== expectedType && !previouslySelected) {
      return ADMIN_ERROR_CODES.VALIDATION_INVALID_INPUT;
    }
    if (product && product.status !== "published" && !previouslySelected) {
      return ADMIN_ERROR_CODES.VALIDATION_INVALID_INPUT;
    }
    if (!product && !previouslySelected) {
      return ADMIN_ERROR_CODES.VALIDATION_INVALID_INPUT;
    }
  }

  return null;
}

export async function savePageForRequest(formData: FormData): Promise<AdminMutationResult> {
  return runAdminMutation("static page", async () => {
    if (getBackendMode() === "local") {
      return saveStaticPageFromFormData(formData);
    }

    const slug = stringField(formData, "slug");
    if (slug !== "privacy" && slug !== "terms") {
      return { ok: false, errors: [ADMIN_ERROR_CODES.VALIDATION_PAGE_SLUG] };
    }

    return savePagesForRequest(formData, slug);
  });
}

async function run(query: PromiseLike<{ error: DatabaseErrorLike | null }>, label: string) {
  const { error } = await query;

  if (error) {
    throw new AdminDatabaseError(label, error);
  }
}

async function cleanupCollectionImageIfUnreferenced(
  collection: Collection,
  excludedCollectionId: string,
  authorizationToken?: string | null,
): Promise<boolean> {
  if (!collection.imagePath || !collection.imageStorageProvider) return true;

  try {
    if (collection.imageStorageProvider === "local") {
      const referenced = getContentSnapshot().collections.some((item) =>
        item.id !== excludedCollectionId && item.imagePath === collection.imagePath,
      );
      if (referenced) return true;
    } else {
      const supabase = await createClient();
      const { data, error } = await supabase
        .from("collections")
        .select("id")
        .eq("image_path", collection.imagePath)
        .neq("id", excludedCollectionId)
        .limit(1);
      if (error) throw new AdminDatabaseError("collection image reference check", error);
      if (data?.length) return true;
    }

    await removeCollectionImage({
      collectionId: collection.id,
      storagePath: collection.imagePath,
      provider: collection.imageStorageProvider,
      authorizationToken,
    });
    return true;
  } catch (error) {
    console.error("Collection image cleanup was deferred.", error);
    return false;
  }
}

export async function assertSupabaseUploadsExist(
  assets: Product["assets"],
  storageAuthorizationToken?: string | null,
  imageAssetIdsToValidate: ReadonlySet<string> = new Set(),
): Promise<Map<string, string>> {
  const validatedImageSha256ByAssetId = new Map<string, string>();
  if (!assets.length) return validatedImageSha256ByAssetId;

  const storage = createServiceRoleClient({
    storageAuthorizationToken: storageAuthorizationToken ?? undefined,
  }).storage;

  for (const asset of assets) {
    const storagePath = asset.storagePath ?? asset.path;
    if (!storagePath.startsWith("products/")) continue;

    const expectedPrefix = `products/${asset.productId}/${asset.kind}/`;
    if (!storagePath.startsWith(expectedPrefix)) {
      throw new AdminApplicationError(ADMIN_ERROR_CODES.VALIDATION_ASSET_PATH);
    }

    const provider = asset.storageProvider;
    if (
      !imageAssetIdsToValidate.has(asset.id) &&
      (provider === "r2_private" || provider === "r2_public" ||
        provider === "r2_public_pending" || provider === "r2_public_revoking")
    ) {
      const object = await assertR2PrivateObject(storagePath, asset.sizeBytes);
      if (object.ContentType !== asset.contentType) {
        throw new AdminApplicationError(ADMIN_ERROR_CODES.VALIDATION_ASSET_FILE);
      }
      continue;
    }

    const bucket = storage.from(mediaBucketForKind(asset.kind));
    const { data, error } = await bucket.exists(storagePath);

    if (error) {
      throw new AdminDatabaseError("asset upload lookup", error);
    }

    if (data !== true) {
      throw new AdminApplicationError(ADMIN_ERROR_CODES.NOT_FOUND_ASSET_UPLOAD);
    }

    if (
      !imageAssetIdsToValidate.has(asset.id) ||
      (asset.kind !== "cover" && asset.kind !== "gallery")
    ) continue;

    const expectedUploadPrefix = `products/${asset.productId}/${asset.kind}/${asset.id}-`;
    if (!storagePath.startsWith(expectedUploadPrefix)) {
      throw new AdminApplicationError(ADMIN_ERROR_CODES.VALIDATION_ASSET_PATH);
    }

    const metadataValidation = validateMediaFile(asset.kind, {
      name: asset.filename,
      size: asset.sizeBytes ?? 0,
      type: asset.contentType,
    });
    if (!metadataValidation.ok) {
      throw new AdminApplicationError(ADMIN_ERROR_CODES.VALIDATION_ASSET_FILE);
    }

    const { data: fileInfo, error: infoError } = await bucket.info(storagePath);
    if (infoError) {
      throw new AdminDatabaseError("asset image metadata", infoError);
    }
    const storageContentType = fileInfo?.contentType ?? fileInfo?.metadata?.mimetype;
    if (
      !fileInfo ||
      !Number.isSafeInteger(fileInfo.size) ||
      fileInfo.size !== asset.sizeBytes ||
      storageContentType !== asset.contentType
    ) {
      throw new AdminApplicationError(ADMIN_ERROR_CODES.VALIDATION_ASSET_FILE);
    }
    const storageFileValidation = validateMediaFile(asset.kind, {
      name: asset.filename,
      size: fileInfo.size ?? 0,
      type: storageContentType,
    });
    if (!storageFileValidation.ok) {
      throw new AdminApplicationError(ADMIN_ERROR_CODES.VALIDATION_ASSET_FILE);
    }

    const { data: file, error: downloadError } = await bucket.download(storagePath);
    if (downloadError) {
      throw new AdminDatabaseError("asset image validation", downloadError);
    }
    if (!file) {
      throw new AdminApplicationError(ADMIN_ERROR_CODES.NOT_FOUND_ASSET_UPLOAD);
    }

    if (!Number.isSafeInteger(file.size) || asset.sizeBytes !== file.size) {
      throw new AdminApplicationError(ADMIN_ERROR_CODES.VALIDATION_ASSET_FILE);
    }
    const downloadedFileValidation = validateMediaFile(asset.kind, {
      name: asset.filename,
      size: file.size,
      type: asset.contentType,
    });
    if (!downloadedFileValidation.ok) {
      throw new AdminApplicationError(ADMIN_ERROR_CODES.VALIDATION_ASSET_FILE);
    }

    const bytes = new Uint8Array(await file.arrayBuffer());

    const imageValidation = await validateImageUploadBytes({
      kind: asset.kind,
      filename: asset.filename,
      expectedContentType: asset.contentType,
      bytes,
    });
    if (!imageValidation.ok) {
      throw new AdminApplicationError(imageValidation.errorCode);
    }
    validatedImageSha256ByAssetId.set(asset.id, createHash("sha256").update(bytes).digest("hex"));
  }
  return validatedImageSha256ByAssetId;
}

function isDefinitivePostgresFailure(error: DatabaseErrorLike) {
  if (typeof error.code !== "string" || !/^[0-9A-Z]{5}$/.test(error.code)) {
    return false;
  }

  // Connection exceptions and SQLSTATE 40003 can leave a committed write's
  // outcome unknown. Keep uploaded media until a later reconciliation proves
  // whether the product row references it.
  return !error.code.startsWith("08") && error.code !== "40003";
}

function categoryImageDatabaseFields(image: CategoryImage | null) {
  return {
    image_asset_id: image?.id ?? null,
    image_storage_path: image?.storagePath ?? null,
    image_storage_provider: image?.storageProvider ?? null,
    image_filename: image?.filename ?? null,
    image_content_type: image?.contentType ?? null,
    image_size_bytes: image?.sizeBytes ?? null,
  };
}

async function cleanupCategoryImageSafely(input: {
  categoryId: string;
  image: CategoryImage;
  authorizationToken?: string | null;
}) {
  try {
    return await removeCategoryImageStorage(input);
  } catch (error) {
    console.error("Nie udało się posprzątać obrazu kategorii; wymaga kontrolowanego sprzątania.", {
      categoryId: input.categoryId,
      imageId: input.image.id,
      error: error instanceof Error ? error.message : "unknown",
    });
    return false;
  }
}

function stringField(formData: FormData, key: string) {
  const values = formData.getAll(key);

  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index];

    if (typeof value === "string") {
      return value.trim();
    }
  }

  return "";
}

function assertUuidSet(value: string) {
  if (!isUuid(value)) {
    throw new AdminApplicationError(ADMIN_ERROR_CODES.VALIDATION_INVALID_INPUT);
  }
}

async function runAdminMutation(
  operation: string,
  mutation: () => Promise<AdminMutationResult>,
): Promise<AdminMutationResult> {
  try {
    return await mutation();
  } catch (error) {
    return { ok: false, errors: [mapAdminError(error, operation)] };
  }
}

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
