(() => {
  let operation = "compress";
  let selectedFile = null;
  let lastDownloadUrl = null;
  let lastDownloadName = "output.bin";
  const historyItems = [];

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
    if (code === "0") return "0x00";
    if (code === "1") return "0x01";
    if (code === "2") return "0x02";
    if (code === "3") return "0x03";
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

  function applyModeBadge(modeCode, modeLabel) {
    modeBadge.className = "mode-badge";
    if (modeCode === "0") {
      modeBadge.classList.add("raw");
    } else if (modeCode === "1") {
      modeBadge.classList.add("huff");
    } else if (modeCode === "2") {
      modeBadge.classList.add("rle");
    } else if (modeCode === "3") {
      modeBadge.classList.add("lz77");
    } else {
      modeBadge.classList.add("neutral");
    }
    modeBadge.textContent = modeLabel || "Unknown";
    kpiMode.textContent = shortModeCode(modeCode);
    kpiModeSub.textContent = modeLabel || "Stream complete";
  }

  function updateDonut(ratioStr) {
    const rawPct = parseFloat(ratioStr);
    const clamped = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;
    const offset = DONUT_CIRCUMFERENCE * (1 - clamped / 100);
    donutRing.style.strokeDashoffset = offset.toFixed(2);
    mRatio.textContent = Number.isFinite(rawPct) ? `${rawPct.toFixed(1)}%` : "0%";
  }

  function renderBarChart() {
    const recent = historyItems.slice(0, 12).reverse();
    if (recent.length === 0) {
      barChart.innerHTML =
        '<div class="chart-empty">Run a compression or decompression stream to populate live bars.</div>';
      avgSaved.textContent = "0%";
      return;
    }

    let sum = 0;
    barChart.innerHTML = "";
    for (const item of recent) {
      const val = Math.max(0, Math.min(100, parseFloat(item.ratio) || 0));
      sum += val;
      const col = document.createElement("div");
      col.className = "bar-col";
      col.title = `${item.filename}: ${val.toFixed(2)}% saved (${item.mode})`;

      const heightPct = Math.max(8, val);
      col.innerHTML = `
        <div class="bar-track">
          <div class="bar-stick" style="height:${heightPct.toFixed(1)}%"></div>
        </div>
        <span class="bar-lbl">${item.filename}</span>
      `;
      barChart.appendChild(col);
    }
    avgSaved.textContent = `${(sum / recent.length).toFixed(1)}%`;
  }

  function renderHistoryTable() {
    const q = (logSearch.value || "").trim().toLowerCase();
    const filtered = historyItems.filter((item) => {
      if (!q) return true;
      return (
        item.filename.toLowerCase().includes(q) ||
        item.mode.toLowerCase().includes(q) ||
        item.crc.toLowerCase().includes(q) ||
        item.op.toLowerCase().includes(q)
      );
    });

    if (filtered.length === 0) {
      historyBody.innerHTML = '<tr class="empty-row"><td colspan="8">No matching transfers.</td></tr>';
      return;
    }

    historyBody.innerHTML = "";
    for (const entry of filtered) {
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td>${entry.op}</td>
        <td class="mono">${entry.filename}</td>
        <td>${entry.mode}</td>
        <td>${formatBytes(entry.orig)}</td>
        <td>${formatBytes(entry.out)}</td>
        <td>${entry.ratio}%</td>
        <td>${entry.ms} ms</td>
        <td class="mono">${entry.crc}</td>
      `;
      historyBody.appendChild(tr);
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

  // Reveal Section 2 smoothly as user scrolls down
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
    renderHistoryTable();
    if (logSearch.value.trim().length > 0) {
      sectionTwo.classList.add("is-visible");
      sectionTwo.scrollIntoView({ behavior: "smooth" });
    }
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
        errorBanner.textContent = msg;
        errorBanner.hidden = false;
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

      historyItems.unshift({
        op: operation === "compress" ? "Compress" : "Decompress",
        filename: selectedFile.name,
        mode: t["x-huff-mode"] || "—",
        orig: t["x-original-size"],
        out: t["x-output-size"],
        ratio: t["x-compression-ratio"] || "0.00",
        ms: t["x-elapsed-ms"] || "0",
        crc: t["x-crc32"] || "—",
      });
      sessionCount.textContent = String(historyItems.length);
      renderBarChart();
      renderHistoryTable();
    };

    xhr.onerror = () => {
      startBtn.disabled = false;
      errorBanner.textContent = "Network error while streaming request.";
      errorBanner.hidden = false;
    };

    xhr.send(formData);
  });

  fetch("/api/health")
    .then((r) => r.json())
    .then((data) => {
      healthDot.classList.add("online");
      healthStatus.textContent = `Online · ${data.engine}`;
    })
    .catch(() => {
      healthStatus.textContent = "Engine Offline";
    });
})();
