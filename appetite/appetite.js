/* ============================================================================
   Searsmont Risk Co. — Public Carrier Appetite & Regulatory Filing Screener
   Zero external runtime dependencies. Strictly reads public aggregate views
   and citation-backed regulatory reference records (zero PII).
============================================================================ */
(() => {
  "use strict";

  const API_BASE = "https://jhisabcjarskgttboyti.supabase.co/rest/v1";
  const API_PUBLISHABLE_KEY = "sb_publishable_N3I24ZYALl-D7TQnj6MlXg_PQ4faA-4";
  const LEDGER_URL = "https://ledger.searsmontrisk.com";
  const PAGE_SIZE = 25;

  const FILING_TYPE_META = {
    SERFF_RATE_RULE:  { label: "SERFF Rate / Rule",     short: "SERFF Rate/Rule", cls: "badge-amber" },
    SERFF_FORM_EXIT:  { label: "Form Exit / Exclusion", short: "Form Exit",       cls: "badge-oxblood" },
    FMCSA_AUTO:       { label: "FMCSA Auto Shift",      short: "FMCSA BMC-91X",   cls: "badge-tan" },
    SURPLUS_LINES_ES: { label: "Surplus Lines / E&S",   short: "SLAW / E&S",      cls: "badge-green" },
    DOI_BULLETIN:     { label: "WA OIC Order / TAA",    short: "OIC Bulletin",    cls: "badge-muted" }
  };

  const STANCE_META = {
    TIGHTENING: { label: "TIGHTENING", cls: "badge-amber" },
    FORM_EXIT:  { label: "FORM EXIT",  cls: "badge-oxblood" },
    RETREAT:    { label: "RETREAT",    cls: "badge-oxblood" },
    SELECTIVE:  { label: "SELECTIVE",  cls: "badge-tan" },
    EXPANDING:  { label: "EXPANDING",  cls: "badge-green" },
    NEUTRAL:    { label: "NEUTRAL",    cls: "badge-muted" }
  };

  const TELEMETRY_STATUS_META = {
    BASELINE_LOCKED: { label: "BASELINE LOCKED", cls: "badge-tan" },
    RETREATING:      { label: "RETREATING",      cls: "badge-oxblood" },
    EXPANDING:       { label: "EXPANDING",       cls: "badge-green" },
    STABLE:          { label: "STABLE",          cls: "badge-muted" }
  };

  const TIGHTENING_STANCES = new Set(["TIGHTENING", "FORM_EXIT", "RETREAT"]);
  const VALID_MODES = new Set([
    "ALL",
    "SERFF_RATE_RULE",
    "SERFF_FORM_EXIT",
    "FMCSA_AUTO",
    "SURPLUS_LINES_ES",
    "DOI_BULLETIN",
    "TELEMETRY"
  ]);

  const state = {
    signals: [],
    statewideTelemetry: [], // Unfiltered statewide WA L&I (all bands incl. $10M+)
    midTelemetry: [],       // Middle-market L&I trade/fleet enrichment
    telemetryLoaded: false,
    signalsLoaded: false,
    loadError: null,
    // Filters
    q: "",
    jurisdiction: "ALL",
    lob: "ALL",
    mode: "ALL",
    tighteningOnly: false,
    page: 1,
    expandedKey: null
  };

  // --------------------------------------------------------------------------
  // Escaping & Formatting Helpers
  // --------------------------------------------------------------------------
  function esc(val) {
    if (val === null || val === undefined) return "";
    return String(val)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function safeHttpUrl(url) {
    if (!url) return null;
    try {
      const u = new URL(String(url));
      return (u.protocol === "https:" || u.protocol === "http:") ? u.href : null;
    } catch {
      return null;
    }
  }

  function fmtNum(n) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return "—";
    return Number(n).toLocaleString("en-US");
  }

  function fmtPct(n, signed = false) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return "—";
    const num = Number(n);
    const prefix = signed && num > 0 ? "+" : "";
    return `${prefix}${num.toFixed(1)}%`;
  }

  function fmtSignedInt(n) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return "—";
    const num = Number(n);
    return `${num > 0 ? "+" : ""}${num.toLocaleString("en-US")}`;
  }

  function fmtLcm(v) {
    if (v === null || v === undefined || Number.isNaN(Number(v))) return "—";
    return `${Number(v).toFixed(2)}x`;
  }

  function fmtCurrencyCompact(v) {
    const n = Number(v || 0);
    if (!n) return "$0";
    if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
    if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
    if (n >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
    return `$${n.toFixed(0)}`;
  }

  function fmtMonthLabel(isoDate) {
    if (!isoDate) return "Dec 2026";
    const parts = String(isoDate).split("-");
    if (parts.length < 2) return isoDate;
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const mIdx = Number(parts[1]) - 1;
    return `${months[mIdx] || parts[1]} ${parts[0]}`;
  }

  function normalizeCarrierKey(name) {
    return String(name || "")
      .toUpperCase()
      .trim()
      .replace(/\s+(INSURANCE COMPANY INC|INSURANCE COMPANY|INSURANCE CO|INSURANCE|INS CO INC|INS CO|INS|COMP|CO|INC)\.?$/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function ledgerCarrierHref(carrierName) {
    const params = new URLSearchParams({ carrier: carrierName });
    return `${LEDGER_URL}/?${params.toString()}`;
  }

  // --------------------------------------------------------------------------
  // Deterministic Carrier Matching (Signals <-> Statewide & Middle-Market L&I)
  // --------------------------------------------------------------------------
  function matchRowsByCarrier(rows, key, aliases) {
    const normKey = normalizeCarrierKey(key);
    return rows.filter(t => {
      const raw = (t.insurance_carrier || "").toUpperCase().trim();
      const norm = (t.carrier_normalized || "").toUpperCase().trim();
      if (raw === key || norm === key || norm === normKey) return true;
      if (key.length >= 6 && raw.startsWith(key)) return true;
      return aliases.some(a => raw === a || norm === a || (a.length >= 6 && raw.startsWith(a)));
    });
  }

  function matchTelemetryForSignal(sig) {
    if (!state.statewideTelemetry.length) return null;
    const key = (sig.carrier_match_key || "").toUpperCase().trim();
    // Skip market-wide synthetic rows (SLAW / WA OIC) from individual carrier L&I lookup
    if (key.startsWith("WA OIC") || key.startsWith("WA SURPLUS")) return null;

    const aliases = Array.isArray(sig.carrier_match_aliases)
      ? sig.carrier_match_aliases.map(a => String(a).toUpperCase().trim()).filter(Boolean)
      : [];

    const matchedState = matchRowsByCarrier(state.statewideTelemetry, key, aliases);
    if (!matchedState.length) return null;

    const activePolicies = matchedState.reduce((acc, r) => acc + Number(r.active_policy_count || 0), 0);
    const marketSharePct = matchedState.reduce((acc, r) => acc + Number(r.market_share_pct || 0), 0);
    const glFace = matchedState.reduce((acc, r) => acc + Number(r.total_gl_face || 0), 0);
    const smallCount = matchedState.reduce((acc, r) => acc + Number(r.small_count || 0), 0);
    const midCount = matchedState.reduce((acc, r) => acc + Number(r.mid_count || 0), 0);
    const largeCount = matchedState.reduce((acc, r) => acc + Number(r.large_count || 0), 0);

    const has30 = matchedState.some(r => r.delta_30d_count !== null && r.delta_30d_count !== undefined);
    const has90 = matchedState.some(r => r.delta_90d_count !== null && r.delta_90d_count !== undefined);
    const has180 = matchedState.some(r => r.delta_180d_count !== null && r.delta_180d_count !== undefined);

    const delta30 = has30 ? matchedState.reduce((acc, r) => acc + Number(r.delta_30d_count || 0), 0) : null;
    const delta90 = has90 ? matchedState.reduce((acc, r) => acc + Number(r.delta_90d_count || 0), 0) : null;
    const delta180 = has180 ? matchedState.reduce((acc, r) => acc + Number(r.delta_180d_count || 0), 0) : null;

    // Optional trade/fleet enrichment from middle-market snapshot view
    const matchedMid = matchRowsByCarrier(state.midTelemetry, key, aliases);
    const powerUnits = matchedMid.reduce((acc, r) => acc + Number(r.total_power_units || 0), 0);
    const tradeCounts = new Map();
    matchedMid.forEach(r => {
      const list = Array.isArray(r.top_trades_breakdown) ? r.top_trades_breakdown : [];
      list.forEach(item => {
        if (!item || !item.trade) return;
        tradeCounts.set(item.trade, (tradeCounts.get(item.trade) || 0) + Number(item.count || 0));
      });
    });
    const topTradesBreakdown = Array.from(tradeCounts.entries())
      .map(([trade, count]) => ({ trade, count }))
      .sort((a, b) => b.count - a.count || a.trade.localeCompare(b.trade))
      .slice(0, 4);

    const refRow = matchedState[0];
    return {
      matchedEntities: matchedState.map(r => r.insurance_carrier),
      snapshotMonth: refRow.snapshot_month,
      snapshotMonthsLogged: Number(refRow.snapshot_months_logged || 1),
      telemetryStatus: refRow.telemetry_status || "BASELINE_LOCKED",
      activePolicies,
      marketSharePct,
      glFace,
      smallCount,
      midCount,
      largeCount,
      powerUnits,
      delta30,
      delta90,
      delta180,
      topTradesBreakdown
    };
  }

  function findSignalsForTelemetryRow(tRow) {
    const raw = (tRow.insurance_carrier || "").toUpperCase().trim();
    const norm = (tRow.carrier_normalized || "").toUpperCase().trim();
    return state.signals.filter(sig => {
      const key = (sig.carrier_match_key || "").toUpperCase().trim();
      if (key.startsWith("WA OIC") || key.startsWith("WA SURPLUS")) return false;
      const normKey = normalizeCarrierKey(key);
      const aliases = Array.isArray(sig.carrier_match_aliases)
        ? sig.carrier_match_aliases.map(a => String(a).toUpperCase().trim())
        : [];
      return raw === key || norm === key || norm === normKey || (key.length >= 6 && raw.startsWith(key)) ||
        aliases.some(a => raw === a || norm === a || (a.length >= 6 && raw.startsWith(a)));
    });
  }

  function findMidEnrichmentForStatewideRow(tRow) {
    const raw = (tRow.insurance_carrier || "").toUpperCase().trim();
    return state.midTelemetry.find(m => (m.insurance_carrier || "").toUpperCase().trim() === raw) || null;
  }

  // --------------------------------------------------------------------------
  // URL Deep-Link Sync (Bookmarkable Views)
  // --------------------------------------------------------------------------
  function hydrateFiltersFromUrl() {
    const params = new URLSearchParams(window.location.search);
    if (params.has("q")) state.q = params.get("q").trim();
    if (params.has("jur")) state.jurisdiction = params.get("jur").toUpperCase();
    if (params.has("lob")) state.lob = params.get("lob");
    if (params.has("tab")) {
      const t = params.get("tab").toUpperCase();
      if (VALID_MODES.has(t)) state.mode = t;
    }
    if (params.get("tightening") === "1") state.tighteningOnly = true;

    const searchEl = document.getElementById("screenerSearch");
    if (searchEl) searchEl.value = state.q;
    updateSearchClearBtn();
  }

  function syncUrlFromFilters() {
    const params = new URLSearchParams();
    if (state.q) params.set("q", state.q);
    if (state.jurisdiction !== "ALL") params.set("jur", state.jurisdiction);
    if (state.lob !== "ALL") params.set("lob", state.lob);
    if (state.mode !== "ALL") params.set("tab", state.mode);
    if (state.tighteningOnly) params.set("tightening", "1");

    const qs = params.toString();
    const nextUrl = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
    window.history.replaceState(null, "", nextUrl);
  }

  // --------------------------------------------------------------------------
  // Read-Only Public API Fetching
  // --------------------------------------------------------------------------
  async function fetchPublicTable(pathAndQuery) {
    const res = await fetch(`${API_BASE}/${pathAndQuery}`, {
      method: "GET",
      headers: {
        apikey: API_PUBLISHABLE_KEY,
        Accept: "application/json"
      }
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return res.json();
  }

  async function loadAllData() {
    try {
      const [signals, statewideTelemetry, midTelemetry] = await Promise.all([
        fetchPublicTable(
          "wa_carrier_rate_signals?select=id,carrier_match_key,carrier_match_aliases,carrier_group,jurisdiction,line_of_business,filing_type,appetite_stance,serff_tracking_num,prior_ref_num,effective_date,rate_impact_pct,lcm_liability,lcm_phys_damage,target_classes,key_forms,signal_badge,underwriting_note,source_url&is_public=eq.true&order=effective_date.desc,carrier_match_key.asc&limit=500"
        ),
        fetchPublicTable(
          "v_public_wa_li_statewide_telemetry?select=snapshot_month,baseline_month,snapshot_months_logged,insurance_carrier,carrier_normalized,active_policy_count,statewide_total_policies,market_share_pct,total_gl_face,small_count,mid_count,large_count,unknown_count,small_mix_pct,mid_mix_pct,large_mix_pct,delta_30d_count,delta_30d_share_pct,pct_change_30d,delta_90d_count,delta_90d_share_pct,pct_change_90d,delta_180d_count,delta_180d_share_pct,pct_change_180d,telemetry_status&order=active_policy_count.desc&limit=600"
        ),
        fetchPublicTable(
          "v_public_carrier_telemetry?select=insurance_carrier,carrier_normalized,active_policy_count,total_power_units,total_pw_volume,trade_count,top_trades,top_trades_breakdown&order=active_policy_count.desc&limit=500"
        ).catch(() => [])
      ]);

      state.signals = Array.isArray(signals) ? signals : [];
      state.statewideTelemetry = Array.isArray(statewideTelemetry) ? statewideTelemetry : [];
      state.midTelemetry = Array.isArray(midTelemetry) ? midTelemetry : [];
      state.signalsLoaded = true;
      state.telemetryLoaded = true;
      state.loadError = null;

      populateDynamicDropdowns();
      renderKpis();
      renderPillCounts();
      renderTable();
    } catch (err) {
      state.loadError = "Unable to sync regulatory filings right now. Please refresh or retry shortly.";
      renderKpis();
      renderTable();
    }
  }

  function populateDynamicDropdowns() {
    const jurEl = document.getElementById("jurFilter");
    if (jurEl) {
      const jurs = Array.from(new Set(["WA", ...state.signals.map(s => s.jurisdiction).filter(Boolean)])).sort();
      jurEl.innerHTML = `<option value="ALL">All Jurisdictions</option>` +
        jurs.map(j => `<option value="${esc(j)}">${esc(j)} Jurisdiction</option>`).join("");
      jurEl.value = jurs.includes(state.jurisdiction) || state.jurisdiction === "ALL" ? state.jurisdiction : "ALL";
    }
    const lobEl = document.getElementById("lobFilter");
    if (lobEl) lobEl.value = state.lob;
  }

  // --------------------------------------------------------------------------
  // KPI Strip Rendering
  // --------------------------------------------------------------------------
  function renderKpis() {
    const signals = state.signals;
    const telemetry = state.statewideTelemetry;

    // 1. Tracked Carrier Signals
    const distinctGroups = new Set(signals.map(s => s.carrier_group)).size;
    setText("kpiTotalSignals", state.signalsLoaded ? fmtNum(signals.length) : "—");
    setText(
      "kpiTotalSignalsSub",
      state.signalsLoaded
        ? `${fmtNum(distinctGroups)} groups · SERFF, FMCSA, SLAW & OIC`
        : "Syncing regulatory register…"
    );

    // 2. Tightening / Form-Exit Alerts
    const alertCount = signals.filter(s => TIGHTENING_STANCES.has(s.appetite_stance)).length;
    setText("kpiAlertCount", state.signalsLoaded ? fmtNum(alertCount) : "—");
    setText(
      "kpiAlertSub",
      state.signalsLoaded
        ? (signals.length
            ? `${Math.round((alertCount / signals.length) * 100)}% of tracked signals tightening, exiting, or retreating`
            : "No tightening alerts logged")
        : "Rate hikes, form exits & retreats"
    );

    // 3. Peak Filed Auto LCM
    const lcmSignals = signals.filter(s => s.lcm_liability !== null || s.lcm_phys_damage !== null);
    if (lcmSignals.length) {
      let peakSig = lcmSignals[0];
      let peakVal = Math.max(Number(peakSig.lcm_liability || 0), Number(peakSig.lcm_phys_damage || 0));
      lcmSignals.forEach(s => {
        const v = Math.max(Number(s.lcm_liability || 0), Number(s.lcm_phys_damage || 0));
        if (v > peakVal) {
          peakVal = v;
          peakSig = s;
        }
      });
      setText("kpiPeakMetric", `${fmtLcm(peakSig.lcm_liability)} / ${fmtLcm(peakSig.lcm_phys_damage)}`);
      setText("kpiPeakSub", `${peakSig.carrier_match_key} · ${peakSig.serff_tracking_num}`);
    } else {
      setText("kpiPeakMetric", "—");
      setText("kpiPeakSub", "ISO Liability / Phys Dam LCM");
    }

    // 4. Statewide Telemetry Cycle Status (Unfiltered across <$1M, $1M-$10M, $10M+)
    const cycleBadgeEl = document.getElementById("heroCycleBadgeText");
    if (state.telemetryLoaded && telemetry.length) {
      const ref = telemetry[0];
      const monthsLogged = Number(ref.snapshot_months_logged || 1);
      const totalPolicies = Number(ref.statewide_total_policies || telemetry.reduce((a, r) => a + Number(r.active_policy_count || 0), 0));
      const monthLbl = fmtMonthLabel(ref.snapshot_month);

      if (monthsLogged < 2) {
        setText("kpiTelemetryStatus", `${monthLbl} Baseline Locked`);
        setText(
          "kpiTelemetrySub",
          `${fmtNum(totalPolicies)} statewide WA policies · ${fmtNum(telemetry.length)} carriers (incl. $10M+)`
        );
        if (cycleBadgeEl) {
          cycleBadgeEl.textContent = `${monthLbl} Statewide Baseline · ${fmtNum(totalPolicies)} WA Policies (${fmtNum(telemetry.length)} Carriers)`;
        }
      } else {
        const retreating = telemetry.filter(r => r.telemetry_status === "RETREATING").length;
        const expanding = telemetry.filter(r => r.telemetry_status === "EXPANDING").length;
        setText("kpiTelemetryStatus", `${monthLbl} Live (${monthsLogged}m)`);
        setText(
          "kpiTelemetrySub",
          `${retreating} retreating · ${expanding} expanding · ${fmtNum(totalPolicies)} statewide policies`
        );
        if (cycleBadgeEl) {
          cycleBadgeEl.textContent = `${monthLbl} Statewide Live · ${fmtNum(totalPolicies)} WA Policies (${monthsLogged}m)`;
        }
      }
    } else if (state.loadError) {
      setText("kpiTelemetryStatus", "Offline");
      setText("kpiTelemetrySub", "Telemetry sync unavailable");
    }
  }

  function renderPillCounts() {
    setText("countAll", state.signals.length);
    setText("countRate", state.signals.filter(s => s.filing_type === "SERFF_RATE_RULE").length);
    setText("countExit", state.signals.filter(s => s.filing_type === "SERFF_FORM_EXIT").length);
    setText("countFmcsa", state.signals.filter(s => s.filing_type === "FMCSA_AUTO").length);
    setText("countEs", state.signals.filter(s => s.filing_type === "SURPLUS_LINES_ES").length);
    setText("countOic", state.signals.filter(s => s.filing_type === "DOI_BULLETIN").length);
    setText("countTelemetry", state.statewideTelemetry.length);
  }

  function setText(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = String(value);
  }

  // --------------------------------------------------------------------------
  // Filtering & Pagination
  // --------------------------------------------------------------------------
  function getFilteredSignals() {
    const q = state.q.toLowerCase();
    return state.signals.filter(s => {
      if (state.jurisdiction !== "ALL" && s.jurisdiction !== state.jurisdiction) return false;
      if (state.lob !== "ALL" && s.line_of_business !== state.lob) return false;
      if (state.mode !== "ALL" && state.mode !== "TELEMETRY" && s.filing_type !== state.mode) return false;
      if (state.tighteningOnly && !TIGHTENING_STANCES.has(s.appetite_stance)) return false;

      if (q) {
        const hay = [
          s.carrier_match_key,
          s.carrier_group,
          s.serff_tracking_num,
          s.prior_ref_num,
          s.line_of_business,
          s.filing_type,
          s.signal_badge,
          s.underwriting_note,
          ...(Array.isArray(s.target_classes) ? s.target_classes : []),
          ...(Array.isArray(s.key_forms) ? s.key_forms : [])
        ].filter(Boolean).join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function getFilteredTelemetry() {
    const q = state.q.toLowerCase();
    return state.statewideTelemetry.filter(t => {
      if (state.jurisdiction !== "ALL" && state.jurisdiction !== "WA") return false;
      if (state.tighteningOnly && t.telemetry_status !== "RETREATING") return false;
      if (q) {
        const mid = findMidEnrichmentForStatewideRow(t);
        const hay = [
          t.insurance_carrier,
          t.carrier_normalized,
          t.telemetry_status,
          ...(mid && Array.isArray(mid.top_trades) ? mid.top_trades : [])
        ].filter(Boolean).join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  // --------------------------------------------------------------------------
  // Table & Expandable Detail Panel Rendering
  // --------------------------------------------------------------------------
  function renderTable() {
    const thead = document.getElementById("screenerHead");
    const tbody = document.getElementById("screenerBody");
    const metaLeft = document.getElementById("tableMetaLeft");
    const metaRight = document.getElementById("tableMetaRight");
    const pagEl = document.getElementById("paginationBar");

    if (state.loadError) {
      thead.innerHTML = "";
      tbody.innerHTML = `
        <tr><td colspan="6">
          <div class="empty-state">
            <h3>Regulatory Feed Unavailable</h3>
            <p>${esc(state.loadError)}</p>
            <button type="button" class="btn btn-primary btn-sm" id="retryLoadBtn">Retry Sync</button>
          </div>
        </td></tr>`;
      pagEl.style.display = "none";
      const retryBtn = document.getElementById("retryLoadBtn");
      if (retryBtn) retryBtn.addEventListener("click", loadAllData);
      return;
    }

    if (!state.signalsLoaded) {
      tbody.innerHTML = `
        <tr><td colspan="6">
          <div class="empty-state">
            <h3>Syncing Regulatory Register…</h3>
            <p class="mono">Loading published SERFF, FMCSA BMC-91X, SLAW E&amp;S, WA OIC, and statewide L&amp;I telemetry.</p>
          </div>
        </td></tr>`;
      pagEl.style.display = "none";
      return;
    }

    if (state.mode === "TELEMETRY") {
      renderTelemetryTable(thead, tbody, metaLeft, metaRight, pagEl);
    } else {
      renderSignalsTable(thead, tbody, metaLeft, metaRight, pagEl);
    }
  }

  function renderSignalsTable(thead, tbody, metaLeft, metaRight, pagEl) {
    const rows = getFilteredSignals();
    const total = rows.length;
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (state.page > totalPages) state.page = totalPages;

    const start = (state.page - 1) * PAGE_SIZE;
    const slice = rows.slice(start, start + PAGE_SIZE);

    thead.innerHTML = `
      <tr>
        <th style="width:24%;">Carrier &amp; Group</th>
        <th style="width:16%;">LOB &amp; Filing Type</th>
        <th style="width:11%;">Stance</th>
        <th style="width:20%;">Key Filing Metric</th>
        <th style="width:14%;">Ref # &amp; Eff. Date</th>
        <th style="width:15%;">Affected Classes</th>
      </tr>`;

    metaLeft.innerHTML = `Showing <strong>${total ? start + 1 : 0}–${Math.min(start + PAGE_SIZE, total)}</strong> of <strong>${fmtNum(total)}</strong> regulatory filing signals`;
    metaRight.textContent = "Click any row for citations, form codes, placement wedge & statewide WA L&I footprint";

    if (!slice.length) {
      tbody.innerHTML = `
        <tr><td colspan="6">
          <div class="empty-state">
            <h3>No regulatory filings match these filters</h3>
            <p>Broaden your search, switch filing categories, or explore the <strong>L&amp;I Statewide Share</strong> tab to inspect all ${fmtNum(state.statewideTelemetry.length)} active WA carriers.</p>
            <div style="display:flex; gap:10px; justify-content:center; flex-wrap:wrap;">
              <button type="button" class="btn btn-sm" data-action="reset-filters">Reset Filters</button>
              <button type="button" class="btn btn-primary btn-sm" data-action="switch-telemetry">Browse WA L&amp;I Statewide &rarr;</button>
            </div>
          </div>
        </td></tr>`;
      pagEl.style.display = "none";
      return;
    }

    tbody.innerHTML = slice.map(sig => {
      const rowKey = `sig-${sig.id}`;
      const isExpanded = state.expandedKey === rowKey;
      const fMeta = FILING_TYPE_META[sig.filing_type] || { short: sig.filing_type, cls: "badge-muted" };
      const sMeta = STANCE_META[sig.appetite_stance] || { label: sig.appetite_stance, cls: "badge-muted" };
      const fp = matchTelemetryForSignal(sig);

      let primaryMetric;
      if (sig.lcm_liability !== null || sig.lcm_phys_damage !== null) {
        primaryMetric = `${fmtLcm(sig.lcm_liability)} / ${fmtLcm(sig.lcm_phys_damage)} LCM`;
      } else if (sig.rate_impact_pct !== null) {
        primaryMetric = `${fmtPct(sig.rate_impact_pct, true)} Filed Rate`;
      } else {
        primaryMetric = sig.signal_badge;
      }
      const subMetric = (sig.lcm_liability !== null || sig.lcm_phys_damage !== null || sig.rate_impact_pct !== null)
        ? sig.signal_badge
        : fMeta.label;

      const classes = Array.isArray(sig.target_classes) ? sig.target_classes : [];
      const shownClasses = classes.slice(0, 2);
      const extraClasses = classes.length > 2 ? classes.length - 2 : 0;

      const fpMini = fp
        ? `<div class="carrier-footprint-tag">${fmtNum(fp.activePolicies)} statewide WA policies (${fp.marketSharePct.toFixed(2)}% share)</div>`
        : "";

      const dataRowHtml = `
        <tr class="data-row ${isExpanded ? "expanded" : ""}" data-row-key="${esc(rowKey)}" tabindex="0" role="button" aria-expanded="${isExpanded}">
          <td>
            <div class="carrier-cell-name">
              <span class="row-chevron" aria-hidden="true">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>
              </span>
              <span>${esc(sig.carrier_match_key)}</span>
            </div>
            <div class="carrier-cell-group">${esc(sig.carrier_group)} · <span class="mono">${esc(sig.jurisdiction)}</span></div>
            ${fpMini}
          </td>
          <td>
            <div class="lob-name">${esc(sig.line_of_business)}</div>
            <span class="badge ${fMeta.cls}">${esc(fMeta.short)}</span>
          </td>
          <td>
            <span class="badge ${sMeta.cls}">${esc(sMeta.label)}</span>
          </td>
          <td>
            <div class="metric-primary">${esc(primaryMetric)}</div>
            <div class="metric-sub">${esc(subMetric)}</div>
          </td>
          <td>
            <div class="ref-code">${esc(sig.serff_tracking_num)}</div>
            <div class="ref-date">Eff. ${esc(sig.effective_date)}</div>
          </td>
          <td>
            <div class="classes-wrap">
              ${shownClasses.map(c => `<span class="class-chip">${esc(c)}</span>`).join("")}
              ${extraClasses ? `<span class="class-chip mono">+${extraClasses}</span>` : ""}
            </div>
          </td>
        </tr>`;

      if (!isExpanded) return dataRowHtml;

      return dataRowHtml + renderSignalDetailRow(sig, fp);
    }).join("");

    renderPagination(pagEl, total, totalPages);
  }

  function renderSignalDetailRow(sig, fp) {
    const forms = Array.isArray(sig.key_forms) ? sig.key_forms : [];
    const classes = Array.isArray(sig.target_classes) ? sig.target_classes : [];
    const isMarketWide = sig.carrier_match_key.startsWith("WA OIC") || sig.carrier_match_key.startsWith("WA SURPLUS");
    const ledgerUrl = isMarketWide ? LEDGER_URL : ledgerCarrierHref(sig.carrier_match_key);
    const sourceHref = safeHttpUrl(sig.source_url);

    let footprintHtml;
    if (fp) {
      const stMeta = TELEMETRY_STATUS_META[fp.telemetryStatus] || { label: fp.telemetryStatus, cls: "badge-muted" };
      const isBaseline = fp.snapshotMonthsLogged < 2;
      const monthLbl = fmtMonthLabel(fp.snapshotMonth);

      footprintHtml = `
        <div class="footprint-card">
          <div>
            <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; margin-bottom:12px;">
              <div class="intel-block-head" style="margin-bottom:0;">Statewide WA L&amp;I Footprint (All Limits)</div>
              <span class="badge ${stMeta.cls}">${esc(stMeta.label)}</span>
            </div>

            <div class="fp-stats" style="margin-bottom:10px;">
              <div class="fp-stat">
                <div class="fp-stat-v">${fmtNum(fp.activePolicies)}</div>
                <div class="fp-stat-k">Statewide Policies</div>
              </div>
              <div class="fp-stat">
                <div class="fp-stat-v" style="color:var(--tan);">${fp.marketSharePct.toFixed(2)}%</div>
                <div class="fp-stat-k">WA Statewide Share</div>
              </div>
              <div class="fp-stat">
                <div class="fp-stat-v">${esc(fmtCurrencyCompact(fp.glFace))}</div>
                <div class="fp-stat-k">Total GL Face</div>
              </div>
            </div>

            <div class="fp-deltas" style="margin-bottom:12px;">
              <div class="fp-delta-cell">
                <div class="cite-k">&lt;$1M Small</div>
                <div class="cite-v">${fmtNum(fp.smallCount)}</div>
              </div>
              <div class="fp-delta-cell">
                <div class="cite-k">$1M–&lt;$10M Mid</div>
                <div class="cite-v">${fmtNum(fp.midCount)}</div>
              </div>
              <div class="fp-delta-cell">
                <div class="cite-k">$10M+ Large</div>
                <div class="cite-v" style="color:${fp.largeCount > 0 ? "var(--tan)" : "var(--ink-muted)"};">${fmtNum(fp.largeCount)}</div>
              </div>
            </div>

            ${fp.topTradesBreakdown.length ? `
              <div class="cite-k" style="margin-bottom:6px;">Top Middle-Market Trades${fp.powerUnits ? ` · ${fmtNum(fp.powerUnits)} Fleet Units` : ""}</div>
              <div class="fp-trade-list" style="margin-bottom:10px;">
                ${fp.topTradesBreakdown.map(t => `
                  <div class="fp-trade-row">
                    <span>${esc(t.trade)}</span>
                    <span class="mono" style="color:var(--ink); font-weight:600;">${fmtNum(t.count)}</span>
                  </div>`).join("")}
              </div>` : ""}

            <div class="fp-note">
              ${isBaseline
                ? `${esc(monthLbl)} unfiltered statewide baseline locked across ${esc(fp.matchedEntities.join(" + "))}. 30d/90d/180d deltas populate automatically on Month 2+ snapshots.`
                : `30d: ${esc(fmtSignedInt(fp.delta30))} · 90d: ${esc(fmtSignedInt(fp.delta90))} · 180d: ${esc(fmtSignedInt(fp.delta180))} (${esc(monthLbl)}).`}
            </div>
          </div>

          <div class="cta-row">
            <a href="${esc(ledgerUrl)}" target="_blank" rel="noopener" class="btn btn-primary btn-sm">
              View active WA renewals on ${esc(sig.carrier_match_key)} &rarr;
            </a>
            <a href="/#access" class="mono" style="font-size:11px; color:var(--tan);">Request 10-account sample &rarr;</a>
          </div>
        </div>`;
    } else {
      footprintHtml = `
        <div class="footprint-card">
          <div>
            <div class="intel-block-head">${isMarketWide ? "Statewide Market Context" : "Statewide WA L&I Footprint"}</div>
            <p style="margin:0 0 12px; font-size:12.5px; color:var(--ink-muted); line-height:1.58;">
              ${isMarketWide
                ? "Market-wide Washington regulatory or stamping-office signal applying across admitted or surplus lines placements statewide."
                : `No active WA L&I contractor GL certificate match found in the current snapshot for <span class="mono" style="color:var(--ink);">${esc(sig.carrier_match_key)}</span>. This carrier writes primarily Commercial Auto / FMCSA interstate fleets, Marine, or non-contractor P&C lines in WA.`}
            </p>
            ${sourceHref ? `<a href="${esc(sourceHref)}" target="_blank" rel="noopener" class="btn btn-ghost btn-sm" style="margin-bottom:10px;">Inspect Primary Regulatory Source &#8599;</a>` : ""}
          </div>
          <div class="cta-row">
            <a href="${esc(ledgerUrl)}" target="_blank" rel="noopener" class="btn btn-primary btn-sm">
              ${isMarketWide ? "Open WA Contractor Ledger →" : `Search ${esc(sig.carrier_match_key)} in WA Ledger →`}
            </a>
          </div>
        </div>`;
    }

    return `
      <tr class="detail-row">
        <td colspan="6">
          <div class="intel-panel">
            <div>
              <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; margin-bottom:10px;">
                <div class="intel-block-head" style="margin-bottom:0;">Regulatory Filing Citation &amp; Provenance</div>
                ${sourceHref ? `<a href="${esc(sourceHref)}" target="_blank" rel="noopener" class="mono" style="font-size:11px; color:var(--tan);">Primary Source &#8599;</a>` : ""}
              </div>
              <div class="citation-grid">
                <div class="cite-kv">
                  <div class="cite-k">Primary Ref #</div>
                  <div class="cite-v" style="color:var(--tan);">${esc(sig.serff_tracking_num)}</div>
                </div>
                <div class="cite-kv">
                  <div class="cite-k">Effective Date</div>
                  <div class="cite-v">${esc(sig.effective_date)}</div>
                </div>
                <div class="cite-kv">
                  <div class="cite-k">${sig.prior_ref_num ? "Prior / Related Ref" : "Jurisdiction / LOB"}</div>
                  <div class="cite-v">${sig.prior_ref_num ? esc(sig.prior_ref_num) : `${esc(sig.jurisdiction)} · ${esc(sig.line_of_business)}`}</div>
                </div>
                <div class="cite-kv">
                  <div class="cite-k">LCM Liability</div>
                  <div class="cite-v">${esc(fmtLcm(sig.lcm_liability))}</div>
                </div>
                <div class="cite-kv">
                  <div class="cite-k">LCM Phys Damage</div>
                  <div class="cite-v">${esc(fmtLcm(sig.lcm_phys_damage))}</div>
                </div>
                <div class="cite-kv">
                  <div class="cite-k">Filed Rate Impact</div>
                  <div class="cite-v">${sig.rate_impact_pct !== null ? esc(fmtPct(sig.rate_impact_pct, true)) : "Rule / Telemetry"}</div>
                </div>
              </div>

              ${forms.length ? `
                <div class="cite-k" style="margin-bottom:6px;">Cited Forms, Endorsements &amp; Statutes</div>
                <div class="forms-row">
                  ${forms.map(f => `<span class="form-chip">${esc(f)}</span>`).join("")}
                </div>` : ""}

              ${classes.length ? `
                <div class="cite-k" style="margin-bottom:6px;">Affected Classes &amp; Segments</div>
                <div class="forms-row">
                  ${classes.map(c => `<span class="class-chip">${esc(c)}</span>`).join("")}
                </div>` : ""}

              <div class="wedge-box">
                <div class="wedge-box-title">Broker Placement Wedge</div>
                <p>${esc(sig.underwriting_note)}</p>
              </div>
            </div>

            ${footprintHtml}
          </div>
        </td>
      </tr>`;
  }

  // --------------------------------------------------------------------------
  // L&I Statewide Share Mode (All 521 Carriers / 70,903 Unfiltered WA Policies)
  // --------------------------------------------------------------------------
  function renderTelemetryTable(thead, tbody, metaLeft, metaRight, pagEl) {
    const rows = getFilteredTelemetry();
    const total = rows.length;
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    if (state.page > totalPages) state.page = totalPages;

    const start = (state.page - 1) * PAGE_SIZE;
    const slice = rows.slice(start, start + PAGE_SIZE);

    thead.innerHTML = `
      <tr>
        <th style="width:28%;">WA L&amp;I Carrier (Statewide)</th>
        <th style="width:14%;">Active Policies</th>
        <th style="width:19%;">Limit Band Mix (&lt;$1M / Mid / $10M+)</th>
        <th style="width:15%;">30d / 90d Delta</th>
        <th style="width:12%;">Telemetry Status</th>
        <th style="width:12%;">Total GL Face</th>
      </tr>`;

    const refMonth = state.statewideTelemetry.length ? fmtMonthLabel(state.statewideTelemetry[0].snapshot_month) : "Dec 2026";
    const totalPols = state.statewideTelemetry.length ? state.statewideTelemetry[0].statewide_total_policies : 0;
    metaLeft.innerHTML = `Showing <strong>${total ? start + 1 : 0}–${Math.min(start + PAGE_SIZE, total)}</strong> of <strong>${fmtNum(total)}</strong> statewide WA L&amp;I carriers (${fmtNum(totalPols)} active policies, ${esc(refMonth)})`;
    metaRight.textContent = "Unfiltered statewide meta-analysis (incl. <$1M, $1M–$10M & $10M+) · Zero PII";

    if (!slice.length) {
      tbody.innerHTML = `
        <tr><td colspan="6">
          <div class="empty-state">
            <h3>No WA L&amp;I carriers match these filters</h3>
            <p>${state.tighteningOnly ? "No carriers are flagged RETREATING yet while the baseline month is locked. Disable Tightening Only to inspect all 521 statewide WA carriers." : "Try clearing your search or jurisdiction filter."}</p>
            <button type="button" class="btn btn-sm" data-action="reset-filters">Reset Filters</button>
          </div>
        </td></tr>`;
      pagEl.style.display = "none";
      return;
    }

    tbody.innerHTML = slice.map(t => {
      const rowKey = `tel-${t.insurance_carrier}`;
      const isExpanded = state.expandedKey === rowKey;
      const stMeta = TELEMETRY_STATUS_META[t.telemetry_status] || { label: t.telemetry_status, cls: "badge-muted" };
      const linkedSigs = findSignalsForTelemetryRow(t);
      const mid = findMidEnrichmentForStatewideRow(t);
      const isBaseline = Number(t.snapshot_months_logged || 1) < 2;

      const deltaDisplay = isBaseline
        ? `<div class="metric-primary" style="color:var(--ink-muted);">Baseline Locked</div><div class="metric-sub">${esc(fmtMonthLabel(t.snapshot_month))} anchor</div>`
        : `<div class="metric-primary">${esc(fmtSignedInt(t.delta_30d_count))} <span style="color:var(--ink-muted); font-size:11px;">(${esc(fmtPct(t.pct_change_30d, true))})</span></div>
           <div class="metric-sub">90d: ${esc(fmtSignedInt(t.delta_90d_count))}</div>`;

      const rowHtml = `
        <tr class="data-row ${isExpanded ? "expanded" : ""}" data-row-key="${esc(rowKey)}" tabindex="0" role="button" aria-expanded="${isExpanded}">
          <td>
            <div class="carrier-cell-name">
              <span class="row-chevron" aria-hidden="true">
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"></polyline></svg>
              </span>
              <span>${esc(t.insurance_carrier)}</span>
            </div>
            ${linkedSigs.length
              ? `<div class="carrier-footprint-tag">${linkedSigs.length} Regulatory Signal${linkedSigs.length === 1 ? "" : "s"} Linked · ${esc(linkedSigs[0].serff_tracking_num)}</div>`
              : `<div class="carrier-cell-group">${mid ? `${fmtNum(mid.trade_count)} middle-market trades · ${fmtNum(mid.total_power_units)} fleet units` : "Statewide WA L&I active certificate writer"}</div>`}
          </td>
          <td>
            <div class="metric-primary">${fmtNum(t.active_policy_count)}</div>
            <div class="metric-sub">${Number(t.market_share_pct || 0).toFixed(2)}% WA share</div>
          </td>
          <td>
            <div class="classes-wrap">
              ${Number(t.small_count || 0) > 0 ? `<span class="class-chip mono">&lt;1M: ${fmtNum(t.small_count)}</span>` : ""}
              ${Number(t.mid_count || 0) > 0 ? `<span class="class-chip mono">1-10M: ${fmtNum(t.mid_count)}</span>` : ""}
              ${Number(t.large_count || 0) > 0 ? `<span class="form-chip" style="padding:2px 6px; font-size:10.5px;">10M+: ${fmtNum(t.large_count)}</span>` : ""}
            </div>
          </td>
          <td>${deltaDisplay}</td>
          <td><span class="badge ${stMeta.cls}">${esc(stMeta.label)}</span></td>
          <td>
            <div class="metric-primary">${esc(fmtCurrencyCompact(t.total_gl_face))}</div>
            <div class="metric-sub">${Number(t.large_count || 0) > 0 ? `${t.large_mix_pct || 0}% large` : `${t.mid_mix_pct || 0}% mid`}</div>
          </td>
        </tr>`;

      if (!isExpanded) return rowHtml;

      const breakdown = mid && Array.isArray(mid.top_trades_breakdown) ? mid.top_trades_breakdown : [];
      const ledgerUrl = ledgerCarrierHref(t.carrier_normalized || t.insurance_carrier);

      return rowHtml + `
        <tr class="detail-row">
          <td colspan="6">
            <div class="intel-panel">
              <div>
                <div class="intel-block-head">Statewide Limit-Band Profile (${esc(fmtMonthLabel(t.snapshot_month))})</div>
                <div class="citation-grid">
                  <div class="cite-kv">
                    <div class="cite-k">&lt;$1M Small Comm</div>
                    <div class="cite-v">${fmtNum(t.small_count)} (${t.small_mix_pct || 0}%)</div>
                  </div>
                  <div class="cite-kv">
                    <div class="cite-k">$1M–&lt;$10M Mid-Mkt</div>
                    <div class="cite-v" style="color:var(--tan);">${fmtNum(t.mid_count)} (${t.mid_mix_pct || 0}%)</div>
                  </div>
                  <div class="cite-kv">
                    <div class="cite-k">$10M+ Large Accts</div>
                    <div class="cite-v">${fmtNum(t.large_count)} (${t.large_mix_pct || 0}%)</div>
                  </div>
                </div>
                ${breakdown.length ? `
                  <div class="cite-k" style="margin-bottom:6px;">Top Middle-Market Trades (${fmtNum(mid.total_power_units || 0)} Fleet Units · ${esc(fmtCurrencyCompact(mid.total_pw_volume || 0))} Public Works)</div>
                  <div class="fp-trade-list" style="margin-bottom:14px;">
                    ${breakdown.map(b => `
                      <div class="fp-trade-row">
                        <span>${esc(b.trade)}</span>
                        <span class="mono" style="color:var(--ink); font-weight:600;">${fmtNum(b.count)} policies</span>
                      </div>`).join("")}
                  </div>` : ""}
                ${linkedSigs.length ? `
                  <div class="wedge-box">
                    <div class="wedge-box-title">Linked Signal — ${esc(linkedSigs[0].serff_tracking_num)} (${esc(linkedSigs[0].filing_type)})</div>
                    <p>${esc(linkedSigs[0].underwriting_note)}</p>
                  </div>` : ""}
              </div>

              <div class="footprint-card">
                <div>
                  <div class="intel-block-head">Statewide Share-Delta Windows</div>
                  <div class="fp-deltas" style="margin-bottom:14px;">
                    <div class="fp-delta-cell">
                      <div class="cite-k">30d Net / %</div>
                      <div class="cite-v">${isBaseline ? "Baseline" : `${fmtSignedInt(t.delta_30d_count)} (${fmtPct(t.pct_change_30d, true)})`}</div>
                    </div>
                    <div class="fp-delta-cell">
                      <div class="cite-k">90d Net / %</div>
                      <div class="cite-v">${isBaseline ? "Baseline" : `${fmtSignedInt(t.delta_90d_count)} (${fmtPct(t.pct_change_90d, true)})`}</div>
                    </div>
                    <div class="fp-delta-cell">
                      <div class="cite-k">180d Net / %</div>
                      <div class="cite-v">${isBaseline ? "Baseline" : `${fmtSignedInt(t.delta_180d_count)} (${fmtPct(t.pct_change_180d, true)})`}</div>
                    </div>
                  </div>
                  <div class="fp-note">
                    ${isBaseline
                      ? `Unfiltered statewide baseline locked (${esc(fmtMonthLabel(t.baseline_month))}: ${fmtNum(t.statewide_total_policies)} active WA policies across all limit bands incl. $10M+). Monthly snapshots unlock 30d/90d/180d movements on Month 2+.`
                      : `Tracking ${fmtNum(t.snapshot_months_logged)} consecutive monthly unfiltered WA L&I snapshots.`}
                  </div>
                </div>
                <div class="cta-row">
                  <a href="${esc(ledgerUrl)}" target="_blank" rel="noopener" class="btn btn-primary btn-sm">
                    View active WA renewals on ${esc(t.carrier_normalized || t.insurance_carrier)} &rarr;
                  </a>
                </div>
              </div>
            </div>
          </td>
        </tr>`;
    }).join("");

    renderPagination(pagEl, total, totalPages);
  }

  function renderPagination(pagEl, total, totalPages) {
    if (total <= PAGE_SIZE) {
      pagEl.style.display = "none";
      return;
    }
    pagEl.style.display = "flex";
    document.getElementById("pageInfo").textContent = `Page ${state.page} of ${totalPages} (${fmtNum(total)} records · ${PAGE_SIZE}/page)`;
    document.getElementById("prevPageBtn").disabled = state.page <= 1;
    document.getElementById("nextPageBtn").disabled = state.page >= totalPages;
  }

  // --------------------------------------------------------------------------
  // UI Event Wiring
  // --------------------------------------------------------------------------
  function updateSearchClearBtn() {
    const btn = document.getElementById("searchClearBtn");
    if (btn) btn.classList.toggle("visible", state.q.length > 0);
  }

  function updateActivePillsUi() {
    document.querySelectorAll(".filter-pill[data-mode]").forEach(btn => {
      const isAct = btn.dataset.mode === state.mode;
      btn.classList.toggle("active", isAct);
      btn.setAttribute("aria-pressed", String(isAct));
    });
    const tightBtn = document.getElementById("tighteningToggle");
    if (tightBtn) {
      tightBtn.classList.toggle("active", state.tighteningOnly);
      tightBtn.setAttribute("aria-pressed", String(state.tighteningOnly));
    }
    const lobEl = document.getElementById("lobFilter");
    if (lobEl) lobEl.disabled = state.mode === "TELEMETRY";
  }

  function resetAllFilters() {
    state.q = "";
    state.jurisdiction = "ALL";
    state.lob = "ALL";
    state.mode = "ALL";
    state.tighteningOnly = false;
    state.page = 1;
    state.expandedKey = null;

    const searchEl = document.getElementById("screenerSearch");
    if (searchEl) searchEl.value = "";
    const jurEl = document.getElementById("jurFilter");
    if (jurEl) jurEl.value = "ALL";
    const lobEl = document.getElementById("lobFilter");
    if (lobEl) lobEl.value = "ALL";

    updateSearchClearBtn();
    updateActivePillsUi();
    syncUrlFromFilters();
    renderTable();
  }

  function bindEvents() {
    let debounceTimer = null;
    const searchEl = document.getElementById("screenerSearch");
    if (searchEl) {
      searchEl.addEventListener("input", () => {
        clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          state.q = searchEl.value.trim();
          state.page = 1;
          updateSearchClearBtn();
          syncUrlFromFilters();
          renderTable();
        }, 180);
      });
    }

    const clearBtn = document.getElementById("searchClearBtn");
    if (clearBtn) {
      clearBtn.addEventListener("click", () => {
        state.q = "";
        state.page = 1;
        if (searchEl) {
          searchEl.value = "";
          searchEl.focus();
        }
        updateSearchClearBtn();
        syncUrlFromFilters();
        renderTable();
      });
    }

    const jurEl = document.getElementById("jurFilter");
    if (jurEl) {
      jurEl.addEventListener("change", () => {
        state.jurisdiction = jurEl.value;
        state.page = 1;
        syncUrlFromFilters();
        renderTable();
      });
    }

    const lobEl = document.getElementById("lobFilter");
    if (lobEl) {
      lobEl.addEventListener("change", () => {
        state.lob = lobEl.value;
        state.page = 1;
        syncUrlFromFilters();
        renderTable();
      });
    }

    document.querySelectorAll(".filter-pill[data-mode]").forEach(btn => {
      btn.addEventListener("click", () => {
        state.mode = btn.dataset.mode;
        state.page = 1;
        state.expandedKey = null;
        updateActivePillsUi();
        syncUrlFromFilters();
        renderTable();
      });
    });

    const tightBtn = document.getElementById("tighteningToggle");
    if (tightBtn) {
      tightBtn.addEventListener("click", () => {
        state.tighteningOnly = !state.tighteningOnly;
        state.page = 1;
        updateActivePillsUi();
        syncUrlFromFilters();
        renderTable();
      });
    }

    const copyLinkBtn = document.getElementById("copyViewLinkBtn");
    if (copyLinkBtn) {
      copyLinkBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(window.location.href);
          const orig = copyLinkBtn.textContent;
          copyLinkBtn.textContent = "Link Copied";
          setTimeout(() => { copyLinkBtn.textContent = orig; }, 1800);
        } catch {
          // Clipboard unavailable
        }
      });
    }

    document.getElementById("prevPageBtn").addEventListener("click", () => {
      if (state.page > 1) {
        state.page -= 1;
        state.expandedKey = null;
        renderTable();
      }
    });
    document.getElementById("nextPageBtn").addEventListener("click", () => {
      state.page += 1;
      state.expandedKey = null;
      renderTable();
    });

    // Event delegation on table body (zero inline onclick handlers)
    const tbody = document.getElementById("screenerBody");
    tbody.addEventListener("click", e => {
      const actionBtn = e.target.closest("[data-action]");
      if (actionBtn) {
        if (actionBtn.dataset.action === "reset-filters") resetAllFilters();
        if (actionBtn.dataset.action === "switch-telemetry") {
          state.mode = "TELEMETRY";
          state.page = 1;
          updateActivePillsUi();
          syncUrlFromFilters();
          renderTable();
        }
        return;
      }

      if (e.target.closest("a, button")) return;
      const row = e.target.closest("tr.data-row");
      if (!row) return;
      const key = row.dataset.rowKey;
      state.expandedKey = state.expandedKey === key ? null : key;
      renderTable();
    });

    tbody.addEventListener("keydown", e => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const row = e.target.closest("tr.data-row");
      if (!row) return;
      e.preventDefault();
      const key = row.dataset.rowKey;
      state.expandedKey = state.expandedKey === key ? null : key;
      renderTable();
    });
  }

  // Boot
  hydrateFiltersFromUrl();
  updateActivePillsUi();
  bindEvents();
  loadAllData();
})();
