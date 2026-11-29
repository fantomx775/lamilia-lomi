"use client";

import { getImageProps } from "next/image";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { isMediaProxyPath } from "@/lib/media-upload";
import { publicImageAlt } from "@/lib/product-display";
import { isPlayableVideoAsset, type VideoPreviewAsset } from "@/lib/product-video";

type ProductVideoPreviewProps = {
  video?: VideoPreviewAsset | null;
  poster: string;
};

export function ProductVideoPreview({
  video,
  poster,
}: ProductVideoPreviewProps) {
  const playableVideo = isPlayableVideoAsset(video) ? video : null;

  if (!playableVideo) {
    return null;
  }

  const { props: { src: posterSrc } } = getImageProps({
    src: poster,
    alt: "",
    width: 384,
    height: 497,
    unoptimized: isMediaProxyPath(poster),
  });

  return (
    <VideoPlayer key={playableVideo.path} video={playableVideo} posterSrc={posterSrc} />
  );
}

function VideoPlayer({ video, posterSrc }: { video: VideoPreviewAsset; posterSrc: string }) {
  type RetryStageState = "not-staged" | "prepared" | "failed";
  const player = useRef<HTMLVideoElement>(null);
  const alive = useRef(true);
  const playbackGeneration = useRef(0);
  const retryStage = useRef<RetryStageState>("not-staged");
  const playRequested = useRef(false);
  const slowTimer = useRef<number | null>(null);
  const nativeReprimeTimer = useRef<number | null>(null);
  const nativeReprimePauseTimer = useRef<number | null>(null);
  const attemptPosition = useRef(0);
  const attemptElement = useRef<HTMLVideoElement | null>(null);
  const nativeReprimeScheduled = useRef(false);
  const nativeReprimeAttempted = useRef(false);
  const nativeReprimePausePending = useRef<HTMLVideoElement | null>(null);
  const nativeReprimeAbortExpected = useRef<{ element: HTMLVideoElement; generation: number } | null>(null);
  const seeking = useRef(false);
  const [prepared, setPrepared] = useState(false);
  const [started, setStarted] = useState(false);
  const [retryGeneration, setRetryGeneration] = useState(0);
  const [state, setState] = useState<"idle" | "loading" | "playing" | "paused" | "waiting" | "error">("idle");
  const [slow, setSlow] = useState(false);
  const label = publicImageAlt(video.title, "Inside the book: flip-through preview");
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      playbackGeneration.current += 1;
      if (slowTimer.current !== null) window.clearTimeout(slowTimer.current);
      if (nativeReprimeTimer.current !== null) window.clearTimeout(nativeReprimeTimer.current);
      if (nativeReprimePauseTimer.current !== null) window.clearTimeout(nativeReprimePauseTimer.current);
    };
  }, []);
  const prepare = () => {
    if (retryStage.current !== "not-staged") return;
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
    if (!connection?.saveData) setPrepared(true);
  };
  useEffect(() => {
    const element = player.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        if (retryStage.current !== "not-staged") {
          observer.disconnect();
          return;
        }
        const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
        if (!connection?.saveData) setPrepared(true);
        observer.disconnect();
      }
    }, { rootMargin: "200px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  function startSlowTimer(generation: number, element: HTMLVideoElement, position: number, restart = false) {
    if (slowTimer.current !== null && !restart) return;
    if (slowTimer.current !== null) window.clearTimeout(slowTimer.current);
    if (nativeReprimeTimer.current !== null) window.clearTimeout(nativeReprimeTimer.current);
    nativeReprimeTimer.current = null;
    nativeReprimeScheduled.current = false;
    attemptPosition.current = position;
    attemptElement.current = element;
    nativeReprimeAttempted.current = false;
    nativeReprimeAbortExpected.current = null;
    setSlow(false);
    slowTimer.current = window.setTimeout(() => {
      if (alive.current && playbackGeneration.current === generation) {
        setSlow(true);
        reprimeStalledNativePlayback(element, generation, attemptPosition.current);
      }
      // Keep this attempt marked as started after the deadline. Later stalled
      // events must leave Retry available until progress or a user action.
    }, 20000);
  }
  function reprimeStalledNativePlayback(element: HTMLVideoElement, generation: number, position: number) {
    if (nativeReprimeAttempted.current || !playRequested.current ||
      !alive.current || player.current !== element || attemptElement.current !== element ||
      playbackGeneration.current !== generation || element.paused || element.seeking || seeking.current ||
      element.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || element.currentTime > position + 0.05) return;
    let bufferedAhead = false;
    for (let index = 0; index < element.buffered.length; index += 1) {
      if (element.buffered.start(index) <= element.currentTime + 0.05 &&
        element.buffered.end(index) > element.currentTime + 0.05) {
        bufferedAhead = true;
        break;
      }
    }
    if (!bufferedAhead) return;

    nativeReprimeAttempted.current = true;
    // Reissue playback on the same owned element. Keep its original attempt
    // generation and 20 second deadline; this is a single recovery nudge.
    nativeReprimePausePending.current = element;
    nativeReprimeAbortExpected.current = { element, generation };
    element.pause();
    void element.play().then(() => {
      if (alive.current && player.current === element && playbackGeneration.current === generation && !element.paused) {
        nativeReprimePausePending.current = null;
        if (nativeReprimePauseTimer.current !== null) window.clearTimeout(nativeReprimePauseTimer.current);
        nativeReprimePauseTimer.current = null;
      }
    }).catch(() => {
      if (!alive.current || player.current !== element || playbackGeneration.current !== generation) return;
      // Keep the pause event attributable to this internal pause/play pair.
      // The original deadline still exposes Retry if native playback cannot resume.
      if (nativeReprimePauseTimer.current !== null) window.clearTimeout(nativeReprimePauseTimer.current);
      nativeReprimePauseTimer.current = window.setTimeout(() => {
        if (nativeReprimePausePending.current === element) nativeReprimePausePending.current = null;
        nativeReprimePauseTimer.current = null;
      }, 500);
    });
  }
  function scheduleNativeReprime(element: HTMLVideoElement) {
    const generation = playbackGeneration.current;
    const position = attemptPosition.current;
    if (nativeReprimeScheduled.current || nativeReprimeAttempted.current || !playRequested.current ||
      !alive.current || player.current !== element || attemptElement.current !== element ||
      element.seeking || seeking.current || element.currentTime > position + 0.05) return;
    nativeReprimeScheduled.current = true;
    nativeReprimeTimer.current = window.setTimeout(() => {
      nativeReprimeTimer.current = null;
      nativeReprimeScheduled.current = false;
      reprimeStalledNativePlayback(element, generation, position);
    }, 2_000);
  }
  function clearSlowTimer() {
    if (slowTimer.current !== null) window.clearTimeout(slowTimer.current);
    if (nativeReprimeTimer.current !== null) window.clearTimeout(nativeReprimeTimer.current);
    slowTimer.current = null;
    nativeReprimeTimer.current = null;
    nativeReprimeScheduled.current = false;
    setSlow(false);
  }
  function endPlaybackAttempt() {
    playRequested.current = false;
    clearSlowTimer();
    nativeReprimePausePending.current = null;
    if (nativeReprimePauseTimer.current !== null) window.clearTimeout(nativeReprimePauseTimer.current);
    nativeReprimePauseTimer.current = null;
  }
  function releaseVideoResource(element: HTMLVideoElement) {
    element.pause();
    element.removeAttribute("src");
    element.load();
    seeking.current = false;
  }
  function stageRetryElement(element: HTMLVideoElement) {
    if (retryStage.current === "prepared") {
      // A second native error belongs to the staged, preload=none element.
      // Leave it mounted and idle until the user explicitly retries.
      retryStage.current = "failed";
      releaseVideoResource(element);
      setPrepared(false);
      setState("error");
      return;
    }
    if (retryStage.current === "failed") return;
    // Keep Retry's user gesture for play() on an already-mounted element.
    // Releasing the failed native resource before replacing it also avoids
    // WebKit retaining the old pipeline when Storage has recovered.
    releaseVideoResource(element);
    retryStage.current = "prepared";
    setPrepared(false);
    setStarted(false);
    setRetryGeneration((current) => current + 1);
  }
  function buffer(element: HTMLVideoElement) {
    if (player.current !== element || (!playRequested.current && element.paused)) return;
    if (slowTimer.current === null) startSlowTimer(++playbackGeneration.current, element, element.currentTime);
    setState("waiting");
  }
  async function play(retry = false) {
    let element = player.current;
    if (!element) return;
    const generation = ++playbackGeneration.current;
    playRequested.current = true;
    if (retry && retryStage.current !== "prepared") {
      // WebKit can keep an errored native media element stalled after load()+play(),
      // even when the retried Storage response is complete. Replace only that
      // element and release its failed resource before starting a fresh ref in
      // the same Retry gesture. Removing the old source matters on WebKit: a
      // keyed React replacement alone can leave its native pipeline active.
      releaseVideoResource(element);
      flushSync(() => {
        setPrepared(true);
        setStarted(false);
        setState("loading");
        setRetryGeneration((current) => current + 1);
      });
      element = player.current;
      if (!element) return;
      retryStage.current = "not-staged";
    } else if (retry) {
      retryStage.current = "not-staged";
      setPrepared(true);
      setStarted(false);
      setState("loading");
    } else {
      setPrepared(true);
      setState("loading");
    }
    startSlowTimer(generation, element, element.currentTime, true);
    try {
      const playPromise = element.play();
      scheduleNativeReprime(element);
      await playPromise;
    }
    catch (cause) {
      if (!alive.current || player.current !== element || generation !== playbackGeneration.current) return;
      if (cause instanceof DOMException && cause.name === "AbortError" &&
        nativeReprimeAbortExpected.current?.element === element &&
        nativeReprimeAbortExpected.current.generation === generation) {
        nativeReprimeAbortExpected.current = null;
        return;
      }
      // pause()/load() deliberately reject a pending play promise with AbortError.
      // The rejection can arrive before the queued native pause event.
      const interrupted = cause instanceof DOMException && cause.name === "AbortError" && element.paused;
      endPlaybackAttempt();
      setState(interrupted ? "paused" : "error");
      return;
    }
    if (nativeReprimeAbortExpected.current?.element === element && nativeReprimeAbortExpected.current.generation === generation) {
      nativeReprimeAbortExpected.current = null;
    }
  }
  return (
    <figure className="group">
      <div onPointerEnter={prepare} onFocus={prepare} className="relative aspect-video overflow-hidden rounded-[1.25rem] border border-[var(--color-border)] bg-[var(--color-bg-alt)] shadow-[0_16px_40px_rgba(62,52,47,0.08)]">
        {!started ? <>
          {/* Keep the fallback poster behind WebKit's native video surface so
              it cannot hold back the media compositor during Retry. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={posterSrc} alt="" aria-hidden className="pointer-events-none absolute inset-0 size-full object-contain" />
        </> : null}
        <video
          key={retryGeneration}
          ref={player}
          data-flipthrough
          src={video.path}
          poster={posterSrc}
          controls
          preload={prepared ? "metadata" : "none"}
          playsInline
          className="absolute inset-0 size-full object-contain"
          aria-label={label}
          onPlay={(event) => {
            const element = event.currentTarget;
            if (player.current !== element) return;
            if (nativeReprimePausePending.current === element) {
              nativeReprimePausePending.current = null;
              if (nativeReprimePauseTimer.current !== null) window.clearTimeout(nativeReprimePauseTimer.current);
              nativeReprimePauseTimer.current = null;
            }
            retryStage.current = "not-staged";
            playRequested.current = true;
            if (slowTimer.current === null) {
              const generation = ++playbackGeneration.current;
              startSlowTimer(generation, element, element.currentTime);
            }
            const generation = playbackGeneration.current;
            const initialTime = element.currentTime;
            setState("loading");
            scheduleNativeReprime(element);
            window.setTimeout(() => {
              if (!alive.current || player.current !== element || playbackGeneration.current !== generation || element.paused) return;
              if (element.currentTime <= initialTime + 0.05) setState("waiting");
            }, 2_000);
          }}
          onPlaying={(event) => {
            if (player.current === event.currentTarget && playRequested.current) {
              setState(started ? "playing" : "loading");
              scheduleNativeReprime(event.currentTarget);
            }
          }}
          onCanPlay={(event) => { scheduleNativeReprime(event.currentTarget); }}
          onSeeking={(event) => {
            if (player.current === event.currentTarget) {
              seeking.current = true;
              if (nativeReprimeTimer.current !== null) window.clearTimeout(nativeReprimeTimer.current);
              nativeReprimeTimer.current = null;
              nativeReprimeScheduled.current = false;
            }
          }}
          onSeeked={(event) => {
            if (player.current !== event.currentTarget) return;
            attemptPosition.current = event.currentTarget.currentTime;
            seeking.current = false;
            scheduleNativeReprime(event.currentTarget);
          }}
          onTimeUpdate={(event) => {
            const element = event.currentTarget;
            if (player.current === element && !element.paused && !element.seeking && !seeking.current &&
              element.currentTime > 0.05 && Math.abs(element.currentTime - attemptPosition.current) > 0.05) {
              clearSlowTimer();
              attemptElement.current = null;
              nativeReprimeAttempted.current = false;
              setStarted(true);
              setState("playing");
            }
          }}
          onWaiting={(event) => buffer(event.currentTarget)}
          onStalled={(event) => buffer(event.currentTarget)}
          onPause={(event) => {
            // A queued pause from load()/an earlier attempt can arrive after a
            // newer play() already resumed this same native element.
            if (!event.currentTarget.paused || player.current !== event.currentTarget) return;
            if (nativeReprimePausePending.current === event.currentTarget) {
              nativeReprimePausePending.current = null;
              if (nativeReprimePauseTimer.current !== null) window.clearTimeout(nativeReprimePauseTimer.current);
              nativeReprimePauseTimer.current = null;
              return;
            }
            playbackGeneration.current += 1;
            endPlaybackAttempt();
            setState((current) => current === "error" ? current : "paused");
          }}
          onEnded={(event) => { if (player.current !== event.currentTarget) return; playbackGeneration.current += 1; endPlaybackAttempt(); setState("paused"); }}
          onError={(event) => {
            const element = event.currentTarget;
            if (player.current !== element) return;
            playbackGeneration.current += 1;
            endPlaybackAttempt();
            stageRetryElement(element);
            setState("error");
          }}
        >
          Your browser does not support the video tag.
        </video>
        {!started ? <>
          {state === "idle" || state === "paused" ? <button type="button" data-testid="product-video-play" onClick={() => { void play(); }} className="absolute left-1/2 top-1/2 min-h-11 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white px-6 py-3 font-semibold text-[var(--color-ink)] shadow-lg focus-visible:outline-2 focus-visible:outline-offset-4" aria-label={`Play ${label}`}>Play preview</button> : null}
        </> : null}
        {state === "loading" || state === "waiting" ? <div className="pointer-events-none absolute inset-x-3 top-3 rounded-lg bg-white/95 p-3 text-center text-sm shadow-sm" role="status">{slow ? "This is taking longer than usual. Check your connection or retry." : "Preparing video..."}</div> : null}
        {state === "loading" || state === "waiting" ? <button type="button" data-testid="product-video-pause" className="absolute bottom-12 left-1/2 min-h-11 -translate-x-1/2 rounded-md bg-white px-4 font-medium shadow-sm" onClick={() => {
          playbackGeneration.current += 1;
          endPlaybackAttempt();
          player.current?.pause();
          setState("paused");
        }}>Pause preview</button> : null}
        {state === "error" || slow ? <div className="absolute inset-x-3 bottom-12 rounded-lg bg-white/95 p-3 text-center text-sm shadow-sm">
          {state === "error" ? <p role="alert">The video could not be played. Please check your connection and retry.</p> : null}
          <button type="button" className="mt-2 min-h-11 rounded-md border border-[var(--color-border)] px-4 font-medium" onClick={() => { setSlow(false); void play(true); }}>Retry video</button>
        </div> : null}
      </div>
      <figcaption className="mt-3 text-sm leading-6 text-[var(--color-muted)]">{label}</figcaption>
    </figure>
  );
}
