// components/pelekan/TreatmentView.tsx
import { Ionicons } from "@expo/vector-icons";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useFocusEffect, useRouter } from "expo-router";
import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Animated,
  Dimensions,
  Easing,
  Image,
  Modal,
  Pressable,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from "react-native";
import Svg, { Path } from "react-native-svg";
import ActionNode from "./map/ActionNode";
import DayNode from "./map/DayNode";
import PelekanPath from "./map/PelekanPath";
import StageNode from "./map/StageNode";

/* ----------------------------- Types ----------------------------- */
export type PlanStatus = "free" | "pro" | "expired" | "expiring";
export type TreatmentAccess = "full" | "frozen_current" | "archive_only";
export type TabState =
  | "idle"
  | "baseline_assessment"
  | "choose_path"
  | "treating"
  | "review";

export type PelekanTask = {
  id: string;
  titleFa: string;
  description?: string | null;
  sortOrder: number;
  weightPercent: number;
  xpReward: number;
  isRequired: boolean;
};

export type PelekanDay = {
  id: string;
  stageId: string;
  dayNumberInStage: number;
  globalDayNumber: number;
  title: string;
  description?: string | null;
  requiredPercent: number;
  tasks: PelekanTask[];
};

export type PelekanStage = {
  id: string;
  code: string;
  titleFa: string;
  sortOrder: number;
  days: PelekanDay[];
};

export type DayProgressRow = {
  dayId: string;
  status: "active" | "done" | "locked" | "idle" | string;
  completionPercent: number;
  lastActivityAt?: string | null;
  completedAt?: string | null;
  xpEarned?: number | null;
};

export type PelekanState = {
  tabState: TabState;
  user: { planStatus: PlanStatus; daysLeft: number };
  treatmentAccess: TreatmentAccess;
  stages: PelekanStage[];
  progress: {
    activeDayId: string | null;
    dayProgress: DayProgressRow[];
    xpTotal: number;
    streak: {
      currentDays: number;
      bestDays: number;
      lastCompletedAt: string | null;
    };
  } | null;
  ui?: any;
  treatment?: any;
  bastanIntro?: any; // ✅ مهم: از سرور میاد
};

export type HeaderItem = { kind: "header"; id: string; stage: PelekanStage };
export type DayItem = {
  kind: "day";
  id: string;
  day: PelekanDay;
  stage: PelekanStage;
  zig: "L" | "R";
};
export type SpacerItem = { kind: "spacer"; id: string };

export type ResultsItem = {
  kind: "results";
  id: string;
  zig: "L" | "R";
  titleFa: string;
  done: boolean;
};

export type StartItem = {
  kind: "start";
  id: string;
  zig: "L" | "R";
  titleFa: string;
  done: boolean;
};

export type StageNodeItem = {
  kind: "stage_node";
  id: string;
  zig: "L" | "R";
  stage: PelekanStage;
  done?: boolean;
  active?: boolean;
};

export type FollowupItem = {
  kind: "followup";
  id: string;
  zig: "L" | "R";
  active: boolean;
};

export type ListItem =
  | HeaderItem
  | DayItem
  | SpacerItem
  | ResultsItem
  | StartItem
  | StageNodeItem
  | FollowupItem;

type Props = {
  item: ListItem;
  index: number;
  state: PelekanState;

  onTapActiveDay?: (
    day: PelekanDay,
    opts?: { mode: "active" | "preview" },
  ) => void;
  onTapResults?: () => void;
  onTapFollowup?: () => void;
  onTapStart?: () => void;
};

/* ----------------------------- UI Consts ----------------------------- */
const { width: SCREEN_W } = Dimensions.get("window");
const PATH_W = SCREEN_W - 32;
const MID_X = PATH_W / 2;
const NODE_X_LEFT = 70;
const NODE_X_RIGHT = PATH_W - 70;
const NODE_R = 28;
const CELL_H = 120;

const palette = {
  bg: "#0b0f14",
  text: "#F9FAFB",
  pathIdle: "rgba(226,232,240,.55)",
  pathDone: "rgba(34,197,94,.75)",
  node: {
    availableBg: "#17130A",
    availableBorder: "#D4AF37",
    availableIcon: "#F5D47A",
    availableLabel: "#F9FAFB",

    lockedBg: "#0B0F14",
    lockedBorder: "rgba(231,238,247,.22)",
    lockedIcon: "rgba(231,238,247,.55)",
    lockedLabel: "rgba(231,238,247,.55)",

    doneBg: "#0F6B45",
    doneBorder: "#34D399",
    doneIcon: "#FFFFFF",
    doneLabel: "#FFFFFF",
  },
};

