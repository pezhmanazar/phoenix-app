//phoenix-app\phoenix-backend\services\pelekan\dayBasedStages.js
import { syncUserAchievements } from "../achievements/achievementService.js";

import {
  BaselineFollowupError,
  getSookhtanDays,
  runFollowupTransaction,
} from "./baselineFollowupService.js";
const DAY_BASED_STAGE_CODES = [
  "gosastan",
  "sookhtan",
  "sereshtan",
  "ziestan",
  "sakhtan",
  "rastan",
];

const DAY_TASK_XP_REASONS = [
  "pelekan_day_task_completed",
  "pelekan_day_task_uncompleted",
];

export function isDayBasedStageCode(stageCode) {
  return DAY_BASED_STAGE_CODES.includes(String(stageCode || "").trim());
}

function buildError(error, extra = {}) {
  return { ok: false, error, ...extra };
}

function toDateKey(date = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tehran",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function isSafeNoContactEventType(eventType) {
  return eventType === "none" || eventType === "role_based";
}

function isNoContactTaskCode(taskCode) {
  return typeof taskCode === "string" && taskCode.endsWith("no_contact_check");
}

function summarizeTasks(tasks, progressMap) {
  let requiredTotal = 0;
  let requiredDone = 0;
  let optionalTotal = 0;
  let optionalDone = 0;

  for (const task of tasks || []) {
    const isDone = !!progressMap.get(task.id)?.isDone;

    if (task.isRequired) {
      requiredTotal += 1;
      if (isDone) requiredDone += 1;
    } else {
      optionalTotal += 1;
      if (isDone) optionalDone += 1;
    }
  }

  const allRequiredDone = requiredTotal > 0 && requiredDone === requiredTotal;
  const completionPercent =
    requiredTotal === 0 ? 0 : Math.round((requiredDone / requiredTotal) * 100);

  return {
    requiredTotal,
    requiredDone,
    optionalTotal,
    optionalDone,
    allRequiredDone,
    completionPercent,
  };
}

async function getStageWithDays(prisma, stageCode) {
  return prisma.pelekanStage.findFirst({
    where: { code: stageCode },
    include: {
      days: {
        orderBy: { dayNumberInStage: "asc" },
        include: {
          tasks: {
            orderBy: { sortOrder: "asc" },
          },
        },
      },
    },
  });
}

async function getDayProgressMap(prisma, userId, dayIds) {
  const rows = await prisma.pelekanDayProgress.findMany({
    where: { userId, dayId: { in: dayIds } },
  });

  return new Map(rows.map((row) => [row.dayId, row]));
}

async function getTaskProgressMap(prisma, userId, dayIds) {
  const rows = await prisma.pelekanTaskProgress.findMany({
    where: { userId, dayId: { in: dayIds } },
  });

  return new Map(rows.map((row) => [row.taskId, row]));
}

async function getNetTaskXpByProgressId(tx, userId, progressIds) {
  if (progressIds.length === 0) {
    return new Map();
  }

  const rows = await tx.xpLedger.groupBy({
    by: ["refId"],
    where: {
      userId,
      reason: { in: DAY_TASK_XP_REASONS },
      refType: "pelekan_task_progress",
      refId: { in: progressIds },
    },
    _sum: { amount: true },
  });

  return new Map(
    rows.map((row) => [row.refId, row._sum.amount ?? 0]),
  );
}

async function resolveCurrentDay({ prisma, userId, stageCode }) {
  const stage = await getStageWithDays(prisma, stageCode);
  if (!stage) return buildError("INVALID_STAGE_CODE");
  if (!stage.days?.length) return buildError("STAGE_HAS_NO_DAYS");

  const days = stage.days;
  const dayIds = days.map((d) => d.id);

  const dayProgressMap = await getDayProgressMap(prisma, userId, dayIds);

  const activeDay = days.find((day) => {
    const progress = dayProgressMap.get(day.id);
    return progress?.status === "active";
  });

  if (activeDay) {
    return {
      ok: true,
      stage,
      currentDay: activeDay,
      currentDayProgress: dayProgressMap.get(activeDay.id),
      isTimeLocked: false,
      stageCompleted: false,
    };
  }

  const allDaysCompleted =
    days.length > 0 &&
    days.every((day) => dayProgressMap.get(day.id)?.status === "completed");

  if (allDaysCompleted) {
    const lastDay = days[days.length - 1];

    return {
      ok: true,
      stage,
      currentDay: lastDay,
      currentDayProgress: dayProgressMap.get(lastDay.id) || null,
      isTimeLocked: false,
      stageCompleted: true,
    };
  }

  return buildError("NO_ACTIVE_DAY", { stageCode });
}

