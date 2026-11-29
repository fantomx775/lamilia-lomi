/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ProductVideoPreview } from "@/components/product-video-preview";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("ProductVideoPreview", () => {
  it("shows an optimized product cover as a native poster and keeps the video controls", () => {
    const id = "ada86552-da0a-4ea4-acbc-a5a06a04d1b0";
    const markup = renderToStaticMarkup(
      <ProductVideoPreview
        video={{
          path: "/api/media/asset-video",
          title: "Flipthrough preview",
          contentType: "video/mp4",
        }}
        poster={`/api/media/${id}?v=${id}`}
      />,
    );

    expect(markup).toContain("<video");
    expect(markup).toContain(`poster="/_next/image?url=%2Fapi%2Fmedia%2F${id}%3Fv%3D${id}`);
    expect(markup).toContain('controls=""');
    expect(markup).toContain('preload="none"');
    expect(markup).toContain('playsInline=""');
    expect(markup).toContain('aria-label="Flipthrough preview"');
    expect(markup).not.toContain("Flip-through · 8 sec");
    expect(markup).not.toContain("Public flipthrough video");
  });

  it("keeps unversioned media posters on the access-checked route", () => {
    const markup = renderToStaticMarkup(
      <ProductVideoPreview
        video={{ path: "/api/media/asset-video", contentType: "video/mp4" }}
        poster="/api/media/product-cover"
      />,
    );

    expect(markup).toContain('poster="/api/media/product-cover"');
  });

  it("does not render an empty player for a non-video placeholder asset", () => {
    const markup = renderToStaticMarkup(
      <ProductVideoPreview
        video={{
          path: "/assets/video/flipthrough-placeholder.svg",
          title: "Flipthrough preview",
          contentType: "image/svg+xml",
        }}
        poster="/assets/covers/cover-placeholder.svg"
      />,
    );

    expect(markup).not.toContain("<video");
    expect(markup).toBe("");
    expect(markup).not.toContain("Public flipthrough video");
  });

  it("keeps one Retry deadline across loading-to-waiting transitions", async () => {
    vi.useFakeTimers();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => new Promise<void>(() => {}));
    render(<ProductVideoPreview video={{ path: "/api/media/asset-video", title: "Flipthrough", contentType: "video/mp4" }} poster="/assets/cover.jpg" />);
    const video = document.querySelector("video")!;
    fireEvent.click(screen.getByTestId("product-video-play"));
    fireEvent.play(video);
    fireEvent.playing(video);
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    fireEvent.waiting(video);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(screen.getByRole("button", { name: "Retry video" })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("taking longer than usual");
    fireEvent.stalled(video);
    fireEvent.waiting(video);
    expect(screen.getByRole("button", { name: "Retry video" })).toBeVisible();
  });

  it("re-primes one ready, unpaused, non-advancing native playback without moving the Retry deadline", async () => {
    vi.useFakeTimers();
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    render(<ProductVideoPreview video={{ path: "/api/media/asset-video", contentType: "video/mp4" }} poster="/assets/cover.jpg" />);
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    Object.defineProperty(video, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_CURRENT_DATA });
    Object.defineProperty(video, "buffered", { configurable: true, value: { length: 1, start: () => 0, end: () => 5 } });
    fireEvent.click(screen.getByTestId("product-video-play"));
    fireEvent.play(video);

    await act(async () => { await vi.advanceTimersByTimeAsync(1_999); });
    expect(play).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Retry video" })).not.toBeInTheDocument();

    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(play).toHaveBeenCalledTimes(2);
    expect(pause).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Retry video" })).not.toBeInTheDocument();
    fireEvent.playing(video);
    await act(async () => { await vi.advanceTimersByTimeAsync(18_000); });
    expect(screen.getByRole("button", { name: "Retry video" })).toBeVisible();
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(play).toHaveBeenCalledTimes(2);
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["paused", (video: HTMLVideoElement) => Object.defineProperty(video, "paused", { configurable: true, value: true })],
    ["seeking", (video: HTMLVideoElement) => Object.defineProperty(video, "seeking", { configurable: true, value: true })],
    ["not ready", (video: HTMLVideoElement) => Object.defineProperty(video, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_METADATA })],
    ["not buffered ahead", (video: HTMLVideoElement) => Object.defineProperty(video, "buffered", { configurable: true, value: { length: 0 } })],
    ["already advanced", (video: HTMLVideoElement) => Object.defineProperty(video, "currentTime", { configurable: true, value: 0.2 })],
  ])("does not re-prime native playback when it is %s", async (_condition, setCondition) => {
    vi.useFakeTimers();
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    render(<ProductVideoPreview video={{ path: "/api/media/asset-video", contentType: "video/mp4" }} poster="/assets/cover.jpg" />);
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    Object.defineProperty(video, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_FUTURE_DATA });
    Object.defineProperty(video, "buffered", { configurable: true, value: { length: 1, start: () => 0, end: () => 5 } });
    fireEvent.click(screen.getByTestId("product-video-play"));
    fireEvent.play(video);
    fireEvent.playing(video);
    setCondition(video);

    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(play).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();
  });

  it("arms the one native re-prime when readiness arrives after the first play event", async () => {
    vi.useFakeTimers();
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    render(<ProductVideoPreview video={{ path: "/api/media/asset-video", contentType: "video/mp4" }} poster="/assets/cover.jpg" />);
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    Object.defineProperty(video, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_METADATA });
    Object.defineProperty(video, "buffered", { configurable: true, value: { length: 1, start: () => 0, end: () => 5 } });
    fireEvent.click(screen.getByTestId("product-video-play"));
    fireEvent.play(video);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(play).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();

    Object.defineProperty(video, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_CURRENT_DATA });
    fireEvent.canPlay(video);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(play).toHaveBeenCalledTimes(2);
    expect(pause).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["forward", 0, 1],
    ["backward", 2, 1],
  ])("re-arms the single native re-prime after an active %s seek without moving the deadline", async (_direction, start, target) => {
    vi.useFakeTimers();
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    render(<ProductVideoPreview video={{ path: "/api/media/asset-video", contentType: "video/mp4" }} poster="/assets/cover.jpg" />);
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    Object.defineProperty(video, "currentTime", { configurable: true, value: start });
    Object.defineProperty(video, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_CURRENT_DATA });
    Object.defineProperty(video, "buffered", { configurable: true, value: { length: 1, start: () => 0, end: () => 5 } });
    fireEvent.click(screen.getByTestId("product-video-play"));
    fireEvent.play(video);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    fireEvent.seeking(video);
    Object.defineProperty(video, "currentTime", { configurable: true, value: target });
    fireEvent.seeked(video);

    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(play).toHaveBeenCalledTimes(1);
    expect(pause).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(play).toHaveBeenCalledTimes(2);
    expect(pause).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(17_000); });
    expect(screen.getByRole("button", { name: "Retry video" })).toBeVisible();
  });

  it("treats the reprime-induced original-play AbortError as the same attempt", async () => {
    vi.useFakeTimers();
    let rejectOriginal!: (error: unknown) => void;
    const play = vi.spyOn(HTMLMediaElement.prototype, "play")
      .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectOriginal = reject; }))
      .mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    render(<ProductVideoPreview video={{ path: "/api/media/asset-video", contentType: "video/mp4" }} poster="/assets/cover.jpg" />);
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    Object.defineProperty(video, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_FUTURE_DATA });
    Object.defineProperty(video, "buffered", { configurable: true, value: { length: 1, start: () => 0, end: () => 5 } });
    fireEvent.click(screen.getByTestId("product-video-play"));
    fireEvent.play(video);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(play).toHaveBeenCalledTimes(2);

    await act(async () => { rejectOriginal(new DOMException("Interrupted by internal reprime", "AbortError")); });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Preparing video");
    await act(async () => { await vi.advanceTimersByTimeAsync(18_000); });
    expect(screen.getByRole("button", { name: "Retry video" })).toBeVisible();
  });

  it("keeps the original deadline and Retry state when the automatic reprise is rejected", async () => {
    vi.useFakeTimers();
    const play = vi.spyOn(HTMLMediaElement.prototype, "play")
      .mockResolvedValueOnce()
      .mockRejectedValueOnce(new DOMException("Automatic playback denied", "NotAllowedError"));
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    render(<ProductVideoPreview video={{ path: "/api/media/asset-video", contentType: "video/mp4" }} poster="/assets/cover.jpg" />);
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    Object.defineProperty(video, "readyState", { configurable: true, value: HTMLMediaElement.HAVE_FUTURE_DATA });
    Object.defineProperty(video, "buffered", { configurable: true, value: { length: 1, start: () => 0, end: () => 5 } });
    fireEvent.click(screen.getByTestId("product-video-play"));
    fireEvent.play(video);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(play).toHaveBeenCalledTimes(2);

    Object.defineProperty(video, "paused", { configurable: true, value: true });
    fireEvent.pause(video);
    await act(async () => { await vi.advanceTimersByTimeAsync(18_000); });
    expect(screen.getByRole("button", { name: "Retry video" })).toBeVisible();
  });

  it("starts the Retry deadline for native play events that bypass the custom Play button", async () => {
    vi.useFakeTimers();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => new Promise<void>(() => {}));
    render(<ProductVideoPreview video={{ path: "/api/media/asset-video", title: "Flipthrough", contentType: "video/mp4" }} poster="/assets/cover.jpg" />);
    const video = document.querySelector("video")!;
    fireEvent.play(video);
    fireEvent.playing(video);
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(screen.getByRole("button", { name: "Retry video" })).toBeVisible();
  });

  it("keeps Retry available when native playback resumes without advancing from the saved position", async () => {
    vi.useFakeTimers();
    render(<ProductVideoPreview video={{ path: "/api/media/asset-video", contentType: "video/mp4" }} poster="/assets/cover.jpg" />);
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    video.currentTime = 2;
    fireEvent.play(video);
    fireEvent.playing(video);
    fireEvent.timeUpdate(video);
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(screen.getByRole("button", { name: "Retry video" })).toBeVisible();
    video.currentTime = 2.2;
    fireEvent.timeUpdate(video);
    expect(screen.queryByRole("button", { name: "Retry video" })).not.toBeInTheDocument();
  });

  it("keeps the preview idle when metadata stalls or the video is seeked while paused", async () => {
    vi.useFakeTimers();
    const { container } = render(<ProductVideoPreview video={{ path: "/api/media/asset-video", contentType: "video/mp4" }} poster="/assets/cover.jpg" />);
    const video = container.querySelector("video")!;
    fireEvent.pointerEnter(video.parentElement!);
    fireEvent.stalled(video);
    fireEvent.waiting(video);
    video.currentTime = 2;
    fireEvent.timeUpdate(video);
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(screen.getByTestId("product-video-play")).toBeVisible();
    expect(container.querySelector('img[aria-hidden="true"]')).toBeVisible();
    expect(screen.queryByRole("button", { name: "Retry video" })).not.toBeInTheDocument();
  });

  it("does not treat a completed seek during stalled playback as a progressing timeline", async () => {
    vi.useFakeTimers();
    render(<ProductVideoPreview video={{ path: "/api/media/asset-video", contentType: "video/mp4" }} poster="/assets/cover.jpg" />);
    const video = document.querySelector("video")!;
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    fireEvent.play(video);
    await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
    fireEvent.seeking(video);
    video.currentTime = 2;
    fireEvent.timeUpdate(video);
    fireEvent.seeked(video);
    fireEvent.timeUpdate(video);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(screen.getByRole("button", { name: "Retry video" })).toBeVisible();
    video.currentTime = 2.2;
    fireEvent.timeUpdate(video);
    expect(screen.queryByRole("button", { name: "Retry video" })).not.toBeInTheDocument();
  });

  it("cancels the slow playback deadline immediately when the custom Pause control is used", async () => {
    vi.useFakeTimers();
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() => new Promise<void>(() => {}));
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    render(<ProductVideoPreview video={{ path: "/api/media/asset-video", title: "Flipthrough", contentType: "video/mp4" }} poster="/assets/cover.jpg" />);
    fireEvent.click(screen.getByTestId("product-video-play"));
    fireEvent.play(document.querySelector("video")!);
    fireEvent.click(screen.getByTestId("product-video-pause"));
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(screen.queryByRole("button", { name: "Retry video" })).not.toBeInTheDocument();
  });
});
