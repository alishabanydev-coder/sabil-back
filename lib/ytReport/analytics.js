const { getValidAccessToken } = require("./oauth");
const { ensureReachJob, fetchReachMetricsForRange } = require("./reporting");

const YOUTUBE_DATA_API_BASE = "https://www.googleapis.com/youtube/v3";
const YOUTUBE_ANALYTICS_API_BASE =
  "https://youtubeanalytics.googleapis.com/v2/reports";

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function formatRangeLabels(startDate, endDate) {
  const [sy, sm] = startDate.split("-").map(Number);
  const [ey, em] = endDate.split("-").map(Number);

  // Accountant sheet expects a plain month name (e.g. "October"), not a date range.
  const monthLabel =
    sy === ey && sm === em
      ? MONTH_NAMES[sm - 1]
      : `${MONTH_NAMES[sm - 1]}-${MONTH_NAMES[em - 1]}`;

  return {
    year: sy,
    monthLabel,
    dateOfReport: new Date().toISOString().slice(0, 10),
  };
}

function nextDayString(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + 1));
  return dt.toISOString().slice(0, 10);
}

// Rule 1: UULF (regular videos) & UUSH (Shorts) — public published videos only
async function fetchPlaylistUploadStats(
  playlistId,
  accessToken,
  startDate,
  endDate
) {
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const endMs = Date.parse(`${endDate}T23:59:59.999Z`);

  let count = 0;
  const videoIds = new Set();
  let pageToken = "";
  const maxPages = 4;

  for (let page = 0; page < maxPages; page++) {
    const params = new URLSearchParams({
      part: "snippet,contentDetails,status",
      playlistId,
      maxResults: "50",
    });
    if (pageToken) {
      params.set("pageToken", pageToken);
    }

    const res = await fetch(
      `${YOUTUBE_DATA_API_BASE}/playlistItems?${params.toString()}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      }
    );

    if (res.status === 404) {
      return { count: 0, videoIds }; // Channel has 0 uploads of this type
    }

    const data = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(data?.items) || data.items.length === 0) {
      break;
    }

    let reachedOlderItems = false;
    for (const item of data.items) {
      const vid =
        item?.contentDetails?.videoId || item?.snippet?.resourceId?.videoId || "";
      if (vid) {
        videoIds.add(vid);
      }

      const privacy = item?.status?.privacyStatus;
      if (privacy && privacy !== "public") {
        continue;
      }

      const publishedRaw =
        item?.contentDetails?.videoPublishedAt || item?.snippet?.publishedAt || "";
      const publishedMs = Date.parse(publishedRaw);
      if (Number.isNaN(publishedMs)) {
        continue;
      }

      if (publishedMs >= startMs && publishedMs <= endMs) {
        count += 1;
      } else if (publishedMs < startMs) {
        reachedOlderItems = true;
      }
    }

    if (reachedOlderItems || !data.nextPageToken) {
      break;
    }
    pageToken = data.nextPageToken;
  }

  return { count, videoIds };
}

async function queryAnalyticsReport(
  youtubeChannelId,
  accessToken,
  startDate,
  endDate,
  metricsList,
  extraParams = {}
) {
  const params = new URLSearchParams({
    ids: `channel==${youtubeChannelId}`,
    startDate,
    endDate,
    metrics: metricsList.join(","),
    ...extraParams,
  });

  const res = await fetch(
    `${YOUTUBE_ANALYTICS_API_BASE}?${params.toString()}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );

  const data = await res.json().catch(() => null);
  return { ok: res.ok, status: res.status, data };
}

async function queryAnalyticsRow(
  youtubeChannelId,
  accessToken,
  startDate,
  endDate,
  metricsList
) {
  return queryAnalyticsReport(
    youtubeChannelId,
    accessToken,
    startDate,
    endDate,
    metricsList
  );
}

function mapAnalyticsRows(data) {
  const headers = Array.isArray(data?.columnHeaders) ? data.columnHeaders : [];
  const rawRows = Array.isArray(data?.rows) ? data.rows : [];

  return rawRows.map((row) => {
    const mapped = {};
    headers.forEach((header, index) => {
      if (header.columnType === "DIMENSION" || header.dataType === "STRING") {
        mapped[header.name] = String(row?.[index] ?? "");
      } else {
        mapped[header.name] = Number(row?.[index]) || 0;
      }
    });
    return mapped;
  });
}

function mapAnalyticsResult(data) {
  const rows = mapAnalyticsRows(data);
  return rows[0] || {};
}

// Rule 2: Single packed Analytics call (auto-falls back if channel is not monetized)
async function fetchPackedChannelAnalytics(
  youtubeChannelId,
  accessToken,
  startDate,
  endDate
) {
  const baseMetrics = [
    "views",
    "estimatedMinutesWatched",
    "averageViewDuration",
    "comments",
    "subscribersGained",
    "subscribersLost",
  ];

  const withRevenue = [...baseMetrics, "estimatedRevenue"];
  let result = await queryAnalyticsRow(
    youtubeChannelId,
    accessToken,
    startDate,
    endDate,
    withRevenue
  );

  if (!result.ok && result.status === 403) {
    result = await queryAnalyticsRow(
      youtubeChannelId,
      accessToken,
      startDate,
      endDate,
      baseMetrics
    );
  }

  if (!result.ok) {
    const errMsg =
      result.data?.error?.message || "YouTube Analytics API query failed.";
    throw new Error(errMsg);
  }

  return mapAnalyticsResult(result.data);
}

function isShortsContentType(value) {
  const normalized = String(value || "")
    .trim()
    .toLowerCase();
  return normalized === "shorts" || normalized === "short";
}

async function fetchShortsPlaybackMetrics(
  youtubeChannelId,
  accessToken,
  startDate,
  endDate
) {
  let res = await queryAnalyticsReport(
    youtubeChannelId,
    accessToken,
    startDate,
    endDate,
    ["views", "engagedViews", "estimatedMinutesWatched", "averageViewDuration"],
    { dimensions: "creatorContentType" }
  );

  if (!res.ok) {
    res = await queryAnalyticsReport(
      youtubeChannelId,
      accessToken,
      startDate,
      endDate,
      ["views", "estimatedMinutesWatched", "averageViewDuration"],
      { dimensions: "creatorContentType" }
    );
  }

  if (res.ok) {
    const rows = mapAnalyticsRows(res.data);
    const shortsRow = rows.find((r) => isShortsContentType(r.creatorContentType));
    if (shortsRow) {
      return shortsRow;
    }
    if (rows.length > 0) {
      return {};
    }
  }

  // Fallback: direct lowercase filter
  const filteredRes = await queryAnalyticsReport(
    youtubeChannelId,
    accessToken,
    startDate,
    endDate,
    ["views", "estimatedMinutesWatched", "averageViewDuration"],
    { filters: "creatorContentType==shorts" }
  );

  if (!filteredRes.ok) {
    console.warn(
      `[ytReport shorts playback] ${youtubeChannelId} HTTP ${filteredRes.status}:`,
      filteredRes.data?.error?.message || ""
    );
    return {};
  }

  return mapAnalyticsResult(filteredRes.data);
}

async function fetchShortsSubscribersGained(
  youtubeChannelId,
  accessToken,
  startDate,
  endDate
) {
  // Note: subscribersLost is rejected by YouTube Analytics API when paired with creatorContentType (HTTP 400).
  const byTypeRes = await queryAnalyticsReport(
    youtubeChannelId,
    accessToken,
    startDate,
    endDate,
    ["subscribersGained"],
    { dimensions: "creatorContentType" }
  );

  if (byTypeRes.ok) {
    const rows = mapAnalyticsRows(byTypeRes.data);
    const shortsRow = rows.find((r) => isShortsContentType(r.creatorContentType));
    return shortsRow?.subscribersGained || 0;
  }

  const byDayRes = await queryAnalyticsReport(
    youtubeChannelId,
    accessToken,
    startDate,
    endDate,
    ["subscribersGained"],
    { dimensions: "day,creatorContentType" }
  );

  if (byDayRes.ok) {
    const rows = mapAnalyticsRows(byDayRes.data);
    return rows
      .filter((r) => isShortsContentType(r.creatorContentType))
      .reduce((sum, r) => sum + (r.subscribersGained || 0), 0);
  }

  const byVideoRes = await queryAnalyticsReport(
    youtubeChannelId,
    accessToken,
    startDate,
    endDate,
    ["subscribersGained"],
    {
      dimensions: "video",
      filters: "creatorContentType==shorts",
      sort: "-views",
      maxResults: "200",
    }
  );

  if (byVideoRes.ok) {
    return mapAnalyticsRows(byVideoRes.data).reduce(
      (sum, r) => sum + (r.subscribersGained || 0),
      0
    );
  }

  console.warn(
    `[ytReport shorts subs] ${youtubeChannelId} HTTP ${byVideoRes.status}:`,
    byVideoRes.data?.error?.message || ""
  );
  return 0;
}

async function fetchShortsRevenue(
  youtubeChannelId,
  accessToken,
  startDate,
  endDate,
  knownShortsVideoIds
) {
  // Attempt 1: dimensions=creatorContentType
  const byTypeRes = await queryAnalyticsReport(
    youtubeChannelId,
    accessToken,
    startDate,
    endDate,
    ["estimatedRevenue"],
    { dimensions: "creatorContentType" }
  );

  if (byTypeRes.status === 403) {
    return 0; // Channel is not monetized (not in YPP)
  }

  if (byTypeRes.ok) {
    const rows = mapAnalyticsRows(byTypeRes.data);
    const shortsRow = rows.find((r) => isShortsContentType(r.creatorContentType));
    return Number((shortsRow?.estimatedRevenue || 0).toFixed(2));
  }

  // Attempt 2: dimensions=day,creatorContentType (isolated from subscribersLost)
  const byDayRes = await queryAnalyticsReport(
    youtubeChannelId,
    accessToken,
    startDate,
    endDate,
    ["estimatedRevenue"],
    { dimensions: "day,creatorContentType" }
  );

  if (byDayRes.status === 403) {
    return 0;
  }

  if (byDayRes.ok) {
    const sum = mapAnalyticsRows(byDayRes.data)
      .filter((r) => isShortsContentType(r.creatorContentType))
      .reduce((acc, r) => acc + (r.estimatedRevenue || 0), 0);
    return Number(sum.toFixed(2));
  }

  // Attempt 3: Top revenue videos joined with Shorts video IDs (supported even when creatorContentType + revenue is disallowed)
  const [topRevRes, typedVideosRes] = await Promise.all([
    queryAnalyticsReport(
      youtubeChannelId,
      accessToken,
      startDate,
      endDate,
      ["estimatedRevenue"],
      {
        dimensions: "video",
        sort: "-estimatedRevenue",
        maxResults: "200",
      }
    ),
    queryAnalyticsReport(
      youtubeChannelId,
      accessToken,
      startDate,
      endDate,
      ["views"],
      {
        dimensions: "video,creatorContentType",
        sort: "-views",
        maxResults: "200",
      }
    ),
  ]);

  if (topRevRes.status === 403 || !topRevRes.ok) {
    if (topRevRes.status !== 403) {
      console.warn(
        `[ytReport shorts revenue] ${youtubeChannelId} HTTP ${topRevRes.status}:`,
        topRevRes.data?.error?.message || ""
      );
    }
    return 0;
  }

  const shortsIds = new Set(knownShortsVideoIds || []);
  if (typedVideosRes.ok) {
    for (const r of mapAnalyticsRows(typedVideosRes.data)) {
      if (r.video && isShortsContentType(r.creatorContentType)) {
        shortsIds.add(r.video);
      }
    }
  } else {
    const filteredShortsRes = await queryAnalyticsReport(
      youtubeChannelId,
      accessToken,
      startDate,
      endDate,
      ["views"],
      {
        dimensions: "video",
        filters: "creatorContentType==shorts",
        sort: "-views",
        maxResults: "200",
      }
    );
    if (filteredShortsRes.ok) {
      for (const r of mapAnalyticsRows(filteredShortsRes.data)) {
        if (r.video) shortsIds.add(r.video);
      }
    }
  }

  let shortsRevTotal = 0;
  for (const r of mapAnalyticsRows(topRevRes.data)) {
    if (r.video && shortsIds.has(r.video)) {
      shortsRevTotal += r.estimatedRevenue || 0;
    }
  }

  return Number(shortsRevTotal.toFixed(2));
}

async function fetchShortsShownInFeed(
  youtubeChannelId,
  accessToken,
  startDate,
  endDate
) {
  // Attempt 1: Playback location SHORTS_FEED
  const locRes = await queryAnalyticsReport(
    youtubeChannelId,
    accessToken,
    startDate,
    endDate,
    ["views"],
    { dimensions: "insightPlaybackLocationType,creatorContentType" }
  );

  if (locRes.ok) {
    const feedViews = mapAnalyticsRows(locRes.data)
      .filter((r) => {
        const loc = String(r.insightPlaybackLocationType || "")
          .trim()
          .toLowerCase();
        return (
          isShortsContentType(r.creatorContentType) &&
          (loc === "shorts_feed" || loc === "shorts")
        );
      })
      .reduce((sum, r) => sum + (r.views || 0), 0);

    if (feedViews > 0) {
      return feedViews;
    }
  }

  // Attempt 2: Traffic source SHORTS (vertical Shorts feed swipes)
  const trafficRes = await queryAnalyticsReport(
    youtubeChannelId,
    accessToken,
    startDate,
    endDate,
    ["views"],
    { dimensions: "insightTrafficSourceType,creatorContentType" }
  );

  if (trafficRes.ok) {
    return mapAnalyticsRows(trafficRes.data)
      .filter((r) => {
        const src = String(r.insightTrafficSourceType || "")
          .trim()
          .toLowerCase();
        return isShortsContentType(r.creatorContentType) && src === "shorts";
      })
      .reduce((sum, r) => sum + (r.views || 0), 0);
  }

  return 0;
}

// Rule 2b: Shorts-specific metrics (Revenue, Views, Watch Time, Avg View Duration, Shown in Feed, Subs Gained)
async function fetchShortsAnalytics(
  youtubeChannelId,
  accessToken,
  startDate,
  endDate,
  knownShortsVideoIds
) {
  const [shortsPlayback, shortsSubscribersGained, shortsRevenue, shortsShownInFeed] =
    await Promise.all([
      fetchShortsPlaybackMetrics(
        youtubeChannelId,
        accessToken,
        startDate,
        endDate
      ),
      fetchShortsSubscribersGained(
        youtubeChannelId,
        accessToken,
        startDate,
        endDate
      ),
      fetchShortsRevenue(
        youtubeChannelId,
        accessToken,
        startDate,
        endDate,
        knownShortsVideoIds
      ),
      fetchShortsShownInFeed(
        youtubeChannelId,
        accessToken,
        startDate,
        endDate
      ),
    ]);

  return {
    shortsRevenue,
    shortsViews: shortsPlayback.views || 0,
    shortsEngagedViews: shortsPlayback.engagedViews || 0,
    shortsWatchTimeHours: Number(
      ((shortsPlayback.estimatedMinutesWatched || 0) / 60).toFixed(2)
    ),
    shortsAverageViewDuration: Math.round(
      shortsPlayback.averageViewDuration || 0
    ),
    shortsShownInFeed,
    shortsSubscribersGained,
  };
}

// Rule 3: Live Subscriber End-of-Period & Growth Rate without storing historical DB rows
async function fetchLiveSubscriberStats(
  youtubeChannelId,
  accessToken,
  endDate,
  subscribersGainedInPeriod,
  subscribersLostInPeriod
) {
  const chRes = await fetch(
    `${YOUTUBE_DATA_API_BASE}/channels?part=statistics&id=${encodeURIComponent(youtubeChannelId)}`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  const chData = await chRes.json().catch(() => null);
  const currentSubs =
    Number(chData?.items?.[0]?.statistics?.subscriberCount) || 0;

  const todayStr = new Date().toISOString().slice(0, 10);
  let netSubsAfterEnd = 0;

  if (endDate < todayStr) {
    const afterStart = nextDayString(endDate);
    if (afterStart <= todayStr) {
      const afterRes = await queryAnalyticsRow(
        youtubeChannelId,
        accessToken,
        afterStart,
        todayStr,
        ["subscribersGained", "subscribersLost"]
      );
      if (afterRes.ok) {
        const afterMap = mapAnalyticsResult(afterRes.data);
        netSubsAfterEnd =
          (afterMap.subscribersGained || 0) - (afterMap.subscribersLost || 0);
      }
    }
  }

  const subscribersLastOfMonth = Math.max(0, currentSubs - netSubsAfterEnd);
  const netSubsInPeriod = subscribersGainedInPeriod - subscribersLostInPeriod;
  const startingSubs = Math.max(0, subscribersLastOfMonth - netSubsInPeriod);

  const subscriberGrowthRate =
    startingSubs > 0
      ? Number(((netSubsInPeriod / startingSubs) * 100).toFixed(2))
      : 0;

  return {
    subscribersLastOfMonth,
    subscriberGrowthRate,
  };
}

async function buildChannelReportRow(channelDoc, startDate, endDate) {
  const accessToken = await getValidAccessToken(channelDoc);

  if (!channelDoc.reachJobId) {
    const jobId = await ensureReachJob(accessToken);
    if (jobId) {
      channelDoc.reachJobId = jobId;
      await channelDoc.save();
    }
  }

  const suffix = channelDoc.youtubeChannelId.startsWith("UC")
    ? channelDoc.youtubeChannelId.slice(2)
    : channelDoc.youtubeChannelId;

  const [longFormUploads, shortsUploads, analyticsMap, reach] = await Promise.all([
    fetchPlaylistUploadStats(
      `UULF${suffix}`,
      accessToken,
      startDate,
      endDate
    ),
    fetchPlaylistUploadStats(
      `UUSH${suffix}`,
      accessToken,
      startDate,
      endDate
    ),
    fetchPackedChannelAnalytics(
      channelDoc.youtubeChannelId,
      accessToken,
      startDate,
      endDate
    ),
    fetchReachMetricsForRange(
      accessToken,
      channelDoc.reachJobId,
      startDate,
      endDate
    ),
  ]);

  const noVideo = longFormUploads.count;
  const noShorts = shortsUploads.count;
  const shortsMap = await fetchShortsAnalytics(
    channelDoc.youtubeChannelId,
    accessToken,
    startDate,
    endDate,
    shortsUploads.videoIds
  );

  const grossSubscribersGained = analyticsMap.subscribersGained || 0;
  const subscribersLost = analyticsMap.subscribersLost || 0;
  // Match YouTube Studio Overview "Subscribers" card & Sheet formula (=G_prev + F_curr): net subscribers
  const netSubscribersGained = grossSubscribersGained - subscribersLost;

  const { subscribersLastOfMonth, subscriberGrowthRate } =
    await fetchLiveSubscriberStats(
      channelDoc.youtubeChannelId,
      accessToken,
      endDate,
      grossSubscribersGained,
      subscribersLost
    );

  const { year, monthLabel, dateOfReport } = formatRangeLabels(
    startDate,
    endDate
  );
  const adminName =
    channelDoc.authorAdminId?.name ||
    channelDoc.authorAdminId?.userName ||
    "Author";

  return {
    youtubeChannelId: channelDoc.youtubeChannelId,
    year,
    dateOfReport,
    adminName,
    channelName: channelDoc.channelTitle,
    month: monthLabel,
    subscribersGained: netSubscribersGained,
    subscribersLastOfMonth,
    subscriberGrowthRate,
    totalViews: analyticsMap.views || 0,
    noVideo,
    noShorts,
    totalWatchTimeHours: Number(
      ((analyticsMap.estimatedMinutesWatched || 0) / 60).toFixed(2)
    ),
    numberOfComments: analyticsMap.comments || 0,
    revenue: Number((analyticsMap.estimatedRevenue || 0).toFixed(2)),
    shortsRevenue: shortsMap.shortsRevenue,
    impressions: reach.impressions,
    ctr: reach.ctr,
    averageViewDuration: Math.round(analyticsMap.averageViewDuration || 0),
    shortsViews: shortsMap.shortsViews,
    shortsEngagedViews: shortsMap.shortsEngagedViews,
    shortsWatchTimeHours: shortsMap.shortsWatchTimeHours,
    shortsAverageViewDuration: shortsMap.shortsAverageViewDuration,
    shortsShownInFeed: shortsMap.shortsShownInFeed,
    shortsSubscribersGained: shortsMap.shortsSubscribersGained,
  };
}

module.exports = {
  buildChannelReportRow,
};