async function handleNoContactTask({ prisma, userId, result, now }) {
  const rawEventType = result?.noContactEventType;
  const note =
    typeof result?.noContactNote === "string"
      ? result.noContactNote.trim()
      : null;

  if (
    !rawEventType ||
    !["none", "role_based", "emotional"].includes(String(rawEventType))
  ) {
    return buildError("NO_CONTACT_RESULT_REQUIRED");
  }

  const eventType = String(rawEventType);
  const dateKey = toDateKey(now);

  const existingLog = await prisma.noContactLog.findUnique({
    where: { userId_dateKey: { userId, dateKey } },
    select: { eventType: true, hadContact: true },
  });

  await prisma.noContactLog.upsert({
    where: { userId_dateKey: { userId, dateKey } },
    create: {
      userId,
      dateKey,
      hadContact: eventType === "emotional",
      note: note || null,
      eventType,
      eventAt: now,
    },
    update: {
      hadContact: eventType === "emotional",
      note: note || null,
      eventType,
      eventAt: now,
    },
  });

  const previousEventType =
    existingLog?.eventType || (existingLog?.hadContact ? "emotional" : null);

  const previousSafe = isSafeNoContactEventType(previousEventType);
  const nextSafe = isSafeNoContactEventType(eventType);

  const streak = await prisma.pelekanStreak.upsert({
    where: { userId },
    create: {
      userId,
      currentDays: 0,
      bestDays: 0,
      lastCompletedAt: null,
      yellowCardAt: null,
      noContactWarningState: "none",
      noContactViolationCount: 0,
      noContactResetCount: 0,
      lastNoContactViolationAt: null,
      lastNoContactResetAt: null,
    },
    update: {},
  });

  if (previousSafe && nextSafe) {
    return {
      ok: true,
      noContact: {
        eventType,
        note: note || null,
        streakCurrentDays: streak.currentDays,
        streakBestDays: streak.bestDays,
        reset: false,
        recountSkipped: true,
        streakAction: "unchanged",
        warningState: streak.noContactWarningState || "none",
        violationCount: streak.noContactViolationCount || 0,
        resetCount: streak.noContactResetCount || 0,
      },
    };
  }

  if (previousEventType === "emotional" && eventType === "emotional") {
    return {
      ok: true,
      noContact: {
        eventType,
        note: note || null,
        streakCurrentDays: streak.currentDays,
        streakBestDays: streak.bestDays,
        reset: false,
        recountSkipped: true,
        streakAction: "unchanged",
        warningState: streak.noContactWarningState || "none",
        violationCount: streak.noContactViolationCount || 0,
        resetCount: streak.noContactResetCount || 0,
      },
    };
  }

  if (eventType === "emotional") {
    const currentResetCount = Number(streak.noContactResetCount) || 0;
    const nextViolationCount =
      (Number(streak.noContactViolationCount) || 0) + 1;

    const isBeforeFirstReset = currentResetCount === 0;
    const resetThreshold = isBeforeFirstReset ? 3 : 2;

    if (nextViolationCount >= resetThreshold) {
      const updated = await prisma.pelekanStreak.update({
        where: { userId },
        data: {
          currentDays: 0,
          yellowCardAt: now,
          noContactWarningState: "none",
          noContactViolationCount: 0,
          noContactResetCount: {
            increment: 1,
          },
          lastNoContactViolationAt: now,
          lastNoContactResetAt: now,
        },
      });

      return {
        ok: true,
        noContact: {
          eventType,
          note: note || null,
          streakCurrentDays: updated.currentDays,
          streakBestDays: updated.bestDays,
          reset: true,
          recountSkipped: false,
          streakAction: "reset",
          warningState: updated.noContactWarningState || "none",
          violationCount: updated.noContactViolationCount || 0,
          resetCount: updated.noContactResetCount || 0,
        },
      };
    }

    const warningState =
      isBeforeFirstReset && nextViolationCount === 1
        ? "promise_required"
        : "serious_warning";

    const updated = await prisma.pelekanStreak.update({
      where: { userId },
      data: {
        yellowCardAt: now,
        noContactWarningState: warningState,
        noContactViolationCount: nextViolationCount,
        lastNoContactViolationAt: now,
      },
    });

    return {
      ok: true,
      noContact: {
        eventType,
        note: note || null,
        streakCurrentDays: updated.currentDays,
        streakBestDays: updated.bestDays,
        reset: false,
        recountSkipped: false,
        streakAction: warningState,
        warningState: updated.noContactWarningState || "none",
        violationCount: updated.noContactViolationCount || 0,
        resetCount: updated.noContactResetCount || 0,
      },
    };
  }

  const safeDaysAfterLastReset = await prisma.noContactLog.count({
    where: {
      userId,
      ...(streak.lastNoContactResetAt
        ? { eventAt: { gt: streak.lastNoContactResetAt } }
        : {}),
      OR: [
        { eventType: { in: ["none", "role_based"] } },
        { eventType: null, hadContact: false },
      ],
    },
  });

  const nextCurrentDays = safeDaysAfterLastReset;
  const nextBestDays = Math.max(Number(streak.bestDays) || 0, nextCurrentDays);

  const safeUpdateData = {
    currentDays: nextCurrentDays,
    bestDays: nextBestDays,
    lastCompletedAt: now,

    // فقط هشدار نمایشی پاک می‌شود؛ قول/اخطار/ریست قبلی دست نمی‌خورد
    noContactWarningState: "none",
  };

  const updated = await prisma.pelekanStreak.update({
    where: { userId },
    data: safeUpdateData,
  });

  return {
    ok: true,
    noContact: {
      eventType,
      note: note || null,
      streakCurrentDays: updated.currentDays,
      streakBestDays: updated.bestDays,
      reset: false,
      recountSkipped: false,
      streakAction: "continued",
      warningState: updated.noContactWarningState || "none",
      violationCount: updated.noContactViolationCount || 0,
      resetCount: updated.noContactResetCount || 0,
    },
  };
}

