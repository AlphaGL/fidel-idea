/* ============================================================
   Energy Monitor dashboard — with accounts and roles
   - Sign in / create account (role: installer or customer)
   - Installer: all their sites, alerts, per-site detail + chart
   - Customer: one simple view — status, usage, alerts
   ============================================================ */

(function () {
  "use strict";

  const CFG = window.APP_CONFIG;
  const $ = (id) => document.getElementById(id);

  if (!CFG || CFG.SUPABASE_URL.includes("YOUR-PROJECT")) {
    $("setup-warning").textContent =
      "Setup needed: open dashboard/config.js and paste your Supabase URL and key.";
    $("setup-warning").classList.remove("hidden");
    return;
  }

  const sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);

  // ---------- state ----------
  let sites = [];
  let devices = [];
  let sources = [];
  let latest = [];
  let selectedSiteId = null;
  let chart = null;
  let chartRows = [];
  let role = null;            // 'installer' | 'customer'
  let currentUserId = null;
  let refreshTimer = null;

  // ---------- small helpers ----------
  const esc = (s) =>
    String(s ?? "").replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  const cssVar = (name) =>
    getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  const sourceColor = (kind) => cssVar(`--src-${kind}`) || cssVar("--src-load");

  const fmtW = (w) => (w >= 10000 ? (w / 1000).toFixed(1) + " kW" : Math.round(w) + " W");

  const show = (id, on) => $(id).classList.toggle("hidden", !on);

  // ---------- lookups ----------
  const devicesOf = (siteId) => devices.filter((d) => d.site_id === siteId);
  const sourcesOf = (siteId) =>
    sources.filter((s) => s.site_id === siteId).sort((a, b) => a.channel - b.channel);

  function liveBySite(siteId) {
    const ids = new Set(devicesOf(siteId).map((d) => d.id));
    return latest.filter((r) => ids.has(r.device_id));
  }

  function siteIsOnline(siteId) {
    const cutoff = Date.now() - CFG.OFFLINE_AFTER_S * 1000;
    return devicesOf(siteId).some(
      (d) => d.last_seen && new Date(d.last_seen).getTime() > cutoff
    );
  }

  function siteLivePower(siteId) {
    if (!siteIsOnline(siteId)) return 0;
    return liveBySite(siteId).reduce((sum, r) => sum + Number(r.power_w), 0);
  }

  // "grid down but backup carrying load" check, reused by both views
  function siteCondition(siteId) {
    if (!siteIsOnline(siteId)) return "offline";
    const rows = liveBySite(siteId);
    const power = (kind) => {
      const src = sourcesOf(siteId).find((s) => s.kind === kind);
      if (!src) return null;
      const r = rows.find((x) => x.channel === src.channel);
      return r ? Number(r.power_w) : null;
    };
    const gridW = power("grid");
    const backupW = Math.max(power("generator") ?? 0, power("solar") ?? 0, power("battery") ?? 0);
    if (gridW !== null && gridW < 30 && backupW > 50) return "on-backup";
    if (gridW !== null && gridW < 30 && backupW <= 50) return "no-power";
    return "ok";
  }

  function computeAlerts() {
    const alerts = [];
    for (const site of sites) {
      const cond = siteCondition(site.id);
      if (cond === "offline") {
        alerts.push({ level: "critical", icon: "✖", what: "Device offline", site });
        continue;
      }
      if (cond === "on-backup") {
        alerts.push({ level: "warning", icon: "▲", what: "Grid down — running on backup", site });
      } else if (cond === "no-power") {
        alerts.push({ level: "warning", icon: "▲", what: "No power detected on any source", site });
      }
      const total = liveBySite(site.id).reduce((s, r) => s + Number(r.power_w), 0);
      if (total > CFG.HIGH_LOAD_W) {
        alerts.push({ level: "warning", icon: "▲", what: `High load: ${fmtW(total)}`, site });
      }
    }
    return alerts;
  }

  // ---------- data loading ----------
  async function loadStatic() {
    const [a, b, c] = await Promise.all([
      sb.from("sites").select("*").order("name"),
      sb.from("devices").select("*"),
      sb.from("sources").select("*"),
    ]);
    for (const r of [a, b, c]) if (r.error) throw r.error;
    sites = a.data; devices = b.data; sources = c.data;
    if (!selectedSiteId && sites.length) selectedSiteId = sites[0].id;
  }

  async function loadLive() {
    const [lat, dev] = await Promise.all([
      sb.from("latest_readings").select("*"),
      sb.from("devices").select("*"),
    ]);
    if (lat.error) throw lat.error;
    if (dev.error) throw dev.error;
    latest = lat.data;
    devices = dev.data;
  }

  async function loadTodayKwh() {
    const todayLagos = new Date().toLocaleDateString("en-CA", { timeZone: "Africa/Lagos" });
    const { data, error } = await sb.from("daily_usage").select("*").eq("day", todayLagos);
    if (error) throw error;
    const bySite = {};
    for (const row of data) bySite[row.site_id] = (bySite[row.site_id] || 0) + Number(row.kwh);
    return bySite;
  }

  async function loadChartData(siteId) {
    const ids = devicesOf(siteId).map((d) => d.id);
    if (!ids.length) return [];
    const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const { data, error } = await sb
      .from("readings_5min")
      .select("*")
      .in("device_id", ids)
      .gte("bucket", since)
      .order("bucket")
      .limit(1000);
    if (error) throw error;
    return data;
  }

  // ============================================================
  // INSTALLER VIEW
  // ============================================================
  function renderAlerts(alerts) {
    const sec = $("alerts-section");
    if (!alerts.length) { sec.classList.add("hidden"); return; }
    sec.classList.remove("hidden");
    $("alerts").innerHTML = alerts
      .map(
        (al) => `
        <div class="alert ${al.level}">
          <span class="icon">${al.icon}</span>
          <span class="what">${esc(al.what)}</span>
          <span class="where">${esc(al.site.name)}</span>
        </div>`
      )
      .join("");
  }

  function statusChip(siteId) {
    const cond = siteCondition(siteId);
    if (cond === "offline") return `<span class="chip critical">✖ Offline</span>`;
    if (cond === "on-backup") return `<span class="chip warning">▲ On backup</span>`;
    if (cond === "no-power") return `<span class="chip warning">▲ No power</span>`;
    return `<span class="chip good">● Online</span>`;
  }

  function renderInstaller(todayKwhBySite, alerts) {
    const totalLive = sites.reduce((s, site) => s + siteLivePower(site.id), 0);
    const totalKwh = Object.values(todayKwhBySite).reduce((a, b) => a + b, 0);
    const online = sites.filter((s) => siteIsOnline(s.id)).length;
    const sitesWithIssues = new Set(alerts.map((a) => a.site.id)).size;
    $("stat-live").textContent = Math.round(totalLive).toLocaleString();
    $("stat-kwh").textContent = totalKwh.toFixed(1);
    $("stat-online").textContent = `${online} / ${sites.length}`;
    $("stat-alerts").textContent = `${sitesWithIssues} / ${sites.length}`;
    renderAlerts(alerts);

    $("site-list").innerHTML = sites.length
      ? sites
          .map((site) => {
            const kwh = todayKwhBySite[site.id] || 0;
            return `
          <div class="site-card ${site.id === selectedSiteId ? "selected" : ""}" data-site="${site.id}">
            <div class="site-name">${esc(site.name)}</div>
            <div class="site-loc">${esc(site.location || "")}</div>
            ${statusChip(site.id)}
            <div class="site-power" style="margin-top:10px">${Math.round(siteLivePower(site.id)).toLocaleString()} <small>W live</small></div>
            <div class="site-kwh">${kwh.toFixed(1)} kWh today</div>
          </div>`;
          })
          .join("")
      : `<p class="muted">No sites linked to this account yet.</p>`;
    document.querySelectorAll(".site-card").forEach((el) =>
      el.addEventListener("click", () => selectSite(el.dataset.site))
    );
  }

  function renderDetailHeader(site) {
    $("detail-name").textContent = site.name;
    $("detail-status").innerHTML = statusChip(site.id);
    const rows = liveBySite(site.id);
    const online = siteIsOnline(site.id);
    $("detail-sources").innerHTML = sourcesOf(site.id)
      .map((src) => {
        const r = rows.find((x) => x.channel === src.channel);
        const w = online && r ? Number(r.power_w) : 0;
        const v = online && r && r.voltage ? ` · ${Math.round(r.voltage)} V` : "";
        return `
        <div class="source-row">
          <span class="source-dot" style="background:${sourceColor(src.kind)}"></span>
          <span class="source-name">${esc(src.name)}</span>
          <span class="source-kind">${esc(src.kind)}${v}</span>
          <span class="source-power">${fmtW(w)}</span>
        </div>`;
      })
      .join("");
  }

  function renderChart(site, buckets) {
    const byBucket = new Map();
    for (const row of buckets) {
      if (!byBucket.has(row.bucket)) byBucket.set(row.bucket, {});
      byBucket.get(row.bucket)[row.channel] = Number(row.power_w);
    }
    const keys = [...byBucket.keys()].sort();
    const labels = keys.map((k) =>
      new Date(k).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    );

    const siteSources = sourcesOf(site.id);
    const datasets = siteSources.map((src) => ({
      label: src.name,
      data: keys.map((k) => byBucket.get(k)[src.channel] ?? null),
      borderColor: sourceColor(src.kind),
      backgroundColor: sourceColor(src.kind),
      borderWidth: 2,
      pointRadius: 0,
      pointHoverRadius: 4,
      tension: 0.25,
      spanGaps: true,
    }));

    chartRows = keys
      .map((k, i) => ({
        time: labels[i],
        values: siteSources.map((src) => byBucket.get(k)[src.channel] ?? null),
      }))
      .reverse();
    renderTable(siteSources);

    $("chart-legend").innerHTML = siteSources
      .map(
        (src) => `
        <span class="legend-item">
          <span class="legend-swatch" style="background:${sourceColor(src.kind)}"></span>
          ${esc(src.name)}
        </span>`
      )
      .join("");

    const ink = cssVar("--muted");
    const grid = cssVar("--grid-line");

    if (chart) chart.destroy();
    chart = new Chart($("chart"), {
      type: "line",
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: false,
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            callbacks: {
              label: (ctx) =>
                ` ${ctx.dataset.label}: ${ctx.parsed.y === null ? "–" : fmtW(ctx.parsed.y)}`,
            },
          },
        },
        scales: {
          x: {
            grid: { display: false },
            border: { color: cssVar("--baseline") },
            ticks: { color: ink, maxTicksLimit: 8, maxRotation: 0 },
          },
          y: {
            beginAtZero: true,
            grid: { color: grid },
            border: { display: false },
            ticks: { color: ink, callback: (v) => v + " W" },
          },
        },
      },
    });
  }

  function renderTable(siteSources) {
    const head =
      "<tr><th>Time</th>" +
      siteSources.map((s) => `<th>${esc(s.name)} (W)</th>`).join("") +
      "</tr>";
    const body = chartRows
      .slice(0, 72)
      .map(
        (r) =>
          `<tr><td>${esc(r.time)}</td>` +
          r.values.map((v) => `<td>${v === null ? "–" : Math.round(v)}</td>`).join("") +
          "</tr>"
      )
      .join("");
    $("data-table").innerHTML = head + body;
  }

  async function selectSite(siteId) {
    selectedSiteId = siteId;
    document.querySelectorAll(".site-card").forEach((el) =>
      el.classList.toggle("selected", el.dataset.site === siteId)
    );
    const site = sites.find((s) => s.id === siteId);
    if (!site) return;
    show("site-detail", true);
    renderDetailHeader(site);
    try {
      renderChart(site, await loadChartData(siteId));
    } catch (e) {
      console.error("chart load failed", e);
    }
  }

  // ============================================================
  // CUSTOMER VIEW — deliberately simple
  // ============================================================
  function renderCustomer(todayKwhBySite) {
    const statusEl = $("cust-status");

    if (!sites.length) {
      statusEl.className = "big-status warn";
      statusEl.innerHTML =
        "<strong>No building linked to your account yet.</strong><br/>" +
        "<span>Ask your installer to connect your home, or try again in a minute.</span>";
      $("cust-live").textContent = "–";
      $("cust-kwh").textContent = "–";
      $("cust-sources").innerHTML = "";
      $("cust-alerts").innerHTML = "";
      return;
    }

    const site = sites[0]; // a customer has one site in the MVP
    const cond = siteCondition(site.id);
    const liveW = siteLivePower(site.id);
    const kwh = todayKwhBySite[site.id] || 0;

    const statusText = {
      ok:        ["ok",   "✓ Everything is working", "Your building has power."],
      "on-backup": ["warn", "▲ NEPA is out", "Your backup (generator or solar) is carrying the building."],
      "no-power":  ["warn", "▲ No power detected", "None of your sources is supplying power right now."],
      offline:   ["bad",  "✖ Monitor not reachable", "We haven't heard from your monitor. Check its power and internet."],
    }[cond];
    statusEl.className = "big-status " + statusText[0];
    statusEl.innerHTML = `<strong>${statusText[1]}</strong><br/><span>${statusText[2]}</span>`;

    $("cust-live").textContent = Math.round(liveW).toLocaleString();
    $("cust-kwh").textContent = kwh.toFixed(1);

    // Plain-words source list
    const rows = liveBySite(site.id);
    const online = siteIsOnline(site.id);
    $("cust-sources").innerHTML = sourcesOf(site.id)
      .map((src) => {
        const r = rows.find((x) => x.channel === src.channel);
        const w = online && r ? Number(r.power_w) : 0;
        let word;
        if (!online) word = "unknown";
        else if (w > 30) word = src.kind === "solar" ? `producing ${fmtW(w)}` : `supplying ${fmtW(w)}`;
        else word = src.kind === "grid" ? "no supply right now" : "idle";
        return `
        <div class="source-row">
          <span class="source-dot" style="background:${sourceColor(src.kind)}"></span>
          <span class="source-name">${esc(src.name)}</span>
          <span class="source-power" style="font-weight:500">${esc(word)}</span>
        </div>`;
      })
      .join("");

    // Alerts in plain words
    const friendly = {
      "Device offline": "We can't reach your monitor. Check its power and internet.",
      "Grid down — running on backup": "NEPA is out. Your backup is carrying the building.",
      "No power detected on any source": "No power detected at your building.",
    };
    const alerts = computeAlerts().filter((a) => a.site.id === site.id);
    $("cust-alerts").innerHTML = alerts.length
      ? alerts
          .map(
            (al) => `
          <div class="alert ${al.level}">
            <span class="icon">${al.icon}</span>
            <span class="what">${esc(friendly[al.what] || al.what)}</span>
          </div>`
          )
          .join("")
      : `<p class="muted">No alerts — all good.</p>`;
  }

  // ============================================================
  // Refresh loop
  // ============================================================
  async function refresh() {
    try {
      await loadLive();
      const todayKwh = await loadTodayKwh();
      if (role === "installer") {
        renderInstaller(todayKwh, computeAlerts());
        if (selectedSiteId) await selectSite(selectedSiteId);
      } else {
        renderCustomer(todayKwh);
      }
      $("last-refresh").textContent =
        "Updated " +
        new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    } catch (e) {
      console.error(e);
      $("last-refresh").textContent = "Refresh failed";
    }
  }

  // ============================================================
  // Auth flow
  // ============================================================
  function showAuth() {
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
    role = null;
    show("auth-screen", true);
    show("topbar", false);
    show("app-installer", false);
    show("app-customer", false);
    show("page-footer", false);
  }

  async function fetchProfile(userId) {
    // The profile row is created by a DB trigger; retry briefly in
    // case it hasn't landed yet right after sign-up.
    for (let attempt = 0; attempt < 4; attempt++) {
      const { data } = await sb.from("profiles").select("*").eq("id", userId).maybeSingle();
      if (data) return data;
      await new Promise((r) => setTimeout(r, 700));
    }
    return null;
  }

  async function enterApp(session) {
    try {
      const profile = await fetchProfile(session.user.id);
      role = profile?.role === "installer" ? "installer" : "customer";

      // Demo: link this account to the demo sites on first login.
      await sb.rpc("claim_demo_access").then(() => {}, () => {});

      show("auth-screen", false);
      show("topbar", true);
      show("page-footer", true);
      show("app-installer", role === "installer");
      show("app-customer", role === "customer");
      $("topbar-role").textContent =
        role === "installer" ? "Installer dashboard" : "My home energy";
      $("user-email").textContent = session.user.email;

      await loadStatic();
      await refresh();
      if (refreshTimer) clearInterval(refreshTimer);
      refreshTimer = setInterval(refresh, CFG.REFRESH_EVERY_S * 1000);
    } catch (e) {
      console.error(e);
      $("setup-warning").textContent =
        "Could not load data. Make sure backend/upgrade1_roles.sql has been run in Supabase. (" +
        (e.message || e) + ")";
      $("setup-warning").classList.remove("hidden");
    }
  }

  // Tabs
  $("tab-signin").addEventListener("click", () => {
    $("tab-signin").classList.add("active");
    $("tab-signup").classList.remove("active");
    show("form-signin", true);
    show("form-signup", false);
    $("auth-msg").textContent = "";
  });
  $("tab-signup").addEventListener("click", () => {
    $("tab-signup").classList.add("active");
    $("tab-signin").classList.remove("active");
    show("form-signup", true);
    show("form-signin", false);
    $("auth-msg").textContent = "";
  });

  $("form-signin").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    $("auth-msg").textContent = "Signing in…";
    const { error } = await sb.auth.signInWithPassword({
      email: $("si-email").value.trim(),
      password: $("si-password").value,
    });
    $("auth-msg").textContent = error ? error.message : "";
  });

  $("form-signup").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    $("auth-msg").textContent = "Creating account…";
    const pickedRole = document.querySelector('input[name="role"]:checked').value;
    const { data, error } = await sb.auth.signUp({
      email: $("su-email").value.trim(),
      password: $("su-password").value,
      options: {
        data: { role: pickedRole, full_name: $("su-name").value.trim() },
      },
    });
    if (error) {
      $("auth-msg").textContent = error.message;
    } else if (!data.session) {
      $("auth-msg").textContent =
        "Account created. Check your email for a confirmation link, then sign in.";
    }
    // If email confirmation is off, a session exists and
    // onAuthStateChange takes it from here.
  });

  $("signout-btn").addEventListener("click", () => sb.auth.signOut());

  $("table-toggle").addEventListener("click", () => {
    const wrap = $("table-wrap");
    const showingTable = wrap.classList.toggle("hidden") === false;
    document.querySelector(".chart-wrap").classList.toggle("hidden", showingTable);
    $("table-toggle").textContent = showingTable ? "View chart" : "View table";
  });

  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    if (role === "installer" && selectedSiteId) selectSite(selectedSiteId);
  });

  // Single source of truth for signed-in/out state.
  sb.auth.onAuthStateChange((_event, session) => {
    if (session && session.user) {
      if (session.user.id !== currentUserId) {
        currentUserId = session.user.id;
        setTimeout(() => enterApp(session), 0);
      }
    } else {
      currentUserId = null;
      showAuth();
    }
  });
})();
