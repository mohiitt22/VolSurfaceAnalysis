(function (root) {
  "use strict";
  const greeks = ["delta", "gamma", "vega", "theta", "rho"];
  const fields = ["strike", "moneyness", "bid", "ask", "bid_size", "ask_size", "last", "theo",
    "iv", "volume", "open_interest", ...greeks];
  const finite = Number.isFinite;
  const number = value => value?.trim() && finite(Number(value)) ? Number(value) : null;
  const key = (side, strike) => side + ":" + strike;

  function records(text, separator) {
    const rows = [];
    let row = [], value = "", quoted = false;
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (char === '"' && quoted && text[i + 1] === '"') { value += '"'; i++; }
      else if (char === '"' && (quoted || !value)) quoted = !quoted;
      else if (char === separator && !quoted) { row.push(value); value = ""; }
      else if (char === "\n" && !quoted) {
        row.push(value.replace(/\r$/, ""));
        rows.push(row);
        row = []; value = "";
      } else value += char;
    }
    if (row.length || value) rows.push([...row, value.replace(/\r$/, "")]);
    return rows;
  }

  function snapshotRows(table, name) {
    const file = name.match(/(?:^|\/)(\d{2}|\d{4})-(\d\d)-(\d\d)[ T_](\d\d)[-:](\d\d)(?:[-:](\d\d))?\.[^.]+$/);
    if (!file) throw new Error("Snapshot filename needs a date and time, for example 26-12-04 13-30.csv");
    const [, year, month, day, hour, minute, second = "00"] = file;
    const stamp = (year.length === 2 ? "20" : "") + year + "-" + month + "-" + day + "T" + hour + ":" + minute + ":" + second;
    const bucket = name.split("/").find(part => /^\d+\s*DTE$/i.test(part)) || "";
    const [future, last, header, ...rows] = table;
    const names = header.map(label => label.trim().toLowerCase());
    const starts = names.flatMap((label, i) => label === "product" ? [i] : []);
    if (starts.length !== 2) throw new Error("Expected call and put column groups");
    const mapping = {option_type:"type", strike:"strike", bid:"bidprice", ask:"offerprice", bid_size:"bidquantity",
      ask_size:"offerquantity", theo:"theoretical", iv:"volatility", last:"lasttradeprice", volume:"volume",
      open_interest:"openinterest", delta:"delta", gamma:"gamma", vega:"vega", theta:"theta", source_option_contract:"contract code"};
    const output = [["scheduled_at","option_contract","futures_contract","forward","snapshot", ...Object.keys(mapping)]];
    for (const [group, start] of starts.entries()) {
      const headers = names.slice(start, starts[group + 1]);
      const indexes = Object.values(mapping).map(label => headers.indexOf(label));
      for (const row of rows) {
        const values = indexes.map(i => i < 0 ? "" : row[start + i] || "");
        if (!values.slice(2).some(value => number(value) !== null)) continue;
        const option = [bucket, row[start]].filter(Boolean).join(" · ");
        output.push([stamp, option, future[1], last[1], "1", ...values]);
      }
    }
    return output;
  }

  function parse(text, name) {
    const firstLine = text.split("\n", 1)[0];
    const table = records(text.replace(/^\uFEFF/, ""), firstLine.includes("\t") ? "\t" : ",");
    const [header, ...rows] = /^underlying future$/i.test(table[0]?.[0]?.trim()) ? snapshotRows(table, name) : table;
    const columns = new Map((header || []).map((field, index) => [field.trim().toLowerCase(), index]));
    const groups = new Map();
    if (!["option_type", "strike"].every(field => columns.has(field))) return [];
    for (const row of rows) {
      const get = field => row[columns.get(field)]?.trim() || "";
      const side = get("option_type").toUpperCase();
      const stamp = get("scheduled_at") || get("captured_at");
      const snapshot = get("snapshot") === "1";
      const time = Date.parse(snapshot ? stamp + "Z" : stamp);
      const strike = number(get("strike"));
      if (!["PUT", "CALL"].includes(side) || !(strike > 0) || !finite(time)) continue;
      const expiry = get("expiry");
      const futures = get("futures_contract");
      const option = get("option_contract") || get("source_option_contract").replace(/:[PC]:[^:]+$/i, "") || "Unidentified series";
      const series = JSON.stringify([option, futures, expiry]);
      const id = series + "@" + time;
      if (!groups.has(id)) {
        groups.set(id, { id, series, option, expiry, futures, stamp, time, snapshot,
          referenceKind: get("reference_kind"), contractCode: "",
          date: get("trading_date") || stamp.slice(0, 10), clock: stamp.slice(11, 16),
          forward: null, atm: null, name, priority: name.startsWith("hour/") ? 2 : name.startsWith("minute/") ? 0 : 1,
          rows: new Map() });
      }
      const capture = groups.get(id);
      capture.contractCode ||= get("source_option_contract").match(/XCME:O:[^:]+:\d{6}(?=:[CP]:)/i)?.[0] || "";
      capture.forward ??= number(get("forward"));
      capture.atm ??= number(get("atm_iv"));
      const quote = Object.fromEntries(fields.map(field => [field, number(get(field))]));
      quote.side = side;
      quote.status = get("quote_status");
      quote.mid = finite(quote.bid) && finite(quote.ask) && quote.bid >= 0 && quote.ask >= quote.bid && quote.ask > 0
        ? (quote.bid + quote.ask) / 2 : null;
      capture.rows.set(key(side, strike), quote);
    }
    return [...groups.values()].map(capture => {
      const rows = [...capture.rows.values()];
      const forwards = rows.filter(row => finite(row.moneyness)).map(row => row.strike * Math.exp(-row.moneyness)).sort((a, b) => a - b);
      capture.forward ??= forwards[Math.floor(forwards.length / 2)] ?? null;
      for (const row of rows) if (capture.forward > 0) row.moneyness ??= Math.log(row.strike / capture.forward);
      capture.sides = Object.fromEntries(["PUT", "CALL"].map(side => [side, rows.filter(row => row.side === side).sort((a, b) => a.strike - b.strike)]));
      return capture;
    });
  }

  function combine(files) {
    const unique = new Map();
    for (const capture of files.flat()) {
      const existing = unique.get(capture.id);
      if (!existing || existing.priority < capture.priority ||
          (existing.priority === capture.priority && existing.rows.size < capture.rows.size)) unique.set(capture.id, capture);
    }
    return [...unique.values()].sort((a, b) => a.time - b.time);
  }

  function interpolate(rows, target, x) {
    const points = rows.filter(row => row.iv > 0 && finite(x(row))).sort((a, b) => x(a) - x(b));
    if (!points.length || target == null || target < x(points[0]) || target > x(points.at(-1))) return null;
    let previous = points[0];
    for (const point of points) {
      if (x(point) === target) return point.iv;
      if (x(point) > target) return previous.iv + (point.iv - previous.iv) * (target - x(previous)) / (x(point) - x(previous));
      previous = point;
    }
    return null;
  }

  function wingRows(capture, side) {
    return capture.sides[side].filter(row => row.iv > 0 &&
      (!(capture.forward > 0) || (side === "PUT" ? row.strike <= capture.forward : row.strike >= capture.forward)));
  }

  function deltaIv(capture, side, target) {
    const sign = side === "PUT" ? -1 : 1;
    return interpolate(wingRows(capture, side), target, row =>
      row.delta * sign > 0 && row.delta * sign <= 1 ? row.delta * sign : null);
  }

  function smilePoints(capture, side, axis) {
    if (axis === "delta") {
      return Array.from({ length: 10 }, (_, i) => {
        const delta = (i + 1) * 5;
        return { x: side === "PUT" ? -delta : delta, iv: deltaIv(capture, side, delta / 100) };
      }).sort((a, b) => a.x - b.x);
    }
    if (!(capture.forward > 0)) return [];
    const atmStrike = Math.round(capture.forward / 50) * 50;
    return wingRows(capture, side).filter(row => {
      const offset = row.strike - atmStrike;
      return Math.abs(offset) <= 800 && offset % 50 === 0;
    }).map(row => ({
      x: axis === "atm" ? row.strike - atmStrike : axis === "strike" ? row.strike : 100 * Math.log(row.strike / capture.forward),
      iv: row.iv, strike: row.strike
    }));
  }

  function smile(capture, target) {
    if (!capture) return {};
    const { CALL, PUT } = capture.sides;
    const call = deltaIv(capture, "CALL", target);
    const put = deltaIv(capture, "PUT", target);
    const atm = capture.atm ?? interpolate([...CALL, ...PUT], 0, row => row.moneyness);
    return { atm, call, put,
      rr: finite(call) && finite(put) ? put - call : null,
      bf: [call, put, atm].every(finite) ? (call + put) / 2 - atm : null,
      putSkew: [put, atm].every(finite) ? put - atm : null,
      callSkew: [call, atm].every(finite) ? call - atm : null };
  }

  function price(capture, legs) {
    if (!capture || !legs.length || new Set(legs.map(leg => key(leg.side, leg.strike))).size !== legs.length) return null;
    const rows = legs.map(leg => capture.rows.get(key(leg.side, leg.strike)));
    if (rows.some(row => !row)) return null;
    const sum = field => rows.every(row => finite(row[field]))
      ? rows.reduce((total, row, i) => total + row[field] * legs[i].qty, 0) : null;
    const quoted = rows.every(row => finite(row.mid));
    const market = (buying) => quoted ? rows.reduce((total, row, i) => {
      const qty = legs[i].qty;
      const quote = (qty > 0) === buying ? row.ask : row.bid;
      return total + qty * quote;
    }, 0) : null;
    const bid = market(false), ask = market(true);
    return { ...Object.fromEntries(greeks.map(field => [field, sum(field)])),
      mid: sum("mid"), theo: sum("theo"), bid, ask,
      width: quoted ? ask - bid : null, rows };
  }

  function remap(capture, base, legs, mode) {
    if (mode === "strike" || !capture || capture.id === base.id) return legs;
    const mapped = legs.map(leg => {
      const anchor = base.rows.get(key(leg.side, leg.strike));
      if (!anchor || !finite(anchor.delta)) return null;
      const target = Math.abs(anchor.delta);
      const rows = capture.sides[leg.side].filter(row => finite(row.delta));
      const deltas = rows.map(row => Math.abs(row.delta));
      if (!deltas.length || target < Math.min(...deltas) || target > Math.max(...deltas)) return null;
      const [nearest] = rows.reduce(([best, gap], row) => {
        const distance = Math.abs(Math.abs(row.delta) - target);
        return distance < gap ? [row, distance] : [best, gap];
      }, [null, Infinity]);
      return { ...leg, strike: nearest.strike };
    });
    return mapped.includes(null) ? [] : mapped;
  }

  function stat(value, history) {
    const prior = history.filter(finite);
    const n = prior.length;
    const mean = n ? prior.reduce((a, b) => a + b, 0) / n : null;
    const sd = n > 1 ? Math.sqrt(prior.reduce((sum, item) => sum + (item - mean) ** 2, 0) / (n - 1)) : null;
    const tolerance = 1e-8;
    return { n, mean, sd,
      z: finite(value) && sd > tolerance ? (value - mean) / sd : null,
      percentile: finite(value) && n ? 100 * prior.reduce((sum, item) =>
        sum + (Math.abs(item - value) <= tolerance ? 0.5 : item < value ? 1 : 0), 0) / n : null };
  }

  function history(captures, base, mode) {
    const eligible = captures.filter(capture => capture.time < base.time || capture.id === base.id);
    if (mode === "all") return eligible;
    const daily = new Map();
    for (const capture of eligible) {
      if (mode === "clock" && capture.clock !== base.clock) continue;
      daily.set(capture.date, capture);
    }
    return [...daily.values()];
  }

  function structure(kind, side, strike, first, second, other) {
    const leg = (price, qty, option = side) => ({ side: option, strike: price, qty });
    const direction = side === "CALL" ? 1 : -1;
    if (kind === "single") return [leg(strike, 1)];
    if (kind === "vertical") return [leg(strike, 1), leg(strike + direction * first, -1)];
    if (kind === "rr") return [leg(other, 1, "PUT"), leg(strike, -1, "CALL")];
    if (kind === "strangle") return [leg(strike, 1, "CALL"), leg(other, 1, "PUT")];
    return [leg(strike - first, 1), leg(strike, -2), leg(strike + second, 1)];
  }

  root.ChainMath = { combine, greeks, history, key, parse, price, remap, smile, smilePoints, stat, structure };
})(globalThis);
