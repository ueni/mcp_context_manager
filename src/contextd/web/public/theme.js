(function () {
  const media = matchMedia("(prefers-color-scheme: dark)");
  let choice = "system";
  function readChoice() {
    try {
      choice = localStorage.getItem("theme") || "system";
    } catch {
      choice = "system";
    }
  }
  function apply() {
    document.documentElement.dataset.theme =
      choice === "dark" || (choice !== "light" && media.matches)
        ? "dark"
        : "light";
  }
  readChoice();
  apply();
  media.addEventListener("change", apply);
  window.addEventListener("themechange", (event) => {
    if (event.detail) choice = event.detail;
    else readChoice();
    apply();
  });
})();
