// routes/pelekan.js
import express from "express";
import authUser from "../middleware/authUser.js";
import { syncUserAchievements } from "../services/achievements/achievementService.js";
import {
  BaselineFollowupError,
  answerBaselineFollowup,
  decideBaselineFollowup,
  getBaselineFollowupHistory,
  getBaselineFollowupState,
  markBaselineFollowupResultSeen,
  previousBaselineFollowup,
  startBaselineFollowup,
  submitBaselineFollowup,
} from "../services/pelekan/baselineFollowupService.js";
import {
  completeDayBasedTask,
  getDayBasedStageDayState,
  getDayBasedStageState,
  isDayBasedStageCode,
  resetCurrentDay,
  resetSookhtanForRepeat,
} from "../services/pelekan/dayBasedStages.js";
import engineModule from "../services/pelekan/engine.cjs";
import prisma from "../utils/prisma.js";

import {
  HB_BASELINE,
  computeHbBaselineScore,
  toBaselineUiContent
} from "../services/pelekan/baselineDefinition.js";

const pelekanEngine = engineModule.default ?? engineModule;

const router = express.Router();
router.use(express.json());

function noStore(res) {
  res.setHeader(
    "Cache-Control",
    "no-store, no-cache, must-revalidate, max-age=0, s-maxage=0",
  );
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Surrogate-Control", "no-store");
  res.setHeader("Vary", "Origin");
}

/** planStatus + daysLeft */
function getPlanStatus(plan, planExpiresAt) {
  const now = new Date();

  if (plan === "pro") {
    if (!planExpiresAt) return { planStatus: "pro", daysLeft: 0 };

    const exp = new Date(planExpiresAt);
    const msLeft = exp.getTime() - now.getTime();
    const daysLeft = Math.max(0, Math.ceil(msLeft / (1000 * 60 * 60 * 24)));

    if (msLeft <= 0) return { planStatus: "expired", daysLeft: 0 };
    return { planStatus: "pro", daysLeft };
  }

  return { planStatus: "free", daysLeft: 0 };
}

/** access model for fairness */
function computeTreatmentAccess(planStatus, hasAnyProgressFinal) {
  if (planStatus === "pro" || planStatus === "expiring") return "full";
  if (hasAnyProgressFinal) return "frozen_current";
  return "archive_only";
}

/** paywall model */
function computePaywall(planStatus, hasAnyProgressFinal) {
  if (planStatus !== "pro" && planStatus !== "expiring") {
    return {
      needed: true,
      reason: hasAnyProgressFinal ? "continue_treatment" : "start_treatment",
    };
  }
  return { needed: false, reason: null };
}

/** debug overrides */
function applyDebugPlan(req, planStatus, daysLeft) {
  let planStatusFinal = planStatus;
  let daysLeftFinal = daysLeft;

  const debugPlan = String(req.query?.debugPlan || "")
    .toLowerCase()
    .trim();
  if (debugPlan === "pro") planStatusFinal = "pro";
  if (debugPlan === "expired") planStatusFinal = "expired";
  if (debugPlan === "free") planStatusFinal = "free";

  return { planStatusFinal, daysLeftFinal };
}

function applyDebugProgress(req, hasAnyProgress) {
  let hasAnyProgressFinal = hasAnyProgress;
  const debugProgress = String(req.query?.debugProgress || "")
    .toLowerCase()
    .trim();
  if (debugProgress === "has") hasAnyProgressFinal = true;
  if (debugProgress === "none") hasAnyProgressFinal = false;
  return hasAnyProgressFinal;
}

function isDebugAllowed(req) {
  const isProd = process.env.NODE_ENV === "production";
  return !isProd;
}

// -------------------- Baseline Assessment (hb_baseline) --------------------

function buildBaselineStepsLinear() {
  return [
    ...HB_BASELINE.consentSteps.map((s) => ({ type: "consent", ...s })),
    ...HB_BASELINE.questions.map((q) => ({ type: "question", ...q })),
  ];
}

/** Returns ALL missing steps (for review_missing UI) */
function getMissingSteps(answersJson) {
  const aj = answersJson || {};
  const consent = aj?.consent || {};
  const answers = aj?.answers || {};
  const missing = [];

  for (const s of HB_BASELINE.consentSteps) {
    if (consent[s.id] !== true) missing.push({ type: "consent", id: s.id });
  }
  for (const q of HB_BASELINE.questions) {
    const v = answers[q.id];
    if (typeof v !== "number") missing.push({ type: "question", id: q.id });
  }
  return missing;
}

/** WCDN workaround: for baseline endpoints, prefer 200 + {ok:false} instead of 4xx (to avoid HTML error pages) */
function baselineError(res, error, extra = {}) {
  return res.json({ ok: false, error, ...extra });
}

/** ✅ WCDN workaround: for bastan endpoints (and any endpoint behind WCDN that must never HTML), prefer 200 + {ok:false} */
function wcdnOkError(res, error, extra = {}) {
  return res.json({ ok: false, error, ...extra });
}

function canUnlockGosastanGate({
  actionsProgress,
  contractSignedAt,
  lastSafetyCheckAt,
  lastSafetyCheckResult,
  gosastanUnlockedAt,
}) {
  if (gosastanUnlockedAt) return true;

  const actionsOk =
    Array.isArray(actionsProgress) &&
    actionsProgress.length > 0 &&
    actionsProgress.every((a) => (a?.completed || 0) >= (a?.minRequired || 0));
  if (!actionsOk) return false;

  if (!contractSignedAt) return false;
  if (!lastSafetyCheckAt) return false;

  // enum values: none | role_based | emotional  => only "none" is safe
  if (lastSafetyCheckResult !== "none") return false;

  return true;
}

/* ===========================
   ✅ ADDED: Bastan action->day sync
   - Each Bastan action (sortOrder 1..8) == one Bastan day (dayNumberInStage 1..8)
   - When action i is done => day i completed, day i+1 becomes active
   - Self-heal: also upserts BastanActionProgress from SubtaskProgress
   =========================== */
async function syncBastanActionsToDays(
  prisma,
  userId,
  stages,
  now = new Date(),
) {
  // find bastan stage + days
  const bastanStage = (stages || []).find((s) => s.code === "bastan");
  if (!bastanStage) return;

  const bastanDays = (bastanStage.days || [])
    .slice()
    .sort((a, b) => (a.dayNumberInStage || 0) - (b.dayNumberInStage || 0));

  if (!bastanDays.length) return;

  // action defs (ordered)
  const actions = await prisma.bastanActionDefinition.findMany({
    orderBy: { sortOrder: "asc" },
    select: {
      id: true,
      sortOrder: true,
      minRequiredSubtasks: true,
      totalSubtasks: true,
    },
  });

  if (!actions.length) return;

  // Keep only first N where N = min(actions, days)
  const N = Math.min(actions.length, bastanDays.length);

  // Preload existing dayProgress for these days (for faster + safer updates)
  const dayIds = bastanDays.slice(0, N).map((d) => d.id);
  const existingDP = await prisma.pelekanDayProgress.findMany({
    where: { userId, dayId: { in: dayIds } },
    select: {
      dayId: true,
      status: true,
      completionPercent: true,
      startedAt: true,
      completedAt: true,
    },
  });

  const dpByDayId = new Map(existingDP.map((r) => [r.dayId, r]));

  // compute each action doneCount from subtasks, and self-heal BastanActionProgress
  const actionStates = [];
  for (let i = 0; i < N; i++) {
    const a = actions[i];
    const minReq = Number(a.minRequiredSubtasks || 0);

    const doneCount = await prisma.bastanSubtaskProgress.count({
      where: { userId, actionId: a.id, isDone: true },
    });

    const status = doneCount >= minReq ? "done" : "active";

    await prisma.bastanActionProgress.upsert({
      where: { userId_actionId: { userId, actionId: a.id } },
      create: {
        userId,
        actionId: a.id,
        status,
        doneSubtasksCount: doneCount,
        minRequiredSubtasks: minReq,
        totalSubtasks: Number(a.totalSubtasks || 0),
        // startedAt/completedAt را اینجا دست نمی‌زنیم چون ممکنه جای دیگه مدیریت بشه
      },
      update: {
        status,
        doneSubtasksCount: doneCount,
        minRequiredSubtasks: minReq,
        totalSubtasks: Number(a.totalSubtasks || 0),
      },
    });

    actionStates.push({
      index: i,
      minReq,
      doneCount,
      isDone: doneCount >= minReq,
    });
  }

  // find first incomplete action
  let firstIncomplete = actionStates.find((x) => !x.isDone);
  const allDone = !firstIncomplete;
  const activeIndex = allDone ? N - 1 : firstIncomplete.index;

  // helper: upsert day progress
  async function upsertDay(dayId, data) {
    const existing = dpByDayId.get(dayId);

    const nextStatus = data.status ?? existing?.status ?? "active";

    const nextCompletionPercent =
      typeof data.completionPercent === "number"
        ? data.completionPercent
        : (existing?.completionPercent ?? 0);

    const nextStartedAt = existing?.startedAt || data.startedAt || now;

    const nextCompletedAt =
      nextStatus === "completed"
        ? existing?.completedAt || data.completedAt || now
        : (data.completedAt ?? null);

    await prisma.pelekanDayProgress.upsert({
      where: { userId_dayId: { userId, dayId } },
      create: {
        userId,
        dayId,
        status: nextStatus,
        completionPercent: nextCompletionPercent,
        startedAt: nextStartedAt,
        lastActivityAt: now,
        deadlineAt: null,
        completedAt: nextCompletedAt,
        xpEarned: data.xpEarned ?? 0,
      },
      update: {
        status: nextStatus,
        completionPercent: nextCompletionPercent,
        startedAt: nextStartedAt,
        lastActivityAt: now,
        completedAt: nextCompletedAt,
      },
    });
  }

  // 1) mark all days before activeIndex as completed(100)
  for (let i = 0; i < activeIndex; i++) {
    const day = bastanDays[i];
    await upsertDay(day.id, {
      status: "completed",
      completionPercent: 100,
      completedAt: now,
      startedAt: dpByDayId.get(day.id)?.startedAt || now,
    });
  }

  // 2) active day: reflect progress as percent based on action minReq
  {
    const day = bastanDays[activeIndex];
    const st = actionStates[activeIndex];
    const minReq = Math.max(1, Number(st.minReq || 1));
    const pct = st.isDone
      ? 100
      : Math.min(99, Math.round((st.doneCount / minReq) * 100));

    await upsertDay(day.id, {
      status: st.isDone ? "completed" : "active",
      completionPercent: pct,
      completedAt: st.isDone ? now : null,
      startedAt: dpByDayId.get(day.id)?.startedAt || now,
    });

    // اگر همین active هم done شد، روز بعدی باید active شود (در همان request)
    if (st.isDone && activeIndex + 1 < N) {
      const nextDay = bastanDays[activeIndex + 1];
      await upsertDay(nextDay.id, {
        status: "active",
        completionPercent: 0,
        completedAt: null,
        startedAt: dpByDayId.get(nextDay.id)?.startedAt || now,
      });
    }
  }

  // 3) safety self-heal: اگر برای روزهای بعدی رکورد active ساخته شده بود، پاکش کن (جز completed ها)
  const futureDayIds = bastanDays.slice(activeIndex + 2, N).map((d) => d.id);
  if (futureDayIds.length) {
    await prisma.pelekanDayProgress.deleteMany({
      where: {
        userId,
        dayId: { in: futureDayIds },
        status: { not: "completed" },
      },
    });
  }
}

