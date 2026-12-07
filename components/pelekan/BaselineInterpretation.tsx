import React, { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { AUDIO_KEYS, mediaUrl } from "../../constants/media";
import SharedInlineAudioPlayer from "./SharedInlineAudioPlayer";

type BaselineLevel = "manageable" | "moderate" | "severe";

type Palette = {
  border2: string;
  text: string;
  sub2: string;
  gold: string;
  glass2: string;
};

type Props = {
  level: string | null | undefined;
  interpretationText: string | null | undefined;
  palette: Palette;
  isActive: boolean;
  onPlayRequest: () => void;
  onPauseRequest: () => void;
  onPlaybackFinish: () => void;
};

function isBaselineLevel(
  level: string | null | undefined,
): level is BaselineLevel {
  return level === "manageable" || level === "moderate" || level === "severe";
}

export default function BaselineInterpretation({
  level,
  interpretationText,
  palette,
  isActive,
  onPlayRequest,
  onPauseRequest,
  onPlaybackFinish,
}: Props) {
  const [showText, setShowText] = useState(false);

  const audioUrl = isBaselineLevel(level)
    ? mediaUrl(AUDIO_KEYS.baseline[level])
    : null;

  const safeText = interpretationText?.trim() || "تفسیر در حال آماده‌سازی است…";

  useEffect(() => {
    setShowText(false);
  }, [level]);

  return (
    <View style={styles.container}>
      {!!audioUrl && (
        <>
          <Text style={[styles.title, { color: palette.text }]}>
            تفسیر صوتی نتیجه سنجش
          </Text>

          <SharedInlineAudioPlayer
            key={audioUrl}
            url={audioUrl}
            storageKey={`baseline:interpretation:${level}:v1`}
            palette={palette}
            expanded={true}
            isActive={isActive}
            onPlayRequest={onPlayRequest}
            onPauseRequest={onPauseRequest}
            onPlaybackFinish={onPlaybackFinish}
          />

          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: showText }}
            onPress={() => setShowText((prev) => !prev)}
            style={({ pressed }) => [
              styles.textButton,
              {
                borderColor: palette.border2,
                backgroundColor: palette.glass2,
                opacity: pressed ? 0.75 : 1,
              },
            ]}
          >
            <Text style={[styles.textButtonLabel, { color: palette.gold }]}>
              {showText ? "بستن تفسیر متنی" : "مشاهده تفسیر متنی"}
            </Text>
          </Pressable>
        </>
      )}

      {(!audioUrl || showText) && (
        <View
          style={[
            styles.textBox,
            {
              borderColor: palette.border2,
              backgroundColor: palette.glass2,
            },
          ]}
        >
          <Text style={[styles.interpretation, { color: palette.text }]}>
            {safeText}
          </Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    marginTop: 16,
    gap: 12,
    width: "100%",
  },

  title: {
    fontSize: 14,
    fontWeight: "900",
    textAlign: "center",
    writingDirection: "rtl",
  },

  textButton: {
    borderWidth: 1,
    borderRadius: 14,
    paddingVertical: 12,
    paddingHorizontal: 12,
    alignItems: "center",
    justifyContent: "center",
  },

  textButtonLabel: {
    fontSize: 13,
    fontWeight: "800",
    textAlign: "center",
    writingDirection: "rtl",
  },

  textBox: {
    borderWidth: 1,
    borderRadius: 14,
    padding: 14,
  },

  interpretation: {
    fontSize: 13,
    lineHeight: 24,
    textAlign: "right",
    writingDirection: "rtl",
  },
});
