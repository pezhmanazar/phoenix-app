
import {
  HB_BASELINE,
  computeHbBaselineScore,
} from "./baselineDefinition.js";

import {
  FOLLOWUP_SCORING_VERSION,
  buildBaselineFollowupStepsLinear,
  computeBaselineFollowupScore,
  toBaselineFollowupUiContent,
} from "./baselineFollowupScoring.js";

export const BASELINE_KIND = "hb_baseline";
export const FOLLOWUP_NODE_CODE = "hb_followup";
export const SOOKHTAN_STAGE_CODE = "sookhtan";
export const SOOKHTAN_TOTAL_DAYS = 14;

const DURATION_QID = "q4_duration";

// ==================================================
// Service errors
// ==================================================

export class BaselineFollowupError extends Error {
  constructor(code, details = {}) {
    super(code);

    this.name = "BaselineFollowupError";
    this.code = code;
    this.details = details;
  }
}

function fail(code, details = {}) {
  throw new BaselineFollowupError(code, details);
}

function requireUserId(userId) {
  if (
    typeof userId !== "string" ||
    userId.trim().length === 0
  ) {
    fail("INVALID_USER_ID");
  }
}

// ==================================================
// Transaction helper
// ==================================================

export async function runFollowupTransaction(
  prisma,
  callback,
) {
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await prisma.$transaction(
        callback,
        {
          isolationLevel: "Serializable",
          maxWait: 5000,
          timeout: 10000,
        },
      );
    } catch (error) {
      const retryable = error?.code === "P2034";

      if (!retryable || attempt === maxAttempts) {
        throw error;
      }

      await new Promise((resolve) =>
        setTimeout(resolve, attempt * 50),
      );
    }
  }
}

// ==================================================
// Sookhtan stage definition
// ==================================================

export async function getSookhtanDays(db) {
  const stage = await db.pelekanStage.findUnique({
    where: {
      code: SOOKHTAN_STAGE_CODE,
    },

    select: {
      id: true,
      code: true,

      days: {
        orderBy: {
          dayNumberInStage: "asc",
        },

        select: {
          id: true,
          dayNumberInStage: true,
          globalDayNumber: true,
        },
      },
    },
  });

  if (!stage) {
    fail("SOOKHTAN_STAGE_NOT_FOUND");
  }

  const days = stage.days;

  const validStructure =
    days.length === SOOKHTAN_TOTAL_DAYS &&
    days.every(
      (day, index) =>
        day.dayNumberInStage === index + 1,
    );

  if (!validStructure) {
    fail("INVALID_SOOKHTAN_STRUCTURE", {
      expectedDays: SOOKHTAN_TOTAL_DAYS,
      actualDays: days.length,
    });
  }

  return days;
}

// ==================================================
// Sookhtan completion
// ==================================================

export async function getSookhtanCompletion(
  db,
  userId,
) {
  requireUserId(userId);

  const days = await getSookhtanDays(db);

  const progressRows =
    await db.pelekanDayProgress.findMany({
      where: {
        userId,

        dayId: {
          in: days.map((day) => day.id),
        },
      },

      select: {
        dayId: true,
        status: true,
        completionPercent: true,
        completedAt: true,
      },
    });

  const progressByDayId = new Map(
    progressRows.map((row) => [row.dayId, row]),
  );

  const completedDays = [];
  const incompleteDays = [];

  for (const day of days) {
    const progress = progressByDayId.get(day.id);

    const isCompleted =
      progress?.status === "completed" &&
      progress.completedAt != null;

    if (isCompleted) {
      completedDays.push(day.dayNumberInStage);
    } else {
      incompleteDays.push(day.dayNumberInStage);
    }
  }

  return {
    allCompleted:
      completedDays.length === SOOKHTAN_TOTAL_DAYS,

    totalDays: SOOKHTAN_TOTAL_DAYS,

    completedCount: completedDays.length,

    completedDays,
    incompleteDays,

    dayIds: days.map((day) => day.id),
  };
}

export async function assertSookhtanCompleted(
  db,
  userId,
) {
  const completion = await getSookhtanCompletion(
    db,
    userId,
  );

  if (!completion.allCompleted) {
    fail("SOOKHTAN_NOT_COMPLETED", {
      completedCount: completion.completedCount,
      totalDays: completion.totalDays,
      incompleteDays: completion.incompleteDays,
    });
  }

  return completion;
}

