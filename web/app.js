(() => {
  let operation = "compress";
  let selectedFile = null;
  let lastDownloadUrl = null;
  let lastDownloadName = "output.bin";
  let searchTimer = null;

  const healthDot = document.getElementById("healthDot");
  const healthStatus = document.getElementById("healthStatus");
  const tabCompress = document.getElementById("tabCompress");
  const tabDecompress = document.getElementById("tabDecompress");
  const newStreamBtn = document.getElementById("newStreamBtn");
  const navItems = Array.from(document.querySelectorAll(".nav-item"));
  const logSearch = document.getElementById("logSearch");
  const sessionCount = document.getElementById("sessionCount");

  const sectionOne = document.getElementById("sectionOne");
  const sectionTwo = document.getElementById("sectionTwo");
  const scrollToSectionTwo = document.getElementById("scrollToSectionTwo");
  const scrollToSectionOne = document.getElementById("scrollToSectionOne");

  const dropzone = document.getElementById("dropzone");
  const fileInput = document.getElementById("fileInput");
  const selectedFileEl = document.getElementById("selectedFile");
  const startBtn = document.getElementById("startBtn");
  const downloadBtn = document.getElementById("downloadBtn");
  const progressBlock = document.getElementById("progressBlock");
  const uploadPct = document.getElementById("uploadPct");
  const downloadPct = document.getElementById("downloadPct");
  const uploadBar = document.getElementById("uploadBar");
  const downloadBar = document.getElementById("downloadBar");
  const errorBanner = document.getElementById("errorBanner");

  const modeBadge = document.getElementById("modeBadge");
  const kpiMode = document.getElementById("kpiMode");
  const kpiModeSub = document.getElementById("kpiModeSub");
  const mOrigSize = document.getElementById("mOrigSize");
  const mOutSize = document.getElementById("mOutSize");
  const mRatio = document.getElementById("mRatio");
  const mSymbols = document.getElementById("mSymbols");
  const mCrc = document.getElementById("mCrc");
  const mTime = document.getElementById("mTime");
  const donutRing = document.getElementById("donutRing");
  const barChart = document.getElementById("barChart");
  const avgSaved = document.getElementById("avgSaved");
  const rawHeadersEl = document.getElementById("rawHeaders");
  const historyBody = document.getElementById("historyBody");

  const DONUT_CIRCUMFERENCE = 2 * Math.PI * 54; // r=54 -> 339.292

  function formatBytes(n) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return "—";
    const num = Number(n);
    if (num < 1024) return `${num} B`;
    const units = ["KB", "MB", "GB"];
    let val = num;
    let idx = -1;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx++;
    }
    return `${val.toFixed(2)} ${units[idx]}`;
  }

  function shortModeCode(code) {
    const str = String(code);
    if (str === "0") return "0x00";
    if (str === "1") return "0x01";
    if (str === "2") return "0x02";
    if (str === "3") return "0x03";
    return "—";
  }

  function parseTelemetryHeaders(xhr) {
    const raw = xhr.getAllResponseHeaders() || "";
    const map = {};
    for (const line of raw.trim().split(/\r?\n/)) {
      const idx = line.indexOf(":");
      if (idx > 0) {
        const key = line.slice(0, idx).trim().toLowerCase();
        const value = line.slice(idx + 1).trim();
        map[key] = value;
      }
    }
    return { raw, map };
  }

  function showError(msg) {
    errorBanner.textContent = msg;
    errorBanner.hidden = false;
  }

  function applyModeBadge(modeCode, modeLabel) {
    modeBadge.className = "mode-badge";
    const code = String(modeCode);
    if (code === "0") {
      modeBadge.classList.add("raw");
    } else if (code === "1") {
      modeBadge.classList.add("huff");
    } else if (code === "2") {
      modeBadge.classList.add("rle");
    } else if (code === "3") {
      modeBadge.classList.add("lz77");
    } else {
      modeBadge.classList.add("neutral");
    }
    modeBadge.textContent = modeLabel || "Unknown";
    kpiMode.textContent = shortModeCode(code);
    kpiModeSub.textContent = modeLabel || "Stream complete";
  }

  function updateDonut(ratioStr) {
    const rawPct = parseFloat(ratioStr);
    const clamped = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;
    const offset = DONUT_CIRCUMFERENCE * (1 - clamped / 100);
    donutRing.style.strokeDashoffset = offset.toFixed(2);
    mRatio.textContent = Number.isFinite(rawPct) ? `${rawPct.toFixed(1)}%` : "0%";
  }

  function renderBarChart(analytics) {
    const recent = Array.isArray(analytics?.recent) ? analytics.recent : [];
    const avg = Number(analytics?.summary?.avgCompressionRatio || 0);
    const total = Number(analytics?.summary?.totalRuns || 0);
    sessionCount.textContent = String(total);

    barChart.textContent = "";
    if (recent.length === 0) {
      const empty = document.createElement("div");
      empty.className = "chart-empty";
      empty.textContent = "Run a compression or decompression stream to populate live bars.";
      barChart.appendChild(empty);
      avgSaved.textContent = "0%";
      return;
    }

    for (const item of recent) {
      const val = Math.max(0, Math.min(100, Number(item.compression_ratio) || 0));
      const col = document.createElement("div");
      col.className = "bar-col";
      col.title = `${item.filename}: ${val.toFixed(2)}% saved (${item.mode_name})`;

      const track = document.createElement("div");
      track.className = "bar-track";
      const stick = document.createElement("div");
      stick.className = "bar-stick";
      stick.style.height = `${Math.max(8, val).toFixed(1)}%`;
      track.appendChild(stick);

      const lbl = document.createElement("span");
      lbl.className = "bar-lbl";
      lbl.textContent = item.filename;

      col.appendChild(track);
      col.appendChild(lbl);
      barChart.appendChild(col);
    }

    avgSaved.textContent = `${avg.toFixed(1)}%`;
  }

  function renderEmptyTable(message) {
    historyBody.textContent = "";
    const tr = document.createElement("tr");
    tr.className = "empty-row";
    const td = document.createElement("td");
    td.colSpan = 10;
    td.textContent = message;
    tr.appendChild(td);
    historyBody.appendChild(tr);
  }

  function renderHistoryTable(items) {
    if (!Array.isArray(items) || items.length === 0) {
      renderEmptyTable("No matching transfers.");
      return;
    }

    historyBody.textContent = "";
    for (const entry of items) {
      const tr = document.createElement("tr");

      const tdOp = document.createElement("td");
      tdOp.textContent = entry.operation === "compress" ? "Compress" : "Decompress";

      const tdFile = document.createElement("td");
      tdFile.className = "mono";
      tdFile.textContent = entry.filename;

      const tdMode = document.createElement("td");
      tdMode.textContent = entry.mode_name;

      const tdOrig = document.createElement("td");
      tdOrig.textContent = formatBytes(entry.original_size);

      const tdOut = document.createElement("td");
      tdOut.textContent = formatBytes(entry.output_size);

      const tdRatio = document.createElement("td");
      tdRatio.textContent = `${Number(entry.compression_ratio).toFixed(2)}%`;

      const tdTime = document.createElement("td");
      tdTime.textContent = `${Number(entry.elapsed_ms).toFixed(3)} ms`;

      const tdCrc = document.createElement("td");
      tdCrc.className = "mono";
      tdCrc.textContent = entry.crc32;

      const tdNote = document.createElement("td");
      tdNote.className = "row-note";
      tdNote.textContent = entry.note || "—";
      if (entry.note) tdNote.title = entry.note;

      const tdActions = document.createElement("td");
      const actionWrap = document.createElement("div");
      actionWrap.className = "row-actions";

      const noteBtn = document.createElement("button");
      noteBtn.type = "button";
      noteBtn.className = "tbl-btn";
      noteBtn.textContent = "Note";
      noteBtn.addEventListener("click", () => handleEditNote(entry));

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "tbl-btn danger";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", () => handleDeleteTransfer(entry.id));

      actionWrap.appendChild(noteBtn);
      actionWrap.appendChild(delBtn);
      tdActions.appendChild(actionWrap);

      tr.append(tdOp, tdFile, tdMode, tdOrig, tdOut, tdRatio, tdTime, tdCrc, tdNote, tdActions);
      historyBody.appendChild(tr);
    }
  }

  async function refreshAnalytics() {
    try {
      const res = await fetch("/api/analytics");
      if (!res.ok) return;
      const data = await res.json();
      renderBarChart(data);
    } catch (_) {
      // Keep UI usable if analytics request fails transiently
    }
  }

  async function refreshTransfers() {
    const q = (logSearch.value || "").trim();
    const params = new URLSearchParams({ limit: "50" });
    if (q) params.set("q", q);

    try {
      const res = await fetch(`/api/transfers?${params.toString()}`);
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        showError(errBody.error || `Failed to load transfers (HTTP ${res.status})`);
        return;
      }
      const data = await res.json();
      renderHistoryTable(data.items);
    } catch (_) {
      renderEmptyTable("Unable to load transfer history.");
    }
  }

  async function handleEditNote(entry) {
    const nextNote = window.prompt(`Update note for ${entry.filename}:`, entry.note || "");
    if (nextNote === null) return;

    try {
      const res = await fetch(`/api/transfers/${encodeURIComponent(entry.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ note: nextNote }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        showError(errBody.error || `Failed to update note (HTTP ${res.status})`);
        return;
      }
      await refreshTransfers();
    } catch (_) {
      showError("Network error while updating note.");
    }
  }

  async function handleDeleteTransfer(id) {
    try {
      const res = await fetch(`/api/transfers/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        showError(errBody.error || `Failed to delete transfer (HTTP ${res.status})`);
        return;
      }
      await Promise.all([refreshTransfers(), refreshAnalytics()]);
    } catch (_) {
      showError("Network error while deleting transfer.");
    }
  }

  function extractFilename(disposition, fallback) {
    if (!disposition) return fallback;
    const match = /filename="([^"]+)"/i.exec(disposition);
    return match ? match[1] : fallback;
  }

  function setActiveNav(key) {
    for (const btn of navItems) {
      btn.classList.toggle("active", btn.dataset.nav === key);
    }
  }

  function setOperation(nextOp) {
    operation = nextOp;
    tabCompress.classList.toggle("active", nextOp === "compress");
    tabDecompress.classList.toggle("active", nextOp === "decompress");
    startBtn.textContent = nextOp === "compress" ? "Compress & Stream" : "Decompress & Stream";
  }

  function setSelectedFile(file) {
    selectedFile = file;
    errorBanner.hidden = true;
    if (file) {
      selectedFileEl.hidden = false;
      selectedFileEl.textContent = `${file.name} (${formatBytes(file.size)})`;
      startBtn.disabled = false;
    } else {
      selectedFileEl.hidden = true;
      startBtn.disabled = true;
    }
  }

  if ("IntersectionObserver" in window) {
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            sectionTwo.classList.add("is-visible");
            if (entry.intersectionRatio >= 0.35) {
              setActiveNav("analytics");
            }
          } else if (window.scrollY < sectionOne.offsetHeight * 0.4) {
            setActiveNav("dashboard");
          }
        }
      },
      { threshold: [0.1, 0.35] }
    );
    observer.observe(sectionTwo);
  } else {
    sectionTwo.classList.add("is-visible");
  }

  scrollToSectionTwo.addEventListener("click", () => {
    sectionTwo.classList.add("is-visible");
    sectionTwo.scrollIntoView({ behavior: "smooth" });
  });

  scrollToSectionOne.addEventListener("click", () => {
    sectionOne.scrollIntoView({ behavior: "smooth" });
  });

  tabCompress.addEventListener("click", () => {
    setOperation("compress");
    setActiveNav("compress");
  });
  tabDecompress.addEventListener("click", () => {
    setOperation("decompress");
    setActiveNav("decompress");
  });

  navItems.forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.nav;
      setActiveNav(target);
      if (target === "compress") {
        setOperation("compress");
        sectionOne.scrollIntoView({ behavior: "smooth" });
      } else if (target === "decompress") {
        setOperation("decompress");
        sectionOne.scrollIntoView({ behavior: "smooth" });
      } else if (target === "analytics") {
        sectionTwo.classList.add("is-visible");
        sectionTwo.scrollIntoView({ behavior: "smooth" });
      } else if (target === "telemetry") {
        document.getElementById("telemetrySection").scrollIntoView({ behavior: "smooth" });
      } else {
        sectionOne.scrollIntoView({ behavior: "smooth" });
      }
    });
  });

  newStreamBtn.addEventListener("click", () => {
    sectionOne.scrollIntoView({ behavior: "smooth" });
    fileInput.click();
  });

  logSearch.addEventListener("input", () => {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      refreshTransfers();
      if (logSearch.value.trim().length > 0) {
        sectionTwo.classList.add("is-visible");
        sectionTwo.scrollIntoView({ behavior: "smooth" });
      }
    }, 220);
  });

  dropzone.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    if (fileInput.files && fileInput.files[0]) {
      setSelectedFile(fileInput.files[0]);
    }
  });

  dropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    dropzone.classList.add("dragover");
  });

  dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));

  dropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    dropzone.classList.remove("dragover");
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      setSelectedFile(e.dataTransfer.files[0]);
    }
  });

  downloadBtn.addEventListener("click", () => {
    if (!lastDownloadUrl) return;
    const a = document.createElement("a");
    a.href = lastDownloadUrl;
    a.download = lastDownloadName;
    document.body.appendChild(a);
    a.click();
    a.remove();
  });

  startBtn.addEventListener("click", () => {
    if (!selectedFile) return;

    errorBanner.hidden = true;
    downloadBtn.hidden = true;
    progressBlock.hidden = false;
    uploadBar.style.width = "0%";
    downloadBar.style.width = "0%";
    uploadPct.textContent = "0%";
    downloadPct.textContent = "0%";
    startBtn.disabled = true;

    if (lastDownloadUrl) {
      URL.revokeObjectURL(lastDownloadUrl);
      lastDownloadUrl = null;
    }

    const endpoint = operation === "compress" ? "/api/compress" : "/api/decompress";
    const formData = new FormData();
    formData.append("file", selectedFile, selectedFile.name);

    const xhr = new XMLHttpRequest();
    xhr.open("POST", endpoint, true);
    xhr.responseType = "blob";

    let latestTelemetry = null;

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) {
        const pct = Math.round((e.loaded / e.total) * 100);
        uploadBar.style.width = `${pct}%`;
        uploadPct.textContent = `${pct}%`;
      } else {
        uploadBar.style.width = "100%";
        uploadPct.textContent = "100%";
      }
    };

    xhr.onreadystatechange = () => {
      if (xhr.readyState === XMLHttpRequest.HEADERS_RECEIVED && xhr.status === 200) {
        const { raw, map } = parseTelemetryHeaders(xhr);
        latestTelemetry = map;
        rawHeadersEl.textContent = raw || "(No headers exposed)";

        applyModeBadge(map["x-huff-mode-code"], map["x-huff-mode"]);
        mOrigSize.textContent = formatBytes(map["x-original-size"]);
        mOutSize.textContent = formatBytes(map["x-output-size"]);
        updateDonut(map["x-compression-ratio"]);
        mSymbols.textContent = map["x-unique-symbols"] || "—";
        mCrc.textContent = map["x-crc32"] || "—";
        mTime.textContent = map["x-elapsed-ms"] ? `${map["x-elapsed-ms"]} ms` : "—";
      }
    };

    xhr.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) {
        const pct = Math.round((e.loaded / e.total) * 100);
        downloadBar.style.width = `${pct}%`;
        downloadPct.textContent = `${pct}%`;
      }
    };

    xhr.onload = async () => {
      startBtn.disabled = false;
      uploadBar.style.width = "100%";
      uploadPct.textContent = "100%";

      if (xhr.status !== 200) {
        let msg = `Server returned HTTP ${xhr.status}`;
        try {
          const text = await xhr.response.text();
          const parsed = JSON.parse(text);
          if (parsed.error) msg = parsed.error;
        } catch (_) {}
        showError(msg);
        return;
      }

      downloadBar.style.width = "100%";
      downloadPct.textContent = "100%";

      const { map } = parseTelemetryHeaders(xhr);
      const t = latestTelemetry || map;
      const fallbackName =
        operation === "compress" ? `${selectedFile.name}.huff` : `restored_${selectedFile.name}`;
      lastDownloadName = extractFilename(t["content-disposition"], fallbackName);
      lastDownloadUrl = URL.createObjectURL(xhr.response);

      downloadBtn.textContent = `Download ${lastDownloadName}`;
      downloadBtn.hidden = false;

      await Promise.all([refreshTransfers(), refreshAnalytics()]);
    };

    xhr.onerror = () => {
      startBtn.disabled = false;
      showError("Network error while streaming request.");
    };

    xhr.send(formData);
  });

  fetch("/api/health")
    .then((r) => r.json())
    .then((data) => {
      if (data.status === "ok") {
        healthDot.classList.add("online");
        healthStatus.textContent = `Online · ${data.engine} (${data.db})`;
      } else {
        healthStatus.textContent = `Degraded · ${data.db} disconnected`;
      }
    })
    .catch(() => {
      healthStatus.textContent = "Engine Offline";
    });

  Promise.all([refreshTransfers(), refreshAnalytics()]);
})();