async function rebuildNoContactStreakFromLogs({ prisma, userId }) {
  const logs = await prisma.noContactLog.findMany({
    where: { userId },
    orderBy: [{ dateKey: "asc" }, { eventAt: "asc" }],
  });

  let currentDays = 0;
  let bestDays = 0;
  let lastCompletedAt = null;
  let yellowCardAt = null;
  let noContactWarningState = "none";
  let noContactViolationCount = 0;
  let noContactResetCount = 0;
  let lastNoContactViolationAt = null;
  let lastNoContactResetAt = null;

  for (const log of logs) {
    const eventType = log.eventType || (log.hadContact ? "emotional" : "none");
    const eventAt = log.eventAt || new Date();

    if (isSafeNoContactEventType(eventType)) {
      currentDays += 1;
      bestDays = Math.max(bestDays, currentDays);
      lastCompletedAt = eventAt;

      // فقط هشدار نمایشی پاک می‌شود؛ سابقه لغزش حفظ می‌شود
      noContactWarningState = "none";
      continue;
    }

    if (eventType === "emotional") {
      const isBeforeFirstReset = noContactResetCount === 0;
      const nextViolationCount = noContactViolationCount + 1;
      const resetThreshold = isBeforeFirstReset ? 3 : 2;

      if (nextViolationCount >= resetThreshold) {
        currentDays = 0;
        yellowCardAt = eventAt;
        noContactWarningState = "none";
        noContactViolationCount = 0;
        noContactResetCount += 1;
        lastNoContactViolationAt = eventAt;
        lastNoContactResetAt = eventAt;
      } else {
        yellowCardAt = eventAt;
        noContactWarningState =
          isBeforeFirstReset && nextViolationCount === 1
            ? "promise_required"
            : "serious_warning";
        noContactViolationCount = nextViolationCount;
        lastNoContactViolationAt = eventAt;
      }
    }
  }

  return prisma.pelekanStreak.upsert({
    where: { userId },
    create: {
      userId,
      currentDays,
      bestDays,
      lastCompletedAt,
      yellowCardAt,
      noContactWarningState,
      noContactViolationCount,
      noContactResetCount,
      lastNoContactViolationAt,
      lastNoContactResetAt,
    },
    update: {
      currentDays,
      bestDays,
      lastCompletedAt,
      yellowCardAt,
      noContactWarningState,
      noContactViolationCount,
      noContactResetCount,
      lastNoContactViolationAt,
      lastNoContactResetAt,
    },
  });
}