/* ---------- GET /api/pelekan/stats ---------- */
/*
 * Lightweight endpoint for Phoenix/profile statistics.
 * فقط آمار خلاصه را برمی‌گرداند و engine/state کامل را اجرا نمی‌کند.
 */
router.get("/stats", authUser, async (req, res) => {
  try {
    noStore(res);

    const phone = req.user?.phone;

    if (!phone) {
      return res.status(401).json({
        ok: false,
        error: "UNAUTHORIZED",
      });
    }

    const user = await prisma.user.findUnique({
      where: { phone },
      select: { id: true },
    });

    if (!user) {
      return res.status(404).json({
        ok: false,
        error: "USER_NOT_FOUND",
      });
    }

    const [completedDays, xpAgg] = await Promise.all([
      prisma.pelekanDayProgress.count({
        where: {
          userId: user.id,
          status: "completed",
        },
      }),

      prisma.xpLedger.aggregate({
        where: {
          userId: user.id,
        },
        _sum: {
          amount: true,
        },
      }),
    ]);

    const xpTotal = xpAgg?._sum?.amount || 0;

    return res.json({
      ok: true,
      data: {
        completedDays,
        xpTotal,
      },
    });
  } catch (e) {
    console.error("[pelekan.stats] error:", e?.message || "unknown_error");

    return res.status(500).json({
      ok: false,
      error: "SERVER_ERROR",
    });
  }
});

/* ---------- GET /api/pelekan/state ---------- */

