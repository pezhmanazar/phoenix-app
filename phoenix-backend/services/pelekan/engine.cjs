// services/pelekan/engine.cjs
const { ensureActivePelekanDay } = require("./ensureActivePelekanDay.cjs");

async function refresh(prisma, userId) {
  if (!prisma) throw new Error("PRISMA_REQUIRED");
  if (!userId) throw new Error("USER_ID_REQUIRED");

  const { runFollowupTransaction } = await import(
    "./baselineFollowupService.js"
  );

  return runFollowupTransaction(prisma, (tx) =>
    refreshProgress(tx, userId),
  );
}

async function refreshProgress(prisma, userId) {

  const bastanState = await prisma.bastanState.findUnique({
    where: { userId },
    select: { gosastanUnlockedAt: true },
  });

  const bastanCompleted = !!bastanState?.gosastanUnlockedAt;

  if (!bastanCompleted) {
    return {
      ok: true,
      desiredDayId: null,
      activeDayId: null,
      alreadyActive: false,
      waitingForBastan: true,
    };
  }

  const stages = await prisma.pelekanStage.findMany({
    orderBy: { sortOrder: "asc" },
    select: {
      code: true,
      sortOrder: true,
      days: {
        orderBy: { dayNumberInStage: "asc" },
        select: {
          id: true,
          dayNumberInStage: true,
          globalDayNumber: true,
        },
      },
    },
  });

  const dayBasedStages = stages.filter((stage) => stage.code !== "bastan");
  const orderedDayIds = dayBasedStages.flatMap((stage) =>
    (stage.days || []).map((day) => day.id),
  );

  if (!orderedDayIds.length) {
    return {
      ok: true,
      desiredDayId: null,
      activeDayId: null,
      alreadyActive: false,
      completed: true,
    };
  }

  const progressRows = await prisma.pelekanDayProgress.findMany({
    where: {
      userId,
      dayId: { in: orderedDayIds },
    },
    select: {
      dayId: true,
      status: true,
      completedAt: true,
    },
  });

    const progressMap = new Map(
    progressRows.map((row) => [row.dayId, row]),
  );

  let desiredDayId = null;

  for (const stage of dayBasedStages) {
    if (!stage.days?.length) continue;

    const firstIncompleteDay = stage.days.find(
      (day) => progressMap.get(day.id)?.status !== "completed",
    );

    if (firstIncompleteDay) {
      desiredDayId = firstIncompleteDay.id;
      break;
    }

    if (stage.code === "sookhtan") {
      const followupGate = await checkSookhtanFollowupGate(
        prisma,
        userId,
        stage.days,
        dayBasedStages,
        progressMap,
      );

      if (followupGate) {
        return followupGate;
      }
    }
  }

  if (!desiredDayId) {
    return {
      ok: true,
      desiredDayId: null,
      activeDayId: null,
      alreadyActive: false,
      completed: true,
    };
  }

  const activeDayId = orderedDayIds.find(
    (dayId) => progressMap.get(dayId)?.status === "active",
  );

  if (activeDayId === desiredDayId) {
    return {
      ok: true,
      desiredDayId,
      activeDayId,
      alreadyActive: true,
    };
  }

  const activation = await ensureActivePelekanDay(
    prisma,
    userId,
    desiredDayId,
    { transaction: prisma },
  );

  if (!activation?.ok) {
    return {
      ok: false,
      desiredDayId,
      activeDayId: null,
      alreadyActive: false,
      reason: activation?.reason || "ACTIVATION_FAILED",
    };
  }

  return {
    ok: true,
    desiredDayId,
    activeDayId: desiredDayId,
    alreadyActive: false,
  };
}

async function checkSookhtanFollowupGate(
  tx,
  userId,
  sookhtanDays,
  stages,
  progressMap,
) {
  const latest = await tx.baselineFollowupSession.findFirst({
    where: { userId },
    orderBy: { wave: "desc" },
    select: {
      status: true,
      decision: true,
      decisionAt: true,
      resultSeenAt: true,
      repeatEvent: {
        select: {
          id: true,
          affectedDayIds: true,
          completedAt: true,
        },
      },
    },
  });

  if (!latest) {
    const sookhtanIndex = stages.findIndex(
      (stage) => stage.code === "sookhtan",
    );

    const hasStartedLaterStage = stages
      .slice(sookhtanIndex + 1)
      .some((stage) =>
        stage.days.some((day) => {
          const status = progressMap.get(day.id)?.status;

          return (
            status === "active" ||
            status === "completed" ||
            status === "failed"
          );
        }),
      );

    if (hasStartedLaterStage) {
      return null;
    }
  }

  if (
    latest?.status === "completed" &&
    latest.decision === "continue_path" &&
    latest.decisionAt &&
    latest.resultSeenAt
  ) {
    return null;
  }

  const gateState = {
    desiredDayId: null,
    activeDayId: null,
    alreadyActive: false,
  };

  const hasCompletedAllSookhtanDays =
    sookhtanDays.length === 14 &&
    sookhtanDays.every(
      (day, index) =>
        day.dayNumberInStage === index + 1 &&
        progressMap.get(day.id)?.status === "completed" &&
        progressMap.get(day.id)?.completedAt != null,
    );

  if (!hasCompletedAllSookhtanDays) {
    return {
      ...gateState,
      ok: false,
      reason: "INVALID_SOOKHTAN_COMPLETION_STATE",
    };
  }

  const repeatEvent = latest?.repeatEvent;

  if (repeatEvent && !repeatEvent.completedAt) {
    const fromDay =
      latest.decision === "repeat_from_day_1"
        ? 1
        : latest.decision === "repeat_from_day_7"
          ? 7
          : null;

    const expectedDayIds = fromDay
      ? sookhtanDays.slice(fromDay - 1).map((day) => day.id)
      : [];

    const hasValidRepeat =
      latest.status === "completed" &&
      latest.resultSeenAt &&
      latest.decisionAt &&
      expectedDayIds.length > 0 &&
      repeatEvent.affectedDayIds.length === expectedDayIds.length &&
      expectedDayIds.every(
        (id, index) => id === repeatEvent.affectedDayIds[index],
      );

    if (!hasValidRepeat) {
      return {
        ...gateState,
        ok: false,
        reason: "INVALID_SOOKHTAN_REPEAT_STATE",
      };
    }

    await tx.sookhtanRepeatEvent.updateMany({
      where: {
        id: repeatEvent.id,
        userId,
        completedAt: null,
      },
      data: { completedAt: new Date() },
    });
  }

  return {
    ...gateState,
    ok: true,
    waitingForFollowup: true,
    activeNodeCode: "hb_followup",
  };
}

module.exports = { refresh };