// ==================================================
// Initial baseline
// ==================================================

export async function getInitialBaseline(
  db,
  userId,
  { recoverMissingResult = false } = {},
) {
  requireUserId(userId);

  const session = await db.assessmentSession.findUnique({
    where: {
      userId_kind: {
        userId,
        kind: BASELINE_KIND,
      },
    },
    select: {
      id: true,
      status: true,
      answersJson: true,
      totalScore: true,
      completedAt: true,
    },
  });

  if (!session) {
    fail("INITIAL_BASELINE_NOT_FOUND");
  }

  if (session.status !== "completed" || !session.completedAt) {
    fail("INITIAL_BASELINE_NOT_COMPLETED");
  }

  const resultKey = {
    userId,
    kind: BASELINE_KIND,
    wave: 1,
  };
  const resultQuery = {
    where: { userId_kind_wave: resultKey },
  };

  let result = await db.assessmentResult.findUnique(resultQuery);

  if (!result && !recoverMissingResult) {
    fail("INITIAL_BASELINE_RESULT_NOT_FOUND");
  }

  const answers = session.answersJson?.answers;
  const durationQuestion = HB_BASELINE.questions.find(
    (question) => question.id === DURATION_QID,
  );
  const initialDurationOptionIndex = answers?.[DURATION_QID];

  if (
    !durationQuestion ||
    !Number.isInteger(initialDurationOptionIndex) ||
    initialDurationOptionIndex < 0 ||
    initialDurationOptionIndex >= durationQuestion.options.length
  ) {
    fail("INVALID_INITIAL_DURATION");
  }

  if (!Number.isInteger(session.totalScore)) {
    fail("INVALID_INITIAL_BASELINE_SCORE");
  }

  const hasCompleteAnswers = HB_BASELINE.questions.every((question) => {
    const index = answers?.[question.id];

    return (
      Number.isInteger(index) &&
      index >= 0 &&
      index < question.options.length
    );
  });

  if (!hasCompleteAnswers) {
    fail("INITIAL_BASELINE_ANSWERS_MISMATCH");
  }

  const calculated = computeHbBaselineScore(answers);

  if (!calculated.ok || calculated.totalScore !== session.totalScore) {
    fail("INITIAL_BASELINE_ANSWERS_MISMATCH");
  }

  if (!result) {
    await db.assessmentResult.createMany({
      data: [
        {
          ...resultKey,
          totalScore: calculated.totalScore,
          scales: {
            level: calculated.level,
            interpretationTextSafe: calculated.safeText,
            maxScore: calculated.maxScore,
          },
          takenAt: session.completedAt,
          proLocked: false,
        },
      ],
      skipDuplicates: true,
    });

    result = await db.assessmentResult.findUnique(resultQuery);

    if (!result) {
      fail("INITIAL_BASELINE_RESULT_NOT_FOUND");
    }
  }

  if (!Number.isInteger(result.totalScore)) {
    fail("INVALID_INITIAL_BASELINE_SCORE");
  }

  if (session.totalScore !== result.totalScore) {
    fail("INITIAL_BASELINE_SCORE_MISMATCH");
  }

  return {
    sessionId: session.id,
    resultId: result.id,
    wave: 1,
    initialScore: result.totalScore,
    initialDurationOptionIndex,
    level: calculated.level,
    takenAt: result.takenAt,
    completedAt: session.completedAt,
  };
}

// ==================================================
// Latest followup session
// ==================================================

export async function getLatestFollowupSession(
  db,
  userId,
) {
  requireUserId(userId);

  return db.baselineFollowupSession.findFirst({
    where: {
      userId,
    },

    orderBy: {
      wave: "desc",
    },

    include: {
      repeatEvent: true,
    },
  });
}

// ==================================================
// Followup eligibility
// ==================================================

