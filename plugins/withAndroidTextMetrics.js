const { withAndroidStyles } = require("expo/config-plugins");

const STYLE_NAME = "Qoqnoos.TextView";

function upsertItem(style, name, value) {
  style.item = style.item ?? [];

  const existing = style.item.find(
    (item) => item?.$?.name === name,
  );

  if (existing) {
    existing._ = value;
  } else {
    style.item.push({
      $: { name },
      _: value,
    });
  }
}

module.exports = function withAndroidTextMetrics(config) {
  return withAndroidStyles(config, (config) => {
    const resources = config.modResults.resources;

    resources.style = resources.style ?? [];

    const appTheme = resources.style.find(
      (style) => style?.$?.name === "AppTheme",
    );

    if (!appTheme) {
      throw new Error(
        "[Qoqnoos] Android AppTheme was not found.",
      );
    }

    let textStyle = resources.style.find(
      (style) => style?.$?.name === STYLE_NAME,
    );

    if (!textStyle) {
      const currentTextStyle = appTheme.item?.find(
        (item) =>
          item?.$?.name === "android:textViewStyle",
      )?._;

      textStyle = {
        $: {
          name: STYLE_NAME,
          parent:
            currentTextStyle &&
            currentTextStyle !== `@style/${STYLE_NAME}`
              ? currentTextStyle
              : "Widget.AppCompat.TextView",
        },
        item: [],
      };

      resources.style.push(textStyle);
    }

    // Android text width compatibility
    upsertItem(
      textStyle,
      "android:useBoundsForWidth",
      "false",
    );

    upsertItem(
      appTheme,
      "android:textViewStyle",
      `@style/${STYLE_NAME}`,
    );

    return config;
  });
};