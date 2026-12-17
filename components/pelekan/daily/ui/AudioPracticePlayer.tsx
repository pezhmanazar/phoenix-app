import { mediaUrl } from "@/constants/media";
import { Ionicons } from "@expo/vector-icons";
import {
  createAudioPlayer,
  setAudioModeAsync,
  type AudioPlayer,
  type AudioStatus,
} from "expo-audio";
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ActivityIndicator,
  PanResponder,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";

type AudioPracticePlayerProps = {
  audioKey: string;
  onCompleted?: () => void;
};

function fmt(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

export default function AudioPracticePlayer({
  audioKey,
  onCompleted,
}: AudioPracticePlayerProps) {
  const AUDIO_URL = useMemo(() => mediaUrl(audioKey), [audioKey]);

  const playerRef = useRef<AudioPlayer | null>(null);
  const statusSubscriptionRef = useRef<{ remove: () => void } | null>(null);
  const mountedRef = useRef(true);
  const opLockRef = useRef(false);
  const completedRef = useRef(false);
  const finishedRef = useRef(false);
  const seekInFlightRef = useRef(false);

  const [isPlaying, setIsPlaying] = useState(false);
  const [posMs, setPosMs] = useState(0);
  const [durMs, setDurMs] = useState(1);
  const [isBuffering, setIsBuffering] = useState(false);
  const [loadStatus, setLoadStatus] = useState<
    "idle" | "loading" | "ready" | "error"
  >("idle");
  const [trackW, setTrackW] = useState(0);
  const [previewMs, setPreviewMs] = useState<number | null>(null);
  const [isSeeking, setIsSeeking] = useState(false);

  const dragRef = useRef<{
    startX: number;
    width: number;
    durationMs: number;
    targetMs: number;
  } | null>(null);

  const lock = async <T,>(fn: () => Promise<T>) => {
    if (opLockRef.current) return null as T;
    opLockRef.current = true;
    try {
      return await fn();
    } finally {
      opLockRef.current = false;
    }
  };

  const completeOnce = useCallback(() => {
    if (completedRef.current) return;
    completedRef.current = true;
    onCompleted?.();
  }, [onCompleted]);

  const unload = useCallback(async () => {
    try {
      const p = playerRef.current;
      playerRef.current = null;

      try {
        statusSubscriptionRef.current?.remove?.();
        statusSubscriptionRef.current = null;
      } catch {}

      if (p) {
        try {
          p.pause();
        } catch {}

        try {
          p.remove();
        } catch {}
      }
    } catch {}

    setIsPlaying(false);
    setIsBuffering(false);
    setLoadStatus("idle");
    setPosMs(0);
    setDurMs(1);
    setPreviewMs(null);
    setIsSeeking(false);
    dragRef.current = null;
    finishedRef.current = false;
    seekInFlightRef.current = false;
  }, []);

  const attachStatusListener = useCallback(
    (player: AudioPlayer) => {
      try {
        statusSubscriptionRef.current?.remove?.();
        statusSubscriptionRef.current = null;
      } catch {}

      statusSubscriptionRef.current = player.addListener(
        "playbackStatusUpdate",
        (st: AudioStatus) => {
          if (!mountedRef.current || playerRef.current !== player) {
            return;
          }

          const currentMs = Math.max(
            0,
            Math.floor((st.currentTime || 0) * 1000),
          );

          const durationMs = Math.max(0, Math.floor((st.duration || 0) * 1000));

          if (durationMs > 0) {
            setDurMs(durationMs);
          }

          // پایان طبیعی صوت
          if (st.didJustFinish) {
            finishedRef.current = true;

            setIsPlaying(false);
            setIsBuffering(false);
            setLoadStatus("idle");

            if (
              durationMs > 0 &&
              !dragRef.current &&
              !seekInFlightRef.current
            ) {
              setPosMs(durationMs);
            }

            completeOnce();
            return;
          }

          // حفظ وضعیت پایان تا پخش مجدد یا Seek
          if (finishedRef.current && !st.playing && !seekInFlightRef.current) {
            setIsPlaying(false);
            setIsBuffering(false);
            return;
          }

          if (!st.isLoaded) {
            setIsPlaying(false);
            return;
          }

          setIsPlaying(!!st.playing);
          setIsBuffering(!!st.isBuffering);

          // جلوگیری از تداخل هنگام کشیدن یا Seek
          if (!dragRef.current && !seekInFlightRef.current) {
            setPosMs(currentMs);
          }

          if (st.playing) {
            setLoadStatus("idle");
          } else {
            setLoadStatus((previous) =>
              previous === "loading" ? "ready" : previous,
            );
          }
        },
      );
    },
    [completeOnce],
  );

  const loadIfNeeded = useCallback(async () => {
    if (playerRef.current) return;

    await setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: false,
      interruptionMode: "duckOthers",
      shouldRouteThroughEarpiece: false,
    });

    const player = createAudioPlayer(
      { uri: AUDIO_URL },
      { updateInterval: 250 },
    );
    player.loop = false;
    player.volume = 1;

    playerRef.current = player;
    attachStatusListener(player);

    if (mountedRef.current) {
      setIsPlaying(!!player.playing);
      setPosMs(Math.max(0, Math.floor((player.currentTime || 0) * 1000)));
      setDurMs(Math.max(1, Math.floor((player.duration || 0) * 1000)));
    }
  }, [AUDIO_URL, attachStatusListener]);

  const togglePlay = useCallback(async () => {
    if (
      isBuffering ||
      opLockRef.current ||
      dragRef.current ||
      seekInFlightRef.current
    ) {
      return;
    }

    try {
      await lock(async () => {
        const existingPlayer = playerRef.current;

        const reachedEnd =
          !!existingPlayer &&
          !existingPlayer.playing &&
          existingPlayer.duration > 0 &&
          existingPlayer.currentTime >= existingPlayer.duration - 0.05;

        // بازسازی پلیر پس از پایان صوت
        if (finishedRef.current || reachedEnd) {
          await unload();
        }

        if (!mountedRef.current) return;

        if (!playerRef.current) {
          setIsBuffering(true);
          setLoadStatus("loading");
        }

        await loadIfNeeded();

        const p = playerRef.current;

        if (!p) {
          setIsBuffering(false);
          setLoadStatus("error");
          return;
        }

        for (let i = 0; i < 50 && !p.isLoaded; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 100));

          if (!mountedRef.current || playerRef.current !== p) {
            return;
          }
        }

        if (!p.isLoaded) {
          await unload();
          setIsBuffering(false);
          setLoadStatus("error");
          return;
        }

        if (p.playing) {
          p.pause();

          setIsPlaying(false);
          setIsBuffering(false);
          setLoadStatus("idle");

          return;
        }

        finishedRef.current = false;

        setLoadStatus("ready");

        p.play();

        let started = !!p.playing;

        for (let i = 0; i < 15 && !started; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 100));

          if (!mountedRef.current || playerRef.current !== p) {
            return;
          }

          started = !!p.playing;
        }

        if (mountedRef.current && playerRef.current === p) {
          setIsPlaying(started);
          setIsBuffering(false);
          setLoadStatus(started ? "idle" : "ready");
        }
      });
    } catch (error) {
      console.warn("Audio playback failed:", error);

      if (mountedRef.current) {
        setIsBuffering(false);
        setLoadStatus("error");
      }
    }
  }, [loadIfNeeded, isBuffering, unload]);

  const seekTo = useCallback(async (ms: number) => {
    const p = playerRef.current;

    if (!p || !p.isLoaded || opLockRef.current) {
      setPreviewMs(null);
      return;
    }

    const durationMs = Math.floor(p.duration * 1000);

    if (
      !Number.isFinite(durationMs) ||
      durationMs <= 0 ||
      !Number.isFinite(ms)
    ) {
      setPreviewMs(null);
      return;
    }

    const targetMs = Math.max(0, Math.min(ms, durationMs));

    opLockRef.current = true;
    seekInFlightRef.current = true;

    setIsSeeking(true);
    setPreviewMs(targetMs);

    try {
      await p.seekTo(targetMs / 1000);

      if (mountedRef.current && playerRef.current === p) {
        if (targetMs < durationMs - 50) {
          finishedRef.current = false;
        }

        setPosMs(targetMs);
        setLoadStatus("idle");
      }
    } catch (error) {
      console.warn("Audio seek failed:", error);

      if (mountedRef.current && playerRef.current === p) {
        setLoadStatus("error");
      }
    } finally {
      opLockRef.current = false;
      seekInFlightRef.current = false;

      if (mountedRef.current && playerRef.current === p) {
        setIsSeeking(false);
        setPreviewMs(null);
      }
    }
  }, []);

  const seekBy = useCallback(
    (seconds: number) => {
      const p = playerRef.current;

      if (!p || !p.isLoaded || opLockRef.current || dragRef.current) {
        return;
      }

      const currentMs = Math.floor(p.currentTime * 1000);

      void seekTo(currentMs + seconds * 1000);
    },
    [seekTo],
  );

  useEffect(() => {
    mountedRef.current = true;
    completedRef.current = false;

    return () => {
      mountedRef.current = false;
      void unload();
    };
  }, [unload]);

  useEffect(() => {
    completedRef.current = false;
    void unload();
  }, [audioKey, unload]);

  const canSeek =
    durMs > 1 && !isBuffering && !isSeeking && loadStatus !== "loading";

  const displayedPosMs = previewMs ?? posMs;

  const progressPct = Math.max(
    0,
    Math.min(1, displayedPosMs / Math.max(1, durMs)),
  );

  const gestureConfigRef = useRef({
    canSeek,
    trackW,
    durMs,
  });

  gestureConfigRef.current = {
    canSeek,
    trackW,
    durMs,
  };

  const panResponder = useMemo(() => {
    const canStart = () => {
      const config = gestureConfigRef.current;

      return (
        config.canSeek &&
        config.trackW > 0 &&
        !opLockRef.current &&
        !!playerRef.current?.isLoaded
      );
    };

    const getTargetMs = (x: number, width: number, durationMs: number) => {
      const ratio = Math.max(0, Math.min(1, x / Math.max(1, width)));

      return Math.round(ratio * durationMs);
    };

    return PanResponder.create({
      onStartShouldSetPanResponder: canStart,

      onStartShouldSetPanResponderCapture: canStart,

      onMoveShouldSetPanResponder: canStart,

      onPanResponderGrant: (event) => {
        const config = gestureConfigRef.current;

        const x = event.nativeEvent.locationX;

        const targetMs = getTargetMs(x, config.trackW, config.durMs);

        dragRef.current = {
          startX: x,
          width: config.trackW,
          durationMs: config.durMs,
          targetMs,
        };

        setPreviewMs(targetMs);
      },

      onPanResponderMove: (_, gestureState) => {
        const drag = dragRef.current;

        if (!drag) return;

        const x = drag.startX + gestureState.dx;

        const targetMs = getTargetMs(x, drag.width, drag.durationMs);

        drag.targetMs = targetMs;

        setPreviewMs(targetMs);
      },

      onPanResponderRelease: () => {
        const drag = dragRef.current;

        dragRef.current = null;

        if (!drag) {
          setPreviewMs(null);
          return;
        }

        void seekTo(drag.targetMs);
      },

      onPanResponderTerminationRequest: () => false,

      onShouldBlockNativeResponder: () => true,

      onPanResponderTerminate: () => {
        dragRef.current = null;
        setPreviewMs(null);
      },
    });
  }, [seekTo]);

  return (
    <View style={styles.root}>
      <View style={styles.controlsRow}>
        {/* عقب رفتن ۱۰ ثانیه */}
        <TouchableOpacity
          activeOpacity={0.75}
          disabled={!canSeek || previewMs !== null}
          onPress={() => seekBy(-10)}
          accessibilityRole="button"
          accessibilityLabel="۱۰ ثانیه عقب"
          style={[
            styles.skipButton,
            (!canSeek || previewMs !== null) && styles.disabledControl,
          ]}
        >
          <Ionicons name="play-back" size={26} color="#D4AF37" />

          <Text style={styles.skipButtonText}>۱۰ ثانیه</Text>
        </TouchableOpacity>

        {/* پخش و توقف */}
        <TouchableOpacity
          activeOpacity={0.9}
          onPress={togglePlay}
          disabled={isBuffering || isSeeking || previewMs !== null}
          accessibilityRole="button"
          accessibilityLabel={isPlaying ? "مکث" : "پخش"}
          style={styles.bigPlayWrap}
        >
          {isBuffering ? (
            <ActivityIndicator color="#0b0f14" size="large" />
          ) : (
            <Ionicons
              name={isPlaying ? "pause" : "play"}
              size={64}
              color="#0b0f14"
              style={{
                marginLeft: isPlaying ? 0 : 6,
              }}
            />
          )}
        </TouchableOpacity>

        {/* جلو رفتن ۱۰ ثانیه */}
        <TouchableOpacity
          activeOpacity={0.75}
          disabled={!canSeek || previewMs !== null}
          onPress={() => seekBy(10)}
          accessibilityRole="button"
          accessibilityLabel="۱۰ ثانیه جلو"
          style={[
            styles.skipButton,
            (!canSeek || previewMs !== null) && styles.disabledControl,
          ]}
        >
          <Ionicons name="play-forward" size={26} color="#D4AF37" />

          <Text style={styles.skipButtonText}>۱۰ ثانیه</Text>
        </TouchableOpacity>
      </View>
      {/* تایم‌لاین لمسی */}
      <View
        style={[styles.timelineTouchArea, durMs <= 1 && styles.disabledControl]}
        onLayout={(e) => {
          setTrackW(e.nativeEvent.layout.width);
        }}
        {...panResponder.panHandlers}
      >
        <View pointerEvents="none" style={styles.progressTrack}>
          <View
            style={[
              styles.progressFill,
              {
                width: `${progressPct * 100}%`,
              },
            ]}
          />
        </View>

        <View
          pointerEvents="none"
          style={[
            styles.progressThumb,
            {
              start: `${progressPct * 100}%`,
            },
          ]}
        />
      </View>

      {/* زمان پخش */}
      <View style={styles.timeRow}>
        <Text style={styles.timeText}>{fmt(displayedPosMs)}</Text>

        <Text style={styles.timeText}>{fmt(durMs)}</Text>
      </View>

      {loadStatus !== "idle" && (
        <Text
          style={[
            styles.statusText,
            loadStatus === "error" ? styles.statusError : styles.statusInfo,
          ]}
        >
          {loadStatus === "loading"
            ? "در حال آماده‌سازی فایل..."
            : loadStatus === "ready"
              ? "فایل آماده پخشه؛ دوباره دکمه پخش رو بزن"
              : "پخش فایل با مشکل مواجه شد، اینترنت رو چک کن و دوباره تلاش کن"}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    width: "100%",
    alignItems: "center",
    justifyContent: "center",
    paddingVertical: 12,
    paddingHorizontal: 8,
    gap: 16,
    backgroundColor: "transparent",
  },

  bigPlayWrap: {
    width: 120,
    height: 120,
    borderRadius: 60,
    backgroundColor: "#D4AF37",
    alignItems: "center",
    justifyContent: "center",
    marginTop: 4,
    shadowColor: "#000",
    shadowOpacity: 0.35,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 10 },
    elevation: 6,
  },
  statusText: {
    marginTop: -8,
    fontSize: 12,
    textAlign: "center",
  },

  statusInfo: {
    color: "#D4AF37",
  },

  statusError: {
    color: "#ff6b6b",
  },
  controlsRow: {
    width: "100%",
    maxWidth: 340,
    flexDirection: "row",
    direction: "ltr",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },

  skipButton: {
    flex: 1,
    maxWidth: 70,
    minHeight: 60,
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
  },

  skipButtonText: {
    color: "#D4AF37",
    fontSize: 11,
    fontWeight: "700",
  },

  disabledControl: {
    opacity: 0.35,
  },

  timelineTouchArea: {
    width: "100%",
    maxWidth: 320,
    height: 36,
    direction: "ltr",
    justifyContent: "center",
    marginTop: 4,
  },

  progressTrack: {
    width: "100%",
    height: 6,
    borderRadius: 999,
    backgroundColor: "rgba(255,255,255,.10)",
    overflow: "hidden",
    direction: "ltr",
  },

  progressFill: {
    height: "100%",
    borderRadius: 999,
    backgroundColor: "#E98A15",
    alignSelf: "flex-start",
  },

  progressThumb: {
    position: "absolute",
    top: 11,
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: "#D4AF37",
    transform: [{ translateX: -7 }],
    shadowColor: "#000",
    shadowOpacity: 0.3,
    shadowRadius: 4,
    elevation: 3,
  },

  timeRow: {
    width: "100%",
    maxWidth: 320,
    flexDirection: "row",
    direction: "ltr",
    justifyContent: "space-between",
    alignItems: "center",
    marginTop: -14,
  },

  timeText: {
    color: "rgba(231,238,247,.65)",
    fontSize: 12,
    fontVariant: ["tabular-nums"],
  },
});