export async function getBaselineFollowupEligibility(
  db,
  userId,
) {
  requireUserId(userId);

  const completion = await getSookhtanCompletion(
    db,
    userId,
  );

  const latest = await getLatestFollowupSession(
    db,
    userId,
  );

  const base = {
    code: FOLLOWUP_NODE_CODE,
    required: true,
    canStart: false,
    canResume: false,
    canViewResult: false,
    canDecide: false,
    completedCount: completion.completedCount,
    totalDays: completion.totalDays,
    incompleteDays: completion.incompleteDays,
    latestWave: latest?.wave ?? null,
    decision: latest?.decision ?? null,
  };

    if (!completion.allCompleted) {
    return {
      ...base,
      status: latest?.repeatEvent ? "repeating" : "locked",
      canViewResult: latest?.status === "completed",
    };
  }

  if (!latest) {
    return {
      ...base,
      status: "available",
      canStart: true,
    };
  }

  if (latest.status === "in_progress") {
    return {
      ...base,
      status: "in_progress",
      canResume: true,
    };
  }

  if (latest.status !== "completed") {
    fail("INVALID_FOLLOWUP_SESSION_STATUS");
  }

  if (!latest.decision) {
    return {
      ...base,
      status: "result_pending",
      canViewResult: true,
      canDecide: latest.resultSeenAt != null,
    };
  }

  if (latest.decision === "continue_path") {
    if (!latest.resultSeenAt || !latest.decisionAt) {
      fail("INVALID_FOLLOWUP_DECISION_STATE");
    }

    return {
      ...base,
      status: "completed",
      canViewResult: true,
    };
  }

  const isRepeatDecision =
    latest.decision === "repeat_from_day_7" ||
    latest.decision === "repeat_from_day_1";

  if (!isRepeatDecision) {
    fail("INVALID_FOLLOWUP_DECISION");
  }

  if (
    !latest.repeatEvent ||
    !latest.resultSeenAt ||
    !latest.decisionAt
  ) {
    fail("INVALID_FOLLOWUP_REPEAT_STATE");
  }

    const repeatCompleted = latest.repeatEvent.completedAt != null;

  return {
    ...base,
    status: repeatCompleted ? "available" : "repeating",
    canStart: repeatCompleted,
    canViewResult: true,
  };
}


 // ==================================================
 // Followup session serialization
 // ==================================================

export function serializeFollowupSession(session) {
  const steps = buildBaselineFollowupStepsLinear();

  const content = toBaselineFollowupUiContent();

  const currentStep =
    session.status === "in_progress"
      ? steps[session.currentIndex] ?? null
      : null;

  let step = null;

  if (currentStep?.type === "consent") {
    const item = content.consentSteps.find(
      (s) => s.id === currentStep.id,
    );

    step = {
      ...item,
      type: "consent",
      acknowledged:
        session.answersJson?.consent?.[currentStep.id] === true,
    };
  }

  if (currentStep?.type === "question") {
    const item = content.questions.find(
      (q) => q.id === currentStep.id,
    );

    step = {
      ...item,
      type: "question",
      selectedOptionIndex:
        session.answersJson?.answers?.[currentStep.id] ?? null,
    };
  }

  return {
    sessionId: session.id,
    code: FOLLOWUP_NODE_CODE,
    kind: BASELINE_KIND,

    wave: session.wave,
    status: session.status,
    scoringVersion: session.scoringVersion,

    currentIndex: session.currentIndex,
    totalItems: session.totalItems,

    step,

    canGoPrevious:
      session.status === "in_progress" &&
      session.currentIndex > 0,

    canSubmit:
      session.status === "in_progress" &&
      session.currentIndex === session.totalItems,

    startedAt: session.startedAt,
    completedAt: session.completedAt,
    resultSeenAt: session.resultSeenAt,

    result:
      session.status === "completed"
        ? session.resultJson
        : null,

    decision: session.decision,
    decisionAt: session.decisionAt,
  };
}

// ==================================================
// Start or resume followup
// ==================================================

