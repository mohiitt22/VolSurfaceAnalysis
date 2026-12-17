"use strict";

const M = ChainMath;
const $ = id => document.getElementById(id);
const finite = Number.isFinite;
const fmt = (value, places = 2) => finite(value) ? value.toLocaleString("en-GB", { minimumFractionDigits: places, maximumFractionDigits: places }) : "—";
const diff = (a, b) => finite(a) && finite(b) ? a - b : null;
const vol = value => finite(value) ? value * 100 : null;
const signed = value => finite(value) ? (value > 0 ? "+" : "") + fmt(value) : "—";
const color = value => value > 0 ? "up" : value < 0 ? "down" : "";
const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, char => ({"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"})[char]);
const greeks = M.greeks;
const smileFields = ["atm", "rr", "bf", "putSkew", "callSkew"];
const hues = ["#70e3c1", "#8abaff", "#ffbf7b", "#e4a6fb"];
const filePattern = /\.(csv|tsv|txt)$/i;
const dteBucket = item => item.snapshot ? item.option.match(/^\d+\s*DTE(?= · )/i)?.[0].replace(/\s/g, "").toUpperCase() : undefined;
const groupKey = item => dteBucket(item) || item.series;
const sameContract = (a, b) => a.contractCode && b.contractCode ? a.contractCode === b.contractCode : a.series === b.series;
const referenceLabel = item => item.snapshot && item.referenceKind !== "forward" ? "Futures last " : "Forward ";
let captures = [], seriesCaptures = [], current, compare, legs = [], custom = [];
let view = "market", activeSource = { kind: "local" }, loading = false, fileCache = new Map(), historyRows = [];
let archiveCaptures = [], liveCaptures = [], liveRun = null;
const localDesk = ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
const hostedDesk = location.origin === "https://mohiitt22.github.io";

function populate(id, entries, desired, fallback) {
  const element = $(id);
  const old = desired ?? element.value;
  element.replaceChildren(...entries.map(([value, label]) => new Option(label, value)));
  if (entries.some(([value]) => String(value) === String(old))) element.value = old;
  else if (fallback != null) element.value = fallback;
}

function notice(message) {
  $("notice").hidden = !message;
  $("notice").textContent = message || "";
}

