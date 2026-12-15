
import {
    HB_BASELINE,
    HB_BASELINE_MAX_SCORE,
    computeHbBaselineScore,
    toBaselineUiContent,
} from "./baselineDefinition.js";

export const FOLLOWUP_SCORING_VERSION = 1;

export const FOLLOWUP_DECISIONS = Object.freeze({
  CONTINUE: "continue_path",
  REPEAT_DAY_7: "repeat_from_day_7",
  REPEAT_DAY_1: "repeat_from_day_1",
});

const DURATION_QID = "q4_duration";

const durationQuestion = HB_BASELINE.questions.find(
  (q) => q.id === DURATION_QID,
);

const followupQuestions = HB_BASELINE.questions.filter(
  (q) => q.id !== DURATION_QID,
);

function isValidOptionIndex(question, index) {
  return (
    Number.isInteger(index) &&
    index >= 0 &&
    index < question.options.length
  );
}

function isValidScore(score, durationScore) {
  return (
    Number.isInteger(score) &&
    score >= durationScore &&
    score <= durationScore + 27 &&
    score <= HB_BASELINE_MAX_SCORE
  );
}

function scoringError(error, extra = {}) {
  return {
    ok: false,
    error,
    ...extra,
  };
}

// --------------------------------------------------
// Followup assessment content
// --------------------------------------------------

export function toBaselineFollowupUiContent() {
  const baseline = toBaselineUiContent();

  return {
    ...baseline,

    code: "hb_followup",

    scoringVersion: FOLLOWUP_SCORING_VERSION,

    meta: {
      ...baseline.meta,
      titleFa: "سنجش مجدد آسیب شکست عاطفی",
      descriptionFa:
        "این سنجش کمک می‌کنه تغییرات فشار روانی و جسمی مرتبط با شکست عاطفی یا جدایی رو نسبت به سنجش‌های قبلی بررسی کنی. نتیجه این سنجش جایگزین ارزیابی تخصصی نیست.",
    },

    questions: baseline.questions.filter(
      (q) => q.id !== DURATION_QID,
    ),
  };
}

// --------------------------------------------------
// Followup steps
// --------------------------------------------------

export function buildBaselineFollowupStepsLinear() {
  return [
    ...HB_BASELINE.consentSteps.map((step) => ({
      type: "consent",
      ...step,
    })),

    ...followupQuestions.map((question) => ({
      type: "question",
      ...question,
    })),
  ];
}

// --------------------------------------------------
// Scenario classification
// --------------------------------------------------

export function resolveFollowupScenario(level, delta) {
  if (!Number.isInteger(delta)) {
    return scoringError("INVALID_DELTA");
  }

  const D = FOLLOWUP_DECISIONS;

  let scenarioCode = null;
  let recommendation = null;
  let professionalSupportRecommended = false;
  let increasedCareRecommended = false;

  switch (level) {
    case "manageable": {
      if (delta > 0) {
        scenarioCode = "F01";
        recommendation = D.CONTINUE;
      } else if (delta === 0) {
        scenarioCode = "F02";
        recommendation = D.CONTINUE;
      } else if (delta >= -2) {
        scenarioCode = "F03";
        recommendation = D.CONTINUE;
        increasedCareRecommended = true;
      } else {
        scenarioCode = "F04";
        recommendation = D.REPEAT_DAY_7;
        increasedCareRecommended = true;
      }

      break;
    }

    case "moderate": {
      if (delta >= 5) {
        scenarioCode = "F05";
        recommendation = D.CONTINUE;
      } else if (delta >= 2) {
        scenarioCode = "F06";
        recommendation = D.REPEAT_DAY_7;
      } else if (delta >= 0) {
        scenarioCode = "F07";
        recommendation = D.REPEAT_DAY_1;
      } else {
        scenarioCode = "F08";
        recommendation = D.REPEAT_DAY_1;
        professionalSupportRecommended = true;
      }

      break;
    }

    case "severe": {
      professionalSupportRecommended = true;

      if (delta >= 5) {
        scenarioCode = "F09";
        recommendation = D.CONTINUE;
      } else if (delta >= 2) {
        scenarioCode = "F10";
        recommendation = D.REPEAT_DAY_7;
      } else if (delta >= 0) {
        scenarioCode = "F11";
        recommendation = D.REPEAT_DAY_1;
      } else {
        scenarioCode = "F12";
        recommendation = null;
      }

      break;
    }

    default:
      return scoringError("INVALID_LEVEL");
  }

  return {
    ok: true,
    scenarioCode,
    recommendation,
    professionalSupportRecommended,
    increasedCareRecommended,
  };
}

