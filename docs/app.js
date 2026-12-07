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

    var analyst = { summary: "", flagged: [], companies: [] };
    var company = null;
    var mode = "";
    var inDetails = false;

    /* a claim like "text ([10-Q 2026-12-04, MD&A](https://...))" */
    function linkItem(text) {
      var m = /^(.*?)\s*\(\[(.+?)\]\((.+?)\)\)\s*$/.exec(text);
      if (m) return { text: m[1], ref: m[2], url: m[3] };
      return { text: text, ref: "", url: "" };
    }

    function analystLine(raw) {
      var t = raw.trim();
      if (inDetails) {
        if (t === "</details>") inDetails = false;
        else if (company && t.indexOf("- ") === 0) company.removed.push(t.slice(2).trim());
        return;
      }
      if (t.indexOf("<details") === 0) { inDetails = true; return; }
      if (!company) {
        if (t.indexOf("Red flags raised for:") === 0) {
          analyst.flagged = t.slice(21).split(",").map(function (s) { return s.trim(); })
            .filter(Boolean);
        } else if (t && !analyst.summary) {
          analyst.summary = t;
        }
        return;
      }
      if (t.indexOf("Validation:") === 0 || t.indexOf("- Validation:") === 0) {
        company.validation = t.replace(/^-?\s*Validation:\s*/, "");
        return;
      }
      var rf = /^- \*\*Red flag \((\w+)\):\s*(.+?)\*\*\s*(.*)$/.exec(t);
      if (rf) {
        company.redFlags.push({ severity: rf[1], name: rf[2], text: rf[3], claims: [] });
        mode = "flag";
        return;
      }
      var kb = /^- \*\*(.+?):\*\*\s*(.*)$/.exec(t);
      if (kb) {
        var label = kb[1].trim(), body = kb[2].trim();
        if (label === "Key facts") { mode = "facts"; return; }
        if (label === "Open questions") { company.openQuestions = body; mode = "open"; return; }
        company.fields.push({ label: label, text: body });
        mode = "field";
        return;
      }
      if (t.indexOf("- ") === 0) {
        var item = t.slice(2).trim();
        if (mode === "facts") company.facts.push(linkItem(item));
        else if (mode === "flag" && company.redFlags.length)
          company.redFlags[company.redFlags.length - 1].claims.push(linkItem(item));
        else if (mode === "open")
          company.openQuestions += (company.openQuestions ? " " : "") + item;
        else if (mode === "field" && company.fields.length)
          company.fields[company.fields.length - 1].text += " " + item;
        return;
      }
      if (t) company.blurb = company.blurb ? company.blurb + " " + t : t;
    }

    lines.forEach(function (line) {
      if (line.indexOf("## ") === 0) { section = line.slice(3).trim(); ticker = null; return; }
      if (line.indexOf("### ") === 0) {
        var heading = line.slice(4).trim();
        if (section === "Filings analyst") {
          var found = /^(\d+)\.\s*(\S+)/.exec(heading);
          company = found ? {
            rank: parseInt(found[1], 10), ticker: found[2], blurb: "", fields: [],
            redFlags: [], facts: [], openQuestions: "", validation: "", removed: []
          } : null;
          if (company) analyst.companies.push(company);
          mode = "";
          return;
        }
        if (section === "Filings pulled") {
          ticker = heading;
          if (!filings[ticker]) filings[ticker] = [];
        }
        return;
      }
      if (section === "Filings analyst") { analystLine(line); return; }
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
      filings: filings,
      analyst: analyst
    };
  }

  /* ---------- filings analyst section ----------
   * Pages committed before the section existed carry no markup for it, so the
   * section and its styles are added here in that case. Newer pages ship both
   * and render the section themselves; this leaves them untouched.
   */

  var AN_STYLE =
    ".an-grid{display:grid;gap:10px}" +
    ".an{background:#141d29;border:1px solid #1e2b3a;border-radius:10px}" +
    ".an>summary{list-style:none;cursor:pointer;display:flex;align-items:center;gap:10px;" +
    "flex-wrap:wrap;padding:12px 14px}" +
    ".an>summary::-webkit-details-marker{display:none}" +
    ".an>summary:hover{background:#182231}" +
    ".an[open]>summary{border-bottom:1px solid #1e2b3a;background:#182231;" +
    "border-radius:10px 10px 0 0}" +
    ".an>summary .rank{font-size:11px;color:#61707f}" +
    ".an>summary .tk{font-size:14px;font-weight:600;font-family:ui-monospace,Menlo,monospace}" +
    ".an-tags{margin-left:auto;display:flex;gap:5px;flex-wrap:wrap;align-items:center}" +
    ".an .body{padding:13px 15px 15px;display:grid;gap:11px}" +
    ".an .blurb{color:#8b9aab;font-size:12.6px;line-height:1.55}" +
    ".an .row{display:grid;grid-template-columns:118px 1fr;gap:12px;font-size:12.8px;" +
    "line-height:1.55}" +
    "@media (max-width:640px){.an .row{grid-template-columns:1fr;gap:3px}}" +
    ".an .k{font:600 10.5px/1.7 ui-monospace,Menlo,monospace;color:#61707f;" +
    "text-transform:uppercase;letter-spacing:.07em}" +
    ".an .v{color:#cddaea}" +
    ".an .flag{border-left:2px solid rgba(245,181,68,.55);padding-left:10px;margin-top:8px}" +
    ".an .flag:first-child{margin-top:0}" +
    ".an .flag.mid{border-color:rgba(255,138,107,.55)}" +
    ".an .flag.high{border-color:#ff6b6b}" +
    ".an .flag .lab{font:600 10.5px/1.6 ui-monospace,Menlo,monospace;color:#f5b544;" +
    "text-transform:uppercase;letter-spacing:.05em}" +
    ".an .flag.mid .lab{color:#ffb4a8}" +
    ".an .flag.high .lab{color:#ff6b6b}" +
    ".an ul{margin:6px 0 0;padding:0 0 0 15px;display:grid;gap:5px}" +
    ".an li{font-size:12.3px;color:#8b9aab;line-height:1.5}" +
    ".an li a{color:#a9d8ea}" +
    ".an .val-line{font:11.5px/1.5 ui-monospace,Menlo,monospace;color:#61707f}" +
    ".an .rm>summary{font:11.5px/1.5 ui-monospace,Menlo,monospace;color:#61707f;cursor:pointer}" +
    ".sev{font:600 10px/1 ui-monospace,Menlo,monospace;padding:4px 7px;border-radius:5px;" +
    "text-transform:uppercase;letter-spacing:.05em}" +
    ".sev.low{color:#ffd08a;background:rgba(245,181,68,.12);border:1px solid rgba(245,181,68,.3)}" +
    ".sev.medium{color:#ffb4a8;background:rgba(255,138,107,.13);" +
    "border:1px solid rgba(255,138,107,.32)}" +
    ".sev.high{color:#ffa8a8;background:rgba(255,107,107,.16);border:1px solid rgba(255,107,107,.36)}";

  var AN_LABEL = { "Tone vs prior quarter": "Tone", "Insiders (90 days)": "Insiders" };
  var AN_SEV = { low: 1, medium: 2, high: 3 };

  function anEsc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }

  function anMd(s) {
    return anEsc(s).replace(/\[([^\]]+)\]\(([^)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener">$1</a>');
  }

  function anItem(it) {
    var ref = it.ref ? ' <span class="muted">' + anEsc(it.ref) + "</span>" : "";
    var body = it.url
      ? '<a href="' + anEsc(it.url) + '" target="_blank" rel="noopener">' +
        anEsc(it.text) + "</a>" + ref
      : anEsc(it.text);
    return "<li>" + body + "</li>";
  }

  function ensureAnalyst() {
    var card = document.getElementById("analyst-card");
    if (card) return card;
    if (!document.getElementById("an-shim-style")) {
      var style = document.createElement("style");
      style.id = "an-shim-style";
      style.textContent = AN_STYLE;
      document.head.appendChild(style);
    }
    var section = document.createElement("section");
    section.className = "card";
    section.id = "analyst-card";
    section.setAttribute("data-shim", "1");
    section.innerHTML =
      '<div class="card-head"><h2>Filings analyst</h2><div class="spacer"></div>' +
      '<span class="muted" id="an-count" style="font-size:12px"></span></div>' +
      '<p class="hint" id="an-summary"></p><div class="an-grid" id="analyst"></div>';
    var head = document.querySelector(".fil-head");
    var anchor = head ? head.closest("section") : null;
    if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(section, anchor);
    else document.querySelector(".shell").appendChild(section);
    return section;
  }

  function renderAnalyst(data) {
    var an = data.analyst;
    var card = document.getElementById("analyst-card");
    /* the page renders its own section when it ships the markup */
    if (card && card.getAttribute("data-shim") !== "1") return;
    if (!an || !an.companies || !an.companies.length) {
      if (card) card.hidden = true;
      return;
    }
    card = ensureAnalyst();
    card.hidden = false;
    var flagged = an.companies.filter(function (c) { return c.redFlags.length; }).length;
    document.getElementById("an-count").textContent =
      an.companies.length + " companies · " + flagged + " with red flags";
    document.getElementById("an-summary").textContent = an.summary || "";
    document.getElementById("analyst").innerHTML = an.companies.map(function (c) {
      var worst = c.redFlags.reduce(function (s, f) {
        return AN_SEV[f.severity] > AN_SEV[s] ? f.severity : s;
      }, "low");
      var tags = c.redFlags.length
        ? '<span class="sev ' + worst + '">' + c.redFlags.length + " red flag" +
          (c.redFlags.length > 1 ? "s" : "") + " · " + anEsc(worst) + "</span>"
        : '<span class="chip pos">no red flags</span>';
      var rows = [];
      if (c.blurb) rows.push('<div class="blurb">' + anMd(c.blurb) + "</div>");
      c.fields.forEach(function (f) {
        rows.push('<div class="row"><div class="k">' +
          anEsc(AN_LABEL[f.label] || f.label) + '</div><div class="v">' +
          anMd(f.text) + "</div></div>");
      });
      if (c.redFlags.length) {
        rows.push('<div class="row"><div class="k">Red flags</div><div class="v">' +
          c.redFlags.map(function (f) {
            var rank = AN_SEV[f.severity];
            return '<div class="flag ' + (rank >= 3 ? "high" : rank === 2 ? "mid" : "") + '">' +
              '<div class="lab">' + anEsc(f.severity) + " · " + anEsc(f.name) + "</div>" +
              "<div>" + anMd(f.text) + "</div>" +
              (f.claims.length ? "<ul>" + f.claims.map(anItem).join("") + "</ul>" : "") +
              "</div>";
          }).join("") + "</div></div>");
      }
      if (c.facts.length) {
        rows.push('<div class="row"><div class="k">Key facts</div><div class="v"><ul>' +
          c.facts.map(anItem).join("") + "</ul></div></div>");
      }
      if (c.openQuestions) {
        rows.push('<div class="row"><div class="k">Open questions</div><div class="v"><ul>' +
          c.openQuestions.split(/;\s*/).filter(Boolean)
            .map(function (q) { return "<li>" + anMd(q) + "</li>"; }).join("") +
          "</ul></div></div>");
      }
      if (c.validation) rows.push('<div class="val-line">' + anEsc(c.validation) + "</div>");
      if (c.removed && c.removed.length) {
        rows.push('<details class="rm"><summary>' + c.removed.length + " item" +
          (c.removed.length > 1 ? "s" : "") + " removed by the validator</summary><ul>" +
          c.removed.map(function (r) { return "<li>" + anMd(r) + "</li>"; }).join("") +
          "</ul></details>");
      }
      return '<details class="an"><summary><span class="rank">#' + c.rank +
        '</span><span class="tk">' + anEsc(c.ticker) + '</span><span class="an-tags">' +
        tags + "</span></summary><div class='body'>" + rows.join("") + "</div></details>";
    }).join("");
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
        /* Re-fetch when the snapshot is an older report, or when it predates
         * the filings analyst section (pages committed before it existed). */
        var sameDate = newest.name === currentDate() + ".md";
        var haveAnalyst = !!(typeof DATA !== "undefined" && DATA && DATA.analyst &&
          DATA.analyst.companies && DATA.analyst.companies.length);
        if (sameDate && haveAnalyst) {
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
            renderAnalyst(next);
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
  window.PTSAnalyst = renderAnalyst;

  if (typeof document === "undefined") return;
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", refresh);
  } else {
    refresh();
  }
})();