export async function startBaselineFollowup(
  prisma,
  userId,
) {
  requireUserId(userId);

  return runFollowupTransaction(
    prisma,
    async (tx) => {
      await assertSookhtanCompleted(tx, userId);

      const latest = await getLatestFollowupSession(
        tx,
        userId,
      );

      if (latest?.status === "in_progress") {
        return serializeFollowupSession(latest);
      }

      if (
        latest?.status === "completed" &&
        !latest.decision
      ) {
        return serializeFollowupSession(latest);
      }

      if (latest?.decision === "continue_path") {
        fail("FOLLOWUP_ALREADY_COMPLETED");
      }

      const initial = await getInitialBaseline(tx, userId, {
        recoverMissingResult: true,
      });

      let wave = 2;
      let comparisonWave = 1;
      let comparisonScore = initial.initialScore;

      if (latest) {
        const isRepeatDecision =
          latest.decision === "repeat_from_day_7" ||
          latest.decision === "repeat_from_day_1";

        if (
          latest.status !== "completed" ||
          !isRepeatDecision ||
          !latest.repeatEvent ||
          !latest.resultSeenAt ||
          !latest.decisionAt
        ) {
          fail("INVALID_FOLLOWUP_REPEAT_STATE");
        }

        if (!latest.repeatEvent.completedAt) {
          fail("REPEAT_NOT_COMPLETED");
        }

        if (!Number.isInteger(latest.totalScore)) {
          fail("INVALID_COMPARISON_SCORE");
        }

        if (
          latest.initialScore !== initial.initialScore ||
          latest.initialDurationOptionIndex !==
            initial.initialDurationOptionIndex
        ) {
          fail("INITIAL_BASELINE_CHANGED");
        }

        const previousResult =
          await tx.assessmentResult.findUnique({
            where: {
              userId_kind_wave: {
                userId,
                kind: BASELINE_KIND,
                wave: latest.wave,
              },
            },
          });

        if (
          !previousResult ||
          previousResult.totalScore !== latest.totalScore
        ) {
          fail("FOLLOWUP_RESULT_MISMATCH");
        }

        wave = latest.wave + 1;
        comparisonWave = latest.wave;
        comparisonScore = latest.totalScore;
      }

      const existingResult =
        await tx.assessmentResult.findUnique({
          where: {
            userId_kind_wave: {
              userId,
              kind: BASELINE_KIND,
              wave,
            },
          },
          select: {
            id: true,
          },
        });

      if (existingResult) {
        fail("FOLLOWUP_WAVE_CONFLICT");
      }

      const steps =
        buildBaselineFollowupStepsLinear();

      const session =
        await tx.baselineFollowupSession.create({
          data: {
            userId,
            wave,
            status: "in_progress",

            scoringVersion:
              FOLLOWUP_SCORING_VERSION,

            currentIndex: 0,
            totalItems: steps.length,

            answersJson: {
              consent: {},
              answers: {},
            },

            initialDurationOptionIndex:
              initial.initialDurationOptionIndex,

            initialScore: initial.initialScore,
            comparisonWave,
            comparisonScore,
          },
        });

      return serializeFollowupSession(session);
    },
  );
}

// ==================================================
// Get latest session state
// ==================================================

export async function getBaselineFollowupState(
  prisma,
  userId,
) {
  requireUserId(userId);

  return runFollowupTransaction(
    prisma,
    async (tx) => {
      const eligibility =
        await getBaselineFollowupEligibility(
          tx,
          userId,
        );

      const latest =
        await getLatestFollowupSession(
          tx,
          userId,
        );

      return {
        ...eligibility,

        session: latest
          ? serializeFollowupDecision(latest)
          : null,

        content: toBaselineFollowupUiContent(),
      };
    },
  );
}

// ==================================================
// Validate active session
// ==================================================

async function requireActiveFollowupSession(db, userId, sessionId) {
  requireUserId(userId);
  assertFollowupSessionId(sessionId);

  await assertSookhtanCompleted(db, userId);

  const session = await getLatestFollowupSession(db, userId);

  if (!session || session.id !== sessionId) {
    fail("FOLLOWUP_SESSION_NOT_FOUND");
  }

  assertActiveFollowupSession(session);

  return session;
}

function assertFollowupSessionId(sessionId) {
  if (
    typeof sessionId !== "string" ||
    sessionId.trim().length === 0
  ) {
    fail("INVALID_SESSION_ID");
  }
}

