/* Fly Analysis tab — hourly parquet folders, day A/B smile / fly / spread compare. */
(function () {
  const READY = "both-sides-v1";
  const LIVE_PATH_KEY = "flyLiveFolderPath";
  const HOLD_COLORS = ["#58a6ff", "#3dba7a", "#d29922", "#a371f7", "#f0883e", "#f85149", "#39c5cf", "#db61a2", "#7ee787", "#79c0ff", "#d2a8ff"];
  const SIDE_COLORS = { call: "#58a6ff", put: "#f0883e" };
  const RAW_DEFAULT_COLS = [
    "time", "expiry", "strike", "underlying", "atm", "dte",
    "call_price", "put_price", "call_iv", "put_iv", "call_delta", "put_delta", "contract",
  ];
  const state = {
    folder: "",
    folders: [],
    dates: [],
    filesByDate: new Map(),
    rowCache: new Map(),
    source: "upload",
    view: "compare", // compare | hold
    structure: "fly",
    dateA: null,
    dateB: null,
    hour: null,
    targetDte: 60,
    expiryMode: "target",
    expiryA: "",
    expiryB: "",
    metaA: null,
    metaB: null,
    wing: 100,
    spreadWidth: 100,
    side: "call", // call | put | both
    align: "offset",
    focusStrike: null,
    compare: null,
    // Same-contract hold path
    holdDate: null,
    holdDays: 10,
    holdHour: null,
    holdTargetDte: 60,
    holdExpiryMode: "target",
    holdExpiry: "",
    holdMeta: null,
    holdSide: "call", // call | put | both
    holdFocusStrike: "all", // "all" or numeric K/offset
    holdPath: null,
    holdVisible: {}, // hold_day -> boolean (default all true)
    holdCompareFrom: 0,
    holdCompareTo: 1, // default H+0 → H+1
    // Raw parquet viewer
    rawVisible: false,
    rawDate: null,
    rawHour: "",
    rawExpiry: "",
    rawStrike: "",
    rawQ: "",
    rawPage: 0,
    rawPageSize: 100,
    rawCols: {}, // col -> bool
    rawPayload: null,
    rawLocalRows: null, // full rows when viewing upload / single file
    rawFileName: "",
    rawBusy: false,
    rawError: "",
    busy: false,
    error: "",
    holdError: "",
    note: "Choose your SNP data folder from this computer (files named YYYY-MM-DD.parquet).",
  };

  function el(id) {
    return document.getElementById(id);
  }

  function fmt(n, d) {
    if (n === null || n === undefined || !Number.isFinite(Number(n))) return "—";
    return Number(n).toLocaleString(undefined, {
      minimumFractionDigits: d,
      maximumFractionDigits: d,
    });
  }

  function layout(title, x, y) {
    return {
      title: { text: title, font: { size: 14, color: "#e6edf3" } },
      paper_bgcolor: "#0d1117",
      plot_bgcolor: "#0d1117",
      font: { color: "#c9d1d9", size: 11 },
      margin: { l: 64, r: 24, t: 48, b: 72 },
      legend: { orientation: "h", y: -0.28, yanchor: "top" },
      xaxis: { title: { text: x }, gridcolor: "#21262d", zerolinecolor: "#30363d" },
      yaxis: { title: { text: y }, gridcolor: "#21262d", zerolinecolor: "#30363d" },
      hovermode: "closest",
    };
  }

  function plot(id, traces, title, x, y) {
    const node = el(id);
    if (!node || !window.Plotly) return;
    const chartLayout = layout(title, x, y);
    if (["fhFlyCurve", "fhSpreadCurve"].includes(id)) {
      node.style.height = "460px";
      chartLayout.margin.b = 140;
      chartLayout.legend.y = -0.35;
    }
    const sourceId = {fhFlyBar:"fhFlyCurve", fhIvFlyBar:"fhFlyCurve", fhSpreadBar:"fhSpreadCurve", faFlyChg:"faFlyPrem", faSpreadChg:"faSpreadPrem"}[id];
    const source = sourceId && el(sourceId);
    const axisTraces = source && source.data ? source.data : traces;
    if (sourceId || ["fhFlyCurve", "fhSpreadCurve", "faFlyPrem", "faSpreadPrem"].includes(id)) {
      const values = axisTraces.flatMap(t => t.x || []).filter(v => Number.isFinite(v));
      if (values.length) {
        const lo = Math.min(...values), hi = Math.max(...values), pad = Math.max((hi-lo)*0.04, 25);
        chartLayout.xaxis.range = [lo-pad, hi+pad];
        chartLayout.xaxis.type = "linear";
      }
    }
    Plotly.react(node, traces, chartLayout, { responsive: true, displayModeBar: false });
  }

  function barPlot(id, xs, ys, title, xlab, ylab, texts) {
    const colors = (ys || []).map((v) => (Number(v) >= 0 ? "#3dba7a" : "#f85149"));
    plot(id, [{
      type: "bar",
      x: xs,
      y: ys,
      text: texts || ys.map((v) => fmt(v, 3)),
      textposition: "outside",
      marker: { color: colors },
      name: "Δ",
      hovertemplate: "%{x}<br>%{y:.4f}<extra></extra>",
    }], title, xlab, ylab);
  }

  function xLabel() {
    return state.align === "strike" ? "Strike" : "ATM offset";
  }

  function xOf(row, kind) {
    if (state.align === "strike") {
      if (kind === "fly") return Number(row.centre);
      if (kind === "spread") return Number(row.near);
      return Number(row.strike);
    }
    return Number(row.offset);
  }

  function matchKey(row, kind) {
    const side = row.side || "";
    if (state.align === "strike") {
      const k = kind === "fly" ? row.centre : kind === "spread" ? row.near : row.strike;
      return `${side}:${Number(k)}`;
    }
    return `${side}:${Number(row.offset)}`;
  }

  function matchPairs(rowsA, rowsB, kind) {
    const mapB = new Map();
    (rowsB || []).forEach((row) => mapB.set(matchKey(row, kind), row));
    return (rowsA || []).map((row) => {
      const other = mapB.get(matchKey(row, kind));
      return {
        x: xOf(row, kind),
        offsetA: row.offset,
        offsetB: other ? other.offset : null,
        strike: state.align === "strike"
          ? (kind === "fly" ? row.centre : kind === "spread" ? row.near : row.strike)
          : null,
        a: row,
        b: other || null,
      };
    }).filter((row) => row.b);
  }

  function shell() {
    return `
      <section class="sa-block">
        <h2>Live data folder (local desk)</h2>
        <p class="sa-note">On <b>http://127.0.0.1:8765</b>, paste the folder path that already updates daily (files named <code>YYYY-MM-DD.parquet</code>). Click <b>Use path</b> once, then <b>Refresh data</b> anytime to reload the latest files from disk — no daily re-upload. You do not need to send the path to anyone; keep it on your machine.</p>
        <div class="sa-controls">
          <label>Detected folders
            <select id="faFolder"></select>
          </label>
          <label>Live folder path
            <input id="faPath" type="text" placeholder="C:\\path\\to\\SNP data  or  SNP data" style="min-width:420px" />
          </label>
        </div>
        <div class="sa-nav">
          <button type="button" id="faUseFolder">Use path</button>
          <button type="button" id="faRefreshData">Refresh data</button>
          <button type="button" id="faRefreshFolders">Rescan detected folders</button>
        </div>
        <div id="faFolderNote" class="sa-summary"></div>
        <details class="sa-note" style="margin-top:10px">
          <summary style="cursor:pointer;color:#58a6ff">Backup: one-time browser folder upload</summary>
          <p class="sa-note">Use this only if you are not on the local desk, or as a one-off. Uploaded files do not auto-update when the source folder changes.</p>
          <div class="sa-controls">
            <label>Choose folder from this computer
              <input id="faUpload" type="file" webkitdirectory multiple />
            </label>
          </div>
          <div class="sa-nav">
            <button type="button" id="faLoadFolder">Load selected folder</button>
          </div>
        </details>
      </section>
      <section class="sa-block">
        <h2>Raw parquet data</h2>
        <p class="sa-note">Open any individual <code>YYYY-MM-DD.parquet</code> (or pick a loaded session date) to inspect the source rows behind the charts. Hidden by default.</p>
        <div class="sa-nav">
          <button type="button" id="faRawToggle">Show raw data</button>
          <button type="button" id="faRawUseA" title="Use compare date A">Use date A</button>
          <button type="button" id="faRawUseB" title="Use compare date B">Use date B</button>
          <button type="button" id="faRawUseHold" title="Use hold entry date">Use hold date</button>
        </div>
        <div id="faRawPanel" style="display:none">
          <div class="sa-controls">
            <label>Session date
              <select id="faRawDate"></select>
            </label>
            <label>Open any .parquet
              <input id="faRawFile" type="file" accept=".parquet,application/octet-stream" />
            </label>
            <label>Hour filter
              <select id="faRawHour"><option value="">All hours</option></select>
            </label>
            <label>Expiry filter
              <select id="faRawExpiry"><option value="">All expiries</option></select>
            </label>
            <label>Strike
              <input id="faRawStrike" type="number" step="1" placeholder="optional" />
            </label>
            <label>Search
              <input id="faRawQ" type="text" placeholder="text in any column" style="min-width:180px" />
            </label>
            <label>Rows / page
              <select id="faRawPageSize">
                <option value="50">50</option>
                <option value="100" selected>100</option>
                <option value="200">200</option>
                <option value="500">500</option>
              </select>
            </label>
          </div>
          <div class="sa-nav">
            <button type="button" id="faRawLoad">Load / refresh</button>
            <button type="button" id="faRawPrev">◀ Prev page</button>
            <button type="button" id="faRawNext">Next page ▶</button>
            <button type="button" id="faRawShowKeyCols">Key columns</button>
            <button type="button" id="faRawShowAllCols">All columns</button>
            <button type="button" id="faRawHide">Hide raw data</button>
          </div>
          <div id="faRawSummary" class="sa-summary"></div>
          <div id="faRawCols" class="fa-raw-cols"></div>
          <div id="faRawWarn" class="sa-warn"></div>
          <div class="sa-scroll fa-raw-scroll"><table id="faRawTable"></table></div>
        </div>
      </section>
      <section class="sa-block">
        <h2>Structures Analysis</h2>
        <div class="sa-controls"><label>Structure
          <select id="faStructure"><option value="fly">Fly analysis</option><option value="spread">Spread analysis</option></select>
        </label></div>
        <div class="sa-nav">
          <button type="button" id="faModeCompare" class="fa-mode-btn active">Day vs day compare</button>
          <button type="button" id="faModeHold" class="fa-mode-btn">Same-contract hold path</button>
        </div>
        <p class="sa-note" id="faModeNote">Day vs day: pick two sessions and compare smiles / flies / spreads.</p>
      </section>
      <div id="faPanelCompare">
      <section class="sa-block">
        <h2>Day vs day — date, hour, expiry</h2>
        <div class="sa-controls">
          <label>Reference date A <select id="faDateA"></select></label>
          <label>Comparison date B <select id="faDateB"></select></label>
          <label>Hour snapshot <select id="faHour"></select></label>
          <label>Target DTE
            <input id="faTargetDte" type="number" min="1" max="365" step="1" value="60" />
          </label>
          <label>Expiry mode
            <select id="faExpiryMode">
              <option value="target">Closest to target DTE (default)</option>
              <option value="manual">Pick expiry per date</option>
            </select>
          </label>
          <label>Expiry A <select id="faExpiryA"></select></label>
          <label>Expiry B <select id="faExpiryB"></select></label>
          <label>Fly wing
            <select id="faWing">
              <option value="50">50</option>
              <option value="100" selected>100</option>
              <option value="150">150</option>
              <option value="200">200</option>
            </select>
          </label>
          <label>Spread width
            <select id="faSpreadWidth">
              <option value="50">50</option>
              <option value="100" selected>100</option>
              <option value="150">150</option>
              <option value="200">200</option>
            </select>
          </label>
          <label>Side
            <select id="faSide">
              <option value="call">Calls</option>
              <option value="put">Puts</option>
              <option value="both">Both</option>
            </select>
          </label>
          <label>Align structures
            <select id="faAlign">
              <option value="offset">ATM-offset wise (sticky delta)</option>
              <option value="strike">Strike-wise (fixed K, e.g. 7800)</option>
            </select>
          </label>
          <label>Focus strike
            <select id="faFocusStrike"></select>
          </label>
        </div>
        <div class="sa-nav">
          <button type="button" id="faPrevA">Previous A</button>
          <button type="button" id="faNextA">Next A</button>
          <button type="button" id="faPrevB">Previous B</button>
          <button type="button" id="faNextB">Next B</button>
          <button type="button" id="faPrevWin">Previous window</button>
          <button type="button" id="faNextWin">Next window</button>
          <button type="button" id="faBNext">B = next after A</button>
          <button type="button" id="faSwap">Swap dates</button>
          <button type="button" id="faRun">Run comparison</button>
        </div>
        <div id="faSummary" class="sa-summary"></div>
        <p id="faWarn" class="sa-warn"></p>
      </section>
      <section class="sa-block">
        <h2>Spot move</h2>
        <div id="faSpot" class="sa-summary"></div>
      </section>
      <section class="sa-block" id="faFocusBlock">
        <h2>Fixed-strike drilldown</h2>
        <p class="sa-note" id="faFocusNote">Pick Align = strike-wise and a focus strike (e.g. 7800). Same absolute fly / spread / smile node is tracked as spot moves.</p>
        <div id="faFocusCards" class="sa-summary"></div>
        <div id="faFocusDetail" class="sa-scroll" style="margin-top:10px"></div>
      </section>
      <section class="sa-block">
        <h2>IV smile comparison</h2>
        <p class="sa-note" id="faSmileNote">OTM smile: puts below ATM, calls above ATM. IVs in vol points.</p>
        <div id="faSmile" class="sa-chart"></div>
        <div id="faSmileChg" class="sa-chart"></div>
      </section>
      <section class="sa-block">
        <h2 id="faFlyTitle">Fly premium</h2>
        <p class="sa-note" id="faFlyNote">Fly = P(K−h) − 2P(K) + P(K+h) from file premiums.</p>
        <div id="faFlyPrem" class="sa-chart"></div>
        <div id="faFlyChg" class="sa-chart"></div>
        <div id="faFlyIv" class="sa-chart"></div>
      </section>
      <section class="sa-block">
        <h2 id="faSpreadTitle">Vertical spread premium</h2>
        <p class="sa-note" id="faSpreadNote">Call debit: long near / short near+width. Put debit: long near / short near−width. File premiums.</p>
        <div id="faSpreadPrem" class="sa-chart"></div>
        <div id="faSpreadChg" class="sa-chart"></div>
        <div id="faSpreadGap" class="sa-chart"></div>
      </section>
      <section class="sa-block">
        <h2>Detail tables</h2>
        <div class="sa-scroll"><table id="faFlyTable"></table></div>
        <div class="sa-scroll" style="margin-top:12px"><table id="faSpreadTable"></table></div>
      </section>
      </div>

      <div id="faPanelHold" style="display:none">
      <section class="sa-block">
        <h2>Same-contract hold path</h2>
        <p class="sa-note">Pick <b>one</b> entry day and a ~60 DTE expiry. That calendar expiry is locked. The next 1–10 trading sessions reuse the <b>same contract</b> (DTE falls by about one each session). Track how spot, smile, fly and spread values evolve while you hold it.</p>
        <div class="sa-controls">
          <label>Entry date <select id="fhDate"></select></label>
          <label>Hold days ahead
            <select id="fhHoldDays">
              ${[1,2,3,4,5,6,7,8,9,10].map((n) => `<option value="${n}" ${n === 10 ? "selected" : ""}>${n}</option>`).join("")}
            </select>
          </label>
          <label>Hour snapshot <select id="fhHour"></select></label>
          <label>Target DTE
            <input id="fhTargetDte" type="number" min="1" max="365" step="1" value="60" />
          </label>
          <label>Expiry mode
            <select id="fhExpiryMode">
              <option value="target">Closest to target DTE on entry day</option>
              <option value="manual">Pick expiry on entry day</option>
            </select>
          </label>
          <label>Locked expiry <select id="fhExpiry"></select></label>
          <label>Fly wing
            <select id="fhWing">
              <option value="50">50</option>
              <option value="100" selected>100</option>
              <option value="150">150</option>
              <option value="200">200</option>
            </select>
          </label>
          <label>Spread width
            <select id="fhSpreadWidth">
              <option value="50">50</option>
              <option value="100" selected>100</option>
              <option value="150">150</option>
              <option value="200">200</option>
            </select>
          </label>
          <label>Side
            <select id="fhSide">
              <option value="call">Calls</option>
              <option value="put">Puts</option>
              <option value="both">Both</option>
            </select>
          </label>
          <label>Align structures
            <select id="fhAlign">
              <option value="offset">ATM-offset wise</option>
              <option value="strike">Strike-wise (fixed K)</option>
            </select>
          </label>
          <label>Strike scope
            <select id="fhFocusStrike"></select>
          </label>
        </div>
        <div class="sa-nav">
          <button type="button" id="fhPrev">Previous entry day</button>
          <button type="button" id="fhNext">Next entry day</button>
          <button type="button" id="fhRun">Run hold path</button>
        </div>
        <div id="fhSummary" class="sa-summary"></div>
        <p id="fhWarn" class="sa-warn"></p>
      </section>
      <section class="sa-block">
        <h2>Hold-day selection &amp; compare</h2>
        <p class="sa-note">Default: <b>all hold days</b> drawn on the same overlay charts. Toggle days on/off. Comparison starts at <b>H+0 → H+1</b>. Use Previous / Next window to move the pair within the loaded hold days, or choose any pair manually.</p>
        <div class="sa-nav" id="fhDayToggles"></div>
        <div class="sa-nav">
          <button type="button" id="fhShowAllDays">Show all days</button>
          <button type="button" id="fhHideAllDays">Hide all days</button>
          <button type="button" id="fhOnlyEntryLast">Only entry + last</button>
        </div>
        <div class="sa-controls">
          <label>Compare from
            <select id="fhCompareFrom"></select>
          </label>
          <label>Compare to
            <select id="fhCompareTo"></select>
          </label>
        </div>
        <div class="sa-nav"><button type="button" id="fhPrevPair" disabled>◀ Previous window</button><button type="button" id="fhNextPair" disabled>Next window ▶</button></div>
        <div id="fhPairCards" class="sa-summary"></div>
      </section>
      <section class="sa-block">
        <h2>Hold path — spot &amp; DTE</h2>
        <div id="fhSpot" class="sa-summary"></div>
        <div id="fhSpotChart" class="sa-chart"></div>
        <div id="fhDteChart" class="sa-chart"></div>
        <div id="fhLevelChart" class="sa-chart"></div>
        <div id="fhSpotBar" class="sa-chart"></div>
      </section>
      <section class="sa-block">
        <h2>Hold path — smile overlay &amp; pair change</h2>
        <p class="sa-note" id="fhSmileNote">Overlay shows every toggled-on hold day. Bars/line change use the Compare from → Compare to pair.</p>
        <div id="fhSmile" class="sa-chart"></div>
        <div id="fhSmileChg" class="sa-chart"></div>
        <div id="fhSmileBar" class="sa-chart"></div>
      </section>
      <section class="sa-block" id="fhAllBlock">
        <h2>Hold path — all-strike premium analysis</h2>
        <p class="sa-note">Overlay: all toggled hold days on one graph. Pair bars: premium/IV change from Compare from → Compare to across every strike.</p>
        <div id="fhAllCards" class="sa-summary"></div>
        <div id="fhFlyCurve" class="sa-chart"></div>
        <div id="fhFlyBar" class="sa-chart"></div>
        <div id="fhIvFlyBar" class="sa-chart"></div>
        <div id="fhSpreadCurve" class="sa-chart"></div>
        <div id="fhSpreadBar" class="sa-chart"></div>
        <div id="fhDodBar" class="sa-chart"></div>
        <div class="sa-scroll"><table id="fhAllTable"></table></div>
      </section>
      <section class="sa-block" id="fhOneBlock">
        <h2>Hold path — individual strike path</h2>
        <p class="sa-note">Track one absolute strike (strike-wise) or one ATM offset (offset-wise). Path uses toggled hold days; pair bars use Compare from → Compare to.</p>
        <div id="fhFocusCards" class="sa-summary"></div>
        <div id="fhFlyPath" class="sa-chart"></div>
        <div id="fhFlyPathBar" class="sa-chart"></div>
        <div id="fhIvFlyPath" class="sa-chart"></div>
        <div id="fhSpreadPath" class="sa-chart"></div>
        <div id="fhSpreadPathBar" class="sa-chart"></div>
        <div class="sa-scroll"><table id="fhFocusTable"></table></div>
      </section>
      <section class="sa-block">
        <h2>Hold path — session table</h2>
        <div class="sa-scroll"><table id="fhDaysTable"></table></div>
      </section>
      </div>`;
  }

  function ensureStyle() {
    if (document.getElementById("fa-style")) return;
    const style = document.createElement("style");
    style.id = "fa-style";
    style.textContent = `
      .sa-block{margin:18px 0;padding:14px;border:1px solid #30363d;border-radius:10px;background:#0d1117}
      .sa-block h2{margin:0 0 10px;font-size:18px}
      .sa-controls,.sa-nav{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:10px}
      .sa-controls label,.sa-block label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:#8b949e}
      .sa-controls select,.sa-controls input,.sa-nav button{background:#161b22;color:#e6edf3;border:1px solid #30363d;border-radius:6px;padding:6px 8px}
      .sa-nav button:disabled{opacity:.4}
      .sa-summary{display:flex;flex-wrap:wrap;gap:8px}
      .sa-summary span{background:#161b22;border:1px solid #30363d;border-radius:6px;padding:4px 8px}
      .sa-summary em{color:#8b949e;font-style:normal;margin-right:4px}
      .sa-warn{color:#d29922;min-height:1.2em}
      .sa-note{color:#8b949e;font-size:13px}
      .sa-chart{height:360px;margin:8px 0}
      .sa-scroll{overflow:auto;max-height:420px}
      .sa-scroll table{border-collapse:collapse;font-size:12px;min-width:900px;width:100%}
      .sa-scroll th,.sa-scroll td{border-bottom:1px solid #21262d;padding:6px 8px;text-align:right;white-space:nowrap}
      .sa-scroll th:first-child,.sa-scroll td:first-child{text-align:left}
      .fa-focus-row{background:rgba(88,166,255,0.08)}
      .fa-mode-btn.active{border-color:#58a6ff;color:#fff;background:#1f6feb33}
      .fh-day-btn{min-width:92px}
      .fh-day-btn.active{border-color:#58a6ff;color:#fff;background:#1f6feb33}
      .fh-day-btn:not(.active){opacity:.45}
      .fa-raw-cols{display:flex;flex-wrap:wrap;gap:6px 10px;margin:8px 0 10px;max-height:90px;overflow:auto}
      .fa-raw-cols label{flex-direction:row;align-items:center;gap:4px;font-size:11px;color:#8b949e}
      .fa-raw-scroll{max-height:520px}
      #viewFly{padding:0 24px 32px;max-width:1400px;margin:0 auto}
      #faPath{min-width:280px}
    `;
    document.head.appendChild(style);
  }

  async function api(url, options) {
    let res;
    try {
      res = await fetch(url, options);
    } catch (err) {
      throw new Error("Local desk API unreachable: " + (err && err.message ? err.message : err));
    }
    const text = await res.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch (err) {
      throw new Error("Local desk API is not available on this host. Use Choose folder from this computer instead.");
    }
    if (!payload.ok) throw new Error(payload.error || "Request failed");
    return payload;
  }

  async function rowsFor(day) {
    if (state.rowCache.has(day)) return state.rowCache.get(day);
    const file = state.filesByDate.get(day);
    if (!file) throw new Error("No uploaded file for " + day);
    if (!window.FlyClient) throw new Error("fly-client.js failed to load.");
    const rows = await window.FlyClient.readParquet(file);
    state.rowCache.set(day, rows);
    return rows;
  }

  function applyUploadedCatalog(fileList, label) {
    if (!window.FlyClient) throw new Error("fly-client.js failed to load.");
    const catalog = window.FlyClient.catalogFiles(fileList);
    if (!catalog.count) {
      throw new Error("No YYYY-MM-DD.parquet files found in that folder.");
    }
    state.source = "upload";
    state.folder = label || "Uploaded folder";
    state.filesByDate = catalog.byDate;
    state.rowCache = new Map();
    state.dates = catalog.dates;
    state.metaA = null;
    state.metaB = null;
    state.compare = null;
    state.holdMeta = null;
    state.holdPath = null;
  }

  function shiftDate(iso, step) {
    const i = state.dates.indexOf(iso);
    const j = i + step;
    return j >= 0 && j < state.dates.length ? state.dates[j] : null;
  }

  function rememberedPath() {
    try { return localStorage.getItem(LIVE_PATH_KEY) || ""; } catch (err) { return ""; }
  }

  function rememberPath(path) {
    try {
      if (path) localStorage.setItem(LIVE_PATH_KEY, path);
    } catch (err) { /* ignore */ }
  }

  function fillFolders() {
    const select = el("faFolder");
    if (select) {
      select.innerHTML = `<option value="">Choose detected folder</option>` + state.folders.map((f) =>
        `<option value="${f.path}">${f.label} · ${f.first} → ${f.last}</option>`
      ).join("");
      if (state.source === "local" && state.folder) select.value = state.folder;
    }
    if (el("faPath")) {
      if (state.source === "local" && state.folder) el("faPath").value = state.folder;
      else if (!el("faPath").value) el("faPath").value = rememberedPath();
    }
    el("faFolderNote").innerHTML = state.dates.length
      ? `<span><em>Source</em>${state.source === "upload" ? "Browser upload" : "Live folder path"}</span>` +
        `<span><em>Active</em>${state.folder}</span>` +
        `<span><em>Days</em>${state.dates.length}</span>` +
        `<span><em>Range</em>${state.dates[0]} → ${state.dates[state.dates.length - 1]}</span>` +
        (state.source === "local" ? `<span><em>Tip</em>Click Refresh data after the folder updates</span>` : "")
      : `<span>${state.note}</span>`;
  }

  function fillDates() {
    for (const id of ["faDateA", "faDateB", "fhDate", "faRawDate"]) {
      const node = el(id);
      if (!node) continue;
      node.innerHTML = state.dates.map((d) => `<option value="${d}">${d}</option>`).join("");
    }
    if (!state.dateA || !state.dates.includes(state.dateA)) {
      state.dateA = state.dates[Math.max(0, state.dates.length - 2)] || state.dates[0] || null;
    }
    if (!state.dateB || !state.dates.includes(state.dateB)) {
      state.dateB = state.dates[state.dates.length - 1] || null;
    }
    if (!state.holdDate || !state.dates.includes(state.holdDate)) {
      state.holdDate = state.dates[Math.max(0, state.dates.length - 11)] || state.dates[0] || null;
    }
    if (!state.rawDate || !state.dates.includes(state.rawDate)) {
      state.rawDate = state.dateB || state.dateA || state.dates[state.dates.length - 1] || null;
    }
    if (el("faDateA")) el("faDateA").value = state.dateA || "";
    if (el("faDateB")) el("faDateB").value = state.dateB || "";
    if (el("fhDate")) el("fhDate").value = state.holdDate || "";
    if (el("faRawDate")) el("faRawDate").value = state.rawDate || "";
  }

  function setView(view) {
    state.view = view;
    const compareOn = view === "compare";
    if (el("faPanelCompare")) el("faPanelCompare").style.display = compareOn ? "" : "none";
    if (el("faPanelHold")) el("faPanelHold").style.display = compareOn ? "none" : "";
    if (el("faModeCompare")) el("faModeCompare").classList.toggle("active", compareOn);
    if (el("faModeHold")) el("faModeHold").classList.toggle("active", !compareOn);
    if (el("faModeNote")) {
      el("faModeNote").textContent = compareOn
        ? "Day vs day: pick two sessions and compare smiles / flies / spreads."
        : "Same-contract hold: pick one entry day and a ~60 DTE expiry, then track that locked expiry over the next 1–10 trading sessions.";
    }
  }

  function commonHours() {
    const ha = (state.metaA && state.metaA.hours) || [];
    const hb = (state.metaB && state.metaB.hours) || [];
    if (!ha.length) return hb;
    if (!hb.length) return ha;
    const setB = new Set(hb);
    const both = ha.filter((h) => setB.has(h));
    return both.length ? both : ha;
  }

  function fillHours() {
    const hours = commonHours();
    el("faHour").innerHTML = hours.map((h) => `<option value="${h}">${h}</option>`).join("");
    if (!state.hour || !hours.includes(state.hour)) {
      state.hour = hours[hours.length - 1] || null;
    }
    if (state.hour) el("faHour").value = state.hour;
  }

  function fillExpiries() {
    const hour = state.hour;
    const packA = hour && state.metaA && state.metaA.by_hour ? state.metaA.by_hour[hour] : null;
    const packB = hour && state.metaB && state.metaB.by_hour ? state.metaB.by_hour[hour] : null;
    const exA = (packA && packA.expiries) || [];
    const exB = (packB && packB.expiries) || [];
    el("faExpiryA").innerHTML = exA.map((e) =>
      `<option value="${e.expiry}">${e.expiry} (${e.dte} DTE)</option>`
    ).join("");
    el("faExpiryB").innerHTML = exB.map((e) =>
      `<option value="${e.expiry}">${e.expiry} (${e.dte} DTE)</option>`
    ).join("");
    if (state.expiryMode === "target") {
      state.expiryA = (packA && packA.default_expiry) || (exA[0] && exA[0].expiry) || "";
      state.expiryB = (packB && packB.default_expiry) || (exB[0] && exB[0].expiry) || "";
    }
    if (state.expiryA) el("faExpiryA").value = state.expiryA;
    if (state.expiryB) el("faExpiryB").value = state.expiryB;
    el("faExpiryA").disabled = state.expiryMode === "target";
    el("faExpiryB").disabled = state.expiryMode === "target";
  }

  function availableFocusStrikes() {
    const c = state.compare;
    if (!c) return [];
    const set = new Set();
    sideRows(c.date_a, "flies").forEach((r) => set.add(Number(r.centre)));
    sideRows(c.date_b, "flies").forEach((r) => set.add(Number(r.centre)));
    sideRows(c.date_a, "spreads").forEach((r) => set.add(Number(r.near)));
    sideRows(c.date_b, "spreads").forEach((r) => set.add(Number(r.near)));
    (c.date_a.smile || []).forEach((r) => set.add(Number(r.strike)));
    (c.date_b.smile || []).forEach((r) => set.add(Number(r.strike)));
    return [...set].filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  }

  function fillFocusStrikes() {
    const strikes = availableFocusStrikes();
    const node = el("faFocusStrike");
    if (!node) return;
    const atmA = state.compare && state.compare.date_a ? Number(state.compare.date_a.atm_strike) : null;
    node.innerHTML = `<option value="">Auto (ATM A)</option>` + strikes.map((k) =>
      `<option value="${k}">${k}</option>`
    ).join("");
    if (state.focusStrike != null && strikes.includes(Number(state.focusStrike))) {
      node.value = String(state.focusStrike);
    } else if (atmA != null) {
      const nearest = strikes.reduce((best, k) =>
        best == null || Math.abs(k - atmA) < Math.abs(best - atmA) ? k : best, null);
      state.focusStrike = nearest;
      if (nearest != null) node.value = String(nearest);
    } else {
      state.focusStrike = null;
      node.value = "";
    }
  }

  async function refreshFolders() {
    // Optional local-desk discovery only. Browser folder upload is the main path.
    try {
      const payload = await api("/api/fly/folders");
      state.folders = payload.folders || [];
      fillFolders();
    } catch (err) {
      state.folders = [];
      fillFolders();
    }
  }

  async function useFolder(path, opts) {
    const quiet = opts && opts.quiet;
    state.busy = true;
    state.error = "";
    state.holdError = "";
    paintWarn();
    try {
      const payload = await api("/api/fly/set_folder?path=" + encodeURIComponent(path));
      state.source = "local";
      state.folder = path;
      rememberPath(path);
      state.filesByDate = new Map();
      state.rowCache = new Map();
      state.dates = payload.dates || [];
      state.compare = null;
      state.holdPath = null;
      fillFolders();
      fillDates();
      await loadMeta();
      await loadHoldMeta();
      if (state.view === "hold") await runHoldPath();
      else await runCompare();
      if (!quiet && el("faFolderNote")) {
        // fillFolders already painted counts
      }
    } catch (err) {
      state.error = String(err.message || err);
      state.holdError = state.error;
    } finally {
      state.busy = false;
      paintWarn();
    }
  }

  async function refreshLiveData() {
    const path = (el("faPath") && el("faPath").value.trim()) || state.folder || rememberedPath();
    if (!path) {
      state.error = "Paste a live folder path first, then click Use path.";
      paintWarn();
      return;
    }
    await useFolder(path);
  }

  async function loadUploadedFolder() {
    const input = el("faUpload");
    if (!input.files || !input.files.length) {
      state.error = "Choose a folder of YYYY-MM-DD.parquet files first.";
      paintWarn();
      return;
    }
    state.busy = true;
    state.error = "";
    state.holdError = "";
    paintWarn();
    try {
      const first = input.files[0];
      const label = (first.webkitRelativePath || first.name || "folder").split(/[/\\]/)[0] || "Uploaded folder";
      applyUploadedCatalog(input.files, label);
      fillFolders();
      fillDates();
      await loadMeta();
      await loadHoldMeta();
      if (state.view === "hold") await runHoldPath();
      else await runCompare();
    } catch (err) {
      state.error = String(err.message || err);
      state.holdError = state.error;
    } finally {
      state.busy = false;
      paintWarn();
    }
  }

  async function loadMeta() {
    if (!state.dateA || !state.dateB) return;
    const target = state.targetDte;
    if (state.source === "upload") {
      const [rowsA, rowsB] = await Promise.all([rowsFor(state.dateA), rowsFor(state.dateB)]);
      state.metaA = window.FlyClient.dayMetaFromRows(state.dateA, rowsA, target);
      state.metaB = window.FlyClient.dayMetaFromRows(state.dateB, rowsB, target);
    } else {
      const [metaA, metaB] = await Promise.all([
        api(`/api/fly/meta?date=${encodeURIComponent(state.dateA)}&target_dte=${target}`),
        api(`/api/fly/meta?date=${encodeURIComponent(state.dateB)}&target_dte=${target}`),
      ]);
      state.metaA = metaA;
      state.metaB = metaB;
    }
    fillHours();
    fillExpiries();
  }

  async function runCompare() {
    if (!state.dateA || !state.dateB) return;
    if (!state.hour && state.metaA) state.hour = state.metaA.default_hour;
    if (!state.hour) return;
    state.busy = true;
    state.error = "";
    paintWarn();
    try {
      if (state.source === "upload") {
        const fileA = state.filesByDate.get(state.dateA);
        const fileB = state.filesByDate.get(state.dateB);
        if (!fileA || !fileB) throw new Error("Missing uploaded parquet for one of the dates.");
        const opts = {
          hour: state.hour,
          targetDte: state.targetDte,
          wing: state.wing,
          spreadWidth: state.spreadWidth,
        };
        if (state.expiryMode === "manual") {
          opts.expiryA = state.expiryA || null;
          opts.expiryB = state.expiryB || null;
        }
        state.compare = await window.FlyClient.compareFiles(fileA, state.dateA, fileB, state.dateB, opts);
      } else {
        const params = new URLSearchParams({
          date_a: state.dateA,
          date_b: state.dateB,
          hour: state.hour,
          target_dte: String(state.targetDte),
          wing: String(state.wing),
          spread_width: String(state.spreadWidth),
        });
        if (state.expiryMode === "manual") {
          if (state.expiryA) params.set("expiry_a", state.expiryA);
          if (state.expiryB) params.set("expiry_b", state.expiryB);
        }
        state.compare = await api("/api/fly/compare?" + params.toString());
      }
      fillFocusStrikes();
      paintAll();
    } catch (err) {
      state.error = String(err.message || err);
      state.compare = null;
    } finally {
      state.busy = false;
      paintWarn();
    }
  }

  function paintWarn() {
    if (el("faWarn")) el("faWarn").textContent = state.error || (state.busy && state.view === "compare" ? "Working…" : "");
    if (el("fhWarn")) el("fhWarn").textContent = state.holdError || (state.busy && state.view === "hold" ? "Working…" : "");
  }

  async function loadHoldMeta() {
    if (!state.holdDate) return;
    const target = state.holdTargetDte;
    if (state.source === "upload") {
      const rows = await rowsFor(state.holdDate);
      state.holdMeta = window.FlyClient.dayMetaFromRows(state.holdDate, rows, target);
    } else {
      state.holdMeta = await api(`/api/fly/meta?date=${encodeURIComponent(state.holdDate)}&target_dte=${target}`);
    }
    fillHoldHours();
    fillHoldExpiries();
  }

  function fillHoldHours() {
    const hours = (state.holdMeta && state.holdMeta.hours) || [];
    if (!el("fhHour")) return;
    el("fhHour").innerHTML = hours.map((h) => `<option value="${h}">${h}</option>`).join("");
    if (!state.holdHour || !hours.includes(state.holdHour)) {
      state.holdHour = hours[hours.length - 1] || null;
    }
    if (state.holdHour) el("fhHour").value = state.holdHour;
  }

  function fillHoldExpiries() {
    if (!el("fhExpiry")) return;
    const hour = state.holdHour;
    const pack = hour && state.holdMeta && state.holdMeta.by_hour ? state.holdMeta.by_hour[hour] : null;
    const ex = (pack && pack.expiries) || [];
    el("fhExpiry").innerHTML = ex.map((e) =>
      `<option value="${e.expiry}">${e.expiry} (${e.dte} DTE)</option>`
    ).join("");
    if (state.holdExpiryMode === "target") {
      state.holdExpiry = (pack && pack.default_expiry) || (ex[0] && ex[0].expiry) || "";
    }
    if (state.holdExpiry) el("fhExpiry").value = state.holdExpiry;
    el("fhExpiry").disabled = state.holdExpiryMode === "target";
  }

  function activeHoldSide() {
    if (el("fhSide") && el("fhSide").value) state.holdSide = el("fhSide").value;
    return state.holdSide || "call";
  }

  function holdSideList() {
    return activeHoldSide() === "both" ? ["call", "put"] : [activeHoldSide()];
  }

  function holdSideRows(dayPack, key) {
    const sides = holdSideList();
    return sides.flatMap((side) =>
      (dayPack[side + "_" + key] || []).map((r) => ({ ...r, side }))
    );
  }

  function sideDash(side) {
    return side === "put" ? "dot" : "solid";
  }

  function holdAlign() {
    return el("fhAlign") ? el("fhAlign").value : state.align;
  }

  function findHoldStructure(dayPack, kind, focus, side) {
    let rows = holdSideRows(dayPack, kind === "fly" ? "flies" : "spreads");
    if (side) rows = rows.filter((r) => r.side === side);
    if (!rows.length) return null;
    const align = holdAlign();
    if (focus == null) return rows[0];
    if (align === "strike") {
      const field = kind === "fly" ? "centre" : "near";
      return rows.find((r) => Number(r[field]) === Number(focus)) || null;
    }
    return rows.find((r) => Number(r.offset) === Number(focus)) || null;
  }

  function availableHoldFocus() {
    const path = state.holdPath;
    if (!path || !path.days || !path.days.length) return [];
    const align = holdAlign();
    const set = new Set();
    path.days.forEach((day) => {
      holdSideRows(day, "flies").forEach((r) => set.add(align === "strike" ? Number(r.centre) : Number(r.offset)));
      holdSideRows(day, "spreads").forEach((r) => set.add(align === "strike" ? Number(r.near) : Number(r.offset)));
    });
    return [...set].filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  }

  function fillHoldFocus() {
    const node = el("fhFocusStrike");
    if (!node) return;
    const values = availableHoldFocus();
    const label = holdAlign() === "strike" ? "K" : "offset";
    node.innerHTML = `<option value="all">All strikes</option>` + values.map((v) =>
      `<option value="${v}">${label} ${v}</option>`
    ).join("");
    if (state.holdFocusStrike === "all" || state.holdFocusStrike == null || state.holdFocusStrike === "") {
      state.holdFocusStrike = "all";
      node.value = "all";
    } else if (values.includes(Number(state.holdFocusStrike))) {
      node.value = String(state.holdFocusStrike);
    } else {
      state.holdFocusStrike = "all";
      node.value = "all";
    }
  }

  function holdKeyField(kind) {
    if (holdAlign() === "strike") return kind === "fly" ? "centre" : "near";
    return "offset";
  }

  function matchHoldStructures(dayA, dayB, kind) {
    const field = holdKeyField(kind);
    const rowsA = holdSideRows(dayA, kind === "fly" ? "flies" : "spreads");
    const mapB = new Map();
    holdSideRows(dayB, kind === "fly" ? "flies" : "spreads").forEach((r) => {
      mapB.set(`${r.side}:${Number(r[field])}`, r);
    });
    return rowsA.map((r) => {
      const key = Number(r[field]);
      const other = mapB.get(`${r.side}:${key}`);
      return other ? { key, side: r.side, a: r, b: other } : null;
    }).filter(Boolean).sort((x, y) => (x.side || "").localeCompare(y.side || "") || x.key - y.key);
  }

  function isAllStrikes() {
    return state.holdFocusStrike === "all" || state.holdFocusStrike === "" || state.holdFocusStrike == null;
  }

  async function runHoldPath() {
    if (!state.holdDate) return;
    state.busy = true;
    state.holdError = "";
    paintWarn();
    try {
      const opts = {
        holdDays: state.holdDays,
        hour: state.holdHour,
        targetDte: state.holdTargetDte,
        wing: Number(el("fhWing") ? el("fhWing").value : state.wing),
        spreadWidth: Number(el("fhSpreadWidth") ? el("fhSpreadWidth").value : state.spreadWidth),
        expiry: state.holdExpiryMode === "manual" ? state.holdExpiry : null,
      };
      if (state.source === "upload") {
        state.holdPath = await window.FlyClient.buildHoldPath(
          state.dates,
          (day) => rowsFor(day),
          state.holdDate,
          opts,
        );
      } else {
        const params = new URLSearchParams({
          start_date: state.holdDate,
          hold_days: String(state.holdDays),
          target_dte: String(state.holdTargetDte),
          wing: String(opts.wing),
          spread_width: String(opts.spreadWidth),
        });
        if (state.holdHour) params.set("hour", state.holdHour);
        if (state.holdExpiryMode === "manual" && state.holdExpiry) params.set("expiry", state.holdExpiry);
        state.holdPath = await api("/api/fly/hold?" + params.toString());
      }
      if (state.holdPath.warnings && state.holdPath.warnings.length) {
        state.holdError = state.holdPath.warnings.slice(0, 3).join(" · ");
      }
      initHoldDaySelection();
      fillHoldFocus();
      fillHoldDayControls();
      paintHoldAll();
    } catch (err) {
      state.holdError = String(err.message || err);
      state.holdPath = null;
    } finally {
      state.busy = false;
      paintWarn();
    }
  }

  function initHoldDaySelection() {
    const days = (state.holdPath && state.holdPath.days) || [];
    const next = {};
    days.forEach((d) => {
      const key = String(d.hold_day);
      next[key] = state.holdVisible[key] == null ? true : !!state.holdVisible[key];
    });
    state.holdVisible = next;
    const idxs = days.map((d) => d.hold_day);
    if (!idxs.includes(state.holdCompareFrom)) state.holdCompareFrom = idxs[0] || 0;
    if (state.holdCompareTo == null || !idxs.includes(state.holdCompareTo)) {
      state.holdCompareTo = idxs[1] ?? idxs[0] ?? 0;
    }
  }

  function holdDayByIndex(idx) {
    const days = (state.holdPath && state.holdPath.days) || [];
    return days.find((d) => d.hold_day === Number(idx)) || null;
  }

  function visibleHoldDays() {
    const days = (state.holdPath && state.holdPath.days) || [];
    return days.filter((d) => state.holdVisible[String(d.hold_day)] !== false);
  }

  function pairHoldDays() {
    const a = holdDayByIndex(state.holdCompareFrom);
    const b = holdDayByIndex(state.holdCompareTo);
    return { a, b };
  }

  function dayLabel(d) {
    if (!d) return "—";
    return `H+${d.hold_day} ${d.date}`;
  }

  function smileKey(r, align) {
    return align === "strike" ? Number(r.strike) : Number(r.offset);
  }

  function matchSmile(dayA, dayB, align) {
    const a = dayA && dayA.smile ? dayA.smile : [];
    const mapB = new Map((dayB && dayB.smile ? dayB.smile : []).map((r) => [String(smileKey(r, align)), r]));
    return a.map((r) => {
      const b = mapB.get(String(smileKey(r, align)));
      return b ? { x: smileKey(r, align), a: r, b } : null;
    }).filter(Boolean);
  }

  function structureSeries(day, kind) {
    return holdSideRows(day, kind === "fly" ? "flies" : "spreads");
  }

  function structureKey(row, kind) {
    return Number(row[holdKeyField(kind)]);
  }

  function fillHoldDayControls() {
    const path = state.holdPath;
    const box = el("fhDayToggles");
    if (!path || !box) return;
    const days = path.days || [];
    box.innerHTML = days.map((d, i) => {
      const on = state.holdVisible[String(d.hold_day)] !== false;
      const color = HOLD_COLORS[i % HOLD_COLORS.length];
      return `<button type="button" class="fh-day-btn ${on ? "active" : ""}" data-hold-day="${d.hold_day}" style="border-color:${on ? color : "#30363d"}" title="${d.date} · ${d.dte} DTE">H+${d.hold_day}<br><small>${d.date.slice(5)}</small></button>`;
    }).join("");
    box.querySelectorAll(".fh-day-btn").forEach((btn) => {
      btn.onclick = () => {
        const key = String(btn.getAttribute("data-hold-day"));
        state.holdVisible[key] = !(state.holdVisible[key] !== false);
        fillHoldDayControls();
        paintHoldAll();
      };
    });

    const fromIndex = days.findIndex(d => d.hold_day === state.holdCompareFrom);
    const toIndex = days.findIndex(d => d.hold_day === state.holdCompareTo);
    el("fhPrevPair").disabled = Math.min(fromIndex,toIndex) <= 0;
    el("fhNextPair").disabled = Math.min(fromIndex,toIndex) < 0 || Math.max(fromIndex,toIndex) >= days.length-1;
    const opts = days.map((d) => `<option value="${d.hold_day}">H+${d.hold_day} · ${d.date} · ${fmt(d.dte, 0)} DTE</option>`).join("");
    if (el("fhCompareFrom")) {
      el("fhCompareFrom").innerHTML = opts;
      el("fhCompareFrom").value = String(state.holdCompareFrom);
    }
    if (el("fhCompareTo")) {
      el("fhCompareTo").innerHTML = opts;
      el("fhCompareTo").value = String(state.holdCompareTo);
    }
  }

  function paintHoldAll() {
    const path = state.holdPath;
    if (!path || !el("fhSummary")) return;
    const days = path.days || [];
    const visible = visibleHoldDays();
    const pair = pairHoldDays();
    const fromDay = pair.a;
    const toDay = pair.b;
    const align = holdAlign();
    const xLabelHold = align === "strike" ? "Strike" : "ATM offset";
    const allMode = isAllStrikes();

    if (el("fhAllBlock")) el("fhAllBlock").style.display = allMode ? "" : "none";
    if (el("fhOneBlock")) el("fhOneBlock").style.display = allMode ? "none" : "";

    const sideMode = activeHoldSide();
    el("fhSummary").innerHTML = [
      ["Entry", path.start_date],
      ["Locked expiry", path.locked_expiry],
      ["Hour", path.hour],
      ["Side", sideMode === "both" ? "Calls + Puts" : sideMode],
      ["Hold days", `${path.hold_days_available} / ${path.hold_days_requested}`],
      ["Visible on charts", `${visible.length}/${days.length}`],
      ["Pair", `${dayLabel(fromDay)} → ${dayLabel(toDay)}`],
      ["Strike scope", allMode ? "All strikes" : String(state.holdFocusStrike)],
    ].map(([k, v]) => `<span><em>${k}</em>${v}</span>`).join("");

    const spotMove = fromDay && toDay ? toDay.spot - fromDay.spot : null;
    const spotPct = fromDay && toDay && fromDay.spot ? 100 * (toDay.spot - fromDay.spot) / fromDay.spot : null;
    el("fhSpot").innerHTML = [
      ["From spot", fromDay ? fmt(fromDay.spot, 2) : "—"],
      ["To spot", toDay ? fmt(toDay.spot, 2) : "—"],
      ["Δ Spot (pair)", fmt(spotMove, 2)],
      ["Δ Spot %", spotPct == null ? "—" : fmt(spotPct, 3) + "%"],
      ["From DTE", fromDay ? fmt(fromDay.dte, 0) : "—"],
      ["To DTE", toDay ? fmt(toDay.dte, 0) : "—"],
      ["From level", fromDay ? fmt(fromDay.level, 3) : "—"],
      ["To level", toDay ? fmt(toDay.level, 3) : "—"],
    ].map(([k, v]) => `<span><em>${k}</em>${v}</span>`).join("");

    if (el("fhPairCards")) {
      el("fhPairCards").innerHTML = [
        ["Compare from", dayLabel(fromDay)],
        ["Compare to", dayLabel(toDay)],
        ["Δ calendar days", fromDay && toDay ? (toDay.hold_day - fromDay.hold_day) : "—"],
        ["Visible overlays", visible.map((d) => "H+" + d.hold_day).join(", ") || "none"],
      ].map(([k, v]) => `<span><em>${k}</em>${v}</span>`).join("");
    }

    const xs = days.map((d) => d.hold_day);
    const xDates = days.map((d) => `${d.hold_day}: ${d.date}`);
    plot("fhSpotChart", [{
      x: xs, y: days.map((d) => d.spot), text: xDates, mode: "lines+markers", name: "Spot",
      line: { color: "#58a6ff" },
    }], "Spot along hold path", "Hold day", "Spot");
    plot("fhDteChart", [{
      x: xs, y: days.map((d) => d.dte), text: xDates, mode: "lines+markers", name: "DTE",
      line: { color: "#3dba7a" },
    }], "DTE of locked expiry", "Hold day", "DTE");
    plot("fhLevelChart", [{
      x: xs, y: days.map((d) => d.level), text: xDates, mode: "lines+markers", name: "ATM IV",
      line: { color: "#d29922" },
    }], "ATM IV (level) along hold path", "Hold day", "IV (vol pts)");

    // Day-over-day spot change bars for full path
    const dodSpot = [];
    for (let i = 1; i < days.length; i += 1) {
      dodSpot.push({
        x: `H+${days[i - 1].hold_day}→${days[i].hold_day}`,
        y: days[i].spot - days[i - 1].spot,
        text: `${days[i - 1].date} → ${days[i].date}`,
      });
    }
    barPlot("fhSpotBar", dodSpot.map((r) => r.x), dodSpot.map((r) => r.y),
      "Day-over-day spot change", "Hold step", "Δ Spot", dodSpot.map((r) => r.text));

    // Smile overlay for all visible days
    const smileTraces = visible.map((d, i) => {
      const smile = d.smile || [];
      return {
        x: smile.map((r) => smileKey(r, align)),
        y: smile.map((r) => r.iv),
        mode: "lines+markers",
        name: dayLabel(d),
        line: { color: HOLD_COLORS[days.indexOf(d) % HOLD_COLORS.length] },
      };
    });
    plot("fhSmile", smileTraces, "Smile overlay (toggled hold days)", xLabelHold, "IV");

    if (fromDay && toDay) {
      const matched = matchSmile(fromDay, toDay, align);
      const smileDx = matched.map((r) => r.b.iv - r.a.iv);
      if (el("fhSmileNote")) {
        el("fhSmileNote").textContent =
          `Overlay = toggled days. Pair change = ${dayLabel(fromDay)} → ${dayLabel(toDay)}.`;
      }
      plot("fhSmileChg", [{
        x: matched.map((r) => r.x),
        y: smileDx,
        mode: "lines+markers",
        name: `${dayLabel(toDay)} − ${dayLabel(fromDay)}`,
        line: { color: "#d29922" },
      }], "Smile change (selected pair)", xLabelHold, "Δ IV");
      barPlot("fhSmileBar", matched.map((r) => r.x), smileDx,
        "Smile IV change bar (selected pair)", xLabelHold, "Δ IV");
    }

    if (allMode) {
      const sides = holdSideList();
      // Overlay fly/spread premiums for all visible days (split call/put when Both)
      const flyOverlay = visible.flatMap((d) => sides.map((side) => {
        const rows = structureSeries(d, "fly")
          .filter((r) => r.side === side)
          .slice()
          .sort((a, b) => structureKey(a, "fly") - structureKey(b, "fly"));
        const dayColor = HOLD_COLORS[days.indexOf(d) % HOLD_COLORS.length];
        return {
          x: rows.map((r) => structureKey(r, "fly")),
          y: rows.map((r) => r.prem),
          mode: "lines+markers",
          name: dayLabel(d),
          legendgroup: dayLabel(d),
          showlegend: side === sides[0],
          hovertemplate: `${dayLabel(d)} ${side}<br>%{x}: %{y}<extra></extra>`,
          line: { color: dayColor, dash: sideDash(side) },
        };
      }));
      plot("fhFlyCurve", flyOverlay,
        sideMode === "both" ? "Fly premium overlay (call solid / put dotted)" : "Fly premium overlay (all toggled days)",
        xLabelHold, "Premium");

      const sprOverlay = visible.flatMap((d) => sides.map((side) => {
        const rows = structureSeries(d, "spread")
          .filter((r) => r.side === side)
          .slice()
          .sort((a, b) => structureKey(a, "spread") - structureKey(b, "spread"));
        const dayColor = HOLD_COLORS[days.indexOf(d) % HOLD_COLORS.length];
        return {
          x: rows.map((r) => structureKey(r, "spread")),
          y: rows.map((r) => r.prem),
          mode: "lines+markers",
          name: dayLabel(d),
          legendgroup: dayLabel(d),
          showlegend: side === sides[0],
          hovertemplate: `${dayLabel(d)} ${side}<br>%{x}: %{y}<extra></extra>`,
          line: { color: dayColor, dash: sideDash(side) },
        };
      }));
      plot("fhSpreadCurve", sprOverlay,
        sideMode === "both" ? "Spread premium overlay (call solid / put dotted)" : "Spread premium overlay (all toggled days)",
        xLabelHold, "Premium");

      if (fromDay && toDay) {
        const flies = matchHoldStructures(fromDay, toDay, "fly");
        const spreads = matchHoldStructures(fromDay, toDay, "spread");
        const flyDx = flies.map((r) => r.b.prem - r.a.prem);
        const ivDx = flies.map((r) => r.b.iv_fly - r.a.iv_fly);
        const sprDx = spreads.map((r) => r.b.prem - r.a.prem);
        const barXs = flies.map((r) => r.key);
        const sprXs = spreads.map((r) => r.key);
        el("fhAllCards").innerHTML = [
          ["Pair", `${dayLabel(fromDay)} → ${dayLabel(toDay)}`],
          ["Side", sideMode === "both" ? "Calls + Puts" : sideMode],
          ["Fly nodes", flies.length],
          ["Spread nodes", spreads.length],
          ["Mean Δ fly prem", flies.length ? fmt(flyDx.reduce((s, v) => s + v, 0) / flies.length, 3) : "—"],
          ["Mean Δ IV fly", flies.length ? fmt(ivDx.reduce((s, v) => s + v, 0) / ivDx.length, 3) : "—"],
          ["Mean Δ spread prem", spreads.length ? fmt(sprDx.reduce((s, v) => s + v, 0) / spreads.length, 3) : "—"],
        ].map(([k, v]) => `<span><em>${k}</em>${v}</span>`).join("");

        barPlot("fhFlyBar", barXs, flyDx,
          `Fly premium change bar (${dayLabel(toDay)} − ${dayLabel(fromDay)})`, xLabelHold, "Δ Premium");
        barPlot("fhIvFlyBar", barXs, ivDx,
          `IV fly change bar (${dayLabel(toDay)} − ${dayLabel(fromDay)})`, xLabelHold, "Δ IV fly");
        barPlot("fhSpreadBar", sprXs, sprDx,
          `Spread premium change bar (${dayLabel(toDay)} − ${dayLabel(fromDay)})`, xLabelHold, "Δ Premium");

        // Mean day-over-day fly premium change across consecutive visible days
        const dod = [];
        for (let i = 1; i < visible.length; i += 1) {
          const matched = matchHoldStructures(visible[i - 1], visible[i], "fly");
          const mean = matched.length
            ? matched.reduce((s, r) => s + (r.b.prem - r.a.prem), 0) / matched.length
            : null;
          dod.push({
            x: `H+${visible[i - 1].hold_day}→${visible[i].hold_day}`,
            y: mean,
            text: `${visible[i - 1].date} → ${visible[i].date}`,
          });
        }
        barPlot("fhDodBar", dod.map((r) => r.x), dod.map((r) => r.y),
          "Mean fly premium day-over-day (visible days)", "Hold step", "Mean Δ Premium",
          dod.map((r) => r.text));

        el("fhAllTable").innerHTML = `
          <thead><tr>
            <th>Side</th><th>${xLabelHold}</th>
            <th>Fly ${dayLabel(fromDay)}</th><th>Fly ${dayLabel(toDay)}</th><th>Δ Fly</th>
            <th>IV fly from</th><th>IV fly to</th><th>Δ IV fly</th>
            <th>Spr from</th><th>Spr to</th><th>Δ Spr</th>
            <th>Δ IV gap</th>
          </tr></thead>
          <tbody>${(state.structure === "fly" ? flies : spreads).map((fly) => {
            const spr = spreads.find((s) => s.key === fly.key && s.side === fly.side);
            return `<tr>
              <td>${fly.side || ""}</td>
              <td>${fmt(fly.key, 0)}</td>
              <td>${fmt(fly.a.prem, 3)}</td>
              <td>${fmt(fly.b.prem, 3)}</td>
              <td>${fmt(fly.b.prem - fly.a.prem, 3)}</td>
              <td>${fmt(fly.a.iv_fly, 3)}</td>
              <td>${fmt(fly.b.iv_fly, 3)}</td>
              <td>${fmt(fly.b.iv_fly - fly.a.iv_fly, 3)}</td>
              <td>${spr ? fmt(spr.a.prem, 3) : "—"}</td>
              <td>${spr ? fmt(spr.b.prem, 3) : "—"}</td>
              <td>${spr ? fmt(spr.b.prem - spr.a.prem, 3) : "—"}</td>
              <td>${spr ? fmt(spr.b.iv_gap - spr.a.iv_gap, 3) : "—"}</td>
            </tr>`;
          }).join("")}</tbody>`;
      }
    }

    if (!allMode) {
      const focus = Number(state.holdFocusStrike);
      const pathDays = visible.length ? visible : days;
      const sides = holdSideList();
      const flyTraces = sides.map((side) => {
        const series = pathDays
          .map((d) => ({ day: d, row: findHoldStructure(d, "fly", focus, side) }))
          .filter((x) => x.row);
        return {
          x: series.map((x) => x.day.hold_day),
          y: series.map((x) => x.row.prem),
          text: series.map((x) => x.day.date),
          mode: "lines+markers",
          name: sideMode === "both" ? `Fly ${side}` : "Fly premium",
          line: { color: SIDE_COLORS[side] || "#58a6ff", dash: sideDash(side) },
        };
      });
      const sprTraces = sides.map((side) => {
        const series = pathDays
          .map((d) => ({ day: d, row: findHoldStructure(d, "spread", focus, side) }))
          .filter((x) => x.row);
        return {
          x: series.map((x) => x.day.hold_day),
          y: series.map((x) => x.row.prem),
          text: series.map((x) => x.day.date),
          mode: "lines+markers",
          name: sideMode === "both" ? `Spread ${side}` : "Spread premium",
          line: { color: SIDE_COLORS[side] || "#3dba7a", dash: sideDash(side) },
        };
      });
      const ivTraces = sides.map((side) => {
        const series = pathDays
          .map((d) => ({ day: d, row: findHoldStructure(d, "fly", focus, side) }))
          .filter((x) => x.row);
        return {
          x: series.map((x) => x.day.hold_day),
          y: series.map((x) => x.row.iv_fly),
          text: series.map((x) => x.day.date),
          mode: "lines+markers",
          name: sideMode === "both" ? `IV fly ${side}` : "IV fly",
          line: { color: side === "put" ? "#db61a2" : "#a371f7", dash: sideDash(side) },
        };
      });

      const cardBits = [
        ["Focus", focus],
        ["Align", holdAlign()],
        ["Side", sideMode === "both" ? "Calls + Puts" : sideMode],
        ["Pair", `${dayLabel(fromDay)} → ${dayLabel(toDay)}`],
      ];
      sides.forEach((side) => {
        const fromFly = fromDay ? findHoldStructure(fromDay, "fly", focus, side) : null;
        const toFly = toDay ? findHoldStructure(toDay, "fly", focus, side) : null;
        const fromSpr = fromDay ? findHoldStructure(fromDay, "spread", focus, side) : null;
        const toSpr = toDay ? findHoldStructure(toDay, "spread", focus, side) : null;
        const tag = sideMode === "both" ? ` ${side}` : "";
        cardBits.push(
          [`Fly from${tag}`, fromFly ? fmt(fromFly.prem, 3) : "—"],
          [`Fly to${tag}`, toFly ? fmt(toFly.prem, 3) : "—"],
          [`Δ Fly${tag}`, fromFly && toFly ? fmt(toFly.prem - fromFly.prem, 3) : "—"],
          [`Δ IV fly${tag}`, fromFly && toFly ? fmt(toFly.iv_fly - fromFly.iv_fly, 3) : "—"],
          [`Δ Spread${tag}`, fromSpr && toSpr ? fmt(toSpr.prem - fromSpr.prem, 3) : "—"],
        );
      });
      el("fhFocusCards").innerHTML = cardBits.map(([k, v]) => `<span><em>${k}</em>${v}</span>`).join("");

      plot("fhFlyPath", flyTraces, "Focused fly premium (visible hold days)", "Hold day", "Premium");
      plot("fhIvFlyPath", ivTraces, "Focused IV fly (visible hold days)", "Hold day", "IV fly");
      plot("fhSpreadPath", sprTraces, "Focused spread premium (visible hold days)", "Hold day", "Premium");

      // Pair bar + consecutive DoD bars for focused strike (per side when Both)
      const flyBarX = [];
      const flyBarY = [];
      const flyBarT = [];
      const sprBarX = [];
      const sprBarY = [];
      const sprBarT = [];
      sides.forEach((side) => {
        const prefix = sideMode === "both" ? `${side} ` : "";
        const fromFly = fromDay ? findHoldStructure(fromDay, "fly", focus, side) : null;
        const toFly = toDay ? findHoldStructure(toDay, "fly", focus, side) : null;
        const fromSpr = fromDay ? findHoldStructure(fromDay, "spread", focus, side) : null;
        const toSpr = toDay ? findHoldStructure(toDay, "spread", focus, side) : null;
        const flyOk = pathDays
          .map((d) => ({ day: d, row: findHoldStructure(d, "fly", focus, side) }))
          .filter((x) => x.row);
        const sprOk = pathDays
          .map((d) => ({ day: d, row: findHoldStructure(d, "spread", focus, side) }))
          .filter((x) => x.row);
        if (fromFly && toFly) {
          flyBarX.push(`${prefix}${dayLabel(fromDay)}→${dayLabel(toDay)}`);
          flyBarY.push(toFly.prem - fromFly.prem);
          flyBarT.push(`${side} pair`);
        }
        for (let i = 1; i < flyOk.length; i += 1) {
          flyBarX.push(`${prefix}H+${flyOk[i - 1].day.hold_day}→${flyOk[i].day.hold_day}`);
          flyBarY.push(flyOk[i].row.prem - flyOk[i - 1].row.prem);
          flyBarT.push(`${flyOk[i - 1].day.date} → ${flyOk[i].day.date}`);
        }
        if (fromSpr && toSpr) {
          sprBarX.push(`${prefix}${dayLabel(fromDay)}→${dayLabel(toDay)}`);
          sprBarY.push(toSpr.prem - fromSpr.prem);
          sprBarT.push(`${side} pair`);
        }
        for (let i = 1; i < sprOk.length; i += 1) {
          sprBarX.push(`${prefix}H+${sprOk[i - 1].day.hold_day}→${sprOk[i].day.hold_day}`);
          sprBarY.push(sprOk[i].row.prem - sprOk[i - 1].row.prem);
          sprBarT.push(`${sprOk[i - 1].day.date} → ${sprOk[i].day.date}`);
        }
      });
      barPlot("fhFlyPathBar", flyBarX, flyBarY,
        "Focused fly: pair change + day-over-day bars", "Step", "Δ Premium", flyBarT);
      barPlot("fhSpreadPathBar", sprBarX, sprBarY,
        "Focused spread: pair change + day-over-day bars", "Step", "Δ Premium", sprBarT);

      el("fhFocusTable").innerHTML = `
        <thead><tr>
          <th>Side</th><th>Hold day</th><th>Date</th><th>DTE</th><th>Spot</th>
          <th>Fly prem</th><th>Δ vs from</th><th>Δ vs prev</th><th>IV fly</th>
          <th>Spread prem</th><th>Δ spr vs from</th><th>IV gap</th>
          <th>Centre/Near</th><th>Offset</th>
        </tr></thead>
        <tbody>${sides.flatMap((side) => days.map((d, i) => {
          const fly = findHoldStructure(d, "fly", focus, side);
          const spr = findHoldStructure(d, "spread", focus, side);
          const fromFly = fromDay ? findHoldStructure(fromDay, "fly", focus, side) : null;
          const fromSpr = fromDay ? findHoldStructure(fromDay, "spread", focus, side) : null;
          const prev = i > 0 ? findHoldStructure(days[i - 1], "fly", focus, side) : null;
          const on = state.holdVisible[String(d.hold_day)] !== false;
          return `<tr style="${on ? "" : "opacity:0.45"}">
            <td>${side}</td>
            <td>${d.hold_day}</td>
            <td>${d.date}</td>
            <td>${fmt(d.dte, 0)}</td>
            <td>${fmt(d.spot, 2)}</td>
            <td>${fly ? fmt(fly.prem, 3) : "—"}</td>
            <td>${fly && fromFly ? fmt(fly.prem - fromFly.prem, 3) : "—"}</td>
            <td>${fly && prev ? fmt(fly.prem - prev.prem, 3) : "—"}</td>
            <td>${fly ? fmt(fly.iv_fly, 3) : "—"}</td>
            <td>${spr ? fmt(spr.prem, 3) : "—"}</td>
            <td>${spr && fromSpr ? fmt(spr.prem - fromSpr.prem, 3) : "—"}</td>
            <td>${spr ? fmt(spr.iv_gap, 3) : "—"}</td>
            <td>${fly ? fmt(fly.centre, 0) : (spr ? fmt(spr.near, 0) : "—")}</td>
            <td>${fly ? fmt(fly.offset, 0) : (spr ? fmt(spr.offset, 0) : "—")}</td>
          </tr>`;
        })).join("")}</tbody>`;
    }

    el("fhDaysTable").innerHTML = `
      <thead><tr>
        <th>On</th><th>Hold day</th><th>Date</th><th>Hour</th><th>Expiry</th><th>DTE</th>
        <th>Spot</th><th>ATM</th><th>Level</th><th>Skew</th><th>Curvature</th>
        <th>Call flies</th><th>Put flies</th>
      </tr></thead>
      <tbody>${days.map((d) => {
        const on = state.holdVisible[String(d.hold_day)] !== false;
        return `
        <tr style="${on ? "" : "opacity:0.45"}">
          <td>${on ? "✓" : "–"}</td>
          <td>${d.hold_day}</td>
          <td>${d.date}</td>
          <td>${d.hour || ""}</td>
          <td>${d.expiry || ""}</td>
          <td>${fmt(d.dte, 0)}</td>
          <td>${fmt(d.spot, 2)}</td>
          <td>${fmt(d.atm_strike, 0)}</td>
          <td>${fmt(d.level, 3)}</td>
          <td>${fmt(d.skew, 3)}</td>
          <td>${fmt(d.curvature, 3)}</td>
          <td>${(d.call_flies || []).length}</td>
          <td>${(d.put_flies || []).length}</td>
        </tr>`;
      }).join("")}</tbody>`;
  }

  function paintModeNotes() {
    const strike = state.align === "strike";
    el("faSmileNote").textContent = strike
      ? "Strike-wise smile: same absolute K matched across dates. Spot move changes moneyness of each strike."
      : "OTM smile vs ATM offset: puts below ATM, calls above ATM. IVs in vol points.";
    const sideNote = state.side === "both" ? " Showing calls and puts together." : "";
    el("faFlyTitle").textContent = strike ? "Fly premium by fixed strike" : "Fly premium by ATM offset";
    el("faFlyNote").textContent = (strike
      ? "Same centre strike K on both dates (e.g. 7800 fly). When spot moves, that fixed fly’s premium, IV fly and Greeks change."
      : "Fly = P(K−h) − 2P(K) + P(K+h). Matched across dates by ATM offset.") + sideNote;
    el("faSpreadTitle").textContent = strike ? "Vertical spread by fixed near strike" : "Vertical spread by ATM offset";
    el("faSpreadNote").textContent = (strike
      ? "Same near strike on both dates. Call: long near / short near+width. Put: long near / short near−width."
      : "Call debit: long near / short near+width. Put debit: long near / short near−width. Matched by ATM offset.") + sideNote;
    el("faFocusNote").textContent = strike
      ? `Focus strike tracks one absolute K across A→B: moneyness, smile IV, fly premium / IV fly, and the vertical at that near strike.${sideNote}`
      : "Switch Align to “Strike-wise” to lock one absolute K (e.g. 7800) and see how that fly/spread changes when spot moves.";
  }

  function paintSummary() {
    const c = state.compare;
    if (!c) {
      el("faSummary").innerHTML = "";
      el("faSpot").innerHTML = "";
      return;
    }
    const a = c.date_a;
    const b = c.date_b;
    el("faSummary").innerHTML = [
      ["A", `${a.date} ${a.hour}`],
      ["B", `${b.date} ${b.hour}`],
      ["Expiry A", `${a.expiry} (${a.dte} DTE)`],
      ["Expiry B", `${b.expiry} (${b.dte} DTE)`],
      ["Side", state.side === "both" ? "Calls + Puts" : state.side],
      ["ATM A", a.atm_strike],
      ["ATM B", b.atm_strike],
      ["Align", state.align === "strike" ? "Fixed strike" : "ATM offset"],
      ["Focus K", state.focusStrike != null ? state.focusStrike : "—"],
    ].map(([k, v]) => `<span><em>${k}</em>${v}</span>`).join("");
    el("faSpot").innerHTML = [
      ["Spot A", fmt(a.spot, 2)],
      ["Spot B", fmt(b.spot, 2)],
      ["Δ Spot", fmt(c.spot_move, 2)],
      ["Δ Spot %", c.spot_move_pct == null ? "—" : fmt(c.spot_move_pct, 3) + "%"],
      ["Δ Level", a.level != null && b.level != null ? fmt(b.level - a.level, 3) : "—"],
      ["Δ Skew", a.skew != null && b.skew != null ? fmt(b.skew - a.skew, 3) : "—"],
      ["Δ Curvature", a.curvature != null && b.curvature != null ? fmt(b.curvature - a.curvature, 3) : "—"],
    ].map(([k, v]) => `<span><em>${k}</em>${v}</span>`).join("");
  }

  function findByStrike(rows, field, strike, side) {
    const k = Number(strike);
    return (rows || []).find((r) => Number(r[field]) === k && (!side || r.side === side || !r.side)) || null;
  }

  function smileAtStrike(smile, strike) {
    const k = Number(strike);
    const exact = (smile || []).find((r) => Number(r.strike) === k);
    if (exact) return exact;
    const sorted = [...(smile || [])].sort((a, b) => a.strike - b.strike);
    for (let i = 0; i < sorted.length - 1; i += 1) {
      const a = sorted[i];
      const b = sorted[i + 1];
      if (a.strike <= k && k <= b.strike) {
        const w = (b.strike - a.strike) ? (k - a.strike) / (b.strike - a.strike) : 0;
        return {
          strike: k,
          offset: a.offset + w * (b.offset - a.offset),
          iv: a.iv + w * (b.iv - a.iv),
          prem: a.prem + w * (b.prem - a.prem),
          side: k >= 0 ? "interp" : "interp",
          interpolated: true,
        };
      }
    }
    return null;
  }

  function paintFocus() {
    const box = el("faFocusCards");
    const detail = el("faFocusDetail");
    if (!box || !detail) return;
    const c = state.compare;
    if (!c || state.focusStrike == null) {
      box.innerHTML = "";
      detail.innerHTML = "";
      return;
    }
    const k = Number(state.focusStrike);
    const sides = state.side === "both" ? ["call", "put"] : [state.side];
    const fliesA = sideRows(c.date_a, "flies");
    const fliesB = sideRows(c.date_b, "flies");
    const spreadsA = sideRows(c.date_a, "spreads");
    const spreadsB = sideRows(c.date_b, "spreads");
    const smA = smileAtStrike(c.date_a.smile, k);
    const smB = smileAtStrike(c.date_b.smile, k);
    const spotA = c.date_a.spot;
    const spotB = c.date_b.spot;
    const atmA = c.date_a.atm_strike;
    const atmB = c.date_b.atm_strike;

    box.innerHTML = [
      ["Focus K", k],
      ["Side", state.side === "both" ? "Calls + Puts" : state.side],
      ["Moneyness A (K−spot)", fmt(k - spotA, 2)],
      ["Moneyness B (K−spot)", fmt(k - spotB, 2)],
      ["Δ moneyness", fmt((k - spotB) - (k - spotA), 2)],
      ["Offset vs ATM A", fmt(k - atmA, 0)],
      ["Offset vs ATM B", fmt(k - atmB, 0)],
    ].map(([label, value]) => `<span><em>${label}</em>${value}</span>`).join("");

    const rows = [];
    rows.push(["Smile IV", smA ? smA.iv : null, smB ? smB.iv : null, "vol pts"]);
    rows.push(["Smile premium", smA ? smA.prem : null, smB ? smB.prem : null, ""]);
    sides.forEach((side) => {
      const flyA = findByStrike(fliesA, "centre", k, side);
      const flyB = findByStrike(fliesB, "centre", k, side);
      const sprA = findByStrike(spreadsA, "near", k, side);
      const sprB = findByStrike(spreadsB, "near", k, side);
      const tag = state.side === "both" ? ` (${side})` : "";
      rows.push([`Fly premium${tag}`, flyA ? flyA.prem : null, flyB ? flyB.prem : null, ""]);
      rows.push([`IV fly${tag}`, flyA ? flyA.iv_fly : null, flyB ? flyB.iv_fly : null, "vol pts"]);
      rows.push([`Fly delta${tag}`, flyA ? flyA.delta : null, flyB ? flyB.delta : null, ""]);
      rows.push([`Fly vega${tag}`, flyA ? flyA.vega : null, flyB ? flyB.vega : null, ""]);
      rows.push([`Spread prem${tag}`, sprA ? sprA.prem : null, sprB ? sprB.prem : null, ""]);
      rows.push([`IV gap${tag}`, sprA ? sprA.iv_gap : null, sprB ? sprB.iv_gap : null, ""]);
    });
    sides.forEach((side) => {
      const flyA = findByStrike(fliesA, "centre", k, side);
      const flyB = findByStrike(fliesB, "centre", k, side);
      const sprA = findByStrike(spreadsA, "near", k, side);
      const sprB = findByStrike(spreadsB, "near", k, side);
      const tag = state.side === "both" ? ` (${side})` : "";
      rows.push([`Fly lower IV${tag}`, flyA ? flyA.lower_iv : null, flyB ? flyB.lower_iv : null, ""]);
      rows.push([`Fly mid IV${tag}`, flyA ? flyA.mid_iv : null, flyB ? flyB.mid_iv : null, ""]);
      rows.push([`Fly upper IV${tag}`, flyA ? flyA.upper_iv : null, flyB ? flyB.upper_iv : null, ""]);
      rows.push([`Spread near IV${tag}`, sprA ? sprA.iv_near : null, sprB ? sprB.iv_near : null, ""]);
      rows.push([`Spread far IV${tag}`, sprA ? sprA.iv_far : null, sprB ? sprB.iv_far : null, ""]);
      rows.push([`Spread delta${tag}`, sprA ? sprA.delta : null, sprB ? sprB.delta : null, ""]);
      rows.push([`Spread vega${tag}`, sprA ? sprA.vega : null, sprB ? sprB.vega : null, ""]);
    });

    const legRows = sides.map((side) => {
      const flyA = findByStrike(fliesA, "centre", k, side);
      const flyB = findByStrike(fliesB, "centre", k, side);
      const sprA = findByStrike(spreadsA, "near", k, side);
      const sprB = findByStrike(spreadsB, "near", k, side);
      const tag = state.side === "both" ? ` (${side})` : "";
      return `
          <tr>
            <td>Fly legs${tag}</td>
            <td>${flyA ? `${flyA.lower} / ${flyA.centre} / ${flyA.upper}` : "—"}</td>
            <td>${flyB ? `${flyB.lower} / ${flyB.centre} / ${flyB.upper}` : "—"}</td>
            <td></td><td></td>
          </tr>
          <tr>
            <td>Spread legs${tag}</td>
            <td>${sprA ? `${sprA.near} / ${sprA.far}` : "—"}</td>
            <td>${sprB ? `${sprB.near} / ${sprB.far}` : "—"}</td>
            <td></td><td></td>
          </tr>`;
    }).join("");

    detail.innerHTML = `
      <table>
        <thead><tr>
          <th>Metric</th><th>Date A</th><th>Date B</th><th>B − A</th><th></th>
        </tr></thead>
        <tbody>
          ${rows.map(([name, va, vb, unit]) => {
            const da = va == null ? null : Number(va);
            const db = vb == null ? null : Number(vb);
            const diff = da == null || db == null ? null : db - da;
            return `<tr>
              <td>${name}</td>
              <td>${fmt(da, 4)}</td>
              <td>${fmt(db, 4)}</td>
              <td>${fmt(diff, 4)}</td>
              <td>${unit || ""}</td>
            </tr>`;
          }).join("")}
          ${legRows}
        </tbody>
      </table>`;
  }

  function paintSmile() {
    const c = state.compare;
    if (!c) return;
    const a = c.date_a.smile || [];
    const b = c.date_b.smile || [];
    const xa = a.map((r) => xOf(r, "smile"));
    const xb = b.map((r) => xOf(r, "smile"));
    plot("faSmile", [
      { x: xa, y: a.map((r) => r.iv), mode: "lines+markers", name: "A " + c.date_a.date, line: { color: "#58a6ff" } },
      { x: xb, y: b.map((r) => r.iv), mode: "lines+markers", name: "B " + c.date_b.date, line: { color: "#3dba7a" } },
    ], state.align === "strike" ? "IV smile vs strike" : "IV smile vs ATM offset", xLabel(), "IV (vol pts)");
    const matched = matchPairs(a, b, "smile");
    plot("faSmileChg", [{
      x: matched.map((r) => r.x),
      y: matched.map((r) => r.b.iv - r.a.iv),
      mode: "lines+markers",
      name: "B − A",
      line: { color: "#d29922" },
    }], "Smile change (B − A)", xLabel(), "Δ IV");
  }

  function sideRows(pack, key) {
    if (state.side === "both") {
      return []
        .concat((pack["call_" + key] || []).map((r) => ({ ...r, side: "call" })))
        .concat((pack["put_" + key] || []).map((r) => ({ ...r, side: "put" })));
    }
    return (pack[state.side + "_" + key] || []).map((r) => ({ ...r, side: state.side }));
  }

  function paintFlies() {
    const c = state.compare;
    if (!c) return;
    const a = sideRows(c.date_a, "flies");
    const b = sideRows(c.date_b, "flies");
    const tracesPrem = [];
    const tracesChg = [];
    const tracesIv = [];
    const sides = state.side === "both" ? ["call", "put"] : [state.side];
    const focus = state.focusStrike != null ? Number(state.focusStrike) : null;
    sides.forEach((side, idx) => {
      const colorA = "#58a6ff";
      const colorB = "#f0883e";
      const aa = a.filter((r) => r.side === side);
      const bb = b.filter((r) => r.side === side);
      tracesPrem.push(
        { x: aa.map((r) => xOf(r, "fly")), y: aa.map((r) => r.prem), mode: "lines+markers", name: `A ${side}`, line: { color: colorA, dash: sideDash(side) } },
        { x: bb.map((r) => xOf(r, "fly")), y: bb.map((r) => r.prem), mode: "lines+markers", name: `B ${side}`, line: { color: colorB, dash: sideDash(side) } },
      );
      const matched = matchPairs(aa, bb, "fly");
      tracesChg.push({
        x: matched.map((r) => r.x),
        y: matched.map((r) => r.b.prem - r.a.prem),
        type: "bar",
        marker: { color: matched.map(r => r.b.prem >= r.a.prem ? "#3dba7a" : "#f85149") },
        name: `${side} B−A`,
      });
      tracesIv.push(
        { x: aa.map((r) => xOf(r, "fly")), y: aa.map((r) => r.iv_fly), mode: "lines+markers", name: `A ${side} IV fly`, line: { color: colorA, dash: sideDash(side) } },
        { x: bb.map((r) => xOf(r, "fly")), y: bb.map((r) => r.iv_fly), mode: "lines+markers", name: `B ${side} IV fly`, line: { color: colorB, dash: sideDash(side) } },
      );
    });
    plot("faFlyPrem", tracesPrem, "Fly premium", xLabel(), "Premium");
    plot("faFlyChg", tracesChg, "Fly premium change (B − A)", xLabel(), "Δ Premium");
    plot("faFlyIv", tracesIv, "IV fly", xLabel(), "IV fly (vol pts)");

    const matched = matchPairs(a, b, "fly");
    el("faFlyTable").innerHTML = `
      <thead><tr>
        <th>Side</th><th>${state.align === "strike" ? "Strike" : "Offset"}</th>
        <th>Centre</th><th>Off A</th><th>Off B</th>
        <th>Prem A</th><th>Prem B</th><th>Δ Prem</th>
        <th>IV fly A</th><th>IV fly B</th><th>Δ IV fly</th>
        <th>Δ Delta</th><th>Δ Vega</th>
      </tr></thead>
      <tbody>${matched.map((row) => {
        const focused = focus != null && Number(row.a.centre) === focus;
        return `
        <tr class="${focused ? "fa-focus-row" : ""}">
          <td>${row.a.side || state.side}</td>
          <td>${fmt(row.x, 0)}</td>
          <td>${fmt(row.a.centre, 0)}</td>
          <td>${fmt(row.a.offset, 0)}</td>
          <td>${fmt(row.b.offset, 0)}</td>
          <td>${fmt(row.a.prem, 3)}</td>
          <td>${fmt(row.b.prem, 3)}</td>
          <td>${fmt(row.b.prem - row.a.prem, 3)}</td>
          <td>${fmt(row.a.iv_fly, 3)}</td>
          <td>${fmt(row.b.iv_fly, 3)}</td>
          <td>${fmt(row.b.iv_fly - row.a.iv_fly, 3)}</td>
          <td>${fmt((row.b.delta || 0) - (row.a.delta || 0), 4)}</td>
          <td>${fmt((row.b.vega || 0) - (row.a.vega || 0), 4)}</td>
        </tr>`;
      }).join("")}</tbody>`;
  }

  function paintSpreads() {
    const c = state.compare;
    if (!c) return;
    const a = sideRows(c.date_a, "spreads");
    const b = sideRows(c.date_b, "spreads");
    const tracesPrem = [];
    const tracesChg = [];
    const tracesGap = [];
    const sides = state.side === "both" ? ["call", "put"] : [state.side];
    const focus = state.focusStrike != null ? Number(state.focusStrike) : null;
    sides.forEach((side, idx) => {
      const colorA = "#58a6ff";
      const colorB = "#f0883e";
      const aa = a.filter((r) => r.side === side);
      const bb = b.filter((r) => r.side === side);
      tracesPrem.push(
        { x: aa.map((r) => xOf(r, "spread")), y: aa.map((r) => r.prem), mode: "lines+markers", name: `A ${side}`, line: { color: colorA, dash: sideDash(side) } },
        { x: bb.map((r) => xOf(r, "spread")), y: bb.map((r) => r.prem), mode: "lines+markers", name: `B ${side}`, line: { color: colorB, dash: sideDash(side) } },
      );
      const matched = matchPairs(aa, bb, "spread");
      tracesChg.push({
        x: matched.map((r) => r.x),
        y: matched.map((r) => r.b.prem - r.a.prem),
        type: "bar",
        marker: { color: matched.map(r => r.b.prem >= r.a.prem ? "#3dba7a" : "#f85149") },
        name: `${side} B−A`,
      });
      tracesGap.push(
        { x: aa.map((r) => xOf(r, "spread")), y: aa.map((r) => r.iv_gap), mode: "lines+markers", name: `A ${side} IV gap`, line: { color: colorA, dash: sideDash(side) } },
        { x: bb.map((r) => xOf(r, "spread")), y: bb.map((r) => r.iv_gap), mode: "lines+markers", name: `B ${side} IV gap`, line: { color: colorB, dash: sideDash(side) } },
      );
    });
    plot("faSpreadPrem", tracesPrem, "Spread premium", xLabel(), "Premium");
    plot("faSpreadChg", tracesChg, "Spread premium change (B − A)", xLabel(), "Δ Premium");
    plot("faSpreadGap", tracesGap, "Spread IV gap (near − far)", xLabel(), "IV gap");

    const matched = matchPairs(a, b, "spread");
    el("faSpreadTable").innerHTML = `
      <thead><tr>
        <th>Side</th><th>${state.align === "strike" ? "Near K" : "Offset"}</th>
        <th>Near</th><th>Far</th><th>Off A</th><th>Off B</th>
        <th>Prem A</th><th>Prem B</th><th>Δ Prem</th>
        <th>IV gap A</th><th>IV gap B</th><th>Δ IV gap</th>
      </tr></thead>
      <tbody>${matched.map((row) => {
        const focused = focus != null && Number(row.a.near) === focus;
        return `
        <tr class="${focused ? "fa-focus-row" : ""}">
          <td>${row.a.side || state.side}</td>
          <td>${fmt(row.x, 0)}</td>
          <td>${fmt(row.a.near, 0)}</td>
          <td>${fmt(row.a.far, 0)}</td>
          <td>${fmt(row.a.offset, 0)}</td>
          <td>${fmt(row.b.offset, 0)}</td>
          <td>${fmt(row.a.prem, 3)}</td>
          <td>${fmt(row.b.prem, 3)}</td>
          <td>${fmt(row.b.prem - row.a.prem, 3)}</td>
          <td>${fmt(row.a.iv_gap, 3)}</td>
          <td>${fmt(row.b.iv_gap, 3)}</td>
          <td>${fmt(row.b.iv_gap - row.a.iv_gap, 3)}</td>
        </tr>`;
      }).join("")}</tbody>`;
  }

  function paintAll() {
    paintModeNotes();
    paintSummary();
    paintFocus();
    paintSmile();
    paintFlies();
    paintSpreads();
  }

  function setRawVisible(on) {
    state.rawVisible = !!on;
    if (el("faRawPanel")) el("faRawPanel").style.display = state.rawVisible ? "" : "none";
    if (el("faRawToggle")) el("faRawToggle").textContent = state.rawVisible ? "Hide raw data" : "Show raw data";
  }

  function rawCell(value) {
    if (value === null || value === undefined) return "—";
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return "—";
      return Number.isInteger(value) ? String(value) : fmt(value, 6);
    }
    if (value instanceof Date) {
      const y = value.getUTCFullYear();
      const m = String(value.getUTCMonth() + 1).padStart(2, "0");
      const d = String(value.getUTCDate()).padStart(2, "0");
      const hh = String(value.getUTCHours()).padStart(2, "0");
      const mm = String(value.getUTCMinutes()).padStart(2, "0");
      const ss = String(value.getUTCSeconds()).padStart(2, "0");
      return `${y}-${m}-${d} ${hh}:${mm}:${ss}`;
    }
    return String(value);
  }

  function rawHourOf(row) {
    if (row._hour) return row._hour;
    if (window.FlyClient && typeof window.FlyClient.listHours === "function" && row.time != null) {
      // hourLabel is not exported; derive from time string / Date
    }
    const t = row.time;
    if (typeof t === "string") {
      const m = t.trim().match(/\b(\d{2}):(\d{2})/);
      if (m) return `${m[1]}:${m[2]}`;
    }
    if (t instanceof Date && !Number.isNaN(t.getTime())) {
      return `${String(t.getUTCHours()).padStart(2, "0")}:${String(t.getUTCMinutes()).padStart(2, "0")}`;
    }
    if (row._time instanceof Date && !Number.isNaN(row._time.getTime())) {
      return `${String(row._time.getUTCHours()).padStart(2, "0")}:${String(row._time.getUTCMinutes()).padStart(2, "0")}`;
    }
    return "";
  }

  function rawExpiryOf(row) {
    if (row._expiry) return String(row._expiry).slice(0, 10);
    const e = row.expiry;
    if (typeof e === "string") {
      const m = e.trim().match(/^(\d{4}-\d{2}-\d{2})/);
      if (m) return m[1];
    }
    if (e instanceof Date && !Number.isNaN(e.getTime())) {
      return `${e.getUTCFullYear()}-${String(e.getUTCMonth() + 1).padStart(2, "0")}-${String(e.getUTCDate()).padStart(2, "0")}`;
    }
    if (row._expiry instanceof Date && !Number.isNaN(row._expiry.getTime())) {
      const d = row._expiry;
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
    }
    return "";
  }

  function initRawCols(columns) {
    const cols = columns || [];
    const next = {};
    cols.forEach((c) => {
      if (state.rawCols[c] != null) next[c] = state.rawCols[c];
      else next[c] = RAW_DEFAULT_COLS.includes(c);
    });
    // If nothing selected (unknown schema), show first 12.
    if (!Object.values(next).some(Boolean) && cols.length) {
      cols.slice(0, 12).forEach((c) => { next[c] = true; });
    }
    state.rawCols = next;
  }

  function fillRawFilters(hours, expiries) {
    const hourNode = el("faRawHour");
    const expNode = el("faRawExpiry");
    if (hourNode) {
      const hs = hours || [];
      hourNode.innerHTML = `<option value="">All hours</option>` + hs.map((h) =>
        `<option value="${h}">${h}</option>`
      ).join("");
      hourNode.value = state.rawHour || "";
    }
    if (expNode) {
      const es = expiries || [];
      expNode.innerHTML = `<option value="">All expiries</option>` + es.map((e) =>
        `<option value="${e}">${e}</option>`
      ).join("");
      expNode.value = state.rawExpiry || "";
    }
  }

  function paintRawCols() {
    const node = el("faRawCols");
    if (!node) return;
    const cols = (state.rawPayload && state.rawPayload.columns) || Object.keys(state.rawCols);
    node.innerHTML = cols.map((c) => {
      const on = !!state.rawCols[c];
      return `<label><input type="checkbox" data-raw-col="${c}" ${on ? "checked" : ""}/> ${c}</label>`;
    }).join("");
    node.querySelectorAll("input[data-raw-col]").forEach((input) => {
      input.onchange = () => {
        state.rawCols[input.getAttribute("data-raw-col")] = input.checked;
        paintRawTable();
      };
    });
  }

  function paintRawTable() {
    const table = el("faRawTable");
    if (!table) return;
    const payload = state.rawPayload;
    if (!payload || !payload.rows) {
      table.innerHTML = "";
      return;
    }
    const cols = (payload.columns || []).filter((c) => state.rawCols[c]);
    const visible = cols.length ? cols : (payload.columns || []).slice(0, 12);
    table.innerHTML = `
      <thead><tr>${visible.map((c) => `<th>${c}</th>`).join("")}</tr></thead>
      <tbody>${(payload.rows || []).map((row) => `
        <tr>${visible.map((c) => `<td>${rawCell(row[c])}</td>`).join("")}</tr>
      `).join("")}</tbody>`;
  }

  function paintRawSummary() {
    const node = el("faRawSummary");
    if (!node) return;
    const p = state.rawPayload;
    if (!p) {
      node.innerHTML = `<span>Pick a session date or open a .parquet file, then Load / refresh.</span>`;
      return;
    }
    const from = (p.offset || 0) + 1;
    const to = Math.min((p.offset || 0) + (p.rows || []).length, p.total || 0);
    node.innerHTML =
      `<span><em>File</em>${p.file || state.rawFileName || "—"}</span>` +
      `<span><em>Date</em>${p.date || state.rawDate || "—"}</span>` +
      `<span><em>Rows</em>${from}–${to} of ${p.total || 0}</span>` +
      `<span><em>Columns</em>${(p.columns || []).length}</span>` +
      `<span><em>Page</em>${state.rawPage + 1}</span>`;
  }

  function paintRawWarn() {
    if (el("faRawWarn")) el("faRawWarn").textContent = state.rawError || (state.rawBusy ? "Loading raw rows…" : "");
  }

  function paintRawAll() {
    paintRawSummary();
    paintRawCols();
    paintRawTable();
    paintRawWarn();
    if (el("faRawPrev")) el("faRawPrev").disabled = state.rawPage <= 0 || state.rawBusy;
    if (el("faRawNext")) {
      const p = state.rawPayload;
      const end = p ? (p.offset || 0) + (p.rows || []).length >= (p.total || 0) : true;
      el("faRawNext").disabled = end || state.rawBusy;
    }
  }

  function previewFromLocalRows(rows, fileName, dateLabel) {
    const all = rows || [];
    const columns = all.length ? Object.keys(all[0]).filter((k) => !k.startsWith("_")) : [];
    const hours = [...new Set(all.map(rawHourOf).filter(Boolean))].sort();
    const expiries = [...new Set(all.map(rawExpiryOf).filter(Boolean))].sort();
    let filtered = all;
    if (state.rawHour) filtered = filtered.filter((r) => rawHourOf(r) === state.rawHour);
    if (state.rawExpiry) filtered = filtered.filter((r) => rawExpiryOf(r) === state.rawExpiry);
    if (state.rawStrike !== "" && state.rawStrike != null) {
      const k = Number(state.rawStrike);
      if (Number.isFinite(k)) filtered = filtered.filter((r) => Number(r.strike) === k);
    }
    if (state.rawQ) {
      const needle = String(state.rawQ).trim().toLowerCase();
      if (needle) {
        filtered = filtered.filter((r) => columns.some((c) => String(rawCell(r[c])).toLowerCase().includes(needle)));
      }
    }
    const total = filtered.length;
    const limit = state.rawPageSize || 100;
    const offset = Math.max(0, state.rawPage) * limit;
    const pageRows = filtered.slice(offset, offset + limit).map((r) => {
      const out = {};
      columns.forEach((c) => { out[c] = r[c]; });
      return out;
    });
    initRawCols(columns);
    fillRawFilters(hours, expiries);
    state.rawPayload = {
      date: dateLabel || state.rawDate,
      file: fileName || state.rawFileName,
      columns,
      hours,
      expiries,
      total,
      offset,
      limit,
      rows: pageRows,
    };
  }

  async function loadRawFromFolderDate() {
    const day = state.rawDate;
    if (!day) throw new Error("Pick a session date first.");
    state.rawLocalRows = null;
    state.rawFileName = day + ".parquet";
    if (state.source === "upload") {
      const rows = await rowsFor(day);
      previewFromLocalRows(rows, day + ".parquet", day);
      return;
    }
    const params = new URLSearchParams({
      date: day,
      offset: String(Math.max(0, state.rawPage) * state.rawPageSize),
      limit: String(state.rawPageSize || 100),
    });
    if (state.rawHour) params.set("hour", state.rawHour);
    if (state.rawExpiry) params.set("expiry", state.rawExpiry);
    if (state.rawQ) params.set("q", state.rawQ);
    if (state.rawStrike !== "" && state.rawStrike != null) params.set("strike", String(state.rawStrike));
    const payload = await api("/api/fly/raw?" + params.toString());
    initRawCols(payload.columns || []);
    fillRawFilters(payload.hours || [], payload.expiries || []);
    state.rawPayload = payload;
    state.rawFileName = payload.file || state.rawFileName;
  }

  async function loadRawFromFile(file) {
    if (!file) throw new Error("No parquet file selected.");
    if (!window.FlyClient) throw new Error("fly-client.js failed to load.");
    const rows = await window.FlyClient.readParquet(file);
    state.rawLocalRows = rows;
    state.rawFileName = file.name || "file.parquet";
    const stem = (file.name || "").replace(/\.parquet$/i, "").split(/[/\\]/).pop();
    if (/^\d{4}-\d{2}-\d{2}$/.test(stem)) state.rawDate = stem;
    state.rawPage = 0;
    previewFromLocalRows(rows, state.rawFileName, state.rawDate);
  }

  async function runRawLoad() {
    state.rawBusy = true;
    state.rawError = "";
    paintRawWarn();
    try {
      if (state.rawLocalRows) {
        previewFromLocalRows(state.rawLocalRows, state.rawFileName, state.rawDate);
      } else {
        await loadRawFromFolderDate();
      }
      paintRawAll();
    } catch (err) {
      state.rawError = String(err.message || err);
      paintRawWarn();
    } finally {
      state.rawBusy = false;
      paintRawWarn();
      if (el("faRawPrev") || el("faRawNext")) paintRawAll();
    }
  }

  function bind() {
    el("faLoadFolder").onclick = () => loadUploadedFolder();
    el("faUpload").addEventListener("change", () => {
      if (el("faUpload").files && el("faUpload").files.length) loadUploadedFolder();
    });
    if (el("faRawToggle")) {
      el("faRawToggle").onclick = () => {
        setRawVisible(!state.rawVisible);
        if (state.rawVisible && !state.rawPayload && (state.rawDate || state.dates.length)) {
          runRawLoad();
        }
      };
    }
    if (el("faRawHide")) {
      el("faRawHide").onclick = () => setRawVisible(false);
    }
    if (el("faRawUseA")) {
      el("faRawUseA").onclick = () => {
        if (!state.dateA) return;
        state.rawDate = state.dateA;
        state.rawLocalRows = null;
        state.rawPage = 0;
        if (el("faRawDate")) el("faRawDate").value = state.rawDate;
        setRawVisible(true);
        runRawLoad();
      };
    }
    if (el("faRawUseB")) {
      el("faRawUseB").onclick = () => {
        if (!state.dateB) return;
        state.rawDate = state.dateB;
        state.rawLocalRows = null;
        state.rawPage = 0;
        if (el("faRawDate")) el("faRawDate").value = state.rawDate;
        setRawVisible(true);
        runRawLoad();
      };
    }
    if (el("faRawUseHold")) {
      el("faRawUseHold").onclick = () => {
        if (!state.holdDate) return;
        state.rawDate = state.holdDate;
        state.rawLocalRows = null;
        state.rawPage = 0;
        if (el("faRawDate")) el("faRawDate").value = state.rawDate;
        setRawVisible(true);
        runRawLoad();
      };
    }
    if (el("faRawDate")) {
      el("faRawDate").onchange = () => {
        state.rawDate = el("faRawDate").value;
        state.rawLocalRows = null;
        state.rawPage = 0;
        state.rawHour = "";
        state.rawExpiry = "";
        if (state.rawVisible) runRawLoad();
      };
    }
    if (el("faRawFile")) {
      el("faRawFile").addEventListener("change", async () => {
        const file = el("faRawFile").files && el("faRawFile").files[0];
        if (!file) return;
        setRawVisible(true);
        state.rawBusy = true;
        state.rawError = "";
        paintRawWarn();
        try {
          await loadRawFromFile(file);
          if (el("faRawDate") && state.rawDate) el("faRawDate").value = state.rawDate;
          paintRawAll();
        } catch (err) {
          state.rawError = String(err.message || err);
          paintRawWarn();
        } finally {
          state.rawBusy = false;
          paintRawWarn();
        }
      });
    }
    if (el("faRawHour")) {
      el("faRawHour").onchange = () => {
        state.rawHour = el("faRawHour").value;
        state.rawPage = 0;
        runRawLoad();
      };
    }
    if (el("faRawExpiry")) {
      el("faRawExpiry").onchange = () => {
        state.rawExpiry = el("faRawExpiry").value;
        state.rawPage = 0;
        runRawLoad();
      };
    }
    if (el("faRawStrike")) {
      el("faRawStrike").onchange = () => {
        state.rawStrike = el("faRawStrike").value;
        state.rawPage = 0;
        runRawLoad();
      };
    }
    if (el("faRawQ")) {
      let qTimer = null;
      el("faRawQ").addEventListener("input", () => {
        state.rawQ = el("faRawQ").value;
        clearTimeout(qTimer);
        qTimer = setTimeout(() => {
          state.rawPage = 0;
          runRawLoad();
        }, 280);
      });
    }
    if (el("faRawPageSize")) {
      el("faRawPageSize").onchange = () => {
        state.rawPageSize = Number(el("faRawPageSize").value) || 100;
        state.rawPage = 0;
        runRawLoad();
      };
    }
    if (el("faRawLoad")) el("faRawLoad").onclick = () => runRawLoad();
    if (el("faRawPrev")) {
      el("faRawPrev").onclick = () => {
        if (state.rawPage <= 0) return;
        state.rawPage -= 1;
        runRawLoad();
      };
    }
    if (el("faRawNext")) {
      el("faRawNext").onclick = () => {
        state.rawPage += 1;
        runRawLoad();
      };
    }
    if (el("faRawShowKeyCols")) {
      el("faRawShowKeyCols").onclick = () => {
        Object.keys(state.rawCols).forEach((c) => {
          state.rawCols[c] = RAW_DEFAULT_COLS.includes(c);
        });
        if (!Object.values(state.rawCols).some(Boolean)) {
          Object.keys(state.rawCols).slice(0, 12).forEach((c) => { state.rawCols[c] = true; });
        }
        paintRawCols();
        paintRawTable();
      };
    }
    if (el("faRawShowAllCols")) {
      el("faRawShowAllCols").onclick = () => {
        Object.keys(state.rawCols).forEach((c) => { state.rawCols[c] = true; });
        paintRawCols();
        paintRawTable();
      };
    }
    el("faModeCompare").onclick = () => {
      setView("compare");
      if (state.dates.length && !state.compare) runCompare();
    };
    el("faModeHold").onclick = async () => {
      setView("hold");
      if (state.dates.length) {
        try {
          await loadHoldMeta();
          await runHoldPath();
        } catch (err) {
          state.holdError = String(err.message || err);
          paintWarn();
        }
      }
    };
    el("faRefreshFolders").onclick = () => refreshFolders();
    el("faRefreshData").onclick = () => refreshLiveData();
    el("faUseFolder").onclick = () => {
      const path = el("faPath").value.trim() || el("faFolder").value || rememberedPath();
      if (!path) {
        state.error = "Paste the folder path (or pick a detected folder), then click Use path.";
        paintWarn();
        return;
      }
      useFolder(path);
    };
    el("faFolder").onchange = () => {
      el("faPath").value = el("faFolder").value;
    };
    el("faPath").addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        el("faUseFolder").click();
      }
    });
    el("fhDate").onchange = async () => {
      state.holdDate = el("fhDate").value;
      await loadHoldMeta();
      await runHoldPath();
    };
    el("fhHoldDays").onchange = async () => {
      state.holdDays = Number(el("fhHoldDays").value) || 10;
      await runHoldPath();
    };
    el("fhHour").onchange = async () => {
      state.holdHour = el("fhHour").value;
      fillHoldExpiries();
      await runHoldPath();
    };
    el("fhTargetDte").onchange = async () => {
      state.holdTargetDte = Number(el("fhTargetDte").value) || 60;
      await loadHoldMeta();
      await runHoldPath();
    };
    el("fhExpiryMode").onchange = async () => {
      state.holdExpiryMode = el("fhExpiryMode").value;
      fillHoldExpiries();
      await runHoldPath();
    };
    el("fhExpiry").onchange = async () => {
      state.holdExpiry = el("fhExpiry").value;
      await runHoldPath();
    };
    el("fhWing").onchange = () => runHoldPath();
    el("fhSpreadWidth").onchange = () => runHoldPath();
    el("fhSide").onchange = () => {
      state.holdSide = el("fhSide").value || "call";
      fillHoldFocus();
      paintHoldAll();
    };
    el("fhAlign").onchange = () => { fillHoldFocus(); paintHoldAll(); };
    el("fhFocusStrike").onchange = () => {
      const raw = el("fhFocusStrike").value;
      state.holdFocusStrike = raw === "all" || raw === "" ? "all" : Number(raw);
      paintHoldAll();
    };
    if (el("fhShowAllDays")) {
      el("fhShowAllDays").onclick = () => {
        Object.keys(state.holdVisible).forEach((k) => { state.holdVisible[k] = true; });
        fillHoldDayControls();
        paintHoldAll();
      };
    }
    if (el("fhHideAllDays")) {
      el("fhHideAllDays").onclick = () => {
        Object.keys(state.holdVisible).forEach((k) => { state.holdVisible[k] = false; });
        fillHoldDayControls();
        paintHoldAll();
      };
    }
    if (el("fhOnlyEntryLast")) {
      el("fhOnlyEntryLast").onclick = () => {
        const days = (state.holdPath && state.holdPath.days) || [];
        if (!days.length) return;
        const first = String(days[0].hold_day);
        const last = String(days[days.length - 1].hold_day);
        Object.keys(state.holdVisible).forEach((k) => {
          state.holdVisible[k] = k === first || k === last;
        });
        state.holdCompareFrom = days[0].hold_day;
        state.holdCompareTo = days[days.length - 1].hold_day;
        fillHoldDayControls();
        paintHoldAll();
      };
    }
    if (el("fhCompareFrom")) {
      el("fhCompareFrom").onchange = () => {
        state.holdCompareFrom = Number(el("fhCompareFrom").value);
        fillHoldDayControls();
        paintHoldAll();
      };
    }
    if (el("fhCompareTo")) {
      el("fhCompareTo").onchange = () => {
        state.holdCompareTo = Number(el("fhCompareTo").value);
        fillHoldDayControls();
        paintHoldAll();
      };
    }
    el("fhPrev").onclick = async () => {
      const next = shiftDate(state.holdDate, -1);
      if (!next) return;
      state.holdDate = next;
      el("fhDate").value = next;
      await loadHoldMeta();
      await runHoldPath();
    };
    el("fhNext").onclick = async () => {
      const next = shiftDate(state.holdDate, 1);
      if (!next) return;
      state.holdDate = next;
      el("fhDate").value = next;
      await loadHoldMeta();
      await runHoldPath();
    };
    el("fhRun").onclick = () => runHoldPath();
    el("faDateA").onchange = async () => {
      state.dateA = el("faDateA").value;
      await loadMeta();
      await runCompare();
    };
    el("faDateB").onchange = async () => {
      state.dateB = el("faDateB").value;
      await loadMeta();
      await runCompare();
    };
    el("faHour").onchange = async () => {
      state.hour = el("faHour").value;
      fillExpiries();
      await runCompare();
    };
    el("faTargetDte").onchange = async () => {
      state.targetDte = Number(el("faTargetDte").value) || 60;
      await loadMeta();
      await runCompare();
    };
    el("faExpiryMode").onchange = async () => {
      state.expiryMode = el("faExpiryMode").value;
      fillExpiries();
      await runCompare();
    };
    el("faExpiryA").onchange = async () => {
      state.expiryA = el("faExpiryA").value;
      await runCompare();
    };
    el("faExpiryB").onchange = async () => {
      state.expiryB = el("faExpiryB").value;
      await runCompare();
    };
    el("faWing").onchange = async () => {
      state.wing = Number(el("faWing").value);
      await runCompare();
    };
    el("faSpreadWidth").onchange = async () => {
      state.spreadWidth = Number(el("faSpreadWidth").value);
      await runCompare();
    };
    el("faSide").onchange = () => {
      state.side = el("faSide").value;
      fillFocusStrikes();
      paintAll();
    };
    el("faAlign").onchange = () => {
      state.align = el("faAlign").value;
      paintAll();
    };
    el("faFocusStrike").onchange = () => {
      const raw = el("faFocusStrike").value;
      state.focusStrike = raw === "" ? null : Number(raw);
      paintAll();
    };
    el("faPrevA").onclick = async () => {
      const next = shiftDate(state.dateA, -1);
      if (!next) return;
      state.dateA = next;
      el("faDateA").value = next;
      await loadMeta();
      await runCompare();
    };
    el("faNextA").onclick = async () => {
      const next = shiftDate(state.dateA, 1);
      if (!next) return;
      state.dateA = next;
      el("faDateA").value = next;
      await loadMeta();
      await runCompare();
    };
    el("faPrevB").onclick = async () => {
      const next = shiftDate(state.dateB, -1);
      if (!next) return;
      state.dateB = next;
      el("faDateB").value = next;
      await loadMeta();
      await runCompare();
    };
    el("faNextB").onclick = async () => {
      const next = shiftDate(state.dateB, 1);
      if (!next) return;
      state.dateB = next;
      el("faDateB").value = next;
      await loadMeta();
      await runCompare();
    };
    el("faPrevWin").onclick = async () => {
      const a = shiftDate(state.dateA, -1);
      const b = shiftDate(state.dateB, -1);
      if (!a || !b) return;
      state.dateA = a;
      state.dateB = b;
      el("faDateA").value = a;
      el("faDateB").value = b;
      await loadMeta();
      await runCompare();
    };
    el("faNextWin").onclick = async () => {
      const a = shiftDate(state.dateA, 1);
      const b = shiftDate(state.dateB, 1);
      if (!a || !b) return;
      state.dateA = a;
      state.dateB = b;
      el("faDateA").value = a;
      el("faDateB").value = b;
      await loadMeta();
      await runCompare();
    };
    el("faBNext").onclick = async () => {
      const next = shiftDate(state.dateA, 1);
      if (!next) return;
      state.dateB = next;
      el("faDateB").value = next;
      await loadMeta();
      await runCompare();
    };
    el("faSwap").onclick = async () => {
      const t = state.dateA;
      state.dateA = state.dateB;
      state.dateB = t;
      el("faDateA").value = state.dateA;
      el("faDateB").value = state.dateB;
      await loadMeta();
      await runCompare();
    };
    el("faRun").onclick = () => runCompare();
  }

  function applyStructureView() {
    const fly = state.structure === "fly";
    const show = (id, yes, parent) => { const n = el(id); if (n) (parent ? n.closest(parent) : n).hidden = !yes; };
    show("faFlyTitle", fly, "section"); show("faSpreadTitle", !fly, "section");
    show("faFlyTable", fly, ".sa-scroll"); show("faSpreadTable", !fly, ".sa-scroll");
    ["faWing","fhWing"].forEach(id => show(id, fly, "label"));
    ["faSpreadWidth","fhSpreadWidth"].forEach(id => show(id, !fly, "label"));
    ["fhFlyCurve","fhFlyBar","fhIvFlyBar","fhDodBar","fhFlyPath","fhFlyPathBar","fhIvFlyPath"].forEach(id => show(id, fly));
    ["fhSpreadCurve","fhSpreadBar","fhSpreadPath","fhSpreadPathBar"].forEach(id => show(id, !fly));
    const irrelevant = text => fly ? /spread|\bspr\b|IV gap/i.test(text) : /fly/i.test(text);
    ["fhAllCards","fhFocusCards","faFocusCards"].forEach(id => {
      const n = el(id); if (n) Array.from(n.children).forEach(c => { c.hidden = irrelevant(c.querySelector("em")?.textContent || ""); });
    });
    ["fhAllTable","fhFocusTable"].forEach(id => {
      const table = el(id); if (!table) return;
      const heads = Array.from(table.querySelectorAll("thead th"));
      Array.from(table.rows).forEach(row => Array.from(row.cells).forEach((cell,i) => { cell.hidden = irrelevant(heads[i]?.textContent || ""); }));
    });
    const detail = el("faFocusDetail");
    if (detail) detail.querySelectorAll("tbody tr").forEach(row => { row.hidden = irrelevant(row.cells[0]?.textContent || ""); });
  }

  function shiftHoldPair(step) {
    const days = state.holdPath?.days || [];
    const a = days.findIndex(d => d.hold_day === state.holdCompareFrom);
    const b = days.findIndex(d => d.hold_day === state.holdCompareTo);
    if (a < 0 || b < 0 || Math.min(a,b)+step < 0 || Math.max(a,b)+step >= days.length) return;
    state.holdCompareFrom = days[a+step].hold_day;
    state.holdCompareTo = days[b+step].hold_day;
    fillHoldDayControls(); paintHoldAll(); applyStructureView();
  }

  async function mount(root) {
    ensureStyle();
    if (root.dataset.ready !== READY) {
      root.innerHTML = shell();
      bind();
      el("faStructure").onchange = () => {
        state.structure = el("faStructure").value;
        paintHoldAll();
        applyStructureView();
        window.dispatchEvent(new Event("resize"));
      };
      el("fhPrevPair").onclick = () => shiftHoldPair(-1);
      el("fhNextPair").onclick = () => shiftHoldPair(1);
      new MutationObserver(applyStructureView).observe(root, {childList:true, subtree:true});
      applyStructureView();
      root.dataset.ready = READY;
    }
    if (el("faAlign")) el("faAlign").value = state.align;
    if (el("faSide")) el("faSide").value = state.side;
    if (el("fhSide")) el("fhSide").value = state.holdSide || "call";
    setView(state.view);
    setRawVisible(state.rawVisible);
    paintRawAll();
    fillFolders();
    // Soft-discover local desk folders if available.
    await refreshFolders();
    const saved = rememberedPath();
    if (saved && el("faPath") && !el("faPath").value) el("faPath").value = saved;
    // Prefer restoring the saved live path on local desk.
    if (saved) {
      try {
        await useFolder(saved, { quiet: true });
        return;
      } catch (err) {
        state.error = String(err.message || err);
        paintWarn();
      }
    }
    if (state.dates.length) {
      fillDates();
      try {
        await loadMeta();
        await loadHoldMeta();
        if (state.view === "hold") await runHoldPath();
        else await runCompare();
      } catch (err) {
        state.error = String(err.message || err);
        state.holdError = state.error;
        paintWarn();
      }
    }
  }

  window.FlyLab = { mount };
})();
