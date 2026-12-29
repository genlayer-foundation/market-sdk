// Reads /v1/status and shows it. Text from markets is set as text, never as HTML.
const $ = (id) => document.getElementById(id);
const el = (tag, cls, ...kids) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.append(...kids.filter((k) => k !== undefined && k !== null));
  return e;
};
const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "–");
const LOOK = { resolved: "success", open: "validator", undecided: "warn", void: "community", waiting: "", creating: "" };
const DID = {
  none: "Nothing to do", resolving: "Sent to validators", expiring: "Closing as void", not_yet: "Answer not published yet",
  needs_source: "Needs a page", undecided: "Stopped retrying", error: "Error",
};

function stat(label, value, sub) {
  return el("div", "gl-card gl-stat", el("div", "gl-stat__label", label), el("div", "value", value), el("div", "sub", sub ?? ""));
}
function alertBox(kind, title, text) {
  return el("div", `gl-alert gl-alert--${kind}`, el("div", "", el("strong", "", title), text));
}

function show(s) {
  const count = (status) => s.markets.filter((m) => m.market?.status === status).length;
  const undecided = count("undecided"), errors = s.markets.filter((m) => m.action === "error").length;
  $("alerts").replaceChildren(...[
    s.treasury?.low && alertBox("danger", "The treasury is low", `${s.treasury.balanceGen} GEN left. New markets fail when it is empty. Send GEN to ${s.treasury.address}.`),
    s.treasury?.sentTodayGen > 0.8 * s.treasury?.dailyLimitGen && alertBox("warn", "Close to the daily limit", `The treasury sent ${s.treasury.sentTodayGen} of ${s.treasury.dailyLimitGen} GEN in 24 hours. At the limit, new markets fail. Check who is creating them, or raise TREASURY_DAILY_GEN.`),
    !s.treasury && s.network !== "studionet" && alertBox("warn", "No treasury wallet", "User wallets are not topped up. Set TREASURY_KEY."),
    !s.finder && alertBox("warn", "No source finder", "Set LLM_API_KEY, or send the page for each market yourself."),
    undecided > 0 && alertBox("warn", `${undecided} undecided`, "Tried as often as allowed without an answer. Resolve with another page, or wait for the date it closes as void."),
  ].filter(Boolean));
  $("stats").replaceChildren(
    stat("Treasury", s.treasury ? `${s.treasury.balanceGen} GEN` : "–", s.treasury ? `Sent ${s.treasury.sentTodayGen} of ${s.treasury.dailyLimitGen} GEN today` : ""),
    stat("Keeper", s.keeper.running ? "Running" : s.keeper.finishedAt ? "Idle" : "Not run yet", s.keeper.finishedAt ? `Last pass ${when(s.keeper.finishedAt)}` : ""),
    stat("Resolved", String(count("resolved")), `${s.markets.length} markets seen`),
    stat("Undecided", String(undecided), `${errors} with errors`),
  );
  const rows = s.markets.map(({ address, market: m, action, detail, checkedAt }) => {
    const tries = (m?.tries ?? []).filter((t) => t.action === "resolve"), last = tries.at(-1);
    const done = m?.status === "resolved" || m?.status === "void";
    return el("tr", "",
      el("td", "", el("div", "", m?.title ?? (m?.status === "creating" ? "New market, being created" : "Unknown market")), el("div", "sub mono", address)),
      el("td", "", el("span", `gl-badge ${LOOK[m?.status] ? `gl-badge--${LOOK[m.status]}` : ""}`, m?.status ?? "unknown")),
      el("td", "", el("div", "", m?.outcome ?? "–"), el("div", "sub", done ? (m.final ? "Final" : "Can still be appealed") : "")),
      el("td", "", el("div", "mono", done ? "–" : `${tries.length} of ${s.retry.maxTries}`), el("div", "sub", last && !last.recorded ? "Last one: no answer recorded" : "")),
      el("td", "", m?.status === "open" ? (m.nextTryAt ? when(m.nextTryAt) : "Next pass") : "–"),
      el("td", "", el("div", "", DID[action] ?? "Read"), el("div", "sub", detail ?? ""), el("div", "sub", when(checkedAt))),
    );
  });
  $("markets").replaceChildren(...(rows.length ? rows : [el("tr", "", Object.assign(el("td", "sub", "No markets yet. They appear after the first keeper pass."), { colSpan: 6 }))]));
  $("foot").textContent = `${s.network} · factory ${s.factory}`;
}

async function load() {
  const token = sessionStorage.getItem("token");
  const signedIn = Boolean(token);
  $("login").hidden = signedIn;
  if (!signedIn) return void ($("main").hidden = $("leave").hidden = true);
  try {
    const r = await fetch("/v1/status", { headers: { authorization: `Bearer ${token}` } });
    if (r.status === 401) {
      sessionStorage.removeItem("token");
      $("login-note").textContent = "That token was not accepted.";
      return void load();
    }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    show(await r.json());
  } catch (e) {
    $("alerts").replaceChildren(alertBox("danger", "Could not read the status", e.message));
  }
  $("main").hidden = $("leave").hidden = false;
}

$("login").addEventListener("submit", (e) => {
  e.preventDefault();
  sessionStorage.setItem("token", $("token").value.trim());
  $("token").value = "";
  load();
});
$("leave").addEventListener("click", () => {
  sessionStorage.removeItem("token");
  load();
});
load();
setInterval(() => sessionStorage.getItem("token") && load(), 30_000);