const stageIcons: Record<string, any> = {
  bastan: require("../../assets/images/pelekan-icons/01_bastan_Icon.png"),
  gosastan: require("../../assets/images/pelekan-icons/02_gosastan_Icon.png"),
  sookhtan: require("../../assets/images/pelekan-icons/03_sookhtan_Icon.png"),
  sereshtan: require("../../assets/images/pelekan-icons/04_sereshtan_Icon.png"),
  ziestan: require("../../assets/images/pelekan-icons/05_ziestan_Icon.png"),
  sakhtan: require("../../assets/images/pelekan-icons/06_sakhtan_Icon.png"),
  rastan: require("../../assets/images/pelekan-icons/07_rastan_Icon.png"),
};

const pelekanIcons = {
  action: require("../../assets/images/pelekan-icons/pelekan-action-active.png"),
  day: require("../../assets/images/pelekan-icons/pelekan-day-active.png"),
  assessment: require("../../assets/images/pelekan-icons/pelekan-assessment.png"),
  done: require("../../assets/images/pelekan-icons/pelekan-done.png"),
  locked: require("../../assets/images/pelekan-icons/pelekan-locked.png"),
};

// ✅ لوکال: ویس‌های استیج
const KEY_BASTAN_STAGE_AUDIO_V1 = "pelekan:stage_intro:bastan:heard:v1";
const KEY_GOSASTAN_STAGE_AUDIO_V1 = "pelekan:stage_intro:gosastan:heard:v1";
const KEY_SOOKHTAN_STAGE_AUDIO_V1 = "pelekan:stage_intro:sookhtan:heard:v1";