function assertActiveFollowupSession(session) {
  if (session.status !== "in_progress") {
    fail("FOLLOWUP_SESSION_NOT_IN_PROGRESS");
  }

  if (session.scoringVersion !== FOLLOWUP_SCORING_VERSION) {
    fail("FOLLOWUP_SCORING_VERSION_MISMATCH");
  }

  const steps = buildBaselineFollowupStepsLinear();

  if (
    session.totalItems !== steps.length ||
    !Number.isInteger(session.currentIndex) ||
    session.currentIndex < 0 ||
    session.currentIndex > steps.length
  ) {
    fail("INVALID_FOLLOWUP_SESSION_STATE");
  }
}

// ==================================================
// Save answer
// ==================================================

export async function answerBaselineFollowup(
  prisma,
  userId,
  {
    sessionId,
    expectedIndex,
    stepType,
    stepId,
    optionIndex,
    acknowledged,
  } = {},
) {
  return runFollowupTransaction(
    prisma,
    async (tx) => {
      const session =
        await requireActiveFollowupSession(
          tx,
          userId,
          sessionId,
        );

      const steps =
        buildBaselineFollowupStepsLinear();

      if (
        !Number.isInteger(expectedIndex) ||
        expectedIndex !== session.currentIndex
      ) {
        fail("FOLLOWUP_INDEX_MISMATCH", {
          currentIndex: session.currentIndex,
        });
      }

      if (session.currentIndex >= steps.length) {
        fail("FOLLOWUP_ALREADY_ANSWERED");
      }

      const expected = steps[session.currentIndex];

      if (
        expected.type !== stepType ||
        expected.id !== stepId
      ) {
        fail("FOLLOWUP_STEP_MISMATCH", {
          expected: {
            type: expected.type,
            id: expected.id,
            index: session.currentIndex,
          },
        });
      }

      const stored = session.answersJson || {};

      const next = {
        consent: {
          ...(stored.consent || {}),
        },

        answers: {
          ...(stored.answers || {}),
        },
      };

      if (stepType === "consent") {
        if (acknowledged !== true) {
          fail("ACK_REQUIRED");
        }

        next.consent[stepId] = true;
      } else if (stepType === "question") {
        if (
          !Number.isInteger(optionIndex) ||
          optionIndex < 0 ||
          optionIndex >= expected.options.length
        ) {
          fail("OPTION_INVALID");
        }

        next.answers[stepId] = optionIndex;
      } else {
        fail("INVALID_STEP_TYPE");
      }

      const updated =
        await tx.baselineFollowupSession.update({
          where: {
            id: session.id,
          },

          data: {
            answersJson: next,
            currentIndex: session.currentIndex + 1,
          },
        });

      return serializeFollowupSession(updated);
    },
  );
}

// ==================================================
// Return to previous step
// ==================================================

export async function previousBaselineFollowup(
  prisma,
  userId,
  {
    sessionId,
    expectedIndex,
  } = {},
) {
  return runFollowupTransaction(
    prisma,
    async (tx) => {
      const session =
        await requireActiveFollowupSession(
          tx,
          userId,
          sessionId,
        );

      if (
        !Number.isInteger(expectedIndex) ||
        expectedIndex !== session.currentIndex
      ) {
        fail("FOLLOWUP_INDEX_MISMATCH", {
          currentIndex: session.currentIndex,
        });
      }

      if (session.currentIndex === 0) {
        return serializeFollowupSession(session);
      }

      const updated =
        await tx.baselineFollowupSession.update({
          where: {
            id: session.id,
          },

          data: {
            currentIndex: session.currentIndex - 1,
          },
        });

      return serializeFollowupSession(updated);
    },
  );
}

