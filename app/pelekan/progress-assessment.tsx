import SharedInlineAudioPlayer from "@/components/pelekan/SharedInlineAudioPlayer";
import AppBannerModal from "@/components/ui/AppBannerModal";
import { AUDIO_KEYS, mediaUrl } from "@/constants/media";
import { useAuth } from "@/hooks/useAuth";
import {
  applySookhtanRepeatCleanup,
  type SookhtanRepeatCleanupEvent,
} from "@/lib/pelekan/applySookhtanRepeatCleanup";
import {
  FOLLOWUP_INTERPRETATIONS,
  PERSISTENT_PRESSURE_INTERPRETATION,
} from "@/lib/pelekan/followupInterpretations";
import { Ionicons } from "@expo/vector-icons";
import { useFocusEffect } from "@react-navigation/native";
import { useRouter } from "expo-router";
import React, { useCallback, useRef, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";

const FOLLOWUP_AUDIO_PALETTE = {
  border2: "#313A48",
  text: "#F9FAFB",
  sub2: "#A8B0BD",
  gold: "#F5D47A",
  glass2: "#161C25",
};

const API = "https://api.qoqnoos.app/api/pelekan/baseline-followup";

type Decision = "continue_path" | "repeat_from_day_7" | "repeat_from_day_1";
type Level = "manageable" | "moderate" | "severe";
type Step =
  | { type: "consent"; id: string; text: string; optionText?: string }
  | {
      type: "question";
      id: string;
      text: string;
      options: { label: string }[];
      selectedOptionIndex: number | null;
    };

type Result = {
  totalScore: number;
  maxScore: number;
  initialScore: number;
  initialLevel: Level;
  comparisonScore: number;
  comparisonWave: number;
  level: Level;
  delta: number;
  overallDelta: number;
  overallScoreReductionPercent: number;
  recommendation: Decision | null;
  scenarioCode: string;
  persistentPressure: boolean;
  professionalSupportRecommended: boolean;
  professionalSupportPriority: boolean;
  increasedCareRecommended: boolean;
};

type Session = {
  sessionId: string;
  wave: number;
  status: "in_progress" | "completed";
  currentIndex: number;
  totalItems: number;
  step: Step | null;
  canGoPrevious: boolean;
  canSubmit: boolean;
  resultSeenAt: string | null;
  decision: Decision | null;
  repeatEvent?: SookhtanRepeatCleanupEvent | null;
  result: Result | null;
};

type FollowupState = {
  canStart: boolean;
  canViewResult: boolean;
  status: string;
  completedCount: number;
  totalDays: number;
  session: Session | null;
};

type HistoryItem = { wave: number; totalScore: number };

const LEVEL_LABELS: Record<Level, string> = {
  manageable: "قابل مدیریت",
  moderate: "متوسط",
  severe: "شدید",
};

const DECISION_LABELS: Record<Decision, string> = {
  continue_path: "ادامه مسیر",
  repeat_from_day_7: "تکرار از روز هفتم",
  repeat_from_day_1: "تکرار کامل سوختن",
};

const DECISIONS: Decision[] = [
  "continue_path",
  "repeat_from_day_7",
  "repeat_from_day_1",
];

function fa(value: number) {
  return new Intl.NumberFormat("fa-IR").format(value);
}

function changeLabel(delta: number) {
  if (delta === 0) return "بدون تغییر";
  const direction = delta > 0 ? "کاهش" : "افزایش";
  return `${fa(Math.abs(delta))} نمره ${direction}`;
}

async function request<T>(
  token: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(`${API}/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Cache-Control": "no-store",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  const json = await response.json().catch(() => null);

  if (!response.ok || json?.ok !== true) {
    throw new Error(json?.error || "FOLLOWUP_REQUEST_FAILED");
  }

  return json.data as T;
}

function Action({
  label,
  onPress,
  disabled,
  secondary = false,
}: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  secondary?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.action,
        secondary && styles.secondary,
        disabled && styles.disabled,
      ]}
    >
      <Text style={[styles.actionText, secondary && styles.secondaryText]}>
        {label}
      </Text>
    </Pressable>
  );
}

export default function ProgressAssessmentScreen() {
  const router = useRouter();
  const { token, loading: authLoading } = useAuth();
  const [state, setState] = useState<FollowupState | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [activeAudioKey, setActiveAudioKey] = useState<string | null>(null);

  useFocusEffect(
    useCallback(() => {
      return () => setActiveAudioKey(null);
    }, []),
  );
  const [message, setMessage] = useState("");
  const [repeatToConfirm, setRepeatToConfirm] = useState<Exclude<
    Decision,
    "continue_path"
  > | null>(null);
  const requestInFlight = useRef(false);

  const run = useCallback(async (work: () => Promise<void>) => {
    if (requestInFlight.current) return;

    requestInFlight.current = true;
    setBusy(true);
    setMessage("");

    try {
      await work();
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      setMessage(
        code === "FOLLOWUP_INDEX_MISMATCH"
          ? "موقعیت آزمون تغییر کرده. وضعیت رو دوباره بگیر."
          : "درخواست انجام نشد. دوباره تلاش کن.",
      );
    } finally {
      requestInFlight.current = false;
      setBusy(false);
    }
  }, []);

  const load = useCallback(async () => {
    if (!token) return;

    const current = await request<FollowupState>(token, "state");
    setState(current);

    if (current.session?.repeatEvent) {
      await applySookhtanRepeatCleanup(current.session.repeatEvent);
    }

    if (current.canViewResult) {
      const rows = await request<HistoryItem[]>(token, "history");
      setHistory(rows);
    }
  }, [token]);

  useFocusEffect(
    useCallback(() => {
      if (token) void run(load);
    }, [token, run, load]),
  );

  const session = state?.session;
  const step = session?.step;
  const result = session?.result;
  const interpretation = result?.persistentPressure
    ? PERSISTENT_PRESSURE_INTERPRETATION
    : result
      ? FOLLOWUP_INTERPRETATIONS[result.scenarioCode]
      : null;

  const audioKey = result?.persistentPressure
    ? "persistent_pressure"
    : result?.scenarioCode;
  const audioPaths: Readonly<Partial<Record<string, string>>> =
    AUDIO_KEYS.baselineFollowup;

  const audioPath =
    audioKey && Object.prototype.hasOwnProperty.call(audioPaths, audioKey)
      ? audioPaths[audioKey]
      : undefined;

  const candidateAudioUrl = audioPath ? mediaUrl(audioPath) : null;
  const [verifiedAudioUrl, setVerifiedAudioUrl] = useState<string | null>(null);

  useFocusEffect(
    useCallback(() => {
      setVerifiedAudioUrl(null);

      if (!candidateAudioUrl) return;

      let cancelled = false;

      void fetch(candidateAudioUrl, { method: "HEAD" })
        .then((response) => {
          const contentType = response.headers.get("content-type") ?? "";

          if (
            !cancelled &&
            response.ok &&
            (contentType.startsWith("audio/") ||
              contentType.startsWith("application/octet-stream"))
          ) {
            setVerifiedAudioUrl(candidateAudioUrl);
          }
        })
        .catch(() => {
          // The text remains available when the audio cannot be verified.
        });

      return () => {
        cancelled = true;
      };
    }, [candidateAudioUrl]),
  );

  const audioUrl =
    verifiedAudioUrl === candidateAudioUrl ? verifiedAudioUrl : null;
  const takingAssessment = session?.status === "in_progress";
  const totalDays = state?.totalDays ?? 14;
  const completedDays = Math.min(
    totalDays,
    Math.max(0, state?.completedCount ?? 0),
  );
  const remainingDays = totalDays - completedDays;
  const sookhtanProgress =
    totalDays > 0 ? (completedDays / totalDays) * 100 : 0;

  const showIntro = Boolean(
    state &&
    !takingAssessment &&
    (state.canStart || !result || state.status === "repeating"),
  );

  function updateSession(path: string, fields: Record<string, unknown> = {}) {
    if (!token || !session) return;
    const sessionId = session.sessionId;

    void run(async () => {
      const updated = await request<Session>(token, path, {
        sessionId,
        ...fields,
      });

      setState((current) =>
        current ? { ...current, session: updated } : current,
      );

      if (path === "submit") {
        await load();
      }
    });
  }

  function start() {
    if (!token) return;

    void run(async () => {
      const next = await request<Session>(token, "start", {});
      setState((current) =>
        current ? { ...current, session: next, canStart: false } : current,
      );
    });
  }

  function answer(optionIndex?: number) {
    if (!session || !step) return;

    updateSession("answer", {
      expectedIndex: session.currentIndex,
      stepType: step.type,
      stepId: step.id,
      ...(step.type === "consent" ? { acknowledged: true } : { optionIndex }),
    });
  }

  function saveDecision(decision: Decision) {
    if (!token || !session) return;
    const sessionId = session.sessionId;

    void run(async () => {
      try {
        const updated = await request<Session>(token, "decision", {
          sessionId,
          decision,
        });

        if (decision !== "continue_path") {
          if (!updated.repeatEvent) {
            throw new Error("MISSING_SOOKHTAN_REPEAT_EVENT");
          }

          await applySookhtanRepeatCleanup(updated.repeatEvent);
        }
      } finally {
        setRepeatToConfirm(null);
      }

      router.back();
    });
  }

  function choose(decision: Decision) {
    if (decision === "continue_path") {
      saveDecision(decision);
      return;
    }

    setRepeatToConfirm(decision);
  }

  return (
    <SafeAreaView
      style={styles.screen}
      edges={["top", "bottom", "left", "right"]}
    >
      <View pointerEvents="none" style={styles.glowTop} />
      <View pointerEvents="none" style={styles.glowBottom} />
      <View pointerEvents="none" style={styles.softGrid} />

      <View style={styles.headerRow}>
        <Text accessibilityRole="header" style={styles.title}>
          سنجش پیشرفت
        </Text>

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="بازگشت"
          hitSlop={8}
          onPress={() => router.back()}
          style={styles.back}
        >
          <Ionicons name="arrow-forward" size={19} color="#F9FAFB" />
        </Pressable>
      </View>

      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
      >
        {busy || authLoading ? <ActivityIndicator color="#D4AF37" /> : null}
        {!authLoading && !token ? (
          <Text style={styles.body}>برای انجام سنجش، وارد حساب کاربری شو.</Text>
        ) : null}

        {message ? (
          <View style={styles.card}>
            <Text style={styles.body}>{message}</Text>
            <Action
              label="دریافت دوبارهٔ وضعیت"
              disabled={busy}
              secondary
              onPress={() => void run(load)}
            />
          </View>
        ) : null}

        {showIntro && state ? (
          <View style={[styles.card, styles.introCard]}>
            <View
              style={[
                styles.introIcon,
                state.canStart && styles.introIconReady,
              ]}
            >
              <Ionicons
                name={state.canStart ? "pulse-outline" : "lock-closed-outline"}
                size={26}
                color={state.canStart ? "#F5D47A" : "#B9C1CD"}
              />
            </View>

            <Text style={styles.introTitle}>
              {state.canStart
                ? "وقتشه به مسیری که طی کردی نگاه کنی"
                : state.status === "repeating"
                  ? "سنجش بعد از تکرار سوختن"
                  : "اول روزهای سوختن رو کامل کن"}
            </Text>

            <Text style={styles.introBody}>
              {state.canStart
                ? "چند لحظه به تجربه‌ای که پشت سر گذاشتی فکر کن. جواب‌هات کمک می‌کنن ببینی فشار این روزها نسبت به سنجش قبلی چه تغییری کرده و برای قدم بعدی به چی نیاز داری."
                : state.status === "repeating"
                  ? "وقتی روزهای باقی‌موندهٔ این دوره رو کامل کنی، می‌تونی دوباره سنجش بدی و نتیجه رو با نوبت قبل مقایسه کنی."
                  : "این سنجش بعد از تکمیل سوختن باز می‌شه. اون موقع می‌تونی به مسیری که پشت سر گذاشتی نگاه کنی و با توجه به نتیجه، قدم بعدی‌ات رو انتخاب کنی."}
            </Text>

            {state.canStart ? (
              <Action label="شروع سنجش" disabled={busy} onPress={start} />
            ) : (
              <>
                <View style={styles.progressBlock}>
                  <Text style={styles.caption}>
                    {fa(completedDays)} از {fa(totalDays)} روز کامل شده
                  </Text>
                  <View
                    accessibilityRole="progressbar"
                    accessibilityLabel="پیشرفت مرحله سوختن"
                    accessibilityValue={{
                      min: 0,
                      max: totalDays,
                      now: completedDays,
                    }}
                    style={styles.track}
                  >
                    <View
                      style={[styles.bar, { width: `${sookhtanProgress}%` }]}
                    />
                  </View>
                  {remainingDays > 0 ? (
                    <Text style={styles.body}>
                      {fa(remainingDays)} روز تا سنجش باقی مونده.
                    </Text>
                  ) : null}
                </View>

                <Action
                  label="بازگشت به پلکان"
                  secondary
                  disabled={busy}
                  onPress={() => router.back()}
                />
              </>
            )}
          </View>
        ) : null}

        {takingAssessment ? (
          <View style={styles.card}>
            <View style={styles.progressBlock}>
              <Text style={styles.caption}>
                {session.canSubmit
                  ? "آمادهٔ مشاهدهٔ نتیجه"
                  : `گام ${fa(session.currentIndex + 1)} از ${fa(session.totalItems)}`}
              </Text>
              <View
                accessibilityRole="progressbar"
                accessibilityLabel="پیشرفت سنجش"
                accessibilityValue={{
                  min: 0,
                  max: session.totalItems,
                  now: session.currentIndex,
                }}
                style={styles.track}
              >
                <View
                  style={[
                    styles.bar,
                    {
                      width: `${
                        session.totalItems > 0
                          ? (session.currentIndex / session.totalItems) * 100
                          : 0
                      }%`,
                    },
                  ]}
                />
              </View>
            </View>

            {step ? <Text style={styles.heading}>{step.text}</Text> : null}

            {step?.type === "consent" ? (
              <Action
                label={step.optionText || "متوجه شدم"}
                disabled={busy}
                onPress={() => answer()}
              />
            ) : null}

            {step?.type === "question"
              ? step.options.map((option, index) => (
                  <Action
                    key={index}
                    label={option.label}
                    secondary={step.selectedOptionIndex !== index}
                    disabled={busy}
                    onPress={() => answer(index)}
                  />
                ))
              : null}

            {session.canGoPrevious ? (
              <Action
                label="مرحله قبل"
                secondary
                disabled={busy}
                onPress={() =>
                  updateSession("previous", {
                    expectedIndex: session.currentIndex,
                  })
                }
              />
            ) : null}

            {session.canSubmit ? (
              <Action
                label="مشاهده نتیجه"
                disabled={busy}
                onPress={() => updateSession("submit")}
              />
            ) : null}
          </View>
        ) : null}

        {result && session ? (
          <>
            <View style={styles.card}>
              <Text style={styles.heading}>ارزیابی روند بهبودی</Text>
              <Text style={styles.body}>
                نمره اولیه {fa(result.initialScore)} ·{" "}
                {LEVEL_LABELS[result.initialLevel]}
              </Text>
              <Text style={styles.body}>
                نمره فعلی {fa(result.totalScore)} از {fa(result.maxScore)} ·{" "}
                {LEVEL_LABELS[result.level]}
              </Text>
              <Text style={styles.body}>
                نسبت به آغاز مسیر · {changeLabel(result.overallDelta)}
                {result.overallDelta === 0
                  ? ""
                  : ` (${fa(Math.abs(result.overallScoreReductionPercent))}٪)`}
              </Text>
              {result.comparisonWave > 1 ? (
                <Text style={styles.body}>
                  نسبت به نوبت قبل ({fa(result.comparisonScore)}) ·{" "}
                  {changeLabel(result.delta)}
                </Text>
              ) : null}

              {interpretation ? (
                <View style={styles.interpretation}>
                  <Text style={styles.heading}>تفسیر نتیجه</Text>
                  <Text style={styles.body}>{interpretation}</Text>
                </View>
              ) : null}

              {audioKey && audioUrl ? (
                <SharedInlineAudioPlayer
                  key={`followup:${session.sessionId}:${audioKey}`}
                  url={audioUrl}
                  storageKey={`pelekan:followup:interpretation:${session.sessionId}:${audioKey}:v1`}
                  palette={FOLLOWUP_AUDIO_PALETTE}
                  expanded={true}
                  isActive={
                    activeAudioKey === `${session.sessionId}:${audioKey}`
                  }
                  onPlayRequest={() =>
                    setActiveAudioKey(`${session.sessionId}:${audioKey}`)
                  }
                  onPauseRequest={() => setActiveAudioKey(null)}
                  onPlaybackFinish={() => setActiveAudioKey(null)}
                />
              ) : null}

              {result.professionalSupportRecommended ? (
                <View style={{ gap: 8 }}>
                  <Text style={styles.caption}>
                    {result.professionalSupportPriority
                      ? "اولویت پیشنهادی ققنوس، دریافت کمک تخصصیه."
                      : "برای بررسی فشاری که تجربه می‌کنی، می‌تونی با درمانگر صحبت کنی."}
                  </Text>

                  <Action
                    label="ارتباط با درمانگر در پناه"
                    secondary
                    disabled={busy}
                    onPress={() => router.push("/(tabs)/Panah")}
                  />
                </View>
              ) : null}
              {result.increasedCareRecommended ? (
                <Text style={styles.caption}>
                  در روزهای پیش رو بیشتر به وضعیتت توجه کن.
                </Text>
              ) : null}
              {result.recommendation ? (
                <Text style={styles.caption}>
                  پیشنهاد ققنوس · {DECISION_LABELS[result.recommendation]}
                </Text>
              ) : null}
            </View>

            {history.length > 1 ? (
              <View style={styles.card}>
                <Text style={styles.heading}>روند تغییر نمره</Text>
                {history.map((item) => (
                  <View key={item.wave} style={styles.chartRow}>
                    <Text style={styles.caption}>
                      {item.wave === 1
                        ? "آزمون اولیه"
                        : `نوبت ${fa(item.wave)}`}
                      {" · "}
                      {fa(item.totalScore)}
                    </Text>
                    <View style={styles.track}>
                      <View
                        style={[
                          styles.bar,
                          {
                            width: `${Math.min(100, (item.totalScore / result.maxScore) * 100)}%`,
                          },
                        ]}
                      />
                    </View>
                  </View>
                ))}
              </View>
            ) : null}

            {session.decision ? (
              <Text style={styles.caption}>
                تصمیم ثبت‌شده · {DECISION_LABELS[session.decision]}
              </Text>
            ) : session.resultSeenAt ? (
              DECISIONS.map((decision) => (
                <Action
                  key={decision}
                  label={DECISION_LABELS[decision]}
                  secondary={decision !== result.recommendation}
                  disabled={busy}
                  onPress={() => choose(decision)}
                />
              ))
            ) : (
              <Action
                label="نتیجه رو دیدم"
                disabled={busy}
                onPress={() => updateSession("result-seen")}
              />
            )}
          </>
        ) : null}
      </ScrollView>
      <AppBannerModal
        visible={repeatToConfirm !== null}
        kind="warning"
        title={repeatToConfirm ? DECISION_LABELS[repeatToConfirm] : ""}
        message="با تأیید، پیشرفت تمرین‌ها، نوشته‌ها و ثبت احساسات روزهای انتخاب‌شده پاک می‌شن."
        closeText="انصراف"
        confirmText="تأیید تکرار"
        confirmKind="danger"
        confirmLoading={busy}
        onClose={() => {
          if (!busy) setRepeatToConfirm(null);
        }}
        onConfirm={() => {
          if (repeatToConfirm) saveDecision(repeatToConfirm);
        }}
      />
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: "#070A10" },
  glowTop: {
    position: "absolute",
    top: -80,
    left: -90,
    width: 280,
    height: 280,
    borderRadius: 999,
    backgroundColor: "rgba(212,175,55,.14)",
  },
  glowBottom: {
    position: "absolute",
    bottom: -90,
    right: -100,
    width: 330,
    height: 330,
    borderRadius: 999,
    backgroundColor: "rgba(233,138,21,.105)",
  },
  softGrid: {
    position: "absolute",
    top: 120,
    right: -40,
    width: 160,
    height: 360,
    borderRadius: 999,
    backgroundColor: "rgba(255,255,255,.018)",
    transform: [{ rotate: "-18deg" }],
  },
  headerRow: {
    minHeight: 46,
    marginTop: 4,
    paddingHorizontal: 20,
    justifyContent: "center",
  },
  back: {
    position: "absolute",
    right: 20,
    width: 42,
    height: 42,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderRadius: 14,
    borderColor: "rgba(255,255,255,.10)",
    backgroundColor: "rgba(255,255,255,.045)",
  },
  title: {
    marginHorizontal: 48,
    color: "#F9FAFB",
    fontSize: 23,
    fontWeight: "900",
    textAlign: "center",
    writingDirection: "rtl",
  },
  content: {
    paddingHorizontal: 20,
    paddingTop: 18,
    paddingBottom: 32,
    gap: 12,
  },
  card: {
    backgroundColor: "rgba(12,18,30,.86)",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,.10)",
    borderRadius: 20,
    padding: 16,
    gap: 12,
  },
  introCard: { padding: 20, gap: 14 },
  introIcon: {
    alignSelf: "center",
    width: 56,
    height: 56,
    borderRadius: 18,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(255,255,255,.045)",
    borderColor: "rgba(255,255,255,.10)",
  },
  introIconReady: {
    backgroundColor: "rgba(212,175,55,.14)",
    borderColor: "rgba(212,175,55,.32)",
  },
  introTitle: {
    color: "#F9FAFB",
    fontSize: 19,
    fontWeight: "800",
    textAlign: "center",
    writingDirection: "rtl",
  },
  introBody: {
    color: "rgba(231,238,247,.76)",
    fontSize: 14,
    lineHeight: 25,
    textAlign: "center",
    writingDirection: "rtl",
  },
  progressBlock: { gap: 8 },
  interpretation: {
    borderTopColor: "#313A48",
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 12,
    gap: 6,
  },
  heading: {
    color: "#F9FAFB",
    fontSize: 18,
    fontWeight: "700",
    textAlign: "right",
  },
  body: { color: "#E5E7EB", fontSize: 15, lineHeight: 25, textAlign: "right" },
  caption: {
    color: "#F5D47A",
    fontSize: 14,
    lineHeight: 22,
    textAlign: "right",
  },
  action: {
    backgroundColor: "#D4AF37",
    borderColor: "#D4AF37",
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
  },
  secondary: { backgroundColor: "#17130A", borderColor: "#655331" },
  disabled: { opacity: 0.55 },
  actionText: { color: "#17130A", fontWeight: "700", textAlign: "center" },
  secondaryText: { color: "#F5D47A" },
  chartRow: { gap: 4 },
  track: {
    height: 7,
    borderRadius: 4,
    backgroundColor: "#313A48",
    overflow: "hidden",
  },
  bar: { height: "100%", backgroundColor: "#D4AF37", alignSelf: "flex-end" },
});