router.get("/state", authUser, async (req, res) => {
  try {
    noStore(res);
    const phone = req.user?.phone;
    if (!phone) {
      return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
    }

    // ✅ NEW: explicit treatment entry from UI (e.g. ReviewResult "Go to Pelekan")
    const enterTreatment = String(req.query?.enterTreatment || "") === "1";

    // 1) user first
    const user = await prisma.user.findUnique({
      where: { phone },
      select: { id: true, plan: true, planExpiresAt: true },
    });
    if (!user) return res.json({ ok: false, error: "USER_NOT_FOUND" });

    // ensure PelekanProgress exists (self-heal)
    await prisma.pelekanProgress.upsert({
      where: { userId: user.id },
      update: { lastActiveAt: new Date() },
      create: { userId: user.id, lastActiveAt: new Date() },
    });

    // ✅ Read progressRow (we need bastanUnlockedAt later)
    let progressRow = await prisma.pelekanProgress.findUnique({
      where: { userId: user.id },
      select: { bastanUnlockedAt: true, bastanIntroAudioCompletedAt: true },
    });

    // ✅ engine signature: (prisma, userId)
    let engineState = await pelekanEngine.refresh(prisma, user.id);
    if (!engineState?.ok) {
      return res.status(409).json({
        ok: false,
        error: "PROGRESSION_SYNC_FAILED",
        detail: engineState?.error || null,
      });
    }

    // ✅ ADDED: bastan intro state (source of truth: PelekanProgress)
    const pelekanProg =
      progressRow ||
      (await prisma.pelekanProgress.findUnique({
        where: { userId: user.id },
        select: { bastanIntroAudioCompletedAt: true, bastanUnlockedAt: true },
      }));

    // backward-compatible fallback (اگر هنوز ستون قدیمی روی bastanState داشتی)
    let bastanState = null;
    try {
      bastanState = await prisma.bastanState.findUnique({
        where: { userId: user.id },
        select: { introAudioCompletedAt: true },
      });
    } catch {
      bastanState = null;
    }

    const introDone = !!(
      pelekanProg?.bastanIntroAudioCompletedAt ||
      bastanState?.introAudioCompletedAt
    );

    // 2) reviewSession AFTER user
    const reviewSession = await prisma.pelekanReviewSession.findUnique({
      where: { userId: user.id },
      select: {
        id: true,
        status: true,
        chosenPath: true,
        currentTest: true,
        currentIndex: true,
        test1CompletedAt: true,
        test2CompletedAt: true,
        test2SkippedAt: true,
        paywallShownAt: true,
        unlockedAt: true,
        startedAt: true,
        completedAt: true,
        updatedAt: true,
      },
    });

    // 3) review object safely
    const review = reviewSession
      ? { hasSession: true, session: reviewSession }
      : { hasSession: false, session: null };

    const basePlan = getPlanStatus(user.plan, user.planExpiresAt);
    const { planStatusFinal, daysLeftFinal } = applyDebugPlan(
      req,
      basePlan.planStatus,
      basePlan.daysLeft,
    );

    const isProLike =
      planStatusFinal === "pro" || planStatusFinal === "expiring";

    // ✅ IMPORTANT: Unlock treatment only AFTER intro is done + paywall is effectively passed
    const canUnlockTreatmentNow = introDone && isProLike;

    // ✅ Unlock treatment as soon as intro is done + user is Pro-like
    // ✅ (Do NOT depend on enterTreatment=1, because skip_review users may never call it.)
    if (canUnlockTreatmentNow && !pelekanProg?.bastanUnlockedAt) {
      await prisma.pelekanProgress.update({
        where: { userId: user.id },
        data: { bastanUnlockedAt: new Date() },
      });

      progressRow = await prisma.pelekanProgress.findUnique({
        where: { userId: user.id },
        select: { bastanUnlockedAt: true, bastanIntroAudioCompletedAt: true },
      });

      engineState = await pelekanEngine.refresh(prisma, user.id);
      if (!engineState?.ok) {
        return res.status(409).json({
          ok: false,
          error: "PROGRESSION_SYNC_FAILED",
          detail: engineState?.error || null,
        });
      }
    }

    // baseline session (hb_baseline)
    const baselineSession = await prisma.assessmentSession.findUnique({
      where: { userId_kind: { userId: user.id, kind: HB_BASELINE.kind } },
      select: {
        id: true,
        kind: true,
        status: true,
        currentIndex: true,
        totalItems: true,
        startedAt: true,
        completedAt: true,
        totalScore: true,
        scalesJson: true,
      },
    });

    const isBaselineInProgress = baselineSession?.status === "in_progress";
    const isBaselineCompleted = baselineSession?.status === "completed";
    const seenAt = baselineSession?.scalesJson?.baselineResultSeenAt || null;

    const baselineNeedsResultScreen =
      isBaselineCompleted && !!baselineSession?.totalScore && !seenAt;

    // content
    const stages = await prisma.pelekanStage.findMany({
      orderBy: { sortOrder: "asc" },
      include: {
        days: {
          orderBy: { dayNumberInStage: "asc" },
          include: { tasks: { orderBy: { sortOrder: "asc" } } },
        },
      },
    });

    /* ===========================
       🔽 ADDED: AWARDS (medals/badges)
       =========================== */

    const userMedals = await prisma.userMedal.findMany({
      where: { userId: user.id },
      select: {
        medal: {
          select: {
            code: true,
            titleFa: true,
            description: true,
            iconKey: true,
          },
        },
      },
    });

    const userBadges = await prisma.userIdentityBadge.findMany({
      where: { userId: user.id },
      select: {
        badge: {
          select: {
            code: true,
            titleFa: true,
            description: true,
            iconKey: true,
          },
        },
      },
    });

    const awards = {
      medals: (userMedals || []).map((m) => m.medal).filter(Boolean),
      badges: (userBadges || []).map((b) => b.badge).filter(Boolean),
    };

    // ✅ review state helpers
    const chosenPath = String(reviewSession?.chosenPath || ""); // "" | "skip_review" | "review"
    const reviewFinished =
      chosenPath === "review" &&
      (!!reviewSession?.test2CompletedAt ||
        !!reviewSession?.test2SkippedAt ||
        !!reviewSession?.completedAt);

    const reviewInProgress = chosenPath === "review" && !reviewFinished;

    // no content
    if (!stages.length) {
      const hasAnyProgressFinal = applyDebugProgress(req, false);

      let tabState = "idle";
      if (isBaselineInProgress) tabState = "baseline_assessment";

      // ✅ IMPORTANT: treating باید از review_result بالاتر باشد
      if (
        !isBaselineInProgress &&
        (enterTreatment || chosenPath === "skip_review")
      ) {
        tabState = "treating";
      } else if (!isBaselineInProgress && reviewInProgress) {
        tabState = "review";
      } else if (!isBaselineInProgress && reviewFinished && !enterTreatment) {
        tabState = "review_result";
      } else if (isBaselineCompleted) {
        tabState = "choose_path";
      }

      const treatmentAccess = computeTreatmentAccess(
        planStatusFinal,
        hasAnyProgressFinal,
      );

      const suppressPaywall = tabState !== "treating";
      const paywall = suppressPaywall
        ? { needed: false, reason: null }
        : computePaywall(planStatusFinal, hasAnyProgressFinal);

      return res.json({
        ok: true,
        data: {
          tabState,
          user: { planStatus: planStatusFinal, daysLeft: daysLeftFinal },
          treatmentAccess,
          ui: {
            paywall,
            flags: {
              suppressPaywall,
              isBaselineInProgress,
              isBaselineCompleted,
            },
          },
          baseline: baselineSession
            ? {
                session: {
                  id: baselineSession.id,
                  status: baselineSession.status,
                  totalScore: baselineSession.totalScore,
                  level: baselineSession.scalesJson?.level || null,
                  interpretationText:
                    baselineSession.scalesJson?.interpretationTextSafe || null,
                  completedAt: baselineSession.completedAt,
                },
                content: toBaselineUiContent(),
              }
            : null,
          path: null,
          review,
          bastanIntro: null,
          treatment: null,
          hasContent: false,
          message: "pelekan_content_empty",
          stages: [],
          progress: null,
          awards,
        },
      });
    }

    const unlockedAt =
      progressRow?.bastanUnlockedAt || pelekanProg?.bastanUnlockedAt || null;

    // progress
    const dayProgress = await prisma.pelekanDayProgress.findMany({
      where: { userId: user.id },
      select: {
        dayId: true,
        status: true,
        completionPercent: true,
        startedAt: true,
        deadlineAt: true,
        lastActivityAt: true,
        completedAt: true,
        xpEarned: true,
      },
    });

    const taskProgress = await prisma.pelekanTaskProgress.findMany({
      where: { userId: user.id },
      select: { taskId: true, isDone: true, doneAt: true, dayId: true },
    });

    const streak = await prisma.pelekanStreak.findUnique({
      where: { userId: user.id },
      select: {
        currentDays: true,
        bestDays: true,
        lastCompletedAt: true,
        yellowCardAt: true,
      },
    });

    const xpAgg = await prisma.xpLedger.aggregate({
      where: { userId: user.id },
      _sum: { amount: true },
    });
    const xpTotal = xpAgg?._sum?.amount || 0;

    // NOTE:
    // "bastan" is action-based in UI, not day-based.
    // However, treatment state still relies on pelekanDayProgress as the
    // persisted progression source to resolve the currently active item
    // when engineState.activeDayId is missing.
    const allStageDayIds = new Set(
      stages.flatMap((s) => (s.days || []).map((d) => d.id)),
    );

    const activeDayIdFromProgress =
      dayProgress.find((dp) => {
        const status = String(dp.status || "").toLowerCase();

        return (
          allStageDayIds.has(dp.dayId) &&
          !dp.completedAt &&
          (status === "active" || status === "in_progress")
        );
      })?.dayId || null;

    const activeDayIdRaw = engineState?.waitingForFollowup
      ? null
      : engineState?.activeDayId || activeDayIdFromProgress || null;

    const hasAnyProgress = Array.isArray(dayProgress) && dayProgress.length > 0;
    const hasAnyProgressFinal = applyDebugProgress(req, hasAnyProgress);

    //----------------------------------------------------------------------------------
    // ✅ ورود به treating فقط اگر:
    // - کاربر skip_review کرده باشد
    // - یا واقعاً progress درمانی دارد
    // - یا treatment unlocked شده (bastanUnlockedAt)
    const isTreatmentEntry =
      chosenPath === "skip_review" || hasAnyProgressFinal || !!unlockedAt;

    // ✅ شروع واقعی درمان فقط بعد از intro + unlock شدن است
    const hasStartedTreatment = introDone && !!unlockedAt;

    // ✅ activeDayId نهایی: قبل از intro، null (و قبل از unlock هم null)
    const activeDayId = !introDone || !unlockedAt ? null : activeDayIdRaw;

    let tabState = "idle";

    if (isBaselineInProgress) tabState = "baseline_assessment";
    else if (baselineNeedsResultScreen) tabState = "baseline_result";
    else if (isBaselineCompleted && !reviewSession?.chosenPath)
      tabState = "choose_path";
    else if (reviewInProgress) tabState = "review";
    else if (enterTreatment || isTreatmentEntry) tabState = "treating";
    else if (reviewFinished && !enterTreatment) tabState = "review_result";
    else tabState = "idle";

    // ✅ SELF-HEAL: اگر درمان عملاً شروع شده/ورود درمانی داریم، اجازه نده روی review_result بماند
    if (
      (hasStartedTreatment || isTreatmentEntry) &&
      tabState === "review_result"
    ) {
      tabState = "treating";
    }

    const treatmentAccess = computeTreatmentAccess(
      planStatusFinal,
      hasStartedTreatment,
    );

    // ✅ paywall فقط وقتی treating هستیم و introDone شده مطرح است
    const suppressPaywall =
      tabState !== "treating" ||
      !introDone ||
      tabState === "baseline_assessment";

    const paywall = suppressPaywall
      ? { needed: false, reason: null }
      : computePaywall(planStatusFinal, hasStartedTreatment);

    let treatment = null;
    if (tabState === "treating") {
      const allDays = stages.flatMap((s) => s.days);

      const activeDay = activeDayId
        ? allDays.find((d) => d.id === activeDayId)
        : null;

      const activeStage = activeDay
        ? stages.find((s) => s.id === activeDay.stageId)
        : engineState?.activeStageCode
          ? stages.find((s) => s.code === engineState.activeStageCode) || null
          : null;

      treatment = {
        activeStage: activeStage?.code || null,
        activeDay: activeDay ? activeDay.dayNumberInStage : null,
        stages: stages.map((s) => ({
          code: s.code,
          title: s.titleFa,
          status: s.id === activeStage?.id ? "active" : "locked",
        })),
        day: activeDay
          ? {
              number: activeDay.dayNumberInStage,
              status: "active",
              minPercent: 70,
              percentDone:
                dayProgress.find((dp) => dp.dayId === activeDayId)
                  ?.completionPercent ?? 0,
              timing: {
                unlockedNextAt: null,
                minDoneAt: null,
                fullDoneAt: null,
              },
            }
          : null,

        start: {
          required: !introDone,
          completedAt:
            pelekanProg?.bastanIntroAudioCompletedAt ||
            bastanState?.introAudioCompletedAt ||
            null,
        },
      };
    }

    return res.json({
      ok: true,
      data: {
        tabState,
        user: { planStatus: planStatusFinal, daysLeft: daysLeftFinal },
        treatmentAccess,
        ui: {
          paywall,
          flags: { suppressPaywall, isBaselineInProgress, isBaselineCompleted },
        },
        baseline: baselineSession
          ? { session: baselineSession, content: toBaselineUiContent() }
          : null,
        path: null,
        review,
        bastanIntro: {
          completedAt:
            pelekanProg?.bastanIntroAudioCompletedAt ||
            bastanState?.introAudioCompletedAt ||
            null,
          required: true,
          lockedActionsUntilDone: !introDone,
        },
        treatment,
        hasContent: true,
        stages,
        progress: {
          activeDayId,
          activeNodeCode: hasStartedTreatment
            ? engineState?.activeNodeCode ?? null
            : null,
          dayProgress,
          taskProgress,
          xpTotal,
          streak: streak || {
            currentDays: 0,
            bestDays: 0,
            lastCompletedAt: null,
            yellowCardAt: null,
          },
        },
        awards,
      },
    });
  } catch (e) {
    console.error("[pelekan.state] error:", e?.message || "unknown_error");
    return res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

// -------------------- Review Choose Path --------------------
// POST /api/pelekan/review/choose  body: { phone, choice: "skip_review" | "review" }
router.post("/review/choose", authUser, async (req, res) => {
  try {
    noStore(res);

    const phone = req.user?.phone;
    if (!phone) {
      return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
    }
    const choice = String(req.body?.choice || "").trim();

    if (choice !== "skip_review" && choice !== "review") {
      return res.status(400).json({ ok: false, error: "CHOICE_REQUIRED" });
    }

    const user = await prisma.user.findUnique({
      where: { phone },
      select: { id: true },
    });
    if (!user)
      return res.status(404).json({ ok: false, error: "USER_NOT_FOUND" });

    const now = new Date();

    // 1) upsert review session
    const session = await prisma.pelekanReviewSession.upsert({
      where: { userId: user.id },
      create: {
        userId: user.id,
        chosenPath: choice,
        status: choice === "review" ? "in_progress" : "completed_locked",
        startedAt: now,
        completedAt: null,
        test2SkippedAt: null,
        updatedAt: now,
      },
      update: {
        chosenPath: choice,
        status: choice === "review" ? "in_progress" : "completed_locked",
        completedAt: null,
        test2SkippedAt: null,
        updatedAt: now,
      },
      select: {
        id: true,
        status: true,
        chosenPath: true,
        completedAt: true,
        test2SkippedAt: true,
        updatedAt: true,
      },
    });

    // 2) اگر کاربر skip_review زد -> فقط وارد حالت درمان شود (treating entry)
    // ✅ اکشن‌ها هنوز قفل می‌مانند تا intro کامل شود و paywall رد شود.
    if (choice === "skip_review") {
      // ✅ Persist "treating entry" marker (do NOT unlock actions here)
      await prisma.pelekanProgress.upsert({
        where: { userId: user.id },
        create: {
          userId: user.id,
          lastActiveAt: now,
          // bastanUnlockedAt را اینجا ست نمی‌کنیم
        },
        update: {
          lastActiveAt: now,
          // bastanUnlockedAt را اینجا ست نمی‌کنیم
        },
      });

      // B) ریست دو آزمون آخر
      const RESET_KINDS = ["relationship_rescan", "ex_returns"];

      await prisma.assessmentResult.deleteMany({
        where: { userId: user.id, kind: { in: RESET_KINDS } },
      });

      await prisma.assessmentSession.deleteMany({
        where: { userId: user.id, kind: { in: RESET_KINDS } },
      });
    }

    return res.json({ ok: true, data: { session } });
  } catch (e) {
    console.error(
      "[pelekan.review.choose] error:",
      e?.message || "unknown_error",
    );
    return res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

/* ---------- GET /api/pelekan/bastan/state ---------- */
router.get("/bastan/state", authUser, async (req, res) => {
  try {
    noStore(res);
    const phone = req.user?.phone;
    if (!phone) {
      return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
    }

    const user = await prisma.user.findUnique({
      where: { phone },
      select: { id: true, plan: true, planExpiresAt: true },
    });
    // ✅ به جای 404 (که پشت WCDN ممکن است HTML شود) 200+ok:false
    if (!user) return wcdnOkError(res, "USER_NOT_FOUND");

    const basePlan = getPlanStatus(user.plan, user.planExpiresAt);
    const { planStatusFinal, daysLeftFinal } = applyDebugPlan(
      req,
      basePlan.planStatus,
      basePlan.daysLeft,
    );
    const isProLike =
      planStatusFinal === "pro" || planStatusFinal === "expiring";

    const [state, actions] = await Promise.all([
      prisma.bastanState.upsert({
        where: { userId: user.id },
        create: { userId: user.id },
        update: {},
        select: {
          introAudioCompletedAt: true,
          contractNameTyped: true,
          contractSignatureJson: true,
          contractSignedAt: true,
          lastSafetyCheckAt: true,
          lastSafetyCheckResult: true,
          safetyWindowStartsAt: true,
          gosastanUnlockedAt: true,
        },
      }),
      prisma.bastanActionDefinition.findMany({
        orderBy: { sortOrder: "asc" },
        include: { subtasks: { orderBy: { sortOrder: "asc" } } },
      }),
    ]);

    // progress by actionId
    const doneAgg = await prisma.bastanSubtaskProgress.groupBy({
      by: ["actionId"],
      where: { userId: user.id, isDone: true },
      _count: { _all: true },
    });

    const actionProgressRows = await prisma.bastanActionProgress.findMany({
      where: { userId: user.id, actionId: { in: actions.map((a) => a.id) } },
      select: { actionId: true, minRequiredSubtasks: true, status: true },
    });

    const progressByActionId = {};
    for (const r of actionProgressRows) {
      progressByActionId[r.actionId] = r;
    }

    const doneByActionId = {};
    for (const r of doneAgg) doneByActionId[r.actionId] = r._count._all || 0;

    // done map by subtask key
    const doneRows = await prisma.bastanSubtaskProgress.findMany({
      where: { userId: user.id, isDone: true },
      select: { doneAt: true, subtask: { select: { key: true } } },
    });

    const doneMap = new Map();
    for (const r of doneRows) {
      const k = String(r?.subtask?.key || "").trim();
      if (!k) continue;
      const iso = r?.doneAt ? r.doneAt.toISOString() : new Date().toISOString();
      doneMap.set(k, iso);
    }

    // intro state
    const pelekanProg = await prisma.pelekanProgress.findUnique({
      where: { userId: user.id },
      select: { bastanIntroAudioCompletedAt: true, bastanUnlockedAt: true },
    });

    const introDone = !!(
      state.introAudioCompletedAt || pelekanProg?.bastanIntroAudioCompletedAt
    );
    const introCompletedAt =
      state.introAudioCompletedAt ||
      pelekanProg?.bastanIntroAudioCompletedAt ||
      null;

    const paywallNeededAfterIntro = introDone && !isProLike;

    // Build actions UI
    const actionsUi = [];
    let prevUnlockedByProgress = true;

    for (const a of actions) {
      const completed = doneByActionId[a.id] || 0;
      const userProgress = progressByActionId[a.id] || null;
      const userMinReq = Number(userProgress?.minRequiredSubtasks || 0);

      const minReq =
        userMinReq > 0
          ? userMinReq
          : Math.max(0, Number(a.minRequiredSubtasks || 0));
      const total = a.totalSubtasks;
      const isComplete = completed >= minReq;

      let locked = false;
      let lockReason = null;

      if (!prevUnlockedByProgress) {
        locked = true;
        lockReason = "previous_action_incomplete";
      }
      if (!locked && a.isProLocked && !isProLike) {
        locked = true;
        lockReason = "pro_required";
      }

      const status = locked ? "locked" : isComplete ? "done" : "active";

      actionsUi.push({
        code: a.code,
        titleFa: a.titleFa,
        sortOrder: a.sortOrder,
        medalCode: a.medalCode,
        badgeCode: a.badgeCode,
        isProLocked: a.isProLocked,
        totalSubtasks: total,
        minRequiredSubtasks: minReq,
        progress: { done: completed, required: minReq, total },
        status,
        locked,
        lockReason,
        subtasks: (a.subtasks || []).map((s) => {
          const key = String(s.key || "").trim();
          const doneAt = key ? doneMap.get(key) || null : null;
          return {
            key: s.key,
            kind: s.kind,
            titleFa: s.titleFa,
            helpFa: s.helpFa,
            isRequired: s.isRequired,
            isFree: s.isFree,
            sortOrder: s.sortOrder,
            xpReward: s.xpReward,
            done: !!doneAt,
            completedAt: doneAt,
          };
        }),
      });

      prevUnlockedByProgress = prevUnlockedByProgress && isComplete;
    }

    // Hard gate: intro required
    if (!introDone) {
      for (const a of actionsUi) {
        a.locked = true;
        a.lockReason = "intro_required";
        a.status = "locked";
      }
    }

    // Gate logic for gosastan
    const actionsProgressForGate = actionsUi.map((a) => ({
      completed: a.progress.done,
      minRequired: a.minRequiredSubtasks,
    }));

    const canUnlock = canUnlockGosastanGate({
      actionsProgress: actionsProgressForGate,
      contractSignedAt: state.contractSignedAt,
      lastSafetyCheckAt: state.lastSafetyCheckAt,
      lastSafetyCheckResult: state.lastSafetyCheckResult,
      gosastanUnlockedAt: state.gosastanUnlockedAt,
    });

    let gosastanUnlockedAtFinal = state.gosastanUnlockedAt;
    if (canUnlock && !gosastanUnlockedAtFinal) {
      const updated = await prisma.bastanState.update({
        where: { userId: user.id },
        data: { gosastanUnlockedAt: new Date() },
        select: { gosastanUnlockedAt: true },
      });
      gosastanUnlockedAtFinal = updated.gosastanUnlockedAt;
    }

    if (gosastanUnlockedAtFinal) {
      await pelekanEngine.refresh(prisma, user.id);
    }

    // Response
    return res.json({
      ok: true,
      data: {
        user: { planStatus: planStatusFinal, daysLeft: daysLeftFinal },
        intro: {
          completedAt: introCompletedAt,
          paywallNeededAfterIntro,
        },
        start: {
          completedAt: introCompletedAt,
          locked: !introDone,
          paywallNeededAfterIntro,
        },
        contract: {
          nameTyped: state.contractNameTyped,
          signatureJson: state.contractSignatureJson,
          signedAt: state.contractSignedAt,
        },
        safety: {
          lastAt: state.lastSafetyCheckAt,
          lastResult: state.lastSafetyCheckResult,
          windowStartsAt: state.safetyWindowStartsAt,
        },
        gosastan: {
          canUnlockNow: canUnlock,
          unlockedAt: gosastanUnlockedAtFinal,
        },
        actions: actionsUi,
      },
    });
  } catch (e) {
    console.error(
      "[pelekan.bastan.state] error:",
      e?.message || "unknown_error",
    );
    return wcdnOkError(res, "SERVER_ERROR");
  }
});

/* ---------- POST /api/pelekan/bastan/subtask/complete ---------- */
router.post("/bastan/subtask/complete", authUser, async (req, res) => {
  try {
    noStore(res);
    const phone = req.user?.phone;
    if (!phone) {
      return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
    }
    const { subtaskKey, payload } = req.body || {};

    if (!subtaskKey || typeof subtaskKey !== "string") {
      return wcdnOkError(res, "SUBTASK_KEY_REQUIRED");
    }

    const user = await prisma.user.findUnique({
      where: { phone },
      select: { id: true, plan: true, planExpiresAt: true },
    });
    if (!user) return wcdnOkError(res, "USER_NOT_FOUND");

    const basePlan = getPlanStatus(user.plan, user.planExpiresAt);
    const { planStatusFinal } = applyDebugPlan(
      req,
      basePlan.planStatus,
      basePlan.daysLeft,
    );
    const isProLike =
      planStatusFinal === "pro" || planStatusFinal === "expiring";

    // --- find subtask ---
    const subtask = await prisma.bastanSubtaskDefinition.findFirst({
      where: { key: subtaskKey },
      select: {
        id: true,
        key: true,
        isFree: true,
        xpReward: true,
        actionId: true,
        action: {
          select: {
            id: true,
            code: true,
            sortOrder: true,
            isProLocked: true,
            minRequiredSubtasks: true,
            totalSubtasks: true,
            xpOnComplete: true,
          },
        },
      },
    });
    if (!subtask) return wcdnOkError(res, "SUBTASK_NOT_FOUND");

    // --- PRO gate ---
    if (
      (subtask.action?.isProLocked || subtask.isFree === false) &&
      !isProLike
    ) {
      return wcdnOkError(res, "PRO_REQUIRED");
    }

    // --- sequential gate ---
    const actions = await prisma.bastanActionDefinition.findMany({
      orderBy: { sortOrder: "asc" },
      select: { id: true, sortOrder: true, minRequiredSubtasks: true },
    });

    const actionProgressRows = await prisma.bastanActionProgress.findMany({
      where: { userId: user.id, actionId: { in: actions.map((a) => a.id) } },
      select: { actionId: true, minRequiredSubtasks: true },
    });

    const minReqByActionId = {};
    for (const r of actionProgressRows) {
      minReqByActionId[r.actionId] = Number(r.minRequiredSubtasks) || 0;
    }

    const doneAgg = await prisma.bastanSubtaskProgress.groupBy({
      by: ["actionId"],
      where: { userId: user.id, isDone: true },
      _count: { _all: true },
    });

    const doneByActionId = {};
    for (const r of doneAgg) {
      doneByActionId[r.actionId] = r._count._all || 0;
    }

    let prevOk = true;
    let locked = false;

    for (const a of actions) {
      const done = doneByActionId[a.id] || 0;
      const minReqUser = minReqByActionId[a.id];
      const minReqFinal =
        typeof minReqUser === "number" && minReqUser > 0
          ? minReqUser
          : a.minRequiredSubtasks || 0;

      const complete = done >= minReqFinal;

      if (a.id === subtask.actionId) {
        locked = !prevOk;
        break;
      }
      prevOk = prevOk && complete;
    }

    if (locked) {
      return wcdnOkError(res, "ACTION_LOCKED", {
        reason: "previous_action_incomplete",
      });
    }

    // --- already done? ---
    const existing = await prisma.bastanSubtaskProgress.findFirst({
      where: { userId: user.id, subtaskId: subtask.id },
      select: { isDone: true },
    });

    if (existing?.isDone) {
      return wcdnOkError(res, "ALREADY_DONE");
    }

    // --- gateChoice extractor ---
    const rawGate =
      payload?.answer?.gateChoice ??
      payload?.gateChoice ??
      payload?.answer?.choice ??
      payload?.choice ??
      payload?.answer?.summary?.lastSafetyCheckResult ??
      payload?.answer?.step2?.eventType ??
      null;

    // ✅ اگر این زیر اقدام CC_3 است، قبل از هر کاری validate کن
    if (subtask.key === "CC_3_24h_safety_check") {
      if (!rawGate) return wcdnOkError(res, "SAFETY_RESULT_REQUIRED");
      if (!["none", "role_based", "emotional"].includes(String(rawGate))) {
        return wcdnOkError(res, "SAFETY_RESULT_REQUIRED");
      }
    }

    const now = new Date();
    const xp = Math.max(0, Number(subtask.xpReward) || 0);

    let xpAwarded = 0;
    let actionXpAwarded = 0;
    let medalAwarded = null;

    const effectiveMinRequiredSubtasks = Math.max(
      0,
      Number(subtask.action?.minRequiredSubtasks || 0),
    );

    await prisma.$transaction(async (tx) => {
      // 1) mark subtask progress done (persist payload)
      await tx.bastanSubtaskProgress.upsert({
        where: { userId_subtaskId: { userId: user.id, subtaskId: subtask.id } },
        create: {
          userId: user.id,
          subtaskId: subtask.id,
          actionId: subtask.actionId,
          isDone: true,
          doneAt: now,
          payloadJson: payload ?? null,
        },
        update: {
          isDone: true,
          doneAt: now,
          payloadJson: payload ?? null,
        },
      });

      // 2) ensure action progress exists (minRequiredSubtasks snapshot)
      await tx.bastanActionProgress.upsert({
        where: {
          userId_actionId: { userId: user.id, actionId: subtask.actionId },
        },
        create: {
          userId: user.id,
          actionId: subtask.actionId,
          status: "active",
          minRequiredSubtasks: effectiveMinRequiredSubtasks,
          doneSubtasksCount: 0,
        },
        update: {
          minRequiredSubtasks: effectiveMinRequiredSubtasks,
        },
      });

      // ✅ 2.5) update action progress counters/status (CRITICAL)
      const doneCount = await tx.bastanSubtaskProgress.count({
        where: { userId: user.id, actionId: subtask.actionId, isDone: true },
      });

      await tx.bastanActionProgress.update({
        where: {
          userId_actionId: { userId: user.id, actionId: subtask.actionId },
        },
        data: {
          doneSubtasksCount: doneCount,
          minRequiredSubtasks: effectiveMinRequiredSubtasks,
          status: doneCount >= effectiveMinRequiredSubtasks ? "done" : "active",
        },
      });

      // 2.6) Action completion XP bonus
      const actionIsComplete =
        effectiveMinRequiredSubtasks > 0 &&
        doneCount >= effectiveMinRequiredSubtasks;

      const actionXpOnComplete = Math.max(
        0,
        Number(subtask.action?.xpOnComplete) || 0,
      );

      if (actionIsComplete && actionXpOnComplete > 0) {
        const existingActionXp = await tx.xpLedger.findFirst({
          where: {
            userId: user.id,
            reason: "bastan_action_complete",
            refType: "bastan_action",
            refId: String(subtask.actionId),
          },
          select: {
            id: true,
          },
        });

        if (!existingActionXp) {
          await tx.xpLedger.create({
            data: {
              userId: user.id,
              amount: actionXpOnComplete,
              reason: "bastan_action_complete",
              refType: "bastan_action",
              refId: String(subtask.actionId),
            },
          });

          actionXpAwarded = actionXpOnComplete;
        }
      }

      // 3) XP ledger (only if xpReward > 0)
      if (xp > 0) {
        await tx.xpLedger.create({
          data: {
            userId: user.id,
            amount: xp,
            reason: "bastan_subtask_complete",
            refType: "bastan_subtask",
            refId: String(subtask.key || ""),
          },
        });
        xpAwarded = xp;
      }

      // 4) CC_3 safety logic
      if (subtask.key === "CC_3_24h_safety_check") {
        const safetyResult = String(rawGate);

        await tx.bastanState.upsert({
          where: { userId: user.id },
          create: {
            userId: user.id,
            lastSafetyCheckAt: now,
            lastSafetyCheckResult: safetyResult,
            gosastanUnlockedAt: now,
          },
          update: {
            lastSafetyCheckAt: now,
            lastSafetyCheckResult: safetyResult,
            gosastanUnlockedAt: now,
          },
        });
      }
    });

    // ✅ 5) sync bastan actions -> pelekan days immediately (CRITICAL)
    // This prevents "next action/day not activated" when app refreshes only bastan/state.
    try {
      const nowSync = new Date();

      // Fetch stages (needed for syncBastanActionsToDays)
      const stages = await prisma.pelekanStage.findMany({
        orderBy: { sortOrder: "asc" },
        include: {
          days: {
            orderBy: { dayNumberInStage: "asc" },
            include: { tasks: { orderBy: { sortOrder: "asc" } } },
          },
        },
      });

      await syncBastanActionsToDays(prisma, user.id, stages, nowSync);
      await pelekanEngine.refresh(prisma, user.id);
    } catch (e) {
      console.warn(
        "[pelekan.bastan.subtask.complete] sync failed:",
        e?.message || "unknown_error",
      );
      // sync failure must NOT break completing the subtask
    }

    try {
      const achievementResult = await syncUserAchievements(user.id, {
        notifyNew: true,
      });

      const bastanMedal = achievementResult.newlyUnlocked.find(
        (item) => item.kind === "medal" && item.code === "BASTAN_COMPLETE",
      );

      if (bastanMedal) {
        medalAwarded = {
          code: bastanMedal.code,
          titleFa: bastanMedal.titleFa,
        };
      }
    } catch (e) {
      console.warn(
        "[pelekan.bastan.subtask.complete] achievement sync failed:",
        e?.message || "unknown_error",
      );
    }

    const totalXpAwarded = xpAwarded + actionXpAwarded;

    return res.json({
      ok: true,
      data: {
        subtaskKey: subtask.key,
        done: true,
        meta:
          subtask.key === "CC_3_24h_safety_check"
            ? {
                safetyResult: rawGate,
                gosastanUnlocked: true,

                xpAwarded: totalXpAwarded,
                subtaskXpAwarded: xpAwarded,
                actionXpAwarded,

                medalAwarded,
              }
            : {
                xpAwarded: totalXpAwarded,
                subtaskXpAwarded: xpAwarded,
                actionXpAwarded,

                medalAwarded: null,
              },
      },
    });
  } catch (e) {
    console.error(
      "[pelekan.bastan.subtask.complete] error:",
      e?.message || "unknown_error",
    );
    return wcdnOkError(res, "SERVER_ERROR");
  }
});

/* ---------- POST /api/pelekan/bastan/intro/complete ---------- */
router.post("/bastan/intro/complete", authUser, async (req, res) => {
  try {
    noStore(res);

    const phone = req.user?.phone;
    if (!phone) {
      return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
    }

    const user = await prisma.user.findUnique({
      where: { phone },
      select: { id: true, plan: true, planExpiresAt: true },
    });

    // ✅ به جای 404
    if (!user) return wcdnOkError(res, "USER_NOT_FOUND");

    const now = new Date();
    const basePlan = getPlanStatus(user.plan, user.planExpiresAt);
    const { planStatusFinal } = applyDebugPlan(
      req,
      basePlan.planStatus,
      basePlan.daysLeft,
    );

    const isProLike =
      planStatusFinal === "pro" || planStatusFinal === "expiring";

    const st = await prisma.$transaction(async (tx) => {
      const s = await tx.bastanState.upsert({
        where: { userId: user.id },
        create: { userId: user.id, introAudioCompletedAt: now },
        update: { introAudioCompletedAt: now },
        select: { introAudioCompletedAt: true },
      });

      await tx.pelekanProgress.upsert({
        where: { userId: user.id },
        create: {
          userId: user.id,
          bastanIntroAudioStartedAt: now,
          bastanIntroAudioCompletedAt: now,
          ...(isProLike ? { bastanUnlockedAt: now } : {}),
          lastActiveAt: now,
        },
        update: {
          bastanIntroAudioStartedAt: now,
          bastanIntroAudioCompletedAt: now,
          ...(isProLike ? { bastanUnlockedAt: now } : {}),
          lastActiveAt: now,
        },
      });

      return s;
    });

    if (isProLike) {
      try {
        const stages = await prisma.pelekanStage.findMany({
          orderBy: { sortOrder: "asc" },
          include: {
            days: {
              orderBy: { dayNumberInStage: "asc" },
              include: { tasks: { orderBy: { sortOrder: "asc" } } },
            },
          },
        });

        await syncBastanActionsToDays(prisma, user.id, stages, new Date());
        await pelekanEngine.refresh(prisma, user.id);
      } catch (e) {
        console.warn(
          "[pelekan.bastan.intro.complete] sync failed:",
          e?.message || "unknown_error",
        );
      }
    }

    return res.json({
      ok: true,
      data: { completedAt: st.introAudioCompletedAt },
    });
  } catch (e) {
    console.error(
      "[pelekan.bastan.intro.complete] error:",
      e?.message || "unknown_error",
    );
    return wcdnOkError(res, "SERVER_ERROR");
  }
});
// -------------------- Baseline Endpoints --------------------

// POST /api/pelekan/baseline/start
router.post("/baseline/start", authUser, async (req, res) => {
  try {
    const phone = req.user?.phone;
    if (!phone) {
      return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
    }
    const user = await prisma.user.findUnique({
      where: { phone },
      select: { id: true },
    });
    if (!user) return baselineError(res, "USER_NOT_FOUND");

    const existing = await prisma.assessmentSession.findUnique({
      where: { userId_kind: { userId: user.id, kind: HB_BASELINE.kind } },
      select: {
        id: true,
        status: true,
        currentIndex: true,
        totalItems: true,
        completedAt: true,
        startedAt: true,
      },
    });

    if (existing) {
      return res.json({
        ok: true,
        data: {
          sessionId: existing.id,
          status: existing.status,
          currentIndex: existing.currentIndex,
          totalItems: existing.totalItems,
          startedAt: existing.startedAt,
          completedAt: existing.completedAt,
        },
      });
    }

    const steps = buildBaselineStepsLinear();

    const created = await prisma.assessmentSession.create({
      data: {
        userId: user.id,
        kind: HB_BASELINE.kind,
        status: "in_progress",
        currentIndex: 0,
        totalItems: steps.length,
        answersJson: { consent: {}, answers: {} },
      },
      select: {
        id: true,
        status: true,
        currentIndex: true,
        totalItems: true,
        startedAt: true,
      },
    });

    return res.json({
      ok: true,
      data: {
        sessionId: created.id,
        status: created.status,
        currentIndex: created.currentIndex,
        totalItems: created.totalItems,
        startedAt: created.startedAt,
      },
    });
  } catch (e) {
    console.error(
      "[pelekan.baseline.start] error:",
      e?.message || "unknown_error",
    );
    return res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

// POST /api/pelekan/baseline/answer
router.post("/baseline/answer", authUser, async (req, res) => {
  try {
    const phone = req.user?.phone;
    if (!phone) {
      return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
    }
    const { stepType, stepId, optionIndex, acknowledged } = req.body || {};

    const user = await prisma.user.findUnique({
      where: { phone },
      select: { id: true },
    });
    if (!user) return baselineError(res, "USER_NOT_FOUND");

    const session = await prisma.assessmentSession.findUnique({
      where: { userId_kind: { userId: user.id, kind: HB_BASELINE.kind } },
      select: {
        id: true,
        status: true,
        answersJson: true,
        currentIndex: true,
        totalItems: true,
      },
    });
    if (!session) return baselineError(res, "SESSION_NOT_FOUND");
    if (session.status !== "in_progress")
      return baselineError(res, "SESSION_NOT_IN_PROGRESS");

    const steps = buildBaselineStepsLinear();
    const total = steps.length;

    const indexRaw = session.currentIndex || 0;

    if (indexRaw >= total) {
      const missingAll = getMissingSteps(session.answersJson);
      if (missingAll.length > 0) {
        return baselineError(res, "NEEDS_RESET", {
          message:
            "Session reached end but some answers are missing. Reset required.",
          missing: missingAll,
        });
      }
      return baselineError(res, "ALREADY_COMPLETE");
    }

    const index = Math.max(0, Math.min(total - 1, indexRaw));
    const expected = steps[index];
    if (!expected) return baselineError(res, "INVALID_INDEX");

    if (expected.type !== stepType || expected.id !== stepId) {
      return baselineError(res, "STEP_MISMATCH", {
        expected: { type: expected.type, id: expected.id, index },
      });
    }

    const aj = session.answersJson || { consent: {}, answers: {} };
    const next = {
      ...aj,
      consent: { ...(aj.consent || {}) },
      answers: { ...(aj.answers || {}) },
    };

    if (stepType === "consent") {
      if (acknowledged !== true) return baselineError(res, "ACK_REQUIRED");
      next.consent[stepId] = true;
    } else if (stepType === "question") {
      const q = HB_BASELINE.questions.find((qq) => qq.id === stepId);
      if (!q) return baselineError(res, "INVALID_STEP");
      if (typeof optionIndex !== "number")
        return baselineError(res, "OPTION_REQUIRED");
      if (!q.options[optionIndex]) return baselineError(res, "OPTION_INVALID");
      next.answers[stepId] = optionIndex;
    } else {
      return baselineError(res, "INVALID_STEP_TYPE");
    }

    const newIndex = Math.min(total, index + 1);

    const updated = await prisma.assessmentSession.update({
      where: { id: session.id },
      data: { answersJson: next, currentIndex: newIndex, totalItems: total },
      select: { id: true, currentIndex: true, totalItems: true },
    });

    return res.json({ ok: true, data: updated });
  } catch (e) {
    console.error(
      "[pelekan.baseline.answer] error:",
      e?.message || "unknown_error",
    );
    return res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

// POST /api/pelekan/baseline/previous
router.post("/baseline/previous", authUser, async (req, res) => {
  try {
    const phone = req.user?.phone;

    if (!phone) {
      return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
    }

    const user = await prisma.user.findUnique({
      where: { phone },
      select: { id: true },
    });

    if (!user) {
      return baselineError(res, "USER_NOT_FOUND");
    }

    const session = await prisma.assessmentSession.findUnique({
      where: {
        userId_kind: {
          userId: user.id,
          kind: HB_BASELINE.kind,
        },
      },
      select: {
        id: true,
        status: true,
        currentIndex: true,
      },
    });

    if (!session) {
      return baselineError(res, "SESSION_NOT_FOUND");
    }

    if (session.status !== "in_progress") {
      return baselineError(res, "SESSION_NOT_IN_PROGRESS");
    }

    const steps = buildBaselineStepsLinear();
    const total = steps.length;

    const currentIndex = Math.max(
      0,
      Math.min(total, session.currentIndex || 0),
    );

    const previousIndex = Math.max(0, currentIndex - 1);

    const updated = await prisma.assessmentSession.update({
      where: { id: session.id },
      data: {
        currentIndex: previousIndex,
        totalItems: total,
      },
      select: {
        id: true,
        currentIndex: true,
        totalItems: true,
      },
    });

    return res.json({
      ok: true,
      data: updated,
    });
  } catch (e) {
    console.error(
      "[pelekan.baseline.previous] error:",
      e?.message || "unknown_error",
    );

    return res.status(500).json({
      ok: false,
      error: "SERVER_ERROR",
    });
  }
});

// POST /api/pelekan/baseline/submit
router.post("/baseline/submit", authUser, async (req, res) => {
  try {
    const phone = req.user?.phone;
    if (!phone) {
      return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
    }
    const user = await prisma.user.findUnique({
      where: { phone },
      select: { id: true },
    });
    if (!user) return baselineError(res, "USER_NOT_FOUND");

    const session = await prisma.assessmentSession.findUnique({
      where: { userId_kind: { userId: user.id, kind: HB_BASELINE.kind } },
      select: { id: true, status: true, answersJson: true },
    });
    if (!session) return baselineError(res, "SESSION_NOT_FOUND");
    if (session.status !== "in_progress")
      return baselineError(res, "SESSION_NOT_IN_PROGRESS");

    const aj = session.answersJson || {};
    const consent = aj.consent || {};
    const answers = aj.answers || {};

    for (const s of HB_BASELINE.consentSteps) {
      if (consent[s.id] !== true) {
        return baselineError(res, "CONSENT_REQUIRED", { stepId: s.id });
      }
    }

    const calc = computeHbBaselineScore(answers);
    if (!calc.ok) {
      return baselineError(res, calc.error, {
        missingQid: calc.missingQid,
        qid: calc.qid,
      });
    }

    const updated = await prisma.assessmentSession.update({
      where: { id: session.id },
      data: {
        status: "completed",
        completedAt: new Date(),
        totalScore: calc.totalScore,
        scalesJson: {
          level: calc.level,
          interpretationTextSafe: calc.safeText,
          maxScore: calc.maxScore,
        },
      },
      select: {
        id: true,
        status: true,
        totalScore: true,
        scalesJson: true,
        completedAt: true,
      },
    });

    await prisma.assessmentResult.upsert({
      where: {
        userId_kind_wave: { userId: user.id, kind: HB_BASELINE.kind, wave: 1 },
      },
      create: {
        userId: user.id,
        kind: HB_BASELINE.kind,
        totalScore: calc.totalScore,
        scales: {
          level: calc.level,
          interpretationTextSafe: calc.safeText,
          maxScore: calc.maxScore,
        },
        wave: 1,
        proLocked: false,
      },
      update: {
        totalScore: calc.totalScore,
        scales: {
          level: calc.level,
          interpretationTextSafe: calc.safeText,
          maxScore: calc.maxScore,
        },
        takenAt: new Date(),
        proLocked: false,
      },
    });

    return res.json({
      ok: true,
      data: {
        session: updated,
        interpretation: {
          level: calc.level,
          textSafe: calc.safeText,
          score: calc.totalScore,
          maxScore: calc.maxScore,
        },
      },
    });
  } catch (e) {
    console.error(
      "[pelekan.baseline.submit] error:",
      e?.message || "unknown_error",
    );
    return res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

// GET /api/pelekan/baseline/state
router.get("/baseline/state", authUser, async (req, res) => {
  try {
    noStore(res);

    const phone = req.user?.phone;
    if (!phone) {
      return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
    }
    const user = await prisma.user.findUnique({
      where: { phone },
      select: { id: true },
    });
    if (!user) return baselineError(res, "USER_NOT_FOUND");

    const steps = buildBaselineStepsLinear();
    const total = steps.length;

    // ✅ get or create session (برای کاربر جدید هم step بده، نه started:false)
    const session = await prisma.assessmentSession.upsert({
      where: { userId_kind: { userId: user.id, kind: HB_BASELINE.kind } },
      create: {
        userId: user.id,
        kind: HB_BASELINE.kind,
        status: "in_progress",
        currentIndex: 0,
        totalItems: total,
        answersJson: { consent: {}, answers: {} },
        startedAt: new Date(),
      },
      update: {
        // اگر تعداد steps تغییر کرد، sync شود
        totalItems: total,
      },
      select: {
        id: true,
        status: true,
        currentIndex: true,
        totalItems: true,
        answersJson: true,
        totalScore: true,
        scalesJson: true,
        startedAt: true,
        completedAt: true,
      },
    });

    // ✅ اگر completed است مثل قبل
    if (session.status === "completed") {
      return res.json({
        ok: true,
        data: {
          started: true,
          sessionId: session.id,
          status: session.status,
          kind: HB_BASELINE.kind,
          result: {
            totalScore: session.totalScore,
            level: session.scalesJson?.level || null,
            interpretationText:
              session.scalesJson?.interpretationTextSafe || null,
            completedAt: session.completedAt,
          },
        },
      });
    }

    const aj = session.answersJson || {};
    const consent = aj.consent || {};
    const answers = aj.answers || {};

    const missingAll = getMissingSteps(session.answersJson);
    let indexRaw = session.currentIndex || 0;

    if (indexRaw >= total && missingAll.length > 0) {
      return res.json({
        ok: true,
        data: {
          started: true,
          sessionId: session.id,
          status: session.status,
          kind: HB_BASELINE.kind,
          nav: {
            index: total,
            total,
            canPrev: false,
            canNext: false,
            canSubmit: false,
          },
          step: {
            type: "review_missing",
            message:
              "چند پاسخ ثبت نشده. لطفاً آزمون را از ابتدا دوباره انجام بده.",
            missing: missingAll,
          },
        },
      });
    }

    const index = Math.max(0, Math.min(total - 1, indexRaw));
    const step = steps[index] || null;

    let selectedIndex = null;
    if (step?.type === "question") {
      const v = answers?.[step.id];
      selectedIndex = typeof v === "number" ? v : null;
    }

    let canNext = false;
    if (step?.type === "consent") canNext = consent?.[step.id] === true;
    else if (step?.type === "question") canNext = selectedIndex !== null;

    const isLast = index >= total - 1;
    const canSubmit = missingAll.length === 0 && isLast && canNext;

    const nav = {
      index,
      total,
      canPrev: index > 0,
      canNext,
      canSubmit,
    };

    let uiStep = null;
    if (step) {
      if (step.type === "consent") {
        uiStep = {
          type: "consent",
          id: step.id,
          text: step.text,
          optionText: step.optionText || "متوجه شدم",
          acknowledged: consent?.[step.id] === true,
        };
      } else {
        uiStep = {
          type: "question",
          id: step.id,
          text: step.text,
          options: (step.options || []).map((o, i) => ({
            index: i,
            label: o.label,
          })),
          selectedIndex,
        };
      }
    }

    return res.json({
      ok: true,
      data: {
        started: true,
        sessionId: session.id,
        status: session.status,
        kind: HB_BASELINE.kind,
        nav,
        step: uiStep,
      },
    });
  } catch (e) {
    console.error(
      "[pelekan.baseline.state] error:",
      e?.message || "unknown_error",
    );
    return res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

// POST /api/pelekan/baseline/reset
router.post("/baseline/reset", authUser, async (req, res) => {
  try {
    const phone = req.user?.phone;
    if (!phone) {
      return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
    }
    const force = req.body?.force === true;

    const user = await prisma.user.findUnique({
      where: { phone },
      select: { id: true },
    });
    if (!user) return baselineError(res, "USER_NOT_FOUND");

    const session = await prisma.assessmentSession.findUnique({
      where: { userId_kind: { userId: user.id, kind: HB_BASELINE.kind } },
      select: { id: true, status: true },
    });

    if (!session) {
      return res.json({ ok: true, data: { reset: true, note: "NO_SESSION" } });
    }

    if (session.status === "completed" && !force) {
      return baselineError(res, "SESSION_ALREADY_COMPLETED");
    }

    await prisma.assessmentResult.deleteMany({
      where: { userId: user.id, kind: HB_BASELINE.kind, wave: 1 },
    });

    await prisma.assessmentSession.deleteMany({
      where: { userId: user.id, kind: HB_BASELINE.kind },
    });

    return res.json({ ok: true, data: { reset: true, forced: force } });
  } catch (e) {
    console.error(
      "[pelekan.baseline.reset] error:",
      e?.message || "unknown_error",
    );
    return res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

// POST /api/pelekan/baseline/seen
router.post("/baseline/seen", authUser, async (req, res) => {
  try {
    noStore(res);

    const phone = req.user?.phone;
    if (!phone) {
      return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
    }
    const user = await prisma.user.findUnique({
      where: { phone },
      select: { id: true },
    });
    if (!user) return baselineError(res, "USER_NOT_FOUND");

    const session = await prisma.assessmentSession.findUnique({
      where: { userId_kind: { userId: user.id, kind: HB_BASELINE.kind } },
      select: { id: true, status: true, scalesJson: true },
    });
    if (!session) return baselineError(res, "SESSION_NOT_FOUND");
    if (session.status !== "completed")
      return baselineError(res, "SESSION_NOT_COMPLETED");

    const nextScales = { ...(session.scalesJson || {}) };
    if (!nextScales.baselineResultSeenAt)
      nextScales.baselineResultSeenAt = new Date().toISOString();

    await prisma.assessmentSession.update({
      where: { id: session.id },
      data: { scalesJson: nextScales },
      select: { id: true },
    });

    return res.json({
      ok: true,
      data: { seenAt: nextScales.baselineResultSeenAt },
    });
  } catch (e) {
    console.error(
      "[pelekan.baseline.seen] error:",
      e?.message || "unknown_error",
    );
    return res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

// -------------------- DayBasedStages Endpoints --------------------

const POST_SOOKHTAN_STAGES = ["sereshtan", "sakhtan", "rastan", "ziestan"];

async function getDayBasedStageAccessError(
  user,
  stageCode,
  { modifying = false } = {},
) {
  if (modifying) {
    const { planStatus } = getPlanStatus(user.plan, user.planExpiresAt);

    if (planStatus !== "pro" && planStatus !== "expiring") {
      return "SUBSCRIPTION_REQUIRED";
    }
  }

  if (!POST_SOOKHTAN_STAGES.includes(stageCode)) {
    return null;
  }

  const latest = await prisma.baselineFollowupSession.findFirst({
    where: { userId: user.id },
    orderBy: { wave: "desc" },
    select: {
      status: true,
      decision: true,
      decisionAt: true,
      resultSeenAt: true,
    },
  });

  if (latest) {
    const canContinue =
      latest.status === "completed" &&
      latest.decision === "continue_path" &&
      Boolean(latest.decisionAt) &&
      Boolean(latest.resultSeenAt);

    return canContinue ? null : "FOLLOWUP_REQUIRED";
  }

  // Match the engine's rule for users who already passed Sookhtan.
  const laterStages = await prisma.pelekanStage.findMany({
    where: { code: { in: POST_SOOKHTAN_STAGES } },
    select: { days: { select: { id: true } } },
  });

  const laterDayIds = laterStages.flatMap((stage) =>
    stage.days.map((day) => day.id),
  );

  const existingProgress = await prisma.pelekanDayProgress.findFirst({
    where: {
      userId: user.id,
      dayId: { in: laterDayIds },
      status: { in: ["active", "completed", "failed"] },
    },
    select: { dayId: true },
  });

  return existingProgress ? null : "FOLLOWUP_REQUIRED";
}

router.get("/stage/:stageCode/state", authUser, async (req, res) => {
  try {
    noStore(res);

    const phone = req.user?.phone;
    if (!phone) {
      return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
    }

    const stageCode = String(req.params?.stageCode || "").trim();

    if (!isDayBasedStageCode(stageCode)) {
      return res.json({ ok: false, error: "INVALID_STAGE_CODE" });
    }

    const user = await prisma.user.findUnique({
      where: { phone },
      select: { id: true },
    });

    if (!user) {
      return res.json({ ok: false, error: "USER_NOT_FOUND" });
    }

    const accessError = await getDayBasedStageAccessError(user, stageCode);

    if (accessError) {
      return res.json({ ok: false, error: accessError });
    }

    const result = await getDayBasedStageState({
      prisma,
      userId: user.id,
      stageCode,
    });

    return res.json(result);
  } catch (e) {
    console.error(
      "[pelekan.stage.state] error:",
      e?.message || "unknown_error",
    );
    return res.json({ ok: false, error: "SERVER_ERROR" });
  }
});

router.get(
  "/stage/:stageCode/day/:dayNumber/state",
  authUser,
  async (req, res) => {
    try {
      noStore(res);

      const phone = req.user?.phone;
      if (!phone) {
        return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
      }

      const stageCode = String(req.params?.stageCode || "").trim();
      const dayNumber = Number(req.params?.dayNumber);

      if (!isDayBasedStageCode(stageCode)) {
        return res.json({ ok: false, error: "INVALID_STAGE_CODE" });
      }

      const user = await prisma.user.findUnique({
        where: { phone },
        select: { id: true },
      });

      if (!user) {
        return res.json({ ok: false, error: "USER_NOT_FOUND" });
      }

      const accessError = await getDayBasedStageAccessError(user, stageCode);

    if (accessError) {
      return res.json({ ok: false, error: accessError });
    }

      const result = await getDayBasedStageDayState({
        prisma,
        userId: user.id,
        stageCode,
        dayNumber,
      });

      return res.json(result);
    } catch (e) {
      console.error(
        "[pelekan.stage.day.state] error:",
        e?.message || "unknown_error",
      );
      return res.json({ ok: false, error: "SERVER_ERROR" });
    }
  },
);

router.post("/stage/:stageCode/task/complete", authUser, async (req, res) => {
  try {
    noStore(res);

    const phone = req.user?.phone;
    if (!phone) {
      return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
    }

    const stageCode = String(req.params?.stageCode || "").trim();
    const taskId = String(req.body?.taskId || "").trim();
    const done = req.body?.done !== false;
    const resultPayload = req.body?.result ?? null;

    if (!isDayBasedStageCode(stageCode)) {
      return res.json({ ok: false, error: "INVALID_STAGE_CODE" });
    }

    if (!taskId) {
      return res.json({ ok: false, error: "TASK_ID_REQUIRED" });
    }

    const user = await prisma.user.findUnique({
      where: { phone },
      select: { id: true, plan: true, planExpiresAt: true },
    });

    if (!user) {
      return res.json({ ok: false, error: "USER_NOT_FOUND" });
    }

    const accessError = await getDayBasedStageAccessError(user, stageCode, {
      modifying: true,
    });

    if (accessError) {
      return res.json({ ok: false, error: accessError });
    }

    const result = await completeDayBasedTask({
      prisma,
      userId: user.id,
      stageCode,
      taskId,
      done,
      result: resultPayload,
    });

    if (result?.ok) {
      const engineState = await pelekanEngine.refresh(prisma, user.id);

      if (engineState?.ok === false) {
        return res.json({
          ok: false,
          error: "PROGRESSION_SYNC_FAILED",
          reason: engineState.reason || null,
        });
      }
    }

    return res.json(result);
  } catch (e) {
    console.error(
      "[pelekan.stage.task.complete] error:",
      e?.message || "unknown_error",
    );
    return res.json({ ok: false, error: "SERVER_ERROR" });
  }
});

router.post("/stage/:stageCode/day/reset", authUser, async (req, res) => {
  try {
    noStore(res);

    const phone = req.user?.phone;
    if (!phone) {
      return res.status(401).json({ ok: false, error: "UNAUTHORIZED" });
    }

    const stageCode = String(req.params?.stageCode || "").trim();

    if (!isDayBasedStageCode(stageCode)) {
      return res.json({ ok: false, error: "INVALID_STAGE_CODE" });
    }

    const user = await prisma.user.findUnique({
      where: { phone },
      select: { id: true, plan: true, planExpiresAt: true },
    });

    if (!user) {
      return res.json({ ok: false, error: "USER_NOT_FOUND" });
    }

    const accessError = await getDayBasedStageAccessError(user, stageCode, {
      modifying: true,
    });

    if (accessError) {
      return res.json({ ok: false, error: accessError });
    }

    const result = await resetCurrentDay({
      prisma,
      userId: user.id,
      stageCode,
    });

    if (result?.ok) {
      const engineState = await pelekanEngine.refresh(prisma, user.id);

      if (engineState?.ok === false) {
        return res.json({
          ok: false,
          error: "PROGRESSION_SYNC_FAILED",
          reason: engineState.reason || null,
        });
      }
    }

    return res.json(result);
  } catch (e) {
    console.error(
      "[pelekan.stage.day.reset] error:",
      e?.message || "unknown_error",
    );
    return res.json({ ok: false, error: "SERVER_ERROR" });
  }
});

// -------------------- Debug Endpoints --------------------

// GET /api/pelekan/_debug/400  => must return JSON (no HTML behind WCDN)
// ✅ تغییر: به جای status(400)، 200 می‌دهیم و داخل body ok:false می‌گذاریم
router.get("/_debug/400", (req, res) => {
  if (!isDebugAllowed(req))
    return res.status(404).json({ ok: false, error: "NOT_FOUND" });
  return res.json({
    ok: false,
    error: "DEBUG_400",
    ts: new Date().toISOString(),
  });
});

/* ---------- POST /api/pelekan/_debug/force-active-day ---------- */
/*
  body:
  {
    "phone": "09xxxxxxxxx",
    "stageCode": "bastan" | "gosastan" | ...,
    "dayNumber": 1
  }
*/
router.post("/_debug/force-active-day", async (req, res) => {
  if (!isDebugAllowed(req))
    return res.status(404).json({ ok: false, error: "NOT_FOUND" });

  try {
    noStore(res);

    const { phone, stageCode, dayNumber } = req.body || {};

    if (!phone || !stageCode || !dayNumber) {
      return res.status(400).json({
        ok: false,
        error: "REQUIRED_FIELDS",
        required: ["phone", "stageCode", "dayNumber"],
      });
    }

    const user = await prisma.user.findUnique({
      where: { phone },
      select: { id: true },
    });
    if (!user)
      return res.status(404).json({ ok: false, error: "USER_NOT_FOUND" });

    const day = await prisma.pelekanDay.findFirst({
      where: {
        dayNumberInStage: Number(dayNumber),
        stage: { code: stageCode },
      },
      select: { id: true },
    });
    if (!day)
      return res.status(404).json({ ok: false, error: "DAY_NOT_FOUND" });

    // Fail any currently active day
    await prisma.pelekanDayProgress.updateMany({
      where: { userId: user.id, status: "active" },
      data: { status: "failed", lastActivityAt: new Date() },
    });

    // Activate target day
    await prisma.pelekanDayProgress.upsert({
      where: { userId_dayId: { userId: user.id, dayId: day.id } },
      create: {
        userId: user.id,
        dayId: day.id,
        status: "active",
        completionPercent: 0,
        startedAt: new Date(),
        lastActivityAt: new Date(),
      },
      update: { status: "active", lastActivityAt: new Date() },
    });

    return res.json({ ok: true, data: { forced: true, stageCode, dayNumber } });
  } catch (e) {
    console.error(
      "[pelekan._debug.force-active-day] error:",
      e?.message || "unknown_error",
    );
    return res.status(500).json({ ok: false, error: "SERVER_ERROR" });
  }
});

// -------------------- Baseline Followup --------------------

function baselineFollowupHandler(operation, run) {
  return async (req, res) => {
    noStore(res);

    try {
      const phone = req.user?.phone;

      if (!phone) {
        return res.status(401).json({
          ok: false,
          error: "UNAUTHORIZED",
        });
      }

      const user = await prisma.user.findUnique({
        where: { phone },
        select: { id: true },
      });

      if (!user) {
        return res.status(404).json({
          ok: false,
          error: "USER_NOT_FOUND",
        });
      }

      const body = req.body ?? {};
      const data = await run(user.id, body);

      return res.json({ ok: true, data });
    } catch (error) {
      if (error instanceof BaselineFollowupError) {
        const status =
          error.code === "FOLLOWUP_SESSION_NOT_FOUND"
            ? 404
            : error.code === "FOLLOWUP_REPEAT_UNAVAILABLE"
              ? 503
              : 409;

        return res.status(status).json({
          ok: false,
          error: error.code,
          details: error.details,
        });
      }

      console.error(
        `[pelekan.baselineFollowup.${operation}] error:`,
        error?.message || "unknown_error",
      );

      return res.status(500).json({
        ok: false,
        error: "SERVER_ERROR",
      });
    }
  };
}

router.get(
  "/baseline-followup/state",
  authUser,
  baselineFollowupHandler("state", (userId) =>
    getBaselineFollowupState(prisma, userId),
  ),
);

router.get(
  "/baseline-followup/history",
  authUser,
  baselineFollowupHandler("history", (userId) =>
    getBaselineFollowupHistory(prisma, userId),
  ),
);

router.post(
  "/baseline-followup/start",
  authUser,
  baselineFollowupHandler("start", (userId) =>
    startBaselineFollowup(prisma, userId),
  ),
);

router.post(
  "/baseline-followup/answer",
  authUser,
  baselineFollowupHandler("answer", (userId, body) =>
    answerBaselineFollowup(prisma, userId, {
      sessionId: body.sessionId,
      expectedIndex: body.expectedIndex,
      stepType: body.stepType,
      stepId: body.stepId,
      optionIndex: body.optionIndex,
      acknowledged: body.acknowledged,
    }),
  ),
);

router.post(
  "/baseline-followup/previous",
  authUser,
  baselineFollowupHandler("previous", (userId, body) =>
    previousBaselineFollowup(prisma, userId, {
      sessionId: body.sessionId,
      expectedIndex: body.expectedIndex,
    }),
  ),
);

router.post(
  "/baseline-followup/submit",
  authUser,
  baselineFollowupHandler("submit", (userId, body) =>
    submitBaselineFollowup(prisma, userId, {
      sessionId: body.sessionId,
    }),
  ),
);

router.post(
  "/baseline-followup/result-seen",
  authUser,
  baselineFollowupHandler("resultSeen", (userId, body) =>
    markBaselineFollowupResultSeen(prisma, userId, {
      sessionId: body.sessionId,
    }),
  ),
);

router.post(
  "/baseline-followup/decision",
  authUser,
  baselineFollowupHandler("decision", (userId, body) =>
    decideBaselineFollowup(
      prisma,
      userId,
      {
        sessionId: body.sessionId,
        decision: body.decision,
      },
      { resetSookhtanForRepeat },
    ),
  ),
);

export default router;
