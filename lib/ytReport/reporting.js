const REPORTING_API_BASE = "https://youtubereporting.googleapis.com/v1";
const REACH_REPORT_TYPE_ID = "channel_reach_basic_a1";

function addOneDayIso(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + 1));
  return dt.toISOString();
}

async function ensureReachJob(accessToken) {
  const listRes = await fetch(`${REPORTING_API_BASE}/jobs`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const listData = await listRes.json().catch(() => null);

  if (listRes.ok && Array.isArray(listData?.jobs)) {
    const existing = listData.jobs.find(
      (job) => job.reportTypeId === REACH_REPORT_TYPE_ID
    );
    if (existing?.id) {
      return existing.id;
    }
  }

  const createRes = await fetch(`${REPORTING_API_BASE}/jobs`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      reportTypeId: REACH_REPORT_TYPE_ID,
      name: "Sabeel Monthly Reach",
    }),
  });

  const createData = await createRes.json().catch(() => null);
  if (!createRes.ok) {
    // Non-fatal on connect if channel doesn't support reach job yet
    return "";
  }

  return createData?.id || "";
}

async function downloadCsvWithRetry(url, accessToken) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const resp = await fetch(url, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (resp.ok) {
        return await resp.text();
      }
    } catch {
      // Retry once on transient network error
    }
  }
  return "";
}

function compactDate(dateStr) {
  return String(dateStr || "").replace(/-/g, "");
}

function parseCsvReachByDay(csvText, startCompact, endCompact) {
  const byDay = new Map();
  if (!csvText || typeof csvText !== "string") {
    return byDay;
  }

  const lines = csvText.trim().split(/\r?\n/);
  if (lines.length < 2) {
    return byDay;
  }

  const headers = lines[0].split(",").map((h) => h.trim());
  const dateIdx = headers.indexOf("date");
  const impIdx = headers.indexOf("video_thumbnail_impressions");
  const ctrIdx = headers.indexOf("video_thumbnail_impressions_ctr");

  if (impIdx === -1 || ctrIdx === -1) {
    return byDay;
  }

  for (let i = 1; i < lines.length; i++) {
    if (!lines[i]) continue;
    const cols = lines[i].split(",");
    const rowDate =
      dateIdx !== -1
        ? String(cols[dateIdx] || "")
            .trim()
            .replace(/-/g, "")
        : "__all__";
    if (
      dateIdx !== -1 &&
      rowDate &&
      startCompact &&
      endCompact &&
      (rowDate < startCompact || rowDate > endCompact)
    ) {
      continue;
    }

    const imp = Number(cols[impIdx]) || 0;
    const ctrFraction = Number(cols[ctrIdx]) || 0; // Reporting API stores 0.05 for 5%
    const existing = byDay.get(rowDate) || { impressions: 0, weightedClicks: 0 };
    existing.impressions += imp;
    existing.weightedClicks += imp * ctrFraction;
    byDay.set(rowDate, existing);
  }

  return byDay;
}

async function listAllReachReports(accessToken, reachJobId, startDate, endDate) {
  const allReports = [];
  let pageToken = "";

  for (let page = 0; page < 10; page++) {
    const params = new URLSearchParams({
      startTimeAtOrAfter: `${startDate}T00:00:00Z`,
      startTimeBefore: addOneDayIso(endDate),
    });
    if (pageToken) {
      params.set("pageToken", pageToken);
    }

    const res = await fetch(
      `${REPORTING_API_BASE}/jobs/${encodeURIComponent(reachJobId)}/reports?${params.toString()}`,
      { headers: { Authorization: `Bearer ${accessToken}` } }
    );

    const data = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(data?.reports)) {
      break;
    }

    allReports.push(...data.reports);
    if (!data.nextPageToken) {
      break;
    }
    pageToken = data.nextPageToken;
  }

  return allReports;
}

async function fetchReachMetricsForRange(
  accessToken,
  reachJobId,
  startDate,
  endDate
) {
  if (!reachJobId) {
    return { impressions: 0, ctr: 0 };
  }

  const rawReports = await listAllReachReports(
    accessToken,
    reachJobId,
    startDate,
    endDate
  );
  if (rawReports.length === 0) {
    return { impressions: 0, ctr: 0 };
  }

  // Deduplicate exact startTime first, keeping newest createTime
  const latestByStart = new Map();
  for (const report of rawReports) {
    if (!report?.startTime || !report?.downloadUrl) continue;
    const key = new Date(report.startTime).toISOString();
    const prev = latestByStart.get(key);
    if (!prev || new Date(report.createTime) > new Date(prev.createTime)) {
      latestByStart.set(key, report);
    }
  }

  // Sort newest createTime first so if DST/backfill produced two files for one YYYYMMDD date, newest wins
  const reportsToDownload = Array.from(latestByStart.values()).sort(
    (a, b) => new Date(b.createTime) - new Date(a.createTime)
  );

  const startCompact = compactDate(startDate);
  const endCompact = compactDate(endDate);
  const totalsByDate = new Map();

  const batchSize = 6;
  for (let i = 0; i < reportsToDownload.length; i += batchSize) {
    const batch = reportsToDownload.slice(i, i + batchSize);
    const csvList = await Promise.all(
      batch.map((r) => downloadCsvWithRetry(r.downloadUrl, accessToken))
    );

    for (const csvText of csvList) {
      const dayMap = parseCsvReachByDay(csvText, startCompact, endCompact);
      for (const [dayKey, dayTotals] of dayMap.entries()) {
        if (!totalsByDate.has(dayKey)) {
          totalsByDate.set(dayKey, dayTotals);
        }
      }
    }
  }

  let totalImpressions = 0;
  let totalWeightedClicks = 0;
  for (const dayTotals of totalsByDate.values()) {
    totalImpressions += dayTotals.impressions;
    totalWeightedClicks += dayTotals.weightedClicks;
  }

  const ctr =
    totalImpressions > 0
      ? Number(((totalWeightedClicks / totalImpressions) * 100).toFixed(2))
      : 0;

  return {
    impressions: Math.round(totalImpressions),
    ctr,
  };
}

module.exports = {
  ensureReachJob,
  fetchReachMetricsForRange,
};