export async function submitBaselineFollowup(
  prisma,
  userId,
  { sessionId } = {},
) {
  requireUserId(userId);
  assertFollowupSessionId(sessionId);

  return runFollowupTransaction(prisma, async (tx) => {
    const session = await tx.baselineFollowupSession.findUnique({
      where: { id: sessionId },
    });

    if (!session || session.userId !== userId) {
      fail("FOLLOWUP_SESSION_NOT_FOUND");
    }

    // A retry can arrive after the user has already chosen to repeat.
    if (session.status === "completed") {
      return serializeFollowupSession(session);
    }

    const latest = await getLatestFollowupSession(tx, userId);

    if (latest?.id !== sessionId) {
      fail("FOLLOWUP_SESSION_NOT_FOUND");
    }

    await assertSookhtanCompleted(tx, userId);
    assertActiveFollowupSession(session);

    if (session.currentIndex !== session.totalItems) {
      fail("FOLLOWUP_NOT_READY_TO_SUBMIT");
    }

    for (const step of buildBaselineFollowupStepsLinear()) {
      if (
        step.type === "consent" &&
        session.answersJson?.consent?.[step.id] !== true
      ) {
        fail("ACK_REQUIRED", { stepId: step.id });
      }
    }

    const initial = await getInitialBaseline(tx, userId, {
      recoverMissingResult: true,
    });

    if (
      session.initialScore !== initial.initialScore ||
      session.initialDurationOptionIndex !== initial.initialDurationOptionIndex
    ) {
      fail("INITIAL_BASELINE_CHANGED");
    }

    if (session.wave < 2 || session.comparisonWave !== session.wave - 1) {
      fail("INVALID_COMPARISON_WAVE");
    }

    const isAfterRepeat = session.wave > 2;
    let comparisonScore = initial.initialScore;
    let comparisonLevel = initial.level;
    let previousConsecutiveUnsuccessfulRepeats = 0;

    if (isAfterRepeat) {
      const previous = await tx.baselineFollowupSession.findUnique({
        where: {
          userId_wave: {
            userId,
            wave: session.comparisonWave,
          },
        },
        include: { repeatEvent: true },
      });

      const previousResult = await tx.assessmentResult.findUnique({
        where: {
          userId_kind_wave: {
            userId,
            kind: BASELINE_KIND,
            wave: session.comparisonWave,
          },
        },
      });

      if (
        previous?.status !== "completed" ||
        !previous.repeatEvent?.completedAt ||
        !previousResult ||
        previousResult.totalScore !== previous.totalScore
      ) {
        fail("FOLLOWUP_RESULT_MISMATCH");
      }

      comparisonScore = previous.totalScore;
      comparisonLevel = previous.level;
      previousConsecutiveUnsuccessfulRepeats =
        previous.resultJson?.consecutiveUnsuccessfulRepeats;

      if (
        !Number.isInteger(previousConsecutiveUnsuccessfulRepeats) ||
        previousConsecutiveUnsuccessfulRepeats < 0
      ) {
        fail("INVALID_REPEAT_COUNT");
      }
    }

    if (comparisonScore !== session.comparisonScore) {
      fail("INVALID_COMPARISON_SCORE");
    }

    const scored = computeBaselineFollowupScore({
      answersByQid: session.answersJson?.answers,
      initialDurationOptionIndex: initial.initialDurationOptionIndex,
      initialScore: initial.initialScore,
      comparisonScore,
      isAfterRepeat,
      previousConsecutiveUnsuccessfulRepeats,
    });

    if (!scored.ok) {
      const { ok, error, ...details } = scored;
      fail(error, details);
    }

    const { ok, initialDurationOptionIndex, ...scores } = scored;
    const result = {
      ...scores,
      wave: session.wave,
      comparisonWave: session.comparisonWave,
      initialLevel: initial.level,
      comparisonLevel,
    };

    const completedAt = new Date();

    const updated = await tx.baselineFollowupSession.update({
      where: { id: session.id },
      data: {
        status: "completed",
        completedAt,
        totalScore: result.totalScore,
        level: result.level,
        delta: result.delta,
        overallDelta: result.overallDelta,
        scenarioCode: result.scenarioCode,
        recommendation: result.recommendation,
        resultJson: result,
      },
    });

    await tx.assessmentResult.create({
      data: {
        userId,
        kind: BASELINE_KIND,
        wave: session.wave,
        totalScore: result.totalScore,
        scales: result,
        takenAt: completedAt,
        proLocked: false,
      },
    });

    return serializeFollowupSession(updated);
  });
}

export async function getBaselineFollowupHistory(db, userId) {
  requireUserId(userId);

  const results = await db.assessmentResult.findMany({
    where: {
      userId,
      kind: BASELINE_KIND,
    },
    orderBy: { wave: "asc" },
    select: {
      wave: true,
      totalScore: true,
      takenAt: true,
      scales: true,
    },
  });

  return results.map(({ scales, ...result }) => ({
    ...result,
    level: scales?.level ?? null,
  }));
}

