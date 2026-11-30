export function followTheme() {
  const apply = () => document.documentElement.dataset.dark = String(eagle.app.isDarkColors());
  apply();
  eagle.onThemeChanged(apply);
}
