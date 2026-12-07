// app/(auth)/verify.tsx
import { Ionicons } from "@expo/vector-icons";
import { useLocalSearchParams, useRouter } from "expo-router";
import { StatusBar } from "expo-status-bar";
import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Animated,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  Text,
  TextInput,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useAuth } from "../../hooks/useAuth";
import { useUser } from "../../hooks/useUser";

// تبدیل اعداد فارسی/عربی به انگلیسی
function toEnDigits(input: string) {
  const fa = "۰۱۲۳۴۵۶۷۸۹",
    ar = "٠١٢٣٤٥٦٧٨٩";
  return String(input || "").replace(/[0-9۰-۹٠-٩]/g, (d) => {
    const iFa = fa.indexOf(d);
    if (iFa > -1) return String(iFa);
    const iAr = ar.indexOf(d);
    if (iAr > -1) return String(iAr);
    return d;
  });
}

// تایم‌اوت امن برای درخواست‌ها
function withTimeout<T>(p: Promise<T>, ms = 15000) {
  return new Promise<T>((resolve, reject) => {
    const id = setTimeout(() => reject(new Error("REQUEST_TIMEOUT")), ms);
    p.then((v) => {
      clearTimeout(id);
      resolve(v);
    }).catch((e) => {
      clearTimeout(id);
      reject(e);
    });
  });
}

// چک ساده اینکه کد آمادهٔ تأیید است یا نه
function isCodeReady(value: string) {
  return /^\d{6}$/.test(toEnDigits(value));
}

type NoticeType = "error" | "warn" | "info" | "success";
type NoticeState = null | { type: NoticeType; title: string; message?: string };

// ✅ قفل ارسال مجدد: همیشه ۴۵ ثانیه (مستقل از exp سرور)
const RESEND_COOLDOWN_SEC = 30;