// ==================================================
// Mark result as seen and record the user's decision
// ==================================================

export async function markBaselineFollowupResultSeen(
  prisma,
  userId,
  { sessionId } = {},
) {
  requireUserId(userId);
  assertFollowupSessionId(sessionId);

  return runFollowupTransaction(prisma, async (tx) => {
    const session = await tx.baselineFollowupSession.findUnique({
      where: { id: sessionId },
    });

    if (!session || session.userId !== userId) {
      fail("FOLLOWUP_SESSION_NOT_FOUND");
    }

    assertCompletedFollowupResult(session);

    if (session.resultSeenAt) {
      return serializeFollowupSession(session);
    }

    const updated = await tx.baselineFollowupSession.update({
      where: { id: session.id },
      data: { resultSeenAt: new Date() },
    });

    return serializeFollowupSession(updated);
  });
}

export async function decideBaselineFollowup(
  prisma,
  userId,
  { sessionId, decision } = {},
  { resetSookhtanForRepeat } = {},
) {
  requireUserId(userId);
  assertFollowupSessionId(sessionId);

  if (
    decision !== "continue_path" &&
    decision !== "repeat_from_day_7" &&
    decision !== "repeat_from_day_1"
  ) {
    fail("INVALID_FOLLOWUP_DECISION");
  }

  return runFollowupTransaction(prisma, async (tx) => {
    const session = await tx.baselineFollowupSession.findUnique({
      where: { id: sessionId },
      include: { repeatEvent: true },
    });

    if (!session || session.userId !== userId) {
      fail("FOLLOWUP_SESSION_NOT_FOUND");
    }

    assertCompletedFollowupResult(session);

    if (!session.resultSeenAt) {
      fail("FOLLOWUP_RESULT_NOT_SEEN");
    }

    if (session.decision) {
      if (session.decision !== decision) {
        fail("FOLLOWUP_DECISION_ALREADY_RECORDED", {
          decision: session.decision,
        });
      }

      if (
        !session.decisionAt ||
        (decision !== "continue_path" && !session.repeatEvent)
      ) {
        fail("INVALID_FOLLOWUP_DECISION_STATE");
      }

      return serializeFollowupDecision(session);
    }

    const latest = await getLatestFollowupSession(tx, userId);

    if (latest?.id !== session.id) {
      fail("FOLLOWUP_SESSION_NOT_CURRENT");
    }

    await assertSookhtanCompleted(tx, userId);

    let repeatEvent = null;

    if (decision !== "continue_path") {
      if (typeof resetSookhtanForRepeat !== "function") {
        fail("FOLLOWUP_REPEAT_UNAVAILABLE");
      }

      const fromDay = decision === "repeat_from_day_7" ? 7 : 1;
      const toDay = SOOKHTAN_TOTAL_DAYS;
      const days = await getSookhtanDays(tx);
      const affectedDayIds = days
        .slice(fromDay - 1, toDay)
        .map((day) => day.id);

      await resetSookhtanForRepeat(tx, {
        userId,
        fromDay,
        toDay,
        affectedDayIds,
      });

      repeatEvent = await tx.sookhtanRepeatEvent.create({
        data: {
          userId,
          followupSessionId: session.id,
          fromDay,
          toDay,
          affectedDayIds,
        },
      });
    }

    const updated = await tx.baselineFollowupSession.update({
      where: { id: session.id },
      data: {
        decision,
        decisionAt: new Date(),
      },
    });

    return serializeFollowupDecision({ ...updated, repeatEvent });
  });
}

function assertCompletedFollowupResult(session) {
  if (
    session.status !== "completed" ||
    !session.completedAt ||
    !session.resultJson
  ) {
    fail("FOLLOWUP_RESULT_NOT_AVAILABLE");
  }
}

function serializeFollowupDecision(session) {
  const { repeatEvent } = session;

  return {
    ...serializeFollowupSession(session),
    repeatEvent: repeatEvent
      ? {
          id: repeatEvent.id,
          fromDay: repeatEvent.fromDay,
          toDay: repeatEvent.toDay,
          affectedDayIds: repeatEvent.affectedDayIds,
          completedAt: repeatEvent.completedAt,
        }
      : null,
  };
}