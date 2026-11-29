// Sets the theme class before the first paint, so the page never flashes the other theme.
// "light" or "dark" is the saved choice and wins; with no saved choice the app is dark
// unless the system asks for light (MET-303).
(() => {
  let saved = null;
  try {
    saved = localStorage.getItem("harnessd.theme");
  } catch {
    // No storage: the dark default applies.
  }
  const dark =
    saved === "dark" || (saved !== "light" && !matchMedia("(prefers-color-scheme: light)").matches);
  document.documentElement.classList.toggle("dark", dark);
})();