export default function VerifyScreen() {
  const router = useRouter();
  const { verifyOtp, requestCode } = useAuth();
  const { refresh } = useUser();

  // پارامترها از صفحهٔ لاگین
  const params = useLocalSearchParams<{ phone?: string; exp?: string }>();

  const phone = useMemo(() => String(params.phone || ""), [params.phone]);

  const [code, setCode] = useState("");
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);

  // ✅ این تایمر فقط برای «ارسال مجدد» است (نه اعتبار کد)
  const [secondsLeft, setSecondsLeft] = useState(RESEND_COOLDOWN_SEC);

  const runRef = useRef(false);
  const codeInputRef = useRef<TextInput>(null);

  const otpScale = useRef(new Animated.Value(1)).current;
  const successOpacity = useRef(new Animated.Value(0)).current;

  const [codeError, setCodeError] = useState(false);
  const [codeSuccess, setCodeSuccess] = useState(false);

  // نوتیف تم‌دار (جای Alert)
  const [notice, setNotice] = useState<NoticeState>(null);

  // پالت ثابت مثل onboarding/login
  const BG = "#0b0f14";
  const TEXT = "#e8eef7";
  const MUTED = "rgba(231,238,247,.72)";
  const LINE = "rgba(255,255,255,.10)";
  const GOLD = "#D4AF37";
  const OK = "#22c55e";
  const BAD = "rgba(248,113,113,1)";
  const WARN = "rgba(251,191,36,1)";
  const INFO = "rgba(96,165,250,1)";
  const INPUT_BG = "rgba(255,255,255,.04)";

  function noticeStyle(type: NoticeType) {
    if (type === "success")
      return {
        border: "rgba(34,197,94,.35)",
        bg: "rgba(34,197,94,.10)",
        icon: "checkmark-circle-outline" as const,
        iconColor: OK,
      };
    if (type === "warn")
      return {
        border: "rgba(251,191,36,.38)",
        bg: "rgba(251,191,36,.10)",
        icon: "alert-circle-outline" as const,
        iconColor: WARN,
      };
    if (type === "info")
      return {
        border: "rgba(96,165,250,.35)",
        bg: "rgba(96,165,250,.10)",
        icon: "information-circle-outline" as const,
        iconColor: INFO,
      };
    return {
      border: "rgba(248,113,113,.40)",
      bg: "rgba(248,113,113,.10)",
      icon: "close-circle-outline" as const,
      iconColor: BAD,
    };
  }

  // ✅ هر بار که وارد صفحه می‌شیم، قفل resend از ۴۵ شروع بشه
  useEffect(() => {
    setSecondsLeft(RESEND_COOLDOWN_SEC);
  }, [phone]);

  // تایمر ثانیه‌ای
  useEffect(() => {
    if (secondsLeft <= 0) return;
    const t = setInterval(
      () => setSecondsLeft((s) => Math.max(0, s - 1)),
      1000,
    );
    return () => clearInterval(t);
  }, [secondsLeft]);

  const canVerifyNow = isCodeReady(code) && !loading;

  async function doVerify(enCodeOverride?: string) {
    const enCode = enCodeOverride ?? toEnDigits(code).trim();
    if (!isCodeReady(enCode) || loading || runRef.current) return;

    setNotice(null);
    setCodeError(false);
    setCodeSuccess(false);

    runRef.current = true;
    setLoading(true);

    try {
      await withTimeout(verifyOtp(enCode), 15000);

      // کد واقعاً توسط سرور تأیید شده
      setCodeError(false);
      setCodeSuccess(true);

      Animated.parallel([
        Animated.sequence([
          Animated.timing(otpScale, {
            toValue: 1.035,
            duration: 120,
            useNativeDriver: true,
          }),
          Animated.spring(otpScale, {
            toValue: 1,
            friction: 5,
            tension: 90,
            useNativeDriver: true,
          }),
        ]),

        Animated.timing(successOpacity, {
          toValue: 1,
          duration: 180,
          useNativeDriver: true,
        }),
      ]).start();

      try {
        await refresh();
      } catch {
        // اگر refresh شکست بخورد، ورود را متوقف نمی‌کنیم.
      }

      // کمی فرصت بده تا کاربر موفقیت را ببیند
      await new Promise((r) => setTimeout(r, 650));

      router.replace({
        pathname: "/(auth)/profile-wizard",
        params: { phone },
      });
    } catch (e: any) {
      const msg = String(e?.message || "");

      // هر شکست در تأیید کد = نمایش قرمز کادرهای OTP
      setCodeSuccess(false);
      setCodeError(true);
      successOpacity.setValue(0);

      if (msg === "TOKEN_INVALID_OR_EXPIRED") {
        setNotice({
          type: "warn",
          title: "کد منقضی شد",
          message: "ارسال مجدد کد رو بزن تا یک کد جدید بگیری.",
        });
      } else if (
        msg === "MISMATCH" ||
        msg === "CODE_NOT_MATCH" ||
        msg === "INVALID_CODE"
      ) {
        setNotice({
          type: "error",
          title: "کد نادرسته",
          message: "کد تأیید اشتباهه. دوباره تلاش کن.",
        });

        Animated.sequence([
          Animated.timing(otpScale, {
            toValue: 0.97,
            duration: 70,
            useNativeDriver: true,
          }),
          Animated.timing(otpScale, {
            toValue: 1.02,
            duration: 70,
            useNativeDriver: true,
          }),
          Animated.spring(otpScale, {
            toValue: 1,
            friction: 5,
            tension: 100,
            useNativeDriver: true,
          }),
        ]).start();
      } else if (msg === "OTP_FLOW_NOT_STARTED") {
        setNotice({
          type: "error",
          title: "فرآیند تأیید ناقصه",
          message: "لطفاً دوباره شماره موبایل رو وارد کن.",
        });
      } else if (msg === "NO_SESSION_FROM_BACKEND") {
        setNotice({
          type: "error",
          title: "خطای سرور",
          message: "توکن سشن از سرور دریافت نشد.",
        });
      } else if (msg === "REQUEST_TIMEOUT") {
        setNotice({
          type: "warn",
          title: "کندی شبکه",
          message: "پاسخی دریافت نشد. اینترنت رو چک کن و دوباره امتحان کن.",
        });
      } else {
        setNotice({
          type: "error",
          title: "تأیید کد ناموفق بود",
          message: "دوباره تلاش کن.",
        });
      }
    } finally {
      setLoading(false);
      runRef.current = false;
    }
  }

  async function resend() {
    if (resending || secondsLeft > 0) return;

    setNotice(null);
    setResending(true);

    try {
      const res = await withTimeout(requestCode(phone), 15000);

      if (res?.ok) {
        router.setParams({
          phone,
          exp: String(res.expiresInSec ?? 45),
        });

        setSecondsLeft(RESEND_COOLDOWN_SEC);
        setCode("");
        setCodeError(false);
        setCodeSuccess(false);
        successOpacity.setValue(0);

        setNotice({
          type: "success",
          title: "کد ارسال شد",
          message: "کد جدید ارسال شد. لطفاً کد ۶ رقمی را وارد کن.",
        });
      } else {
        setNotice({
          type: "error",
          title: "ارسال مجدد ناموفق بود",
          message: "چند لحظه بعد دوباره تلاش کن.",
        });
      }
    } catch (e: any) {
      const msg = String(e?.message || "");

      if (msg.includes("429") || msg === "TOO_MANY_REQUESTS") {
        setNotice({
          type: "warn",
          title: "محدودیت درخواست",
          message: "درخواست‌ها زیاد بوده؛ کمی بعد دوباره تلاش کن.",
        });
      } else if (msg === "REQUEST_TIMEOUT") {
        setNotice({
          type: "warn",
          title: "کندی شبکه",
          message: "پاسخی دریافت نشد. دوباره تلاش کن.",
        });
      } else {
        setNotice({
          type: "error",
          title: "ارسال مجدد ناموفق بود",
          message: "دوباره تلاش کن.",
        });
      }
    } finally {
      setResending(false);
    }
  }

  function focusCodeInput() {
    const input = codeInputRef.current;

    if (!input || loading || codeSuccess) return;

    if (input.isFocused() && !Keyboard.isVisible()) {
      input.blur();

      setTimeout(() => {
        codeInputRef.current?.focus();
      }, 100);

      return;
    }

    input.focus();
  }

  function handleChangeCode(t: string) {
    const next = toEnDigits(t).replace(/\D/g, "").slice(0, 6);

    setCode(next);
    setCodeError(false);
    setCodeSuccess(false);
    successOpacity.setValue(0);

    if (notice) setNotice(null);

    if (isCodeReady(next)) {
      Keyboard.dismiss();

      Animated.sequence([
        Animated.timing(otpScale, {
          toValue: 1.025,
          duration: 100,
          useNativeDriver: true,
        }),
        Animated.spring(otpScale, {
          toValue: 1,
          friction: 5,
          tension: 90,
          useNativeDriver: true,
        }),
      ]).start();
      if (!loading && !runRef.current) {
        doVerify(next);
      }
    }
  }

  const helperColor =
    code.length === 0 || isCodeReady(code)
      ? "rgba(231,238,247,.65)"
      : "rgba(248,113,113,.95)";

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: BG }}>
      <StatusBar style="light" />
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : undefined}
      >
        <View style={{ flex: 1 }}>
          {/* گلوها مثل لاگین */}
          <View
            style={{
              position: "absolute",
              top: -220,
              left: -220,
              width: 420,
              height: 420,
              borderRadius: 999,
              backgroundColor: "rgba(212,175,55,.16)",
            }}
          />
          <View
            style={{
              position: "absolute",
              bottom: -240,
              right: -240,
              width: 480,
              height: 480,
              borderRadius: 999,
              backgroundColor: "rgba(233,138,21,.12)",
            }}
          />

          <View
            style={{
              flex: 1,
              paddingHorizontal: 18,
              paddingTop: 18,
              paddingBottom: 18,
              gap: 14,
            }}
          >
            {/* هدر */}
            <View style={{ alignItems: "center", gap: 6, marginTop: 6 }}>
              <View
                style={{
                  width: 58,
                  height: 58,
                  borderRadius: 22,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: "rgba(212,175,55,.10)",
                  borderWidth: 1,
                  borderColor: "rgba(212,175,55,.28)",
                }}
              >
                <Ionicons name="key-outline" size={26} color={GOLD} />
              </View>

              <Text
                style={{
                  color: TEXT,
                  fontSize: 20,
                  fontWeight: "900",
                  textAlign: "center",
                }}
              >
                تأیید کد
              </Text>

              <Text
                style={{
                  color: MUTED,
                  fontSize: 12.5,
                  lineHeight: 20,
                  textAlign: "center",
                  paddingHorizontal: 12,
                }}
              >
                کد ۶ رقمی ارسال‌شده به{" "}
                <Text style={{ color: TEXT, fontWeight: "900" }}>{phone}</Text>{" "}
                را وارد کن.
              </Text>
            </View>

            {/* نوتیف تم‌دار */}
            {notice && (
              <View
                style={{
                  borderRadius: 18,
                  borderWidth: 1,
                  borderColor: noticeStyle(notice.type).border,
                  backgroundColor: noticeStyle(notice.type).bg,
                  paddingHorizontal: 12,
                  paddingVertical: 10,
                  flexDirection: "row-reverse",
                  alignItems: "flex-start",
                  gap: 10,
                }}
              >
                <Ionicons
                  name={noticeStyle(notice.type).icon}
                  size={20}
                  color={noticeStyle(notice.type).iconColor}
                  style={{ marginTop: 2 }}
                />
                <View style={{ flex: 1 }}>
                  <Text
                    style={{
                      color: TEXT,
                      fontSize: 13,
                      fontWeight: "900",
                      textAlign: "right",
                      marginBottom: notice.message ? 4 : 0,
                    }}
                  >
                    {notice.title}
                  </Text>
                  {!!notice.message && (
                    <Text
                      style={{
                        color: "rgba(231,238,247,.78)",
                        fontSize: 12.5,
                        lineHeight: 20,
                        textAlign: "right",
                      }}
                    >
                      {notice.message}
                    </Text>
                  )}
                </View>

                <Pressable
                  onPress={() => setNotice(null)}
                  hitSlop={10}
                  style={{ padding: 2 }}
                >
                  <Ionicons
                    name="close"
                    size={18}
                    color="rgba(231,238,247,.75)"
                  />
                </Pressable>
              </View>
            )}

            {/* کارت اصلی */}
            <View
              style={{
                marginTop: 4,
                borderRadius: 22,
                borderWidth: 1,
                borderColor: LINE,
                backgroundColor: "rgba(255,255,255,.03)",
                padding: 16,
                gap: 12,
              }}
            >
              {/* کد تأیید */}
              <View style={{ gap: 10 }}>
                <View
                  style={{
                    flexDirection: "row-reverse",
                    alignItems: "center",
                    justifyContent: "space-between",
                    paddingHorizontal: 2,
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row-reverse",
                      alignItems: "center",
                      gap: 7,
                    }}
                  >
                    <Ionicons
                      name="shield-checkmark-outline"
                      size={17}
                      color={GOLD}
                    />

                    <Text
                      style={{
                        color: TEXT,
                        fontSize: 12.5,
                        fontWeight: "900",
                        textAlign: "right",
                      }}
                    >
                      کد تأیید
                    </Text>
                  </View>

                  <Text
                    style={{
                      color: MUTED,
                      fontSize: 10.5,
                      textAlign: "right",
                    }}
                  >
                    ۶ رقم
                  </Text>
                </View>

                <Pressable
                  onPress={focusCodeInput}
                  style={{
                    position: "relative",
                  }}
                >
                  <Animated.View
                    style={{
                      transform: [{ scale: otpScale }],
                    }}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        gap: 7,
                        justifyContent: "center",
                        direction: "ltr",
                      }}
                    >
                      {Array.from({ length: 6 }).map((_, index) => {
                        const digit = code[index] || "";
                        const isFilled = !!digit;
                        const isCurrent =
                          index === code.length && code.length < 6;

                        return (
                          <View
                            key={index}
                            style={{
                              flex: 1,
                              maxWidth: 52,
                              height: 60,
                              borderRadius: 15,
                              alignItems: "center",
                              justifyContent: "center",
                              borderWidth: isCurrent ? 1.5 : 1,
                              borderColor: codeError
                                ? "rgba(248,113,113,.65)"
                                : codeSuccess
                                  ? "rgba(34,197,94,.60)"
                                  : isCurrent
                                    ? "rgba(212,175,55,.65)"
                                    : isFilled
                                      ? "rgba(212,175,55,.30)"
                                      : LINE,
                              backgroundColor: codeError
                                ? "rgba(248,113,113,.09)"
                                : codeSuccess
                                  ? "rgba(34,197,94,.09)"
                                  : isCurrent
                                    ? "rgba(212,175,55,.075)"
                                    : isFilled
                                      ? "rgba(255,255,255,.045)"
                                      : INPUT_BG,
                            }}
                          >
                            <Text
                              style={{
                                color: codeError
                                  ? BAD
                                  : codeSuccess
                                    ? OK
                                    : TEXT,
                                fontSize: 22,
                                fontWeight: "900",
                                textAlign: "center",
                              }}
                            >
                              {digit}
                            </Text>
                          </View>
                        );
                      })}
                    </View>
                  </Animated.View>

                  {/* TextInput واقعی ولی نامرئی */}
                  <TextInput
                    ref={codeInputRef}
                    value={code}
                    onChangeText={handleChangeCode}
                    keyboardType="number-pad"
                    maxLength={6}
                    autoFocus
                    caretHidden
                    style={{
                      position: "absolute",
                      width: 1,
                      height: 1,
                      opacity: 0,
                    }}
                  />

                  {codeSuccess && (
                    <Animated.View
                      pointerEvents="none"
                      style={{
                        position: "absolute",
                        left: 0,
                        right: 0,
                        top: 0,
                        bottom: 0,
                        alignItems: "center",
                        justifyContent: "center",
                        opacity: successOpacity,
                      }}
                    >
                      <View
                        style={{
                          width: 42,
                          height: 42,
                          borderRadius: 21,
                          alignItems: "center",
                          justifyContent: "center",
                          backgroundColor: "rgba(34,197,94,.16)",
                          borderWidth: 1,
                          borderColor: "rgba(34,197,94,.35)",
                        }}
                      >
                        <Ionicons name="checkmark" size={24} color={OK} />
                      </View>
                    </Animated.View>
                  )}
                </Pressable>

                <Text
                  style={{
                    color: helperColor,
                    fontSize: 10.5,
                    lineHeight: 17,
                    textAlign: "center",
                  }}
                >
                  کد پیامک‌شده رو وارد کن؛ پس از رقم ششم خودکار بررسی میشه.
                </Text>
              </View>

              {/* دکمه تأیید/ورود */}
              <Pressable
                onPress={() => doVerify()}
                disabled={!canVerifyNow}
                style={{
                  height: 54,
                  borderRadius: 18,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: !canVerifyNow
                    ? "rgba(255,255,255,.06)"
                    : "rgba(212,175,55,.16)",
                  borderWidth: 1,
                  borderColor: !canVerifyNow ? LINE : "rgba(212,175,55,.35)",
                }}
              >
                {loading ? (
                  <ActivityIndicator color={TEXT} />
                ) : (
                  <View
                    style={{
                      flexDirection: "row-reverse",
                      alignItems: "center",
                      gap: 10,
                    }}
                  >
                    <Ionicons name="log-in-outline" size={18} color={TEXT} />
                    <Text
                      style={{ color: TEXT, fontSize: 14, fontWeight: "900" }}
                    >
                      ورود
                    </Text>
                  </View>
                )}
              </Pressable>
              {/* زمان ارسال مجدد */}
              <View
                style={{
                  marginTop: 4,
                  gap: 8,
                }}
              >
                <View
                  style={{
                    flexDirection: "row-reverse",
                    alignItems: "center",
                    justifyContent: "space-between",
                  }}
                >
                  <View
                    style={{
                      flexDirection: "row-reverse",
                      alignItems: "center",
                      gap: 6,
                    }}
                  >
                    <Ionicons
                      name={
                        secondsLeft > 0
                          ? "time-outline"
                          : "checkmark-circle-outline"
                      }
                      size={15}
                      color={secondsLeft > 0 ? MUTED : OK}
                    />

                    <Text
                      style={{
                        color: secondsLeft > 0 ? MUTED : OK,
                        fontSize: 11,
                        fontWeight: "800",
                      }}
                    >
                      {secondsLeft > 0
                        ? "زمان تا ارسال مجدد"
                        : "امکان ارسال مجدد فعال شد"}
                    </Text>
                  </View>

                  {secondsLeft > 0 && (
                    <Text
                      style={{
                        color: TEXT,
                        fontSize: 11.5,
                        fontWeight: "900",
                      }}
                    >
                      {secondsLeft} ثانیه
                    </Text>
                  )}
                </View>

                <View
                  style={{
                    height: 6,
                    borderRadius: 999,
                    overflow: "hidden",
                    backgroundColor: "rgba(255,255,255,.07)",
                  }}
                >
                  <View
                    style={{
                      height: "100%",
                      width: `${Math.max(
                        0,
                        Math.min(
                          100,
                          ((RESEND_COOLDOWN_SEC - secondsLeft) /
                            RESEND_COOLDOWN_SEC) *
                            100,
                        ),
                      )}%`,
                      borderRadius: 999,
                      backgroundColor:
                        secondsLeft > 0 ? "rgba(212,175,55,.85)" : OK,
                    }}
                  />
                </View>
              </View>

              {/* ارسال مجدد */}
              <Pressable
                onPress={resend}
                disabled={resending || secondsLeft > 0}
                style={{
                  height: 50,
                  borderRadius: 18,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: "rgba(255,255,255,.02)",
                  borderWidth: 1,
                  borderColor:
                    secondsLeft > 0 || resending
                      ? LINE
                      : "rgba(96,165,250,.35)",
                  opacity: secondsLeft > 0 || resending ? 0.6 : 1,
                }}
              >
                {resending ? (
                  <ActivityIndicator color={TEXT} />
                ) : (
                  <View
                    style={{
                      flexDirection: "row-reverse",
                      alignItems: "center",
                      gap: 10,
                    }}
                  >
                    <Ionicons
                      name="refresh-outline"
                      size={18}
                      color={
                        secondsLeft > 0
                          ? "rgba(231,238,247,.65)"
                          : "rgba(96,165,250,1)"
                      }
                    />
                    <Text
                      style={{
                        color:
                          secondsLeft > 0
                            ? "rgba(231,238,247,.65)"
                            : "rgba(96,165,250,1)",
                        fontSize: 13,
                        fontWeight: "900",
                      }}
                    >
                      ارسال مجدد کد
                    </Text>
                  </View>
                )}
              </Pressable>
            </View>

            <View style={{ flex: 1 }} />

            {/* برگشت */}
            <Pressable
              onPress={() => router.back()}
              style={{
                alignSelf: "center",
                paddingHorizontal: 16,
                paddingVertical: 10,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: LINE,
                backgroundColor: "rgba(255,255,255,.02)",
              }}
            >
              <View
                style={{
                  flexDirection: "row-reverse",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <Ionicons
                  name="arrow-back-outline"
                  size={16}
                  color="rgba(231,238,247,.75)"
                />
                <Text
                  style={{
                    color: "rgba(231,238,247,.78)",
                    fontSize: 12.5,
                    fontWeight: "800",
                  }}
                >
                  تغییر شماره
                </Text>
              </View>
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