export async function getDayBasedStageState({ prisma, userId, stageCode }) {
  if (!isDayBasedStageCode(stageCode)) {
    return buildError("INVALID_STAGE_CODE");
  }

  const resolved = await resolveCurrentDay({ prisma, userId, stageCode });
  if (!resolved.ok) return resolved;

  const {
    stage,
    currentDay,
    currentDayProgress,
    isTimeLocked,
    stageCompleted,
  } = resolved;

  const taskProgressMap = await getTaskProgressMap(prisma, userId, [
    currentDay.id,
  ]);
  const noContactStreak = await prisma.pelekanStreak.findUnique({
    where: { userId },
    select: {
      currentDays: true,
      bestDays: true,
      noContactWarningState: true,
      noContactViolationCount: true,
      noContactResetCount: true,
    },
  });
  const summary = summarizeTasks(currentDay.tasks || [], taskProgressMap);

  return {
    ok: true,
    stage: {
      id: stage.id,
      code: stage.code,
      titleFa: stage.titleFa,
      description: null,
    },
    currentDay: {
      id: currentDay.id,
      dayNumberInStage: currentDay.dayNumberInStage,
      globalDayNumber: currentDay.globalDayNumber,
      titleFa: currentDay.title,
      description: currentDay.description,
      status: currentDayProgress?.status || "active",
      completionPercent: currentDayProgress?.completionPercent || 0,
      startedAt: currentDayProgress?.startedAt || null,
      completedAt: currentDayProgress?.completedAt || null,
      unlockedNextAt: currentDayProgress?.unlockedNextAt || null,
      isTimeLocked,
      canReset: currentDayProgress?.status === "active",
      canGoNextDay: !isTimeLocked && currentDayProgress?.status === "completed",
    },
    tasks: (currentDay.tasks || []).map((task) => {
      const p = taskProgressMap.get(task.id);
      const isNoContactTask = isNoContactTaskCode(task.code);

      return {
        id: task.id,
        code: task.code,
        titleFa: task.titleFa,
        description: task.description,
        suggestedTimeFa: task.suggestedTimeFa,
        sortOrder: task.sortOrder,
        isRequired: task.isRequired,
        weightPercent: task.weightPercent,
        xpReward: task.xpReward,
        isDone: !!p?.isDone,
        doneAt: p?.doneAt || null,
        noContactStreak: isNoContactTask
          ? {
              currentDays: noContactStreak?.currentDays || 0,
              bestDays: noContactStreak?.bestDays || 0,
              warningState: noContactStreak?.noContactWarningState || "none",
              violationCount: noContactStreak?.noContactViolationCount || 0,
              resetCount: noContactStreak?.noContactResetCount || 0,
            }
          : null,
      };
    }),
    summary,
    stageCompleted: !!stageCompleted,
  };
}

