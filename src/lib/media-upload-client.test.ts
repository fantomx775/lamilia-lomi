import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  tusOptions: undefined as { onProgress?: (sent: number, total: number) => void; onSuccess?: () => void; fingerprint?: (file: File) => Promise<string> } | undefined,
  tusStartCompletes: true,
  tusAbort: vi.fn(),
}));

vi.mock("tus-js-client", () => ({
  Upload: class {
    url: string | null = null;
    constructor(_file: File, options: typeof mocks.tusOptions) {
      mocks.tusOptions = options;
    }

    findPreviousUploads() {
      return Promise.resolve([]);
    }

    start() {
      mocks.events.push("supabase:start");
      this.url = "https://storage.test/upload/partial";
      if (!mocks.tusStartCompletes) return;
      mocks.tusOptions?.onProgress?.(10, 10);
      mocks.tusOptions?.onSuccess?.();
    }

    abort(terminate?: boolean) {
      mocks.tusAbort(terminate);
      return new Promise<void>(() => {});
    }
  },
}));

vi.mock("./supabase/client", () => ({
  createClient: () => ({ auth: { getSession: vi.fn().mockResolvedValue({ data: { session: { access_token: "session" } }, error: null }) } }),
  getClientPublicEnv: () => ({ supabasePublishableKey: "publishable" }),
}));

import { getMediaErrorMessage, getMediaUploadErrorMessage, uploadMedia } from "./media-upload-client";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("media upload error handling", () => {
  it("hides raw TUS and Storage details from users", () => {
    const error = new Error(
      "tus: unexpected response while creating upload, response code: 400, response text: Invalid key: products/example/gallery/Zdjęcie cyfrowe 1.webp",
    );

    expect(getMediaUploadErrorMessage(error)).toBe("Nie udało się przesłać pliku. Spróbuj ponownie.");
    expect(getMediaUploadErrorMessage(error)).not.toContain("tus:");
    expect(getMediaUploadErrorMessage(error)).not.toContain("Invalid key");
  });

  it("maps expired upload authorization to a session message", () => {
    const error = Object.assign(new Error("request failed"), {
      originalResponse: { getStatus: () => 401 },
    });

    expect(getMediaUploadErrorMessage(error)).toBe("Sesja administratora wygasła. Zaloguj się ponownie.");
  });

  it("keeps a separate fallback for failed cleanup", () => {
    expect(getMediaErrorMessage(new Error("storage failure"), "Nie udało się usunąć pliku. Spróbuj ponownie.")).toBe(
      "Nie udało się usunąć pliku. Spróbuj ponownie.",
    );
  });

  it("refuses an already cancelled operation before any transfer", async () => {
    const controller = new AbortController();
    controller.abort();
    const progress = vi.fn();
    await expect(uploadMedia(new File(["file"], "cover.jpg"), { driver: "supabase-tus", endpoint: "http://localhost/upload", token: "local", bucket: "test", path: "owned" }, "image/jpeg", progress, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(progress).not.toHaveBeenCalled();
  });

  it("aborts an in-flight R2 transfer before starting its mirror", async () => {
    mocks.events = [];
    let requestCreated = false;
    class TestXMLHttpRequest {
      upload = {};
      onabort?: () => void;
      constructor() { requestCreated = true; }
      open() {}
      setRequestHeader() {}
      send() { mocks.events.push("r2:start"); }
      abort() { mocks.events.push("r2:abort"); this.onabort?.(); }
    }
    vi.stubGlobal("XMLHttpRequest", TestXMLHttpRequest);
    const controller = new AbortController();
    const transfer = uploadMedia(new File(["file"], "cover.jpg"), { driver: "r2-mirrored", r2: { url: "http://localhost/upload", headers: {} },
      supabase: { driver: "supabase-tus", endpoint: "http://localhost/mirror", token: "local", bucket: "test", path: "owned" } }, "image/jpeg", vi.fn(), controller.signal);
    expect(requestCreated).toBe(true);
    controller.abort();
    await expect(transfer).rejects.toThrow("cancelled");
    expect(mocks.events).toEqual(["r2:start", "r2:abort"]);
  });

  it("uploads R2 first and then the retained Supabase mirror", async () => {
    mocks.events = [];
    const progress: number[] = [];
    class TestXMLHttpRequest {
      status = 0;
      upload: { onprogress?: (event: ProgressEvent) => void } = {};
      onload?: () => void;
      onerror?: () => void;
      onabort?: () => void;
      headers: Record<string, string> = {};

      open(method: string) {
        expect(method).toBe("PUT");
      }

      setRequestHeader(name: string, value: string) {
        this.headers[name] = value;
      }

      send(file: File) {
        expect(file.name).toBe("cover.jpg");
        expect(this.headers["Content-Type"]).toBe("image/jpeg");
        mocks.events.push("r2:start");
        this.upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 10 } as ProgressEvent);
        this.status = 200;
        this.onload?.();
        mocks.events.push("r2:complete");
      }
    }
    vi.stubGlobal("XMLHttpRequest", TestXMLHttpRequest);

    await uploadMedia(
      new File(["image"], "cover.jpg", { type: "image/jpeg" }),
      {
        driver: "r2-mirrored",
        r2: { url: "https://r2.example/signed-put", headers: { "Content-Type": "image/jpeg" } },
        supabase: {
          driver: "supabase-tus",
          endpoint: "https://project.storage.supabase.co/upload/resumable",
          token: "signed-token",
          bucket: "public-media",
          path: "products/product-id/cover/asset-cover.jpg",
        },
      },
      "image/jpeg",
      (value) => progress.push(value),
    );

    expect(mocks.events).toEqual(["r2:start", "r2:complete", "supabase:start"]);
    expect(progress).toEqual([25, 100]);
  });
});

