(function () {
  const media = matchMedia("(prefers-color-scheme: dark)");
  function apply() {
    const choice = localStorage.getItem("theme");
    document.documentElement.dataset.theme =
      choice === "dark" || (choice !== "light" && media.matches)
        ? "dark"
        : "light";
  }
  apply();
  media.addEventListener("change", apply);
  window.addEventListener("themechange", apply);
})();
