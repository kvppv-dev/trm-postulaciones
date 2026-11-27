const menuButton = document.querySelector(".menu-toggle");
const mainNavigation = document.querySelector("#main-nav");

menuButton?.addEventListener("click", () => {
  const isExpanded = menuButton.getAttribute("aria-expanded") === "true";
  menuButton.setAttribute("aria-expanded", String(!isExpanded));
  mainNavigation?.classList.toggle("is-open", !isExpanded);
});