/* ----------------------------- Pulsing ----------------------------- */
function Pulsing({
  children,
  playing,
  style,
}: {
  children: React.ReactNode;
  playing: boolean;
  style?: any;
}) {
  const scale = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    if (!playing) {
      scale.setValue(1);
      return;
    }

    const loop = Animated.loop(
      Animated.sequence([
        Animated.timing(scale, {
          toValue: 1.1,
          duration: 700,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(scale, {
          toValue: 1,
          duration: 700,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ]),
    );

    loop.start();
    return () => loop.stop();
  }, [playing, scale]);

  return (
    <Animated.View style={[style, { transform: [{ scale }] }]}>
      {children}
    </Animated.View>
  );
}

function isDoneRow(dp: DayProgressRow | undefined) {
  if (!dp) return false;
  const st = String(dp.status || "").toLowerCase();
  if (st === "done" || st === "completed") return true;
  if (typeof dp.completionPercent === "number" && dp.completionPercent >= 100)
    return true;
  return false;
}

function toPersianNumber(value: number | string) {
  return String(value).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[Number(d)]);
}

/* ----------------------------- Component (ONE ITEM) ----------------------------- */
const TreatmentView = memo(function TreatmentView({
  item,
  state,
  onTapActiveDay,
  onTapResults,
  onTapFollowup,
  onTapStart,
}: Props) {
  const router = useRouter();
  const activeDayId = state.progress?.activeDayId || null;

  const dayProgressMap = useMemo(() => {
    const m = new Map<string, DayProgressRow>();
    const rows = state.progress?.dayProgress || [];
    for (const r of rows) m.set(r.dayId, r);
    return m;
  }, [state.progress?.dayProgress]);

  // ✅ stage-intro ها (لوکال)
  const [bastanHeard, setBastanHeard] = useState(false);
  const [gosastanHeard, setGosastanHeard] = useState(false);
  const [sookhtanHeard, setSookhtanHeard] = useState(false);

  const refreshLocalHeards = useCallback(async () => {
    try {
      const [b, g, s] = await Promise.all([
        AsyncStorage.getItem(KEY_BASTAN_STAGE_AUDIO_V1),
        AsyncStorage.getItem(KEY_GOSASTAN_STAGE_AUDIO_V1),
        AsyncStorage.getItem(KEY_SOOKHTAN_STAGE_AUDIO_V1),
      ]);
      setBastanHeard(b === "1");
      setGosastanHeard(g === "1");
      setSookhtanHeard(s === "1");
    } catch {}
  }, []);

  useEffect(() => {
    refreshLocalHeards();
  }, [refreshLocalHeards]);

  useFocusEffect(
    useCallback(() => {
      refreshLocalHeards();
    }, [refreshLocalHeards]),
  );

  // ✅ NEW: گیت واقعی از سرور (نه AsyncStorage)
  const bastanIntroCompletedAt =
    state?.bastanIntro?.completedAt ??
    state?.treatment?.bastanIntro?.completedAt ??
    state?.treatment?.start?.completedAt ??
    null;

  const bastanIntroDone = !!bastanIntroCompletedAt;

  // ✅ NEW: مودال تم‌دار برای هشدار
  const [guardOpen, setGuardOpen] = useState(false);
  const [guardText, setGuardText] = useState("ابتدا روی دکمه شروع کلیک کن");

  const openGuard = useCallback((txt?: string) => {
    setGuardText(txt || "ابتدا روی دکمه شروع کلیک کن");
    setGuardOpen(true);
  }, []);

  // ✅ یک مودال برای همه آیتم‌ها (نه تکراری)
  const GuardModal = (
    <Modal
      transparent
      visible={guardOpen}
      animationType="fade"
      onRequestClose={() => setGuardOpen(false)}
    >
      <View style={g.modalBackdrop}>
        <View style={g.modalCard}>
          <Text style={g.modalTitle}>توجه</Text>
          <Text style={g.modalBody}>{guardText}</Text>
          <View style={g.modalActions}>
            <Pressable onPress={() => setGuardOpen(false)} style={g.modalBtn}>
              <Text style={g.modalBtnText}>باشه</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );

  if (item.kind === "spacer") return <View style={{ height: 0 }} />;

    if (item.kind === "followup") {
    const nodeX = item.zig === "L" ? NODE_X_LEFT : NODE_X_RIGHT;
    const pathD = `
      M ${MID_X} ${CELL_H}
      C ${MID_X} ${CELL_H - 30}, ${nodeX} ${CELL_H * 0.65}, ${nodeX} ${CELL_H / 2}
      C ${nodeX} ${CELL_H * 0.35}, ${MID_X} 30, ${MID_X} 0
    `;

    return (
      <View style={{ height: CELL_H, width: PATH_W, alignSelf: "center" }}>
        <PelekanPath
          pathD={pathD}
          done={false}
          idleColor={palette.pathIdle}
          doneColor={palette.pathDone}
        />

        <Pulsing
          playing={item.active}
          style={[
            styles.node,
            {
              left: nodeX - NODE_R,
              top: CELL_H / 2 - NODE_R,
              backgroundColor: item.active
                ? palette.node.availableBg
                : palette.node.lockedBg,
              borderColor: item.active
                ? palette.node.availableBorder
                : palette.node.lockedBorder,
            },
          ]}
        >
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel="سنجش پیشرفت"
            activeOpacity={0.9}
            onPress={onTapFollowup}
            style={styles.nodeInner}
          >
            <Image
              source={pelekanIcons.assessment}
              style={{ width: 26, height: 26, resizeMode: "contain" }}
            />
                        <Text
              accessible={false}
              numberOfLines={1}
              style={{
                position: "absolute",
                top: "100%",
                marginTop: 10,
                left: "50%",
                width: 132,
                transform: [{ translateX: -66 }],
                color: palette.text,
                fontSize: 12,
                fontWeight: "900",
                textAlign: "center",
              }}
            >
              سنجش پیشرفت
            </Text>
          </TouchableOpacity>
        </Pulsing>
      </View>
    );
  }

  // ✅ results (دایره سنجش) — خط صاف عمودی
  if (item.kind === "results") {
    const done = !!item.done;
    const nodeX = MID_X;
    const lineColor = done ? palette.pathDone : palette.pathIdle;

    return (
      <View style={{ height: CELL_H, width: PATH_W, alignSelf: "center" }}>
        {GuardModal}

        <Svg width={PATH_W} height={CELL_H} style={{ position: "absolute" }}>
          {/* هاله طلایی */}
          <Path
            d={`M ${MID_X} ${CELL_H / 2} L ${MID_X} 0`}
            stroke="#D6A94A"
            strokeWidth={34}
            fill="none"
            strokeLinecap="round"
            opacity={0.12}
          />

          {/* طلایی بیرونی */}
          <Path
            d={`M ${MID_X} ${CELL_H / 2} L ${MID_X} 0`}
            stroke="#B8863B"
            strokeWidth={24}
            fill="none"
            strokeLinecap="round"
          />

          {/* بدنه */}
          <Path
            d={`M ${MID_X} ${CELL_H / 2} L ${MID_X} 0`}
            stroke="#121212"
            strokeWidth={17}
            fill="none"
            strokeLinecap="round"
          />

          {/* پیشرفت */}
          <Path
            d={`M ${MID_X} ${CELL_H / 2} L ${MID_X} 0`}
            stroke={lineColor}
            strokeWidth={6}
            fill="none"
            strokeLinecap="round"
          />
        </Svg>

        <TouchableOpacity
          activeOpacity={0.9}
          onPress={() => onTapResults?.()}
          style={[
            styles.node,
            {
              left: nodeX - NODE_R,
              top: CELL_H / 2 - NODE_R,
              backgroundColor: done
                ? palette.node.doneBg
                : palette.node.availableBg,
              borderColor: done
                ? palette.node.doneBorder
                : palette.node.availableBorder,
            },
          ]}
        >
          <Image
            source={pelekanIcons.assessment}
            style={{
              width: 26,
              height: 26,
              resizeMode: "contain",
            }}
          />
          <Text
            style={[
              styles.nodeText,
              {
                color: done
                  ? palette.node.doneLabel
                  : palette.node.availableLabel,
              },
            ]}
          >
            {item.titleFa}
          </Text>
        </TouchableOpacity>
      </View>
    );
  }

  // ✅ start — همان قبلی
  if (item.kind === "start") {
    const nodeX = MID_X;
    const lineColor = palette.pathDone;

    const bg = palette.node.availableBg;
    const border = palette.node.availableBorder;
    const labelCol = palette.node.availableLabel;

    return (
      <View style={{ height: CELL_H, width: PATH_W, alignSelf: "center" }}>
        {GuardModal}

        <Svg width={PATH_W} height={CELL_H} style={{ position: "absolute" }}>
          {/* هاله طلایی */}
          <Path
            d={`M ${MID_X} ${CELL_H} L ${MID_X} 0`}
            stroke="#D6A94A"
            strokeWidth={34}
            fill="none"
            strokeLinecap="round"
            opacity={0.12}
          />

          {/* طلایی بیرونی */}
          <Path
            d={`M ${MID_X} ${CELL_H} L ${MID_X} 0`}
            stroke="#B8863B"
            strokeWidth={24}
            fill="none"
            strokeLinecap="round"
          />

          {/* بدنه */}
          <Path
            d={`M ${MID_X} ${CELL_H} L ${MID_X} 0`}
            stroke="#121212"
            strokeWidth={17}
            fill="none"
            strokeLinecap="round"
          />

          {/* پیشرفت */}
          <Path
            d={`M ${MID_X} ${CELL_H} L ${MID_X} 0`}
            stroke={lineColor}
            strokeWidth={6}
            fill="none"
            strokeLinecap="round"
          />
        </Svg>

        <View
          style={{
            position: "absolute",
            left: nodeX - NODE_R,
            top: CELL_H / 2 - NODE_R,
          }}
        >
          <TouchableOpacity
            activeOpacity={0.9}
            onPress={() => onTapStart?.()}
            style={[
              styles.node,
              {
                backgroundColor: bg,
                borderColor: border,
              },
            ]}
          >
            <Ionicons
              name="play"
              size={22}
              color={palette.node.availableIcon}
            />
          </TouchableOpacity>

          <View
            style={{
              position: "absolute",
              top: NODE_R * 0 + 9,
              left: 80,
              right: 0,
              alignItems: "center",
            }}
          >
            <Text
              style={[
                styles.nodeText,
                {
                  color: labelCol,
                },
              ]}
            >
              {item.titleFa}
            </Text>
          </View>
        </View>
      </View>
    );
  }

  // ✅ stage_node: اینجا گیت درست اعمال میشه
  if (item.kind === "stage_node") {
    const { zig, stage } = item;
    const nodeX = zig === "L" ? NODE_X_LEFT : NODE_X_RIGHT;

    const stageCode = String(stage?.code || "");
    const isBastanStage = stageCode === "bastan";
    const isGosastanStage = stageCode === "gosastan";
    const isSookhtanStage = stageCode === "sookhtan";

    const heard = isBastanStage
      ? bastanHeard
      : isGosastanStage
        ? gosastanHeard
        : isSookhtanStage
          ? sookhtanHeard
          : false;

    const done = !!item.done;
    const active = !!item.active;

    const canOpenStageIntro =
      isBastanStage || isGosastanStage || isSookhtanStage;
    const bastanStageAvailable = isBastanStage && bastanIntroDone;

    const shouldPulseStageNode =
      canOpenStageIntro && (active || bastanStageAvailable) && !done && !heard;

    const stageAvailable = active || bastanStageAvailable;

    const bg =
      done || heard
        ? palette.node.doneBg
        : stageAvailable
          ? palette.node.availableBg
          : palette.node.lockedBg;

    const border =
      done || heard
        ? palette.node.doneBorder
        : stageAvailable
          ? palette.node.availableBorder
          : palette.node.lockedBorder;

    const labelCol =
      done || heard
        ? palette.node.doneLabel
        : stageAvailable
          ? palette.node.availableLabel
          : palette.node.lockedLabel;

    const bottomY = CELL_H;
    const topY = 0;

    const pathD = `
      M ${MID_X} ${bottomY}
      C ${MID_X} ${bottomY - 30}, ${nodeX} ${CELL_H * 0.65}, ${nodeX} ${CELL_H * 0.5}
      C ${nodeX} ${CELL_H * 0.35}, ${MID_X} ${topY + 30}, ${MID_X} ${topY}
    `;
    const wrapProps = isBastanStage
      ? {
          activeOpacity: 0.9,
          onPress: () => {
            // ✅ گیت اصلی همین است: تا intro تمام نشده، stage-intro باز نشود
            if (!bastanIntroDone) {
              openGuard("ابتدا روی دکمه شروع کلیک کن");
              return;
            }
            router.push("/pelekan/bastan/stage-intro" as any);
          },
        }
      : isGosastanStage
        ? {
            activeOpacity: 0.9,
            onPress: () => router.push("/pelekan/gosastan/stage-intro" as any),
          }
        : isSookhtanStage
          ? {
              activeOpacity: 0.9,
              onPress: () =>
                router.push("/pelekan/sookhtan/stage-intro" as any),
            }
          : {};

    const nodePositionStyle = {
      left: nodeX - NODE_R,
      top: CELL_H / 2 - NODE_R,
      backgroundColor: bg,
      borderColor: border,
    };

    const stageNodeContent = (
      <StageNode
        stage={stage}
        stageIcon={stageIcons[stageCode]}
        bg={bg}
        border={border}
        labelColor={labelCol}
        status={done || heard ? "done" : stageAvailable ? "active" : "locked"}
        disabled={!canOpenStageIntro}
        onPress={wrapProps.onPress}
      />
    );

    return (
      <View style={{ height: CELL_H, width: PATH_W, alignSelf: "center" }}>
        {GuardModal}

        <PelekanPath
          pathD={pathD}
          done={done || heard}
          idleColor={palette.pathIdle}
          doneColor={palette.pathDone}
        />

        {shouldPulseStageNode ? (
          <Pulsing playing style={[styles.node, nodePositionStyle]}>
            {stageNodeContent}
          </Pulsing>
        ) : (
          <View style={[styles.node, nodePositionStyle]}>
            {stageNodeContent}
          </View>
        )}
      </View>
    );
  }

  // day
  // day
  const { day, zig, stage } = item as any;

  const access = state.treatmentAccess;
  const canEnterActive = access === "full" || access === "frozen_current";

  const isBastan = String(stage?.code || "") === "bastan";
  const bastanDayNumber = Number(day?.dayNumberInStage || 0);

  /**
   * نکته مهم:
   * بستن با action مستقل مدیریت می‌شود، نه صرفاً activeDayId عمومی پلکان.
   * بعد از کامل شدن intro، اقدام اول بستن برای کاربر Pro-like باید باز باشد.
   * این شرط paywall کاربران free را خراب نمی‌کند چون canEnterActive هنوز چک می‌شود.
   */
  const bastanFirstActionAvailable =
    isBastan && bastanIntroDone && bastanDayNumber === 1;

  const available =
    (!!activeDayId && day.id === activeDayId) || bastanFirstActionAvailable;

  const done = isDoneRow(dayProgressMap.get(day.id));
  const canPressDay = available || done;
  const locked = !available && !done;
  const freeActiveLocked = available && !done && !canEnterActive;
  const shouldPulseDayNode = available && !done && !freeActiveLocked;

  const nodeX = zig === "L" ? NODE_X_LEFT : NODE_X_RIGHT;
  const bg = done
    ? palette.node.doneBg
    : freeActiveLocked
      ? "#2A0F14"
      : available
        ? palette.node.availableBg
        : locked
          ? palette.node.lockedBg
          : palette.node.availableBg;
  const border = done
    ? palette.node.doneBorder
    : freeActiveLocked
      ? "#EF4444"
      : available
        ? palette.node.availableBorder
        : locked
          ? palette.node.lockedBorder
          : palette.node.availableBorder;

  const labelCol = done
    ? palette.node.doneLabel
    : available
      ? palette.node.availableLabel
      : locked
        ? palette.node.lockedLabel
        : palette.node.availableLabel;

  const bottomY = CELL_H;
  const topY = 0;

  const pathD = `
    M ${MID_X} ${bottomY}
    C ${MID_X} ${bottomY - 30}, ${nodeX} ${CELL_H * 0.65}, ${nodeX} ${CELL_H * 0.5}
    C ${nodeX} ${CELL_H * 0.35}, ${MID_X} ${topY + 30}, ${MID_X} ${topY}
  `;

  const nodeIcon = done
    ? pelekanIcons.done
    : locked || freeActiveLocked
      ? pelekanIcons.locked
      : isBastan
        ? pelekanIcons.action
        : pelekanIcons.day;

  const nodePositionStyle = {
    left: nodeX - NODE_R,
    top: CELL_H / 2 - NODE_R,
    backgroundColor: bg,
    borderColor: border,
    opacity: 1,
  };

  const dayNodeContent = isBastan ? (
    <ActionNode
      title={`اقدام ${toPersianNumber(day.dayNumberInStage)}`}
      icon={nodeIcon}
      bg={bg}
      border={border}
      textColor={labelCol}
      onPress={() => {
        if (!canPressDay) return;

        onTapActiveDay?.(day, {
          mode: available ? "active" : "preview",
        });
      }}
    />
  ) : (
    <DayNode
      title={`روز ${toPersianNumber(day.dayNumberInStage)}`}
      icon={nodeIcon}
      bg={bg}
      border={border}
      textColor={labelCol}
      onPress={() => {
        if (!canPressDay) return;

        onTapActiveDay?.(day, {
          mode: available ? "active" : "preview",
        });
      }}
    />
  );

  return (
    <View style={{ height: CELL_H, width: PATH_W, alignSelf: "center" }}>
      {GuardModal}

      <PelekanPath
        pathD={pathD}
        done={done}
        idleColor={palette.pathIdle}
        doneColor={palette.pathDone}
      />

      {shouldPulseDayNode ? (
        <Pulsing playing style={[styles.node, nodePositionStyle]}>
          {dayNodeContent}
        </Pulsing>
      ) : (
        <View style={[styles.node, nodePositionStyle]}>{dayNodeContent}</View>
      )}
    </View>
  );
});
export default TreatmentView;
/* ----------------------------- Styles ----------------------------- */
const styles = StyleSheet.create({
  node: {
    position: "absolute",
    width: NODE_R * 2,
    height: NODE_R * 2,
    borderRadius: 999,
    borderWidth: 2,
    alignItems: "center",
    justifyContent: "center",
    shadowColor: "#000",
    shadowOpacity: 0.18,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 6 },
    elevation: 3,
  },
  nodeInner: {
    width: "100%",
    height: "100%",
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
  },
  nodeText: {
    position: "absolute",
    bottom: -30,
    fontSize: 12,
    fontWeight: "900",
  },
});

const g = StyleSheet.create({
  modalBackdrop: {
    flex: 1,
    backgroundColor: "rgba(0,0,0,0.55)",
    alignItems: "center",
    justifyContent: "center",
    padding: 18,
  },
  modalCard: {
    width: "100%",
    maxWidth: 360,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,.10)",
    backgroundColor: "rgba(3,7,18,.92)",
    padding: 16,
  },
  modalTitle: {
    color: "#F9FAFB",
    fontSize: 16,
    fontWeight: "900",
    textAlign: "right",
  },
  modalBody: {
    marginTop: 10,
    color: "rgba(231,238,247,.75)",
    fontSize: 13,
    lineHeight: 20,
    textAlign: "right",
  },
  modalActions: {
    marginTop: 14,
    flexDirection: "row",
    justifyContent: "flex-start",
  },
  modalBtn: {
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 12,
    backgroundColor: "#E98A15",
  },
  modalBtnText: {
    color: "#0b0f14",
    fontWeight: "900",
    fontSize: 13,
  },
  startText: {
    position: "absolute",
    top: 48,
    fontSize: 12,
    fontWeight: "900",
    color: "#F9FAFB",
  },
});
