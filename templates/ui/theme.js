/* Light, dark or like this PC, before the first paint. Chosen in Settings. */
try {
  const look = localStorage.getItem("delegator.look");
  if (look === "light" || look === "dark") document.documentElement.dataset.theme = look;
} catch {} // storage is off: the PC decides