export async function completeDayBasedTask({
  prisma,
  userId,
  stageCode,
  taskId,
  done,
  result = null,
}) {
  if (!isDayBasedStageCode(stageCode)) {
    return buildError("INVALID_STAGE_CODE");
  }

  const now = new Date();

  const transactionResult = await runFollowupTransaction(prisma, async (tx) => {
    const resolved = await resolveCurrentDay({
      prisma: tx,
      userId,
      stageCode,
      now,
    });
    if (!resolved.ok) return resolved;

    const { currentDay, currentDayProgress, isTimeLocked } = resolved;

    if (!currentDay?.id) return buildError("CURRENT_DAY_NOT_FOUND");
    if (currentDayProgress?.status === "completed" || isTimeLocked) {
      return buildError("DAY_ALREADY_COMPLETED");
    }

    const task = (currentDay.tasks || []).find((t) => t.id === taskId);
    if (!task) return buildError("INVALID_TASK_FOR_CURRENT_DAY");

    let noContactMeta = null;

    const hasNoContactPayload =
      result &&
      typeof result === "object" &&
      typeof result.noContactEventType === "string";

    const isNoContactTask = isNoContactTaskCode(task.code);

    if (done && isNoContactTask && !hasNoContactPayload) {
      return buildError("NO_CONTACT_RESULT_REQUIRED");
    }

    if (done && isNoContactTask && hasNoContactPayload) {
      const noContactResult = await handleNoContactTask({
        prisma: tx,
        userId,
        result,
        now,
      });

      if (!noContactResult.ok) return noContactResult;

      noContactMeta = noContactResult.noContact;
    }

    const existing = await tx.pelekanTaskProgress.findFirst({
      where: { userId, taskId, dayId: currentDay.id },
    });

    const wasDoneBefore = !!existing?.isDone;
    const willBeDone = !!done;

    let taskProgress;
    if (existing) {
      taskProgress = await tx.pelekanTaskProgress.update({
        where: { id: existing.id },
        data: {
          isDone: willBeDone,
          doneAt: willBeDone ? now : null,
        },
      });
    } else {
      taskProgress = await tx.pelekanTaskProgress.create({
        data: {
          userId,
          taskId,
          dayId: currentDay.id,
          isDone: willBeDone,
          doneAt: willBeDone ? now : null,
        },
      });
    }

    const taskXpReward = Number(task.xpReward) || 0;

    const blockedByEmotionalNoContact =
      isNoContactTask && noContactMeta?.eventType === "emotional";

        const repeatEvent =
      stageCode === "sookhtan"
        ? await tx.sookhtanRepeatEvent.findFirst({
            where: {
              userId,
              affectedDayIds: { has: currentDay.id },
              completedAt: null,
            },
            select: { id: true },
          })
        : null;

    const protectedXp = taskProgress.protectedXp ?? 0;
    const trackNetXp = Boolean(repeatEvent) || protectedXp > 0;
    const xpByProgressId = trackNetXp
      ? await getNetTaskXpByProgressId(tx, userId, [taskProgress.id])
      : null;
    const netXp = xpByProgressId?.get(taskProgress.id) ?? 0;

    const shouldAwardXp =
      willBeDone &&
      !wasDoneBefore &&
      taskXpReward > 0 &&
      !blockedByEmotionalNoContact &&
      (!trackNetXp || (protectedXp === 0 && netXp <= 0));

    const shouldRevokeXp =
      !willBeDone && wasDoneBefore && taskXpReward > 0;

    const awardedXp = shouldAwardXp ? taskXpReward : 0;
    const revokedXp = shouldRevokeXp
      ? trackNetXp
        ? Math.min(taskXpReward, Math.max(0, netXp - protectedXp))
        : taskXpReward
      : 0;

    if (awardedXp > 0 || revokedXp > 0) {
      await tx.xpLedger.create({
        data: {
          userId,
          amount: awardedXp - revokedXp,
          reason: awardedXp > 0
            ? "pelekan_day_task_completed"
            : "pelekan_day_task_uncompleted",
          refType: "pelekan_task_progress",
          refId: taskProgress.id,
        },
      });
    }

    const taskProgressRows = await tx.pelekanTaskProgress.findMany({
      where: { userId, dayId: currentDay.id },
    });

    const progressMap = new Map(taskProgressRows.map((r) => [r.taskId, r]));
    const summary = summarizeTasks(currentDay.tasks || [], progressMap);

    const dayUpdateData = {
      completionPercent: summary.completionPercent,
      lastActivityAt: now,
    };

    const xpDelta = awardedXp - revokedXp;

    if (xpDelta !== 0) {
      dayUpdateData.xpEarned = { increment: xpDelta };
    }

    if (summary.allRequiredDone) {
      dayUpdateData.status = "completed";
      dayUpdateData.completedAt = now;
      dayUpdateData.unlockedNextAt = now;
    } else {
      dayUpdateData.status = "active";
      dayUpdateData.completedAt = null;
      dayUpdateData.unlockedNextAt = null;
    }

    const updatedDay = await tx.pelekanDayProgress.update({
      where: { userId_dayId: { userId, dayId: currentDay.id } },
      data: dayUpdateData,
    });

    return {
      ok: true,
      task: {
        id: task.id,
        isDone: !!taskProgress.isDone,
        doneAt: taskProgress.doneAt,
      },
      day: {
        id: currentDay.id,
        status: updatedDay.status,
        completionPercent: updatedDay.completionPercent,
        allRequiredDone: summary.allRequiredDone,
        completedAt: updatedDay.completedAt,
        unlockedNextAt: updatedDay.unlockedNextAt,
        isTimeLocked: false,
        xpEarned: updatedDay.xpEarned,
      },
      meta: {
        noContact: noContactMeta,
        xp: {
          awarded: awardedXp,
          blockedReason: blockedByEmotionalNoContact
            ? "NO_CONTACT_EMOTIONAL"
            : null,
        },
      },
    };
  });
  if (transactionResult?.ok) {
    try {
      const achievementResult = await syncUserAchievements(userId, {
        notifyNew: true,
      });

      transactionResult.meta = {
        ...(transactionResult.meta || {}),
        achievements: {
          newlyUnlocked: achievementResult.newlyUnlocked || [],
        },
      };
    } catch (error) {
      console.warn(
        "[pelekan.dayBasedTask] achievement sync failed:",
        error?.message || "unknown_error",
      );
    }
  }

  return transactionResult;
}

