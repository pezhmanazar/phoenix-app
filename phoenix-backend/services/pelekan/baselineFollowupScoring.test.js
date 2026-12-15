
import assert from "node:assert/strict";
import test from "node:test";

import { HB_BASELINE } from "./baselineDefinition.js";

import {
    buildBaselineFollowupStepsLinear,
    computeBaselineFollowupScore,
    FOLLOWUP_DECISIONS,
    FOLLOWUP_SCORING_VERSION,
    isUnsuccessfulFollowupRepeat,
    resolveFollowupScenario,
    toBaselineFollowupUiContent,
} from "./baselineFollowupScoring.js";

const D = FOLLOWUP_DECISIONS;

const questions = HB_BASELINE.questions.filter(
  (q) => q.id !== "q4_duration",
);

function makeAnswers(totalScore, durationIndex = 0) {
  const durationQuestion = HB_BASELINE.questions.find(
    (q) => q.id === "q4_duration",
  );

  const durationScore =
    durationQuestion.options[durationIndex].score;

  let remaining = totalScore - durationScore;

  assert.ok(remaining >= 0 && remaining <= 27);

  const answers = {};

  for (const q of questions) {
    const score = Math.min(3, remaining);

    const index = q.options.findIndex(
      (o) => o.score === score,
    );

    assert.ok(index >= 0);

    answers[q.id] = index;
    remaining -= score;
  }

  assert.equal(remaining, 0);

  return answers;
}

function score(current, previous, extra = {}) {
  return computeBaselineFollowupScore({
    answersByQid: makeAnswers(current),
    initialDurationOptionIndex: 0,
    initialScore: previous,
    comparisonScore: previous,
    ...extra,
  });
}

// --------------------------------------------------
// All 12 scenarios and decision boundaries
// --------------------------------------------------

const cases = [
  ["F01", 7, 9, D.CONTINUE],
  ["F02", 7, 7, D.CONTINUE],
  ["F03", 7, 6, D.CONTINUE],
  ["F03", 7, 5, D.CONTINUE],
  ["F04", 7, 4, D.REPEAT_DAY_7],

  ["F05", 14, 19, D.CONTINUE],
  ["F06", 14, 18, D.REPEAT_DAY_7],
  ["F06", 14, 16, D.REPEAT_DAY_7],
  ["F07", 14, 15, D.REPEAT_DAY_1],
  ["F07", 14, 14, D.REPEAT_DAY_1],
  ["F08", 14, 13, D.REPEAT_DAY_1],

  ["F09", 20, 25, D.CONTINUE],
  ["F10", 20, 24, D.REPEAT_DAY_7],
  ["F10", 20, 22, D.REPEAT_DAY_7],
  ["F11", 20, 21, D.REPEAT_DAY_1],
  ["F11", 20, 20, D.REPEAT_DAY_1],
  ["F12", 20, 19, null],
];

for (const [
  scenarioCode,
  current,
  previous,
  recommendation,
] of cases) {
  test(
    `${scenarioCode}: ${previous} -> ${current}`,
    () => {
      const result = score(current, previous);

      assert.equal(result.ok, true);
      assert.equal(result.totalScore, current);
      assert.equal(result.delta, previous - current);
      assert.equal(result.scenarioCode, scenarioCode);
      assert.equal(result.recommendation, recommendation);
      assert.equal(result.availableDecisions.length, 3);

      assert.equal(
        result.professionalSupportRecommended,
        current >= 20 || scenarioCode === "F08",
      );
    },
  );
}

// --------------------------------------------------
// Severity boundaries
// --------------------------------------------------

for (const [value, expectedLevel] of [
  [1, "manageable"],
  [9, "manageable"],
  [10, "moderate"],
  [19, "moderate"],
  [20, "severe"],
  [28, "severe"],
]) {
  test(`Severity boundary: ${value}`, () => {
    const result = score(value, value);

    assert.equal(result.ok, true);
    assert.equal(result.level, expectedLevel);
  });
}

// --------------------------------------------------
// Original duration must remain unchanged
// --------------------------------------------------

test("Original duration answer is preserved", () => {
  const answers = makeAnswers(20, 4);

  // A conflicting client duration answer must be ignored.
  answers.q4_duration = 0;

  const result = computeBaselineFollowupScore({
    answersByQid: answers,
    initialDurationOptionIndex: 4,
    initialScore: 25,
    comparisonScore: 25,
  });

  assert.equal(result.ok, true);
  assert.equal(result.totalScore, 20);
  assert.equal(result.delta, 5);
  assert.equal(result.scenarioCode, "F09");
  assert.equal(result.initialDurationOptionIndex, 4);
  assert.equal(answers.q4_duration, 0);
});

