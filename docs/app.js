/* Live loader for the screener dashboard.
 *
 * The page carries a build-time snapshot of one report. This script replaces it
 * with the newest report in RHoover13/pts-reports, so the same URL always shows
 * the latest night's run without rebuilding or redeploying.
 *
 * If the repo cannot be read (private, offline, rate-limited) the snapshot stays
 * on screen and the footer says so.
 */
(function () {
  "use strict";

  var OWNER = "RHoover13";
  var REPO = "pts-reports";
  var BRANCH = "main";
  var DIR = "reports";
  var LISTING =
    "https://api.github.com/repos/" + OWNER + "/" + REPO + "/contents/" + DIR +
    "?ref=" + BRANCH;

  /* ---------- money / number helpers (kept local to avoid name clashes) ---------- */

  function ptsMoney(s) {
    if (!s) return null;
    var t = String(s).replace(/[$,~]/g, "").trim();
    var m = /^(-?\d+(?:\.\d+)?)([BMK]?)/.exec(t);
    if (!m) return null;
    var mult = { "": 1, K: 1e3, M: 1e6, B: 1e9 }[m[2]];
    return parseFloat(m[1]) * mult;
  }

  function ptsNum(s) {
    if (s === undefined || s === null) return null;
    var t = String(s).replace(/[$,%]/g, "").trim();
    if (!t) return null;
    var v = parseFloat(t);
    return isNaN(v) ? null : v;
  }

  function cells(line) {
    return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map(function (c) {
      return c.trim();
    });
  }

  var isSep = function (row) {
    return row.every(function (c) { return /^:?-{2,}:?$/.test(c); });
  };

  /* ---------- markdown report -> dashboard data ---------- */

  function parseReport(md) {
    var lines = String(md).split(/\r?\n/);
    var title = (lines[0] || "").replace(/^#+\s*/, "").trim();
    var dateMatch = /(\d{4}-\d{2}-\d{2})/.exec(title);
    var meta = [];
    var notice = "";
    var funnel = [];
    var signals = [];
    var candidates = [];
    var filings = {};
    var section = "";
    var ticker = null;

    lines.forEach(function (line) {
      if (line.indexOf("## ") === 0) { section = line.slice(3).trim(); return; }
      if (line.indexOf("### ") === 0) {
        ticker = line.slice(4).trim();
        if (!filings[ticker]) filings[ticker] = [];
        return;
      }
      if (!meta.length && line.indexOf("Run ") === 0) {
        meta = line.split("·").map(function (p) { return p.trim().replace(/`/g, ""); })
          .filter(Boolean);
        return;
      }
      if (!notice && line && !/^[#|\-]/.test(line) && line.indexOf("Run ") !== 0) {
        notice = line.trim();
      }
      if (section === "Funnel" && line.indexOf("|") === 0) {
        var f = cells(line);
        if (f.length === 2 && /^\d+$/.test(f[1])) {
          funnel.push({ stage: f[0], count: parseInt(f[1], 10) });
        }
        return;
      }
      if (section === "Candidates" && line.indexOf("|") === 0) {
        var c = cells(line);
        if (c.length === 12 && /^\d+$/.test(c[0]) && !isSep(c)) {
          candidates.push({
            rank: parseInt(c[0], 10),
            ticker: c[1],
            score: ptsNum(c[2]),
            signals: c[3].split(",").map(function (s) { return s.trim(); }).filter(Boolean),
            close: ptsNum(c[4]),
            chg: ptsNum(c[5]),
            gap: ptsNum(c[6]),
            rvol: ptsNum(c[7]),
            rsi: ptsNum(c[8]),
            mcap: ptsMoney(c[9]),
            mcapLabel: c[9],
            earnings: c[10],
            insider: ptsMoney(c[11])
          });
        }
        return;
      }
      if (section === "Filings pulled" && ticker) {
        var m = /^-\s+\[(.+?)\]\((.+?)\)/.exec(line);
        if (m) filings[ticker].push({ label: m[1], url: m[2] });
      }
    });

    lines.forEach(function (line) {
      if (line.indexOf("Signal counts among filtered names:") === 0) {
        line.split(":", 2)[1].split(",").forEach(function (part) {
          var m = /^(\w+)\s+(\d+)$/.exec(part.trim());
          if (m) signals.push({ name: m[1], count: parseInt(m[2], 10) });
        });
      }
    });
    signals.sort(function (a, b) { return b.count - a.count; });
    candidates.sort(function (a, b) { return a.rank - b.rank; });

    return {
      title: title,
      date: dateMatch ? dateMatch[1] : "",
      meta: meta,
      notice: notice,
      sourceUrl: "https://github.com/" + OWNER + "/" + REPO + "/blob/" + BRANCH +
        "/" + DIR + "/" + (dateMatch ? dateMatch[1] : "") + ".md",
      funnel: funnel,
      signals: signals,
      candidates: candidates,
      filings: filings
    };
  }

  /* ---------- status line in the footer ---------- */

  function currentDate() {
    return (typeof DATA !== "undefined" && DATA && DATA["date"]) || "";
  }

  function status(text, warn) {
    var host = document.getElementById("foot-left");
    if (!host) return;
    var el = document.getElementById("live-status");
    if (!el) {
      el = document.createElement("span");
      el.id = "live-status";
      el.style.cssText =
        "margin-left:10px;padding:2px 8px;border-radius:99px;font-size:11px;" +
        "border:1px solid #22303f;color:#8b9aab;white-space:nowrap";
      host.appendChild(el);
    }
    el.textContent = text;
    el.style.color = warn ? "#f5b544" : "#3ddc97";
    el.style.borderColor = warn ? "rgba(245,181,68,.45)" : "rgba(61,220,151,.35)";
  }

  /* ---------- refresh from GitHub ---------- */

  function refresh() {
    fetch(LISTING, { headers: { Accept: "application/vnd.github+json" } })
      .then(function (res) {
        if (!res.ok) throw new Error("listing HTTP " + res.status);
        return res.json();
      })
      .then(function (items) {
        var reports = (items || [])
          .filter(function (f) {
            return f && /^\d{4}-\d{2}-\d{2}\.md$/.test(f.name);
          })
          .sort(function (a, b) { return b.name.localeCompare(a.name); });
        if (!reports.length) throw new Error("no reports found");
        var newest = reports[0];
        if (newest.name === currentDate() + ".md") {
          status("live · newest report " + currentDate());
          return;
        }
        return fetch(newest.download_url, { cache: "no-store" })
          .then(function (r) {
            if (!r.ok) throw new Error("report HTTP " + r.status);
            return r.text();
          })
          .then(function (md) {
            var next = parseReport(md);
            if (!next.candidates.length) throw new Error("report parsed empty");
            DATA = next;
            D.rows = next.candidates;
            D.filter = "all";
            D.q = "";
            D.selected = null;
            var box = document.getElementById("q");
            if (box) box.value = "";
            renderAll(next);
            status("live · newest report " + next.date);
          });
      })
      .catch(function (err) {
        status("snapshot " + currentDate() + " · live refresh unavailable", true);
        if (window.console) console.warn("[dashboard] live refresh:", err.message);
      });
  }

  /* exposed for tests/tools */
  window.PTSParse = parseReport;

  if (typeof document === "undefined") return;
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", refresh);
  } else {
    refresh();
  }
})();