export async function getDayBasedStageDayState({
  prisma,
  userId,
  stageCode,
  dayNumber,
}) {
  if (!isDayBasedStageCode(stageCode)) {
    return buildError("INVALID_STAGE_CODE");
  }

  const requestedDayNumber = Number(dayNumber);
  if (!Number.isInteger(requestedDayNumber) || requestedDayNumber < 1) {
    return buildError("INVALID_DAY_NUMBER");
  }

  const stage = await getStageWithDays(prisma, stageCode);
  if (!stage) return buildError("INVALID_STAGE_CODE");
  if (!stage.days?.length) return buildError("STAGE_HAS_NO_DAYS");

  const day = stage.days.find(
    (d) => Number(d.dayNumberInStage) === requestedDayNumber,
  );
  if (!day) return buildError("DAY_NOT_FOUND");

  const dayProgressMap = await getDayProgressMap(prisma, userId, [day.id]);
  const taskProgressMap = await getTaskProgressMap(prisma, userId, [day.id]);

  const dayProgress = dayProgressMap.get(day.id) || null;

  const noContactStreak = await prisma.pelekanStreak.findUnique({
    where: { userId },
    select: {
      currentDays: true,
      bestDays: true,
      noContactWarningState: true,
      noContactViolationCount: true,
      noContactResetCount: true,
    },
  });

  const summary = summarizeTasks(day.tasks || [], taskProgressMap);

  return {
    ok: true,
    stage: {
      id: stage.id,
      code: stage.code,
      titleFa: stage.titleFa,
      description: null,
    },
    currentDay: {
      id: day.id,
      dayNumberInStage: day.dayNumberInStage,
      globalDayNumber: day.globalDayNumber,
      titleFa: day.title,
      description: day.description,
      status: dayProgress?.status || "locked",
      completionPercent: dayProgress?.completionPercent || 0,
      startedAt: dayProgress?.startedAt || null,
      completedAt: dayProgress?.completedAt || null,
      unlockedNextAt: dayProgress?.unlockedNextAt || null,
      isTimeLocked: false,
      canReset: dayProgress?.status === "active",
      canGoNextDay: false,
    },
    tasks: (day.tasks || []).map((task) => {
      const p = taskProgressMap.get(task.id);
      const isNoContactTask = isNoContactTaskCode(task.code);

      return {
        id: task.id,
        code: task.code,
        titleFa: task.titleFa,
        description: task.description,
        suggestedTimeFa: task.suggestedTimeFa,
        sortOrder: task.sortOrder,
        isRequired: task.isRequired,
        weightPercent: task.weightPercent,
        xpReward: task.xpReward,
        isDone: !!p?.isDone,
        doneAt: p?.doneAt || null,
        noContactStreak: isNoContactTask
          ? {
              currentDays: noContactStreak?.currentDays || 0,
              bestDays: noContactStreak?.bestDays || 0,
              warningState: noContactStreak?.noContactWarningState || "none",
              violationCount: noContactStreak?.noContactViolationCount || 0,
              resetCount: noContactStreak?.noContactResetCount || 0,
            }
          : null,
      };
    }),
    summary,
    stageCompleted: false,
  };
}