async function directoryFiles(folder, parent = "") {
  const result = [];
  for await (const item of folder.values()) {
    if (item.kind === "directory" && ((!parent && (/^\d+\s*DTE$/i.test(item.name) || ["hour", "minute"].includes(item.name))) ||
        (/^\d{4}-\d{2}-\d{2}$/.test(item.name) && /^\d+\s*DTE$/i.test(folder.name)))) {
      result.push(...await directoryFiles(item, parent + item.name + "/"));
    } else if (item.kind === "file" && filePattern.test(item.name)) {
      const name = parent + item.name;
      try {
        const file = await item.getFile();
        result.push({ name, version: file.lastModified + ":" + file.size, read: () => file.text() });
      } catch (error) {
        result.push({ name, read: () => { throw error; } });
      }
    }
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

function entriesFromFiles(files, folderSelection) {
  return Array.from(files).flatMap(file => {
    if (!filePattern.test(file.name)) return [];
    const name = file.webkitRelativePath.split("/").slice(1).join("/") || file.name;
    if (folderSelection && name.includes("/") && !/^(?:(?:hour|minute)|(?:\d+\s*DTE\/)?\d{4}-\d{2}-\d{2})\/[^/]+$/i.test(name)) return [];
    return [{ name, version: file.lastModified + ":" + file.size, read: () => file.text() }];
  });
}

async function localFiles() {
  if (!["127.0.0.1", "localhost", "[::1]"].includes(location.hostname)) {
    throw new Error("Use Choose folder to connect your ES Data folder, or Open files to load specific exports.");
  }
  const endpoint = new URL("../_chain/", location.href);
  const response = await fetch(new URL("catalog", endpoint), { cache: "no-store" });
  if (!response.ok || !response.headers.get("Content-Type")?.includes("application/json")) {
    throw new Error("Choose a folder containing ES capture files, or open a CSV, TSV or pasted-text file.");
  }
  const catalog = await response.json();
  return { name: catalog.source, files: catalog.files.map(file => ({
    ...file, async read() {
      const url = new URL("file", endpoint);
      url.searchParams.set("name", file.name);
      const response = await fetch(url, { cache: "no-store" });
      if (!response.ok) throw new Error("Could not read " + file.name);
      return response.text();
    }
  })) };
}

function savedFolder(handle) {
  return new Promise(resolve => {
    if (!window.indexedDB) { resolve(null); return; }
    const request = indexedDB.open("volsurface-es-chain", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("settings");
    request.onerror = () => resolve(null);
    request.onsuccess = () => {
      const db = request.result;
      const transaction = db.transaction("settings", handle === undefined ? "readonly" : "readwrite");
      const store = transaction.objectStore("settings");
      const folderKey = ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname) ? "dte-preview-folder" : "folder";
      const entry = handle === undefined ? store.get(folderKey) : store.put(handle, folderKey);
      transaction.oncomplete = () => { db.close(); resolve(entry.result); };
      transaction.onabort = () => { db.close(); resolve(null); };
    };
  });
}

async function refresh({ selection = activeSource, reset = false, ask = false, background = false } = {}) {
  if (loading) return;
  loading = true;
  for (const id of ["refresh", "open", "files"]) $(id).disabled = true;
  if (!background) $("status").textContent = "Reading capture files…";
  try {
    let source = selection;
    if (selection.kind === "directory") {
      const directory = selection.handle;
      const access = ask ? await directory.requestPermission({ mode: "read" }) : await directory.queryPermission({ mode: "read" });
      if (access !== "granted") throw new Error("Folder access needs permission. Click Refresh files to reconnect, or Choose folder to select another folder.");
      source = { name: directory.name, files: await directoryFiles(directory) };
    }
    if (selection.kind === "local") source = await localFiles();
    const switching = selection !== activeSource;
    const reuseCache = !reset && !switching;
    const nextCache = new Map(), errors = [], skipped = new Map();
    const keyOf = (file, index) => selection.kind === "files" ? index : file.name;
    // Bound concurrent parsing so large minute archives do not all occupy memory as raw text.
    for (let i = 0; i < source.files.length; i += 3) {
      const batch = source.files.slice(i, i + 3);
      await Promise.all(batch.map(async (file, index) => {
        const cacheKey = keyOf(file, i + index);
        try {
          const cached = reuseCache ? fileCache.get(cacheKey) : null;
          const rows = cached && cached.version === file.version ? cached.rows : M.parse(await file.read(), file.name);
          nextCache.set(cacheKey, { version: file.version, rows });
          if (!rows.length && (selection.kind === "files" || !/\.txt$/i.test(file.name))) {
            const date = file.name.split("/").find(part => /^\d{4}-\d{2}-\d{2}$/.test(part));
            if (date) skipped.set(date, (skipped.get(date) || 0) + 1);
            else errors.push(file.name + " has no usable capture rows");
          }
        } catch (error) {
          errors.push(file.name + ": " + error.message);
          // A transient read failure must not remove the last usable version.
          if (reuseCache && fileCache.has(cacheKey)) nextCache.set(cacheKey, fileCache.get(cacheKey));
        }
      }));
    }
    const parsed = M.combine(source.files.map((file, index) => nextCache.get(keyOf(file, index))?.rows || []));
    const validDates = new Set(parsed.map(item => item.date));
    const skippedNotice = [...skipped].sort(([a], [b]) => a.localeCompare(b)).map(([date, count]) =>
      date + " · " + count + " " + (count === 1 ? "file" : "files") + " without usable quotes" +
      (validDates.has(date) ? "" : " · date skipped"));
    const issues = [...skippedNotice, ...errors.slice(0, 3)];
    if (errors.length > 3) issues.push("+" + (errors.length - 3) + " more file errors");
    if (!parsed.length) throw new Error(issues.join(" | ") || "No usable ES captures found in this folder or file selection.");
    const previousLatest = current?.live ? comparisonPool().findLast(item => !item.live) : null;
    archiveCaptures = parsed;
    captures = M.combine([archiveCaptures, liveCaptures]);
    fileCache = nextCache;
    selection.name = source.name;
    activeSource = selection;
    if (switching) savedFolder(selection.handle ?? null).catch(() => {});
    const retained = captures.find(item => item.id === current?.id);
    const newest = reset ? captures.at(-1) : retained || captures.at(-1);
    if (reset && newest.snapshot) $("sample").value = "all";
    populate("series", groupChoices(), groupKey(newest));
    const latest = newest.live && current?.live ? comparisonPool().findLast(item => !item.live) : null;
    updateDates(newest.date, newest.id, reset || newest.id !== current?.id, Boolean(latest && latest.id !== previousLatest?.id));
    updateLegs(reset);
    $("workspace").hidden = false;
    $("sourceHelp").textContent = {
      local: "Source: local server folder. Refresh files checks for new and updated files.",
      directory: "Source: connected folder. Refresh files checks for new and updated files.",
      folder: "Source: folder selection. Refresh files opens the picker so you can reselect the folder.",
      files: "Source: selected exports. Refresh files opens the picker so you can reselect the files."
    }[selection.kind];
    $("status").textContent = source.name + " · " + captures.length.toLocaleString("en-GB") + " captures · " +
      new Set(captures.map(item => item.date)).size + " dates · " + groupChoices().length + " DTE / series groups";
    notice(issues.join(" | "));
    render();
  } catch (error) {
    $("status").textContent = captures.length ? "Showing the last loaded captures from " + activeSource.name : "No capture data loaded";
    notice(error.message);
  } finally {
    loading = false;
    for (const id of ["refresh", "open", "files"]) $(id).disabled = false;
  }
}

const captureLabel = item => item.live ? item.stamp.slice(11, 19) + " UTC · Live Excel" :
  item.clock + " · " + (item.priority === 0 ? "minute archive" : item.priority === 2 ? "hourly" : "file");

function groupChoices() {
  const groups = [...new Map(captures.map(item => [groupKey(item), item])).values()].reverse();
  return groups.map(item => [groupKey(item), dteBucket(item) ||
    (groups.some(other => other !== item && other.option === item.option)
      ? [item.option, item.futures, item.expiry].filter(Boolean).join(" · ") : item.option)]);
}

function showLiveCaptures(preferLive) {
  captures = M.combine([archiveCaptures, liveCaptures]);
  if (!captures.length) {
    if (current?.live) current = null;
    $("workspace").hidden = true;
    return;
  }
  const group = current && groupKey(current);
  const latestLive = liveCaptures.findLast(item => groupKey(item) === group) || (!current && liveCaptures.at(-1));
  const selected = (preferLive && latestLive) || captures.find(item => item.id === current?.id) ||
    captures.findLast(item => groupKey(item) === group) || captures.at(-1);
  populate("series", groupChoices(), groupKey(selected));
  const enteringLive = selected.live && !current?.live;
  updateDates(selected.date, selected.id, !current, enteringLive);
  updateLegs(false);
  $("workspace").hidden = false;
  render();
}

function liveMessage(message) {
  $("liveStatus").hidden = false;
  $("liveStatus").textContent = message;
}

async function pollLive(run) {
  try {
    const endpoint = hostedDesk ? "http://127.0.0.1:8777/_chain/live" : new URL("../_chain/live", location.href);
    const response = await fetch(endpoint, {
      cache: "no-store", headers: { "X-ES-Live": "1" }, signal: run.controller.signal,
      ...(hostedDesk ? { targetAddressSpace: "loopback", credentials: "omit" } : {})
    });
    if (!response.ok) throw new Error("Live Excel endpoint unavailable. Check the local desk server.");
    const data = await response.json();
    if (!data.ok) throw new Error(data.error);
    const snapshots = data.files.flatMap(file => M.parse(file.text, file.name).map(item => ({
      ...item, id: item.id + "@live", priority: 3, live: true
    })));
    if (!snapshots.length) throw new Error("Excel returned no usable option quotes.");
    if (liveRun !== run) return;
    const follow = !current || current.live;
    liveCaptures = snapshots;
    showLiveCaptures(follow);
    if (current?.live && ["local", "directory"].includes(activeSource.kind) && !loading &&
        Date.now() - (run.archiveCheck || 0) >= 60_000) {
      run.archiveCheck = Date.now();
      await refresh({ background: true });
    }
    if (liveRun !== run) return;
    const buckets = [...new Set(snapshots.map(dteBucket).filter(Boolean))].join(", ");
    liveMessage("Excel read " + data.readAt.slice(11, 19) + " UTC · " + buckets +
      (data.notes.length ? " · " + data.notes.join(" | ") : ""));
  } catch (error) {
    if (liveRun === run) {
      const message = hostedDesk && error instanceof TypeError
        ? "Start the local ES desk server and allow loopback network access for this site in your browser."
        : error.message;
      liveMessage("Live Excel: " + message + (liveCaptures.length ? " Showing the last successful read." : ""));
    }
  } finally {
    if (liveRun === run) run.timer = setTimeout(() => pollLive(run), 15_000);
  }
}

$("liveToggle").hidden = !localDesk && !hostedDesk;
$("liveToggle").addEventListener("click", () => {
  if (liveRun) {
    clearTimeout(liveRun.timer);
    liveRun.controller.abort();
    liveRun = null;
    liveCaptures = [];
    showLiveCaptures(false);
    $("liveToggle").textContent = "Start Live";
    $("liveToggle").setAttribute("aria-pressed", "false");
    liveMessage("Live Excel stopped.");
    return;
  }
  liveRun = { controller: new AbortController() };
  $("liveToggle").textContent = "Stop Live";
  $("liveToggle").setAttribute("aria-pressed", "true");
  liveMessage("Reading Excel…");
  pollLive(liveRun);
});

function updateDates(date, id, resetCompare = true, followSaved = false) {
  seriesCaptures = captures.filter(item => groupKey(item) === $("series").value);
  const dates = [...new Set(seriesCaptures.map(item => item.date))].reverse();
  populate("date", dates.map(item => [item, item]), date, dates[0]);
  const options = seriesCaptures.filter(item => item.date === $("date").value);
  populate("capture", [...options].reverse().map(item => [item.id, captureLabel(item)]), id ?? "", options.at(-1)?.id);
  current = options.find(item => item.id === $("capture").value);
  const choices = groupChoices().filter(([id]) => id !== groupKey(current));
  populate("compareSeries", [["", dteBucket(current) ? "Same DTE" : "Same series"], ...choices], resetCompare ? "" : undefined, "");
  updateCompareDates(resetCompare, followSaved);
}

function comparisonPool() {
  const group = $("compareSeries").value || groupKey(current);
  return captures.filter(item => groupKey(item) === group &&
    (group === groupKey(current) ? item.time < current.time : item.time <= current.time));
}

function updateCompareDates(resetCompare, followSaved = false) {
  const pool = comparisonPool();
  const latestSaved = followSaved ? pool.findLast(item => !item.live) : null;
  const previous = [...new Set(pool.map(item => item.date))].reverse();
  const preferred = $("compareSeries").value ? previous[0] : previous.find(day => day < current.date) || previous[0];
  populate("priorDate", [["", "No comparison"], ...previous.map(item => [item, item])],
    latestSaved?.date ?? (resetCompare ? preferred || "" : undefined), preferred || "");
  updateCompare(resetCompare, latestSaved?.id);
}

function updateCompare(reset = true, id) {
  const options = comparisonPool().filter(item => item.date === $("priorDate").value);
  const sameTime = options.find(item => item.clock === current.clock);
  populate("priorCapture", [...options].reverse().map(item => [item.id, captureLabel(item)]),
    id ?? (reset ? "" : undefined), (sameTime || options.at(-1))?.id);
  $("priorCapture").disabled = !options.length;
  compare = options.find(item => item.id === $("priorCapture").value);
}

function table(id, headings, rows, empty = "No matching data.") {
  $(id).innerHTML = rows.length ? "<table><thead><tr>" + headings.map(label => "<th scope='col'>" + escapeHtml(label) + "</th>").join("") +
    "</tr></thead><tbody>" + rows.map(row => "<tr>" + row.map(cell => "<td>" + cell + "</td>").join("") + "</tr>").join("") +
    "</tbody></table>" : "<p>" + escapeHtml(empty) + "</p>";
}

function card(label, value, note = "", tone = "") {
  return "<div class='card'><span>" + escapeHtml(label) + "</span><strong>" + escapeHtml(value) + "</strong><span class='compare " +
    tone + "'>" + escapeHtml(note) + "</span></div>";
}

function labelFor(item) {
  return item.date + " " + item.clock;
}

function legend(id, series) {
  $(id).innerHTML = series.map(line => "<span><i style='background:" + line.color + "'></i>" + escapeHtml(line.name) + "</span>").join("");
}

function plot(id, series, { xFormat = fmt, yFormat = fmt, markers = [], xDomain, tickStep } = {}) {
  const canvas = $(id);
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const dpr = window.devicePixelRatio || 1;
  const W = rect.width, H = rect.height;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  const ctx = canvas.getContext("2d");
  ctx.scale(dpr, dpr);
  ctx.font = "12px Segoe UI, sans-serif";
  const points = series.flatMap(line => line.data).filter(point => finite(point.x) && finite(point.y));
  ctx.fillStyle = "#a9bbcc";
  if (!points.length) {
    ctx.fillText("No observations for this selection.", 15, 26);
    canvas.onpointermove = null;
    canvas.title = "";
    return;
  }
  const [x0, x1] = xDomain || [Math.min(...points.map(point => point.x)), Math.max(...points.map(point => point.x))];
  const low = Math.min(...points.map(point => point.y)), high = Math.max(...points.map(point => point.y));
  const pad = (high - low) * .085 || Math.abs(high) * .05 || .1;
  const y0 = low - pad, y1 = high + pad;
  const left = 65, right = W - 20, top = 14, bottom = H - 32;
  const X = x => x1 === x0 ? (left + right) / 2 : left + (x - x0) / (x1 - x0) * (right - left);
  const Y = y => bottom - (y - y0) / (y1 - y0) * (bottom - top);
  for (let i = 0; i <= 5; i++) {
    const value = y0 + (y1 - y0) * i / 5;
    const y = Y(value);
    ctx.strokeStyle = "#2a3c51";
    ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(right, y); ctx.stroke();
    ctx.textAlign = "right"; ctx.fillStyle = "#a9bbcc";
    ctx.fillText(yFormat(value), left - 8, y + 4);
  }
  const ticks = x0 === x1 ? 0 : xDomain ? (W < 500 ? 4 : 8) : W < 500 ? 3 : 5;
  const step = tickStep && (W < 900 ? tickStep * 2 : tickStep);
  const tickValues = step
    ? Array.from({ length: Math.floor((x1 - x0) / step) + 1 }, (_, i) => x0 + i * step)
    : Array.from({ length: ticks + 1 }, (_, i) => x0 + (x1 - x0) * i / (ticks || 1));
  for (const x of tickValues) {
    ctx.textAlign = x === x0 && x !== x1 ? "left" : x === x1 && x !== x0 ? "right" : "center";
    ctx.fillText(xFormat(x), X(x), H - 9);
  }
  for (const marker of markers) {
    if (marker.x < x0 || marker.x > x1) continue;
    ctx.strokeStyle = marker.color;
    ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(X(marker.x), top); ctx.lineTo(X(marker.x), bottom); ctx.stroke();
    ctx.setLineDash([]);
  }
  for (const line of series) {
    let move = true;
    ctx.strokeStyle = line.color; ctx.lineWidth = 2;
    ctx.setLineDash(line.dash ? [4, 5] : []);
    ctx.beginPath();
    for (const point of line.data) {
      if (!finite(point.y) || !finite(point.x)) { move = true; continue; }
      if (move) ctx.moveTo(X(point.x), Y(point.y));
      else ctx.lineTo(X(point.x), Y(point.y));
      move = false;
    }
    ctx.stroke(); ctx.setLineDash([]); ctx.fillStyle = line.color;
    const shown = line.data.length <= 110 ? line.data : line.data.slice(-1);
    for (const point of shown) if (finite(point.x) && finite(point.y)) {
      ctx.beginPath(); ctx.arc(X(point.x), Y(point.y), 2.3, 0, 2 * Math.PI); ctx.fill();
    }
  }
  canvas.onpointermove = event => {
    const [point] = points.reduce(([best, distance], item) => {
      const gap = Math.hypot(X(item.x) - event.offsetX, Y(item.y) - event.offsetY);
      return gap < distance ? [item, gap] : [best, distance];
    }, [null, 40]);
    canvas.title = point ? point.label + " · " + yFormat(point.y) : "";
  };
}

function market() {
  const target = Number($("wingDelta").value), deltaLabel = target * 100 + "Δ";
  const fields = [["atm", "ATM IV"], ["rr", deltaLabel + " risk reversal"], ["bf", deltaLabel + " curvature"],
    ["putSkew", deltaLabel + " put skew"], ["callSkew", deltaLabel + " call skew"]];
  const a = M.smile(current, target), b = M.smile(compare, target);
  $("metrics").innerHTML = fields.map(([field, label]) => {
    const change = vol(diff(a[field], b[field]));
    return card(label, fmt(vol(a[field])) + (finite(a[field]) ? field === "atm" ? "%" : " vp" : ""),
      compare ? "Prior " + fmt(vol(b[field])) + " · Δ " + signed(change) : "", color(change));
  }).join("");
  const axis = $("axis").value;
  const lines = [current, compare].filter(Boolean).flatMap((item, index) => ["PUT", "CALL"].map(side => ({
    name: (index ? "Compare " : "Current ") + side.toLowerCase(),
    color: hues[index + (side === "CALL" ? 2 : 0)], dash: Boolean(index),
    data: M.smilePoints(item, side, axis).map(point => ({
      x: point.x, y: vol(point.iv),
      label: labelFor(item) + " · " + side + " " + (axis === "delta" ? Math.abs(point.x) + "Δ" : fmt(point.strike, 0))
    }))
  }))).filter(line => line.data.some(point => finite(point.y)));
  $("smileRange").textContent = axis === "delta"
    ? "5Δ to 50Δ in 5Δ steps. IV is interpolated between available quotes."
    : "Listed 50-point strikes within ±800 points of each capture’s ATM, rounded to the nearest 50.";
  const xFormat = axis === "delta" ? value => fmt(value, 1).replace(/\.0$/, "") + "Δ" :
    axis === "moneyness" ? value => fmt(value, 1) + "%" :
    axis === "atm" ? value => (value > 0 ? "+" : "") + fmt(value, 0) : value => fmt(value, 0);
  plot("smileChart", lines, { xFormat, xDomain: axis === "atm" ? [-800, 800] : axis === "delta" ? [-50, 50] : undefined,
    tickStep: axis === "delta" ? 5 : undefined,
    yFormat: value => fmt(value, 1) + "%", markers: axis === "atm" || axis === "moneyness" ? [{x: 0, color: "#627c94"}] : [] });
  legend("smileLegend", lines);
  const sideFilter = $("chainSide").value;
  if (view !== "market") return;
  const rows = [...current.rows.values()].filter(row => sideFilter === "all" || row.side === sideFilter)
    .sort((a, b) => a.strike - b.strike || a.side.localeCompare(b.side)).map(row => {
      const prior = compare?.rows.get(M.key(row.side, row.strike));
      return [row.side, fmt(row.strike, 2), fmt(row.bid), fmt(row.ask), fmt(row.mid), fmt(prior?.mid),
        signed(diff(row.mid, prior?.mid)), fmt(row.last), fmt(row.theo), fmt(vol(row.iv)), signed(vol(diff(row.iv, prior?.iv))),
        ...greeks.map(field => fmt(row[field], field === "gamma" ? 6 : 3)),
        ...["bid_size", "ask_size", "volume", "open_interest"].map(field => fmt(row[field], 0)), escapeHtml(row.status || "—")];
    });
  table("chainTable", ["Side", "Strike", "Bid", "Ask", "Mid", "Prior mid", "Δ mid", "Last", "Theo", "IV %", "Δ IV vp",
    "Delta", "Gamma", "Vega", "Theta", "Rho", "Bid size", "Ask size", "Volume", "Open interest", "Quote status"], rows);
}

function closest(rows, target) {
  const known = rows.filter(row => finite(row.delta));
  return known.reduce((best, row) => !best || Math.abs(Math.abs(row.delta) - target) < Math.abs(Math.abs(best.delta) - target)
    ? row : best, null);
}

function strikeEntries(side) {
  return current.sides[side].map(row => [row.strike, fmt(row.strike, Number.isInteger(row.strike) ? 0 : 2) +
    (finite(row.delta) ? " · " + fmt(vol(row.delta), 1) + "Δ" : "")]);
}

function byAnchor(kind, side, strike, other) {
  if (!finite(strike) || strike <= 0) return [];
  const first = Number($("width").value), second = Number($("right").value);
  if (["fly", "deep", "vertical"].includes(kind) && !(first > 0)) return [];
  if (["fly", "deep"].includes(kind) && !(second > 0)) return [];
  if (["rr", "strangle"].includes(kind) && !(other > 0)) return [];
  return M.structure(kind, side, strike, first, second, other);
}

function deepEnough(candidate) {
  const cap = Number($("deep").value) / 100;
  return candidate.length === 3 && candidate.every(leg => {
    const delta = current.rows.get(M.key(leg.side, leg.strike))?.delta;
    return finite(delta) && Math.abs(delta) <= cap;
  });
}

function updateLegs(resetAnchor = false) {
  const fly = ["fly", "deep"].includes($("kind").value);
  if (fly) $("match").value = "strike";
  $("match").disabled = fly;
  const kind = $("kind").value, mixed = ["rr", "strangle"].includes(kind), built = kind !== "custom";
  const side = mixed ? "CALL" : $("side").value;
  $("sideField").hidden = !built || mixed;
  $("strikeField").hidden = !built;
  $("otherField").hidden = !mixed;
  $("widthField").hidden = !["vertical", "fly", "deep"].includes(kind);
  $("rightField").hidden = !["fly", "deep"].includes(kind);
  $("deepField").hidden = kind !== "deep";
  $("legEditor").hidden = built;
  $("strikeLabel").textContent = kind === "rr" ? "Short call strike" : mixed ? "Call strike" :
    ["fly", "deep"].includes(kind) ? "Body strike" : "Long strike";
  $("otherLabel").textContent = kind === "rr" ? "Long put strike" : "Put strike";
  $("widthField").firstChild.textContent = kind === "vertical" ? "Vertical width" : "Lower wing width";
  if (!built) {
    if (!custom.length) custom = [
      { side: "PUT", strike: closest(current.sides.PUT, .25)?.strike, qty: 1 },
      { side: "CALL", strike: closest(current.sides.CALL, .25)?.strike, qty: -1 }
    ];
    drawCustom();
    const compact = new Map();
    for (const leg of custom) {
      const id = M.key(leg.side, leg.strike);
      compact.set(id, { ...leg, qty: (compact.get(id)?.qty || 0) + leg.qty });
    }
    legs = [...compact.values()].filter(leg => leg.qty && Number.isInteger(leg.qty));
    return;
  }
  const other = closest(current.sides.PUT, .25);
  populate("other", strikeEntries("PUT"), undefined, other?.strike);
  const options = strikeEntries(side).filter(([strike]) => kind !== "deep" || deepEnough(byAnchor(kind, side, strike, Number($("other").value))));
  const available = current.sides[side].filter(row => options.some(([strike]) => strike === row.strike));
  const complete = available.filter(row => M.price(current, byAnchor(kind, side, row.strike, Number($("other").value)))?.mid != null);
  const target = kind === "deep" ? Number($("deep").value) / 200 : .25;
  const anchor = closest(complete.length ? complete : available, target)?.strike ?? options[0]?.[0];
  populate("strike", options, resetAnchor ? "" : undefined, anchor);
  legs = byAnchor(kind, side, Number($("strike").value), Number($("other").value));
}

function drawCustom() {
  $("legEditor").innerHTML = custom.map((leg, index) => `<div class="custom-row">
    <label>Side<select data-leg="${index}" data-field="side"><option ${leg.side === "PUT" ? "selected" : ""}>PUT</option><option ${leg.side === "CALL" ? "selected" : ""}>CALL</option></select></label>
    <label>Strike<select data-leg="${index}" data-field="strike">
      ${current.sides[leg.side].some(row => row.strike === leg.strike) ? "" : '<option selected value="">Unavailable</option>'}
      ${strikeEntries(leg.side).map(([strike, label]) => `<option value="${strike}" ${strike === leg.strike ? "selected" : ""}>${escapeHtml(label)}</option>`).join("")}
    </select></label>
    <label>Quantity<input data-leg="${index}" data-field="qty" type="number" step="1" value="${leg.qty}"></label>
    <button data-remove="${index}" ${custom.length === 1 ? "disabled" : ""}>Remove leg</button>
  </div>`).join("") + '<button id="addLeg"' + (custom.length >= 6 ? " disabled" : "") + '>Add leg</button>';
}

function priced(item, selection = legs) {
  if (!item) return { mapped: [], result: null };
  const mapped = M.remap(item, current, selection, $("match").value);
  return { mapped, result: M.price(item, mapped) };
}

const describe = selection => selection.map(leg => (leg.qty > 0 ? "+" : "") + leg.qty + " " + leg.side + " " + fmt(leg.strike, Number.isInteger(leg.strike) ? 0 : 2)).join(" / ");
const precision = field => field === "gamma" ? 6 : greeks.includes(field) ? 3 : 2;

function structures() {
  const a = priced(current), b = priced(compare);
  const kind = $("kind").value;
  $("legsSummary").textContent = legs.length ? describe(legs) : kind === "deep"
    ? "No listed fly meets the width and delta limit on every leg." : "Select listed legs to price this structure.";
  const fields = ["bid", "ask", "mid", "width", "theo", ...greeks];
  const row = (label, entry) => [escapeHtml(label), escapeHtml(describe(entry.mapped) || "—"),
    ...fields.map(field => fmt(entry.result?.[field], precision(field)))];
  const summary = [row("Current · " + labelFor(current), a)];
  if (compare) summary.push(row("Compare · " + labelFor(compare), b), ["Change", "—", ...fields.map(field =>
    fmt(diff(a.result?.[field], b.result?.[field]), precision(field)))]);
  table("structureTable", ["Capture", "Legs", "Synth. bid", "Synth. ask", "Mid", "Width", "Theo", "Delta", "Gamma", "Vega", "Theta", "Rho"], summary);
  if (view !== "structures") return;
  $("scanSample").textContent = "Premium ranking uses " + $("sample").selectedOptions[0].text.toLowerCase() + ".";
  if (kind === "custom") {
    table("scanner", [], [], "Custom combinations are priced in the builder. Choose a preset to scan listed strikes.");
    return;
  }
  const history = selectedHistory().filter(item => item.time < current.time);
  const side = ["rr", "strangle"].includes(kind) ? "CALL" : $("side").value;
  const anchorRows = current.sides[side];
  const other = Number($("other").value);
  const candidates = [];
  for (const anchor of anchorRows) {
    const selection = byAnchor(kind, side, anchor.strike, other);
    if (kind === "deep" && !deepEnough(selection)) continue;
    const a = priced(current, selection).result;
    if (!a) continue;
    const b = priced(compare, selection).result;
    const stats = M.stat(a.mid, history.map(item => priced(item, selection).result?.mid));
    candidates.push({ anchor, a, b, ...stats });
  }
  const sorting = { zlo: item => item.z, zhi: item => finite(item.z) ? -item.z : null,
    pct: item => item.percentile, width: item => item.a.width, strike: item => item.anchor.strike }[$("sort").value];
  candidates.sort((a, b) => (sorting(a) ?? Infinity) - (sorting(b) ?? Infinity) || a.anchor.strike - b.anchor.strike);
  table("scanner", ["Anchor strike", "Anchor Δ", "Bid", "Ask", "Mid", "Width", "Prior mid", "Δ mid", "Z", "Percentile", "Prior n",
    "Delta", "Gamma", "Vega", "Theta", "Rho"], candidates.map(({ anchor, a, b, z, percentile, n }) => [
    '<button data-strike="' + anchor.strike + '">' + fmt(anchor.strike, 2) + "</button>", fmt(anchor.delta, 3),
    fmt(a.bid), fmt(a.ask), fmt(a.mid), fmt(a.width), fmt(b?.mid), signed(diff(a.mid, b?.mid)), fmt(z),
    finite(percentile) ? fmt(percentile, 0) + "%" : "—", n, ...greeks.map(field => fmt(a[field], precision(field)))
  ]), "No listed structure matches these settings.");
}

function selectedHistory() {
  return M.history(seriesCaptures, current, $("sample").value);
}

function historical() {
  const metric = $("metric").value, isSmile = smileFields.includes(metric);
  const wing = Number($("wingDelta").value);
  const overlay = $("secondary").value;
  const metricLabel = $("metric").selectedOptions[0].text;
  const callAnchor = closest(current.sides.CALL, wing), putAnchor = closest(current.sides.PUT, wing);
  const single = row => row ? [{ strike: row.strike, side: row.side, qty: 1 }] : [];
  const call = single(callAnchor), put = single(putAnchor);
  const allowOverlay = ["mid", "bid", "ask", "theo"].includes(metric);
  $("secondary").disabled = !allowOverlay;
  const valueFor = item => isSmile ? vol(M.smile(item, wing)[metric]) : priced(item).result?.[metric];
  const rows = selectedHistory().map(item => ({
    item, value: valueFor(item),
    call: priced(item, call).result?.mid,
    put: priced(item, put).result?.mid
  }));
  const prior = rows.filter(row => row.item.time < current.time);
  const value = rows.at(-1)?.value;
  const stats = M.stat(value, prior.map(row => row.value));
  const compareValue = compare ? valueFor(compare) : null;
  const change = diff(value, compareValue);
  $("historyDescription").textContent = isSmile ? current.option + " · " + wing * 100 + "Δ smile measure" :
    (describe(legs) || "Choose a structure in the builder.") + " · " + $("match").selectedOptions[0].text;
  $("historyStats").innerHTML = [
    card(metricLabel, fmt(value, precision(metric)), compare ? "Compare " + fmt(compareValue, precision(metric)) : ""),
    card("Change vs compare", fmt(change, precision(metric)), compare ? labelFor(compare) : "", color(change)),
    card("Historical z-score", fmt(stats.z), stats.n < 2 ? "Needs two prior values for z" : "Prior mean " + fmt(stats.mean, precision(metric))),
    card("Historical percentile", finite(stats.percentile) ? fmt(stats.percentile, 1) + "%" : "—", stats.n + " prior observations")
  ].join("");
  const callLabel = callAnchor ? "Naked call " + callAnchor.strike : "Naked call";
  const putLabel = putAnchor ? "Naked put " + putAnchor.strike : "Naked put";
  const series = [{ name: metricLabel, key: "value", color: hues[0] }];
  if (allowOverlay && ["call", "both"].includes(overlay)) series.push({ name: callLabel, key: "call", color: hues[2] });
  if (allowOverlay && ["put", "both"].includes(overlay)) series.push({ name: putLabel, key: "put", color: hues[3] });
  const lines = series.map(line => ({ ...line, data: rows.map(row => ({
    x: row.item.time, y: row[line.key], label: labelFor(row.item) + " · " + row.item.option + " · " + line.name
  })) }));
  const rolls = rows.filter((row, index) => index > 0 && !sameContract(row.item, rows[index - 1].item));
  const markers = rolls.map(row => ({ x: row.item.time, color: hues[2] }));
  if (compare) markers.push({ x: compare.time, color: hues[1] });
  const showTime = $("sample").value === "all";
  const timeZone = current.snapshot ? "UTC" : "America/Chicago";
  const timeFormat = new Intl.DateTimeFormat("en-GB", { timeZone, month: "short", day: "numeric" });
  const oneDate = rows[0]?.item.date === rows.at(-1)?.item.date;
  const clockFormat = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" });
  plot("historyChart", lines, { xFormat: x => (showTime && oneDate ? clockFormat : timeFormat).format(x),
    yFormat: value => fmt(value, precision(metric)), markers });
  legend("historyLegend", [...lines, ...(rolls.length ? [{ color: hues[2], name: "Contract change" }] : []),
    ...(compare ? [{ color: hues[1], name: "Compare · " + labelFor(compare) }] : [])]);
  // Each historical row is scored using only the sampled observations before it.
  const seen = { value: [], call: [], put: [] };
  historyRows = rows.map((row, index) => {
    const metrics = ["value", "call", "put"].flatMap(field => {
      const rank = M.stat(row[field], seen[field]);
      if (finite(row[field])) seen[field].push(row[field]);
      return [row[field] ?? null, rank.z, rank.percentile, rank.n];
    });
    const rolled = index > 0 && !sameContract(row.item, rows[index - 1].item);
    return [row.item.date, row.item.clock, row.item.option, rolled ? "Contract change" : "", ...metrics];
  }).reverse();
  const headings = ["Date", "Capture", "Contract", "Change", metricLabel, "Z", "Percentile", "Prior n", callLabel, "Call z", "Call percentile", "Call prior n",
    putLabel, "Put z", "Put percentile", "Put prior n"];
  $("download").dataset.headings = JSON.stringify(headings);
  table("historyTable", headings, historyRows.map(([date, clock, contract, change, ...values]) => [date, clock, escapeHtml(contract), change,
    ...values.map((item, index) => index % 4 === 2 ? finite(item) ? fmt(item, 1) + "%" : "—"
      : index % 4 === 3 ? item : fmt(item, index === 0 ? precision(metric) : 2))]));
}

function render() {
  if (!current) return;
  const offset = current.stamp.match(/([+-]\d\d:\d\d|Z)$/)?.[0];
  const a = [labelFor(current) + (offset ? " UTC" + offset.replace("Z", "+00:00") : ""), current.option, current.futures,
    referenceLabel(current) + fmt(current.forward), current.expiry ? "Expiry " + current.expiry : "Exact expiry unavailable", current.rows.size + " quotes"].filter(Boolean);
  if (current.live) a.unshift("Live Excel · " + current.stamp.slice(11, 19) + " UTC");
  if (compare) a.push("Compare " + compare.option + " · " + labelFor(compare) + " · " + referenceLabel(compare) + fmt(compare.forward));
  $("context").textContent = a.join(" · ");
  $("comparisonHelp").textContent = compare
    ? (sameContract(compare, current) ? "Same contract" : "Different contracts") : "";
  if (view === "market" || view === "both") market();
  if (view === "structures" || view === "both") structures();
  if (view === "history" || view === "both") historical();
}

function setView(next) {
  view = next;
  $("viewGrid").classList.toggle("both", view === "both");
  for (const name of ["market", "structures", "history"]) $(name).hidden = name !== view && view !== "both";
  for (const button of document.querySelectorAll("[data-view]")) button.setAttribute("aria-pressed", button.dataset.view === view);
  render();
}

function changeCapture() {
  updateLegs();
  render();
}

document.querySelector(".tabs").addEventListener("click", event => {
  if (event.target.dataset.view) setView(event.target.dataset.view);
});
$("series").addEventListener("change", () => { updateDates(""); changeCapture(); });
$("date").addEventListener("change", () => {
  const wasLive = current?.live;
  updateDates($("date").value, undefined, false);
  if (current?.live && !wasLive) updateCompareDates(false, true);
  changeCapture();
});
$("capture").addEventListener("change", () => {
  const selected = captures.find(item => item.id === $("capture").value);
  updateDates($("date").value, $("capture").value, false, Boolean(selected?.live && !current?.live));
  changeCapture();
});
$("priorDate").addEventListener("change", () => { updateCompare(); render(); });
$("compareSeries").addEventListener("change", () => { updateCompareDates(true); render(); });
$("priorCapture").addEventListener("change", () => { updateCompare(false); render(); });
for (const id of ["wingDelta", "axis", "chainSide", "match", "sort", "sample", "metric", "secondary"]) $(id).addEventListener("change", render);
for (const id of ["kind", "side", "strike", "other", "width", "right", "deep"]) $(id).addEventListener("change", () => {
  updateLegs(["kind", "side", "deep"].includes(id));
  render();
});
$("scanner").addEventListener("click", event => {
  if (!event.target.dataset.strike) return;
  $("strike").value = event.target.dataset.strike;
  changeCapture();
});
$("legEditor").addEventListener("change", event => {
  const { leg, field } = event.target.dataset;
  if (leg === undefined) return;
  const entry = custom[Number(leg)];
  entry[field] = field === "side" ? event.target.value : Number(event.target.value);
  if (field === "side") entry.strike = closest(current.sides[entry.side], .25)?.strike;
  changeCapture();
});
$("legEditor").addEventListener("click", event => {
  if (event.target.dataset.remove !== undefined && custom.length > 1) custom.splice(Number(event.target.dataset.remove), 1);
  else if (event.target.id === "addLeg" && custom.length < 6) custom.push({ side: "PUT", strike: closest(current.sides.PUT, .15)?.strike, qty: 1 });
  else return;
  changeCapture();
});
$("download").addEventListener("click", () => {
  const headers = JSON.parse($("download").dataset.headings);
  const csv = [headers, ...historyRows].map(row => row.map(value => value == null ? "" : '"' + String(value).replace(/"/g, '""') + '"').join(",")).join("\r\n");
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
  link.download = "es-options-history-" + current.date + ".csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
});
$("open").addEventListener("click", async () => {
  if (loading) return;
  if (!window.showDirectoryPicker) { $("folder").click(); return; }
  try {
    const handle = await window.showDirectoryPicker({ mode: "read", id: "es-capture-folder" });
    await refresh({ selection: { kind: "directory", handle, name: handle.name }, reset: true });
  } catch (error) {
    if (error.name === "SecurityError" || error.name === "NotAllowedError") $("folder").click();
    else if (error.name !== "AbortError") notice(error.message);
  }
});
let refreshPicker = null;
for (const id of ["files", "folder"]) {
  $(id).addEventListener("cancel", () => { refreshPicker = null; });
  $(id).addEventListener("change", event => {
    const files = event.target.files;
    const reselecting = refreshPicker === id;
    refreshPicker = null;
    if (!files.length) return;
    const selection = { kind: id, name: id === "folder" ? files[0].webkitRelativePath.split("/")[0] : "Selected files", files: entriesFromFiles(files, id === "folder") };
    event.target.value = "";
    refresh({ selection, reset: !reselecting });
  });
}
$("refresh").addEventListener("click", () => {
  if (activeSource.kind === "folder" || activeSource.kind === "files") {
    refreshPicker = activeSource.kind;
    $(activeSource.kind).click();
    return;
  }
  refresh({ ask: activeSource.kind === "directory" });
});
let resizeFrame;
window.addEventListener("resize", () => {
  cancelAnimationFrame(resizeFrame);
  resizeFrame = requestAnimationFrame(render);
});

savedFolder().then(handle => {
  if (handle) activeSource = { kind: "directory", handle, name: handle.name };
  return refresh({ reset: true });
}).catch(error => notice(error.message));