// --------------------------------------------------
// Consecutive unsuccessful repeats
// --------------------------------------------------

export function isUnsuccessfulFollowupRepeat({
  level,
  delta,
}) {
  return (
    (level === "moderate" || level === "severe") &&
    Number.isInteger(delta) &&
    delta < 2
  );
}

// --------------------------------------------------
// Followup scoring
// --------------------------------------------------

export function computeBaselineFollowupScore({
  answersByQid,
  initialDurationOptionIndex,
  initialScore,
  comparisonScore,
  isAfterRepeat = false,
  previousConsecutiveUnsuccessfulRepeats = 0,
} = {}) {
  if (
    !durationQuestion ||
    !isValidOptionIndex(
      durationQuestion,
      initialDurationOptionIndex,
    )
  ) {
    return scoringError("INVALID_INITIAL_DURATION");
  }

  const durationScore =
    durationQuestion.options[initialDurationOptionIndex].score;

  if (!isValidScore(initialScore, durationScore)) {
    return scoringError("INVALID_INITIAL_SCORE");
  }

  if (!isValidScore(comparisonScore, durationScore)) {
    return scoringError("INVALID_COMPARISON_SCORE");
  }

  if (typeof isAfterRepeat !== "boolean") {
    return scoringError("INVALID_REPEAT_STATUS");
  }

  if (
    !Number.isInteger(previousConsecutiveUnsuccessfulRepeats) ||
    previousConsecutiveUnsuccessfulRepeats < 0 ||
    (!isAfterRepeat &&
      previousConsecutiveUnsuccessfulRepeats !== 0)
  ) {
    return scoringError("INVALID_REPEAT_COUNT");
  }

  const normalizedAnswers = {};

  for (const question of followupQuestions) {
    const index = answersByQid?.[question.id];

    if (index === undefined || index === null) {
      return scoringError("MISSING_ANSWER", {
        missingQid: question.id,
      });
    }

    if (!isValidOptionIndex(question, index)) {
      return scoringError("INVALID_ANSWER", {
        qid: question.id,
      });
    }

    normalizedAnswers[question.id] = index;
  }

  // Preserve the original duration answer.
  // Never use a new duration answer from the client.

  normalizedAnswers[DURATION_QID] =
    initialDurationOptionIndex;

  const scored = computeHbBaselineScore(
    normalizedAnswers,
  );

  if (!scored.ok) {
    return scored;
  }

  const totalScore = scored.totalScore;
  const level = scored.level;

  // Positive delta means improvement in score.

  const delta = comparisonScore - totalScore;
  const overallDelta = initialScore - totalScore;

  const scenario = resolveFollowupScenario(
    level,
    delta,
  );

  if (!scenario.ok) {
    return scenario;
  }

  const unsuccessfulRepeat =
    isAfterRepeat &&
    isUnsuccessfulFollowupRepeat({
      level,
      delta,
    });

  const consecutiveUnsuccessfulRepeats =
    unsuccessfulRepeat
      ? previousConsecutiveUnsuccessfulRepeats + 1
      : 0;

  const persistentPressure =
    consecutiveUnsuccessfulRepeats >= 2;

  const professionalSupportPriority =
    scenario.scenarioCode === "F12" ||
    persistentPressure;

  return {
    ok: true,

    scoringVersion: FOLLOWUP_SCORING_VERSION,

    totalScore,
    maxScore: HB_BASELINE_MAX_SCORE,
    level,

    initialScore,
    comparisonScore,

    delta,
    overallDelta,

    scoreReductionPercent: Math.round(
      (delta / comparisonScore) * 100,
    ),

    overallScoreReductionPercent: Math.round(
      (overallDelta / initialScore) * 100,
    ),

    initialDurationOptionIndex,

    scenarioCode: scenario.scenarioCode,

    recommendation: professionalSupportPriority
      ? null
      : scenario.recommendation,

    professionalSupportRecommended:
      scenario.professionalSupportRecommended ||
      persistentPressure,

    professionalSupportPriority,

    increasedCareRecommended:
      scenario.increasedCareRecommended,

    unsuccessfulRepeat,
    consecutiveUnsuccessfulRepeats,
    persistentPressure,

    availableDecisions: [
      FOLLOWUP_DECISIONS.CONTINUE,
      FOLLOWUP_DECISIONS.REPEAT_DAY_7,
      FOLLOWUP_DECISIONS.REPEAT_DAY_1,
    ],
  };
}
