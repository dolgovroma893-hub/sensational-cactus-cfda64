(() => {
  const { t, esc, uc, uah, toast } = Shop;
  const root = document.getElementById("orderRoot");
  const token = new URLSearchParams(location.search).get("t") || "";
  let order = null;
  let missing = false;
  let timer = null;
  const FINAL = ["completed", "cancelled"];

  const copyBtn = (value) => `<button class="copy" type="button" data-copy="${esc(value)}">${esc(t("copy"))}</button>`;

  function render() {
    if (missing) {
      root.innerHTML = `<div class="panel center">${esc(t("notFound"))}</div>`;
      return;
    }
    if (!order) return;
    const o = order;
    const step = { new: 1, paid: 2, completed: 3, cancelled: 1 }[o.status] || 1;
    const steps = [t("stepCreated"), o.status === "cancelled" ? t("st_cancelled") : t("stepPaid"), t("stepDone")];
    const created = new Date(o.createdAt).toLocaleString(Shop.lang() === "uk" ? "uk-UA" : Shop.lang(), { dateStyle: "medium", timeStyle: "short" });
    const comment = `${t("order")}${o.number}`;

    const payPanel = o.status === "new" ? `
      <section class="panel">
        <h3>${esc(t("payTitle"))}</h3>
        <p class="muted" style="margin:0">${esc(t("payText"))}</p>
        <div class="copybox"><div><small>${esc(t("total"))}</small><pre>${esc(uah(o.priceUah))}</pre></div>${copyBtn(String(o.priceUah))}</div>
        ${o.paymentDetails
          ? `<div class="copybox"><pre>${esc(o.paymentDetails)}</pre>${copyBtn(o.paymentDetails)}</div>`
          : `<p class="muted">${esc(t("payMissing"))}</p>`}
        <div class="copybox"><div><small>${esc(t("payComment"))}</small><pre>${esc(comment)}</pre></div>${copyBtn(comment)}</div>
        <div class="actions">
          ${o.paymentReported
            ? `<p class="ok" style="margin:0">✅ ${esc(t("paidReported"))}</p>`
            : `<button class="btn" type="button" id="paidBtn">${esc(t("iPaid"))}</button>`}
        </div>
      </section>` : "";

    const tgPanel = FINAL.includes(o.status) && !o.telegramLinked ? "" : `
      <section class="panel">
        <h3>${esc(t("tgTitle"))}</h3>
        ${o.telegramLinked
          ? `<p class="ok" style="margin:0">${esc(t("tgLinked"))}</p>`
          : `<p class="muted" style="margin:0">${esc(t("tgText"))}</p>
             <div class="actions"><a class="btn tg" href="${esc(o.botLink)}" target="_blank" rel="noopener">✈️ ${esc(t("tgBtn"))}</a></div>`}
      </section>`;

    root.innerHTML = `
      <section class="panel">
        <div class="order-head">
          <h2>${esc(t("order"))}${esc(o.number)}</h2>
          <span class="badge ${esc(o.status)}">${esc(t("st_" + o.status))}</span>
        </div>
        <ol class="steps ${o.status === "cancelled" ? "cancelled" : ""}">
          ${steps.map((s, i) => `<li class="${i < step ? "on" : ""}">${esc(s)}</li>`).join("")}
        </ol>
        <p class="status-text">${esc(t("txt_" + o.status))}</p>
      </section>
      <section class="panel">
        <dl class="details">
          <dt>${esc(t("detPackage"))}</dt><dd style="color:var(--gold)">${esc(uc(o.packageUc))}</dd>
          <dt>${esc(t("detAmount"))}</dt><dd>${esc(uah(o.priceUah))}</dd>
          <dt>${esc(t("detPlayer"))}</dt><dd>${esc(o.playerId)}</dd>
          <dt>${esc(t("detServer"))}</dt><dd>${esc(o.server)}</dd>
          <dt>${esc(t("detCreated"))}</dt><dd>${esc(created)}</dd>
        </dl>
      </section>
      ${payPanel}
      ${tgPanel}
      ${FINAL.includes(o.status) ? "" : `<p class="center muted" style="font-size:13px;margin:0">${esc(t("saveLink"))}</p>`}`;
  }

  async function load(initial = false) {
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(token)}`, { cache: "no-store" });
      if (res.status === 404) { missing = true; render(); return; }
      if (!res.ok) return;
      const next = await res.json();
      if (!initial && order && next.status !== order.status) toast(`${t("statusChanged")}: ${t("st_" + next.status)}`);
      order = next;
      Shop.myOrders.add(order);
      render();
      if (FINAL.includes(order.status)) clearInterval(timer);
    } catch { /* keep last known state */ }
  }

  root.addEventListener("click", async (e) => {
    const copy = e.target.closest("[data-copy]");
    if (copy) {
      try { await navigator.clipboard.writeText(copy.dataset.copy); toast(t("copied")); } catch { /* clipboard unavailable */ }
      return;
    }
    if (e.target.id === "paidBtn") {
      e.target.disabled = true;
      const res = await fetch(`/api/orders/${encodeURIComponent(token)}/paid`, { method: "POST" }).catch(() => null);
      if (res && res.ok) { order = { ...order, ...(await res.json()) }; render(); }
      else e.target.disabled = false;
    }
  });

  Shop.onLang(render);
  Shop.apply();
  if (!token) { missing = true; render(); return; }
  load(true);
  timer = setInterval(() => { if (document.visibilityState === "visible") load(); }, 10000);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") load(); });
})();