export async function resetCurrentDay({ prisma, userId, stageCode }) {
  if (!isDayBasedStageCode(stageCode)) {
    return buildError("INVALID_STAGE_CODE");
  }

  const now = new Date();

  return prisma.$transaction(async (tx) => {
    const resolved = await resolveCurrentDay({
      prisma: tx,
      userId,
      stageCode,
      now,
    });
    if (!resolved.ok) return resolved;

    const { currentDay, currentDayProgress } = resolved;
    if (!currentDay?.id) return buildError("CURRENT_DAY_NOT_FOUND");

        const repeatEvent =
      stageCode === "sookhtan"
        ? await tx.sookhtanRepeatEvent.findFirst({
            where: {
              userId,
              affectedDayIds: { has: currentDay.id },
            },
            select: { id: true },
          })
        : null;

    if (repeatEvent && currentDayProgress?.status !== "active") {
      return buildError("DAY_ALREADY_COMPLETED");
    }

    const existingTaskProgresses = await tx.pelekanTaskProgress.findMany({
      where: { userId, dayId: currentDay.id },
      select: {
        id: true,
        taskId: true,
        isDone: true,
        doneAt: true,
        protectedXp: true,
      },
    });

    const protectedDayXp = existingTaskProgresses.reduce(
      (total, row) => total + row.protectedXp,
      0,
    );

    const completedProgressIds = existingTaskProgresses
      .filter((row) => row.isDone && row.protectedXp === 0)
      .map((row) => row.id);

    if (completedProgressIds.length > 0) {
      await tx.xpLedger.deleteMany({
        where: {
          userId,
          reason: {
            in: ["pelekan_day_task_completed", "pelekan_day_task_uncompleted"],
          },
          refType: "pelekan_task_progress",
          refId: { in: completedProgressIds },
        },
      });
    }

    const hadNoContactTask = (currentDay.tasks || []).some((task) =>
      isNoContactTaskCode(task.code),
    );

      if (hadNoContactTask && !repeatEvent) {
      const noContactTaskIds = (currentDay.tasks || [])
        .filter((task) => isNoContactTaskCode(task.code))
        .map((task) => task.id);

      const noContactProgress = existingTaskProgresses.find((row) =>
        noContactTaskIds.includes(row.taskId),
      );

      const noContactDate =
        noContactProgress?.doneAt || currentDayProgress?.startedAt || now;
      const dateKey = toDateKey(new Date(noContactDate));

      await tx.noContactLog.deleteMany({
        where: { userId, dateKey },
      });

      await rebuildNoContactStreakFromLogs({ prisma: tx, userId });
    }

    await tx.pelekanTaskProgress.updateMany({
      where: { userId, dayId: currentDay.id },
      data: {
        isDone: false,
        doneAt: null,
      },
    });

    const day = await tx.pelekanDayProgress.update({
      where: { userId_dayId: { userId, dayId: currentDay.id } },
      data: {
        status: "active",
        completionPercent: 0,
        completedAt: null,
        unlockedNextAt: null,
        startedAt: now,
        lastActivityAt: now,
        xpEarned: protectedDayXp,
        resetCount: { increment: 1 },
        lastResetAt: now,
      },
    });

    const refreshedTasks = await tx.pelekanTaskProgress.findMany({
      where: { userId, dayId: currentDay.id },
      select: { taskId: true, isDone: true, doneAt: true },
    });

    const byTaskId = new Map(refreshedTasks.map((t) => [t.taskId, t]));

    return {
      ok: true,
      day: {
        id: currentDay.id,
        status: day.status,
        completionPercent: day.completionPercent,
        startedAt: day.startedAt,
        completedAt: day.completedAt,
        unlockedNextAt: day.unlockedNextAt,
        resetCount: day.resetCount,
        lastResetAt: day.lastResetAt,
        xpEarned: day.xpEarned,
      },
      tasks: (currentDay.tasks || []).map((task) => ({
        id: task.id,
        isDone: !!byTaskId.get(task.id)?.isDone,
        doneAt: byTaskId.get(task.id)?.doneAt || null,
      })),
    };
  });
}