describe("Supabase TUS target identity", () => {
  const target = (path: string) => ({
    driver: "supabase-tus" as const,
    endpoint: "https://project.storage.supabase.co/upload/resumable",
    token: "local-signature",
    bucket: "public-media",
    path,
  });

  it("scopes resume fingerprints to the exact endpoint, bucket, object path, and file", async () => {
    const file = new File(["image"], "okładka.jpg", { type: "image/jpeg", lastModified: 1234 });
    const firstTarget = target("products/p1/cover/asset-a.jpg");
    const secondTarget = target("products/p1/cover/asset-b.jpg");

    await uploadMedia(file, firstTarget, "image/jpeg", vi.fn());
    const firstFingerprint = await mocks.tusOptions!.fingerprint!(file);
    await uploadMedia(file, secondTarget, "image/jpeg", vi.fn());
    const secondFingerprint = await mocks.tusOptions!.fingerprint!(file);

    expect(firstFingerprint).not.toBe(secondFingerprint);
    expect(JSON.parse(firstFingerprint)).toEqual([
      "lamilia-supabase-tus-v1",
      firstTarget.endpoint,
      firstTarget.bucket,
      firstTarget.path,
      file.name,
      file.type,
      file.size,
      file.lastModified,
    ]);
  });

  it("terminates and forgets a cancelled partial TUS resource without waiting on cleanup", async () => {
    mocks.events = [];
    mocks.tusAbort.mockReset();
    mocks.tusStartCompletes = false;
    const controller = new AbortController();
    const transfer = uploadMedia(new File(["large"], "video.mp4", { type: "video/mp4" }), target("products/p1/video/asset-a.mp4"), "video/mp4", vi.fn(), controller.signal);

    await vi.waitFor(() => expect(mocks.events).toContain("supabase:start"));
    controller.abort();
    await expect(transfer).rejects.toMatchObject({ name: "AbortError" });
    expect(mocks.tusAbort).toHaveBeenCalledWith(true);
    mocks.tusStartCompletes = true;
  });
});
