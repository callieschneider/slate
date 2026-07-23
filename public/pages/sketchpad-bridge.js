/**
 * Sketchpad embed bridge — include in any page shown inside an embed shape.
 *
 *   <script src="/pages/sketchpad-bridge.js"></script>
 *
 * Auto-wiring: any element with data-sk-label sends on click:
 *   <button data-sk-label="Deploy">Deploy</button>
 *   <button data-sk-label="Mode" data-sk-kind="choice" data-sk-value="fast">Fast</button>
 *
 * Manual: skSend(kind, label, value)
 */
(function () {
  window.skSend = function (kind, label, value) {
    parent.postMessage({ sketchpad: true, kind, label, value }, "*");
  };
  document.addEventListener("click", function (e) {
    const el = e.target.closest("[data-sk-label]");
    if (!el) return;
    window.skSend(
      el.dataset.skKind || "button",
      el.dataset.skLabel,
      el.dataset.skValue !== undefined ? el.dataset.skValue : undefined
    );
  });
})();
