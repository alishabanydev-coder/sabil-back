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
async function countPlaylistUploadsInRange(
  playlistId,
  accessToken,
  startDate,
  endDate
) {
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const endMs = Date.parse(`${endDate}T23:59:59.999Z`);

  let count = 0;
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
      return 0; // Channel has 0 uploads of this type
    }

    const data = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(data?.items) || data.items.length === 0) {
      break;
    }

    let reachedOlderItems = false;
    for (const item of data.items) {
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

  return count;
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
      if (header.columnType === "DIMENSION") {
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

// Rule 2b: Shorts-specific metrics (Revenue, Views, Watch Time, Avg View Duration, Shown in Feed, Subs Gained)
async function fetchShortsAnalytics(
  youtubeChannelId,
  accessToken,
  startDate,
  endDate
) {
  const queryDailyShortsSubsAndRevenue = async () => {
    let res = await queryAnalyticsReport(
      youtubeChannelId,
      accessToken,
      startDate,
      endDate,
      ["subscribersGained", "subscribersLost", "estimatedRevenue"],
      { dimensions: "day,creatorContentType" }
    );

    if (!res.ok && res.status === 403) {
      res = await queryAnalyticsReport(
        youtubeChannelId,
        accessToken,
        startDate,
        endDate,
        ["subscribersGained", "subscribersLost"],
        { dimensions: "day,creatorContentType" }
      );
    }

    return res;
  };

  const [playbackRes, dailyRes, feedLocationRes] = await Promise.all([
    queryAnalyticsReport(
      youtubeChannelId,
      accessToken,
      startDate,
      endDate,
      [
        "views",
        "engagedViews",
        "estimatedMinutesWatched",
        "averageViewDuration",
      ],
      { dimensions: "creatorContentType" }
    ),
    queryDailyShortsSubsAndRevenue(),
    queryAnalyticsReport(
      youtubeChannelId,
      accessToken,
      startDate,
      endDate,
      ["views", "engagedViews"],
      { dimensions: "insightPlaybackLocationType,creatorContentType" }
    ),
  ]);

  const playbackRows = playbackRes.ok ? mapAnalyticsRows(playbackRes.data) : [];
  const shortsPlayback =
    playbackRows.find((r) => r.creatorContentType === "SHORTS") || {};

  const dailyRows = dailyRes.ok ? mapAnalyticsRows(dailyRes.data) : [];
  let shortsGrossSubs = 0;
  let shortsLostSubs = 0;
  let shortsRevenueSum = 0;

  for (const r of dailyRows) {
    if (r.creatorContentType !== "SHORTS") continue;
    shortsGrossSubs += r.subscribersGained || 0;
    shortsLostSubs += r.subscribersLost || 0;
    shortsRevenueSum += r.estimatedRevenue || 0;
  }

  const locationRows = feedLocationRes.ok
    ? mapAnalyticsRows(feedLocationRes.data)
    : [];
  const shortsFeedRow =
    locationRows.find(
      (r) =>
        r.creatorContentType === "SHORTS" &&
        r.insightPlaybackLocationType === "SHORTS_FEED"
    ) || {};

  return {
    shortsRevenue: Number(shortsRevenueSum.toFixed(2)),
    shortsViews: shortsPlayback.views || 0,
    shortsEngagedViews: shortsPlayback.engagedViews || 0,
    shortsWatchTimeHours: Number(
      ((shortsPlayback.estimatedMinutesWatched || 0) / 60).toFixed(2)
    ),
    shortsAverageViewDuration: Math.round(
      shortsPlayback.averageViewDuration || 0
    ),
    shortsShownInFeed: shortsFeedRow.views || 0,
    shortsSubscribersGained: shortsGrossSubs - shortsLostSubs,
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

  const [noVideo, noShorts, analyticsMap, shortsMap, reach] = await Promise.all([
    countPlaylistUploadsInRange(
      `UULF${suffix}`,
      accessToken,
      startDate,
      endDate
    ),
    countPlaylistUploadsInRange(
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
    fetchShortsAnalytics(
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