export async function resetSookhtanForRepeat(
  tx,
  { userId, fromDay, toDay, affectedDayIds },
) {
  const days = await getSookhtanDays(tx);

  if ((fromDay !== 1 && fromDay !== 7) || toDay !== days.length) {
    throw new BaselineFollowupError("INVALID_SOOKHTAN_REPEAT_RANGE");
  }

  const dayIds = days.slice(fromDay - 1, toDay).map((day) => day.id);

  if (
    !Array.isArray(affectedDayIds) ||
    affectedDayIds.length !== dayIds.length ||
    dayIds.some((id, index) => id !== affectedDayIds[index])
  ) {
    throw new BaselineFollowupError("INVALID_SOOKHTAN_REPEAT_DAYS");
  }

  const taskProgressRows = await tx.pelekanTaskProgress.findMany({
    where: { userId, dayId: { in: dayIds } },
    select: { id: true, dayId: true, protectedXp: true },
  });

  const xpByProgressId = await getNetTaskXpByProgressId(
    tx,
    userId,
    taskProgressRows.map((row) => row.id),
  );

  const protectedXpByDay = new Map();

  for (const row of taskProgressRows) {
    const netXp = xpByProgressId.get(row.id) ?? 0;
    const protectedXp = Math.max(row.protectedXp, netXp);

    if (protectedXp !== row.protectedXp) {
      await tx.pelekanTaskProgress.update({
        where: { id: row.id },
        data: { protectedXp },
      });
    }

    protectedXpByDay.set(
      row.dayId,
      (protectedXpByDay.get(row.dayId) ?? 0) + protectedXp,
    );
  }

  await tx.pelekanTaskProgress.updateMany({
    where: { userId, dayId: { in: dayIds } },
    data: {
      isDone: false,
      doneAt: null,
    },
  });

  const now = new Date();
  const firstDayId = dayIds[0];

  for (const dayId of dayIds) {
    const isFirstDay = dayId === firstDayId;

    const updated = await tx.pelekanDayProgress.updateMany({
      where: { userId, dayId, status: "completed" },
      data: {
        status: isFirstDay ? "active" : "locked",
        completionPercent: 0,
        ...(isFirstDay ? { startedAt: now } : {}),
        completedAt: null,
        minDoneAt: null,
        fullDoneAt: null,
        unlockedNextAt: null,
        lastActivityAt: isFirstDay ? now : null,
        xpEarned: protectedXpByDay.get(dayId) ?? 0,
      },
    });

    if (updated.count !== 1) {
      throw new BaselineFollowupError("SOOKHTAN_REPEAT_DAY_NOT_COMPLETED", {
        dayId,
      });
    }
  }
}
