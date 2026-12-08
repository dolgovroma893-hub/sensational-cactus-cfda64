(() => {
  const { t, esc, uc, uah, toast } = Shop;
  const cards = document.getElementById("cards");
  const dialog = document.getElementById("checkout");
  const form = document.getElementById("orderForm");
  const err = document.getElementById("formErr");
  const submitBtn = document.getElementById("submitBtn");
  const serverSel = document.getElementById("server");
  const playerInput = document.getElementById("playerId");
  let catalog = null;
  let selected = null;

  function renderCards() {
    if (!catalog) {
      cards.innerHTML = Array.from({ length: 6 }, () => '<article class="card skeleton"></article>').join("");
      return;
    }
    cards.innerHTML = catalog.packages.map((p) => `
      <article class="card">
        <div class="eyebrow">PUBG MOBILE</div>
        <div class="amount">${uc(p.uc)}</div>
        <div class="price">${p.priceUah != null ? uah(p.priceUah) : ""}</div>
        <p>${esc(t("desc"))}</p>
        <button class="btn" type="button" data-uc="${p.uc}" ${catalog.offline ? "disabled" : ""}>${esc(catalog.offline ? t("soon") : t("buy"))}</button>
      </article>`).join("");
  }

  function renderCheckout() {
    if (!selected) return;
    document.getElementById("coUc").textContent = uc(selected.uc);
    document.getElementById("coPrice").textContent = uah(selected.priceUah);
    submitBtn.textContent = t("submit");
  }

  async function renderMyOrders() {
    const list = Shop.myOrders.list();
    const box = document.getElementById("myOrders");
    if (!list.length) { box.hidden = true; return; }
    box.hidden = false;
    const el = document.getElementById("orderList");
    const row = (o, status) => `
      <a class="order-row" href="/order?t=${encodeURIComponent(o.token)}">
        <span><b>${esc(t("order"))}${esc(o.number)}</b><br><small>${uc(o.packageUc)} · ${uah(o.priceUah)}</small></span>
        ${status ? `<span class="badge ${esc(status)}">${esc(t("st_" + status))}</span>` : ""}
      </a>`;
    el.innerHTML = list.slice(0, 5).map((o) => row(o)).join("");
    const statuses = await Promise.all(list.slice(0, 5).map((o) =>
      fetch(`/api/orders/${encodeURIComponent(o.token)}`).then((r) => (r.ok ? r.json() : null)).catch(() => null)));
    el.innerHTML = list.slice(0, 5).map((o, i) => row(o, statuses[i]?.status)).join("");
  }

  cards.addEventListener("click", (e) => {
    const btn = e.target.closest("button[data-uc]");
    if (!btn || !catalog) return;
    selected = catalog.packages.find((p) => p.uc === Number(btn.dataset.uc));
    err.textContent = "";
    renderCheckout();
    dialog.showModal();
    if (window.matchMedia("(min-width: 521px)").matches) playerInput.focus();
  });

  document.getElementById("closeSheet").addEventListener("click", () => dialog.close());
  dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); });
  playerInput.addEventListener("input", () => { playerInput.value = playerInput.value.replace(/\D/g, ""); });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    err.textContent = "";
    const data = Object.fromEntries(new FormData(form));
    if (!/^\d{5,15}$/.test(data.playerId)) { err.textContent = t("errPlayerId"); playerInput.focus(); return; }
    if (!data.server) { err.textContent = t("errServer"); serverSel.focus(); return; }

    submitBtn.disabled = true;
    submitBtn.textContent = t("sending");
    try {
      const res = await fetch("/api/orders", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...data, packageUc: selected.uc, lang: Shop.lang() }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        err.textContent = res.status === 429 ? t("errRate")
          : body.error === "invalid_player_id" ? t("errPlayerId")
          : body.error === "invalid_server" ? t("errServer") : t("errGeneric");
        return;
      }
      Shop.myOrders.add(body);
      location.href = `/order?t=${encodeURIComponent(body.token)}`;
    } catch {
      err.textContent = t("errGeneric");
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = t("submit");
    }
  });

  Shop.onLang(() => { renderCards(); renderCheckout(); renderMyOrders(); });

  renderCards();
  Shop.apply();

  fetch("/api/config")
    .then((r) => { if (!r.ok) throw new Error(); return r.json(); })
    .then((cfg) => { catalog = cfg; })
    .catch(() => {
      catalog = { offline: true, servers: [], packages: [60, 325, 660, 1800, 3850, 8100].map((n) => ({ uc: n, priceUah: null })) };
    })
    .finally(() => {
      serverSel.querySelectorAll("option:not([value=''])").forEach((o) => o.remove());
      catalog.servers.forEach((s) => serverSel.add(new Option(s, s)));
      renderCards();
    });
})();