test("Maximum possible score is 31", () => {
  const result = computeBaselineFollowupScore({
    answersByQid: makeAnswers(31, 4),
    initialDurationOptionIndex: 4,
    initialScore: 31,
    comparisonScore: 31,
  });

  assert.equal(result.ok, true);
  assert.equal(result.totalScore, 31);
  assert.equal(result.maxScore, 31);
});

// --------------------------------------------------
// Initial and previous assessment comparisons
// --------------------------------------------------

test("Initial and previous comparisons are independent", () => {
  const result = score(15, 20, {
    initialScore: 25,
  });

  assert.equal(result.ok, true);
  assert.equal(result.delta, 5);
  assert.equal(result.overallDelta, 10);
  assert.equal(result.scoreReductionPercent, 25);
  assert.equal(result.overallScoreReductionPercent, 40);
});

test("Worsening produces negative score reduction", () => {
  const result = score(20, 10);

  assert.equal(result.delta, -10);
  assert.equal(result.scoreReductionPercent, -100);
  assert.equal(result.professionalSupportPriority, true);
  assert.equal(result.recommendation, null);
});

// --------------------------------------------------
// Consecutive unsuccessful repeats
// --------------------------------------------------

test("First followup is not counted as a repeat", () => {
  const result = score(20, 20);

  assert.equal(result.unsuccessfulRepeat, false);
  assert.equal(result.consecutiveUnsuccessfulRepeats, 0);
  assert.equal(result.persistentPressure, false);
});

test("First unsuccessful repeat", () => {
  const result = score(20, 21, {
    isAfterRepeat: true,
  });

  assert.equal(result.unsuccessfulRepeat, true);
  assert.equal(result.consecutiveUnsuccessfulRepeats, 1);
  assert.equal(result.persistentPressure, false);
  assert.equal(result.recommendation, D.REPEAT_DAY_1);
});

test("Second consecutive unsuccessful repeat", () => {
  const result = score(20, 21, {
    isAfterRepeat: true,
    previousConsecutiveUnsuccessfulRepeats: 1,
  });

  assert.equal(result.unsuccessfulRepeat, true);
  assert.equal(result.consecutiveUnsuccessfulRepeats, 2);
  assert.equal(result.persistentPressure, true);
  assert.equal(result.professionalSupportPriority, true);
  assert.equal(result.recommendation, null);
  assert.equal(result.scenarioCode, "F11");
});

test("Persistent moderate pressure also triggers support", () => {
  const result = score(15, 15, {
    isAfterRepeat: true,
    previousConsecutiveUnsuccessfulRepeats: 1,
  });

  assert.equal(result.persistentPressure, true);
  assert.equal(result.professionalSupportRecommended, true);
  assert.equal(result.professionalSupportPriority, true);
  assert.equal(result.recommendation, null);
});

test("Improvement of two points breaks unsuccessful streak", () => {
  const result = score(20, 22, {
    isAfterRepeat: true,
    previousConsecutiveUnsuccessfulRepeats: 1,
  });

  assert.equal(result.unsuccessfulRepeat, false);
  assert.equal(result.consecutiveUnsuccessfulRepeats, 0);
  assert.equal(result.persistentPressure, false);
});

test("Manageable pressure breaks unsuccessful streak", () => {
  const result = score(9, 10, {
    isAfterRepeat: true,
    previousConsecutiveUnsuccessfulRepeats: 1,
  });

  assert.equal(result.unsuccessfulRepeat, false);
  assert.equal(result.consecutiveUnsuccessfulRepeats, 0);
  assert.equal(result.persistentPressure, false);
});

test("Worsening during repeat is unsuccessful", () => {
  assert.equal(
    isUnsuccessfulFollowupRepeat({
      level: "moderate",
      delta: -3,
    }),
    true,
  );
});

// --------------------------------------------------
// Invalid inputs
// --------------------------------------------------

test("Invalid duration indexes are rejected", () => {
  for (const index of [-1, 5, 1.5, "0", null]) {
    const result = score(10, 15, {
      initialDurationOptionIndex: index,
    });

    assert.equal(result.ok, false);
    assert.equal(result.error, "INVALID_INITIAL_DURATION");
  }
});

test("Invalid initial score is rejected", () => {
  const result = score(10, 15, {
    initialScore: 0,
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, "INVALID_INITIAL_SCORE");
});

test("Impossible comparison score is rejected", () => {
  const result = score(10, 15, {
    comparisonScore: 31,
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, "INVALID_COMPARISON_SCORE");
});

test("Missing answer is rejected", () => {
  const answers = makeAnswers(10);

  delete answers.q1_thoughts;

  const result = score(10, 15, {
    answersByQid: answers,
  });

  assert.equal(result.ok, false);
  assert.equal(result.error, "MISSING_ANSWER");
});

test("Invalid answer indexes are rejected", () => {
  for (const value of [-1, 4, 1.5, "1", NaN, Infinity]) {
    const answers = makeAnswers(10);

    answers.q1_thoughts = value;

    const result = score(10, 15, {
      answersByQid: answers,
    });

    assert.equal(result.ok, false);
    assert.equal(result.error, "INVALID_ANSWER");
  }
});

test("Invalid repeat status is rejected", () => {
  const result = score(10, 15, {
    isAfterRepeat: "true",
  });

  assert.equal(result.error, "INVALID_REPEAT_STATUS");
});

test("Invalid repeat count is rejected", () => {
  const result = score(10, 15, {
    previousConsecutiveUnsuccessfulRepeats: -1,
  });

  assert.equal(result.error, "INVALID_REPEAT_COUNT");
});

test("Invalid level and delta are rejected", () => {
  assert.equal(
    resolveFollowupScenario("unknown", 1).ok,
    false,
  );

  assert.equal(
    resolveFollowupScenario("moderate", 1.5).ok,
    false,
  );
});

// --------------------------------------------------
// UI content and assessment isolation
// --------------------------------------------------

test("Followup UI contains nine questions without scores", () => {
  const content = toBaselineFollowupUiContent();

  assert.equal(content.kind, "hb_baseline");
  assert.equal(content.code, "hb_followup");
  assert.equal(content.questions.length, 9);
  assert.equal(content.consentSteps.length, 2);

  assert.equal(
    content.scoringVersion,
    FOLLOWUP_SCORING_VERSION,
  );

  assert.ok(
    content.questions.every(
      (q) => q.id !== "q4_duration",
    ),
  );

  assert.ok(
    content.questions.every(
      (q) => q.options.every(
        (o) => !("score" in o),
      ),
    ),
  );
});

test("Followup contains eleven total steps", () => {
  const steps = buildBaselineFollowupStepsLinear();

  assert.equal(steps.length, 11);
  assert.equal(
    steps.filter((s) => s.type === "consent").length,
    2,
  );
  assert.equal(
    steps.filter((s) => s.type === "question").length,
    9,
  );
});

test("Original baseline definition remains unchanged", () => {
  assert.equal(HB_BASELINE.kind, "hb_baseline");
  assert.equal(HB_BASELINE.questions.length, 10);

  assert.ok(
    HB_BASELINE.questions.some(
      (q) => q.id === "q4_duration",
    ),
  );
});

// --------------------------------------------------
// Exhaustive feasible score combinations
// --------------------------------------------------

test("All 3920 feasible score combinations", () => {
  let checked = 0;

  const durationQuestion = HB_BASELINE.questions.find(
    (q) => q.id === "q4_duration",
  );

  for (
    let durationIndex = 0;
    durationIndex < durationQuestion.options.length;
    durationIndex++
  ) {
    const min =
      durationQuestion.options[durationIndex].score;

    const max = min + 27;

    for (let current = min; current <= max; current++) {
      for (
        let previous = min;
        previous <= max;
        previous++
      ) {
        const result = computeBaselineFollowupScore({
          answersByQid: makeAnswers(
            current,
            durationIndex,
          ),
          initialDurationOptionIndex: durationIndex,
          initialScore: previous,
          comparisonScore: previous,
        });

        assert.equal(result.ok, true);
        assert.equal(result.totalScore, current);
        assert.equal(result.delta, previous - current);

        assert.match(
          result.scenarioCode,
          /^F(0[1-9]|1[0-2])$/,
        );

        assert.equal(
          result.level,
          current <= 9
            ? "manageable"
            : current <= 19
              ? "moderate"
              : "severe",
        );

        assert.equal(
          result.availableDecisions.length,
          3,
        );

        checked++;
      }
    }
  }

  assert.equal(checked, 3920);
});
