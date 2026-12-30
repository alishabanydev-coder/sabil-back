const jwt = require("jsonwebtoken");
const YoutubeChannelToken = require("../models/youtubeChannelToken.model");

const GOOGLE_OAUTH_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const YOUTUBE_API_BASE_URL = "https://www.googleapis.com/youtube/v3";
const YOUTUBE_READONLY_SCOPE =
  "https://www.googleapis.com/auth/youtube.readonly";

function getGoogleOAuthConfig(req) {
  const clientId = (process.env.GOOGLE_CLIENT_ID || "").trim();
  const clientSecret = (process.env.GOOGLE_CLIENT_SECRET || "").trim();
  let redirectUri = (process.env.GOOGLE_REDIRECT_URI || "").trim();

  if (!redirectUri && req) {
    const protocol = req.headers["x-forwarded-proto"] || req.protocol || "http";
    const host =
      req.headers["x-forwarded-host"] || req.get("host") || "localhost:5000";
    redirectUri = `${protocol}://${host}/api/channels/youtube/oauth/callback`;
  }

  return {
    clientId,
    clientSecret,
    redirectUri,
    isConfigured: Boolean(clientId && clientSecret),
  };
}

function createOAuthStateToken(adminId) {
  const secret = process.env.ADMIN_JWT_SECRET;
  if (!secret) {
    throw new Error("ADMIN_JWT_SECRET is not configured.");
  }

  return jwt.sign(
    {
      purpose: "youtube_oauth",
      adminId: adminId ? adminId.toString() : "",
    },
    secret,
    { expiresIn: "15m" }
  );
}

function verifyOAuthStateToken(stateToken) {
  const secret = process.env.ADMIN_JWT_SECRET;
  if (!secret || typeof stateToken !== "string" || !stateToken.trim()) {
    return null;
  }

  try {
    const payload = jwt.verify(stateToken, secret);
    if (payload?.purpose !== "youtube_oauth") {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function buildGoogleAuthUrl(req, adminId) {
  const { clientId, redirectUri, isConfigured } = getGoogleOAuthConfig(req);
  if (!isConfigured) {
    throw new Error(
      "Google OAuth is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in backend/.env."
    );
  }

  const state = createOAuthStateToken(adminId);
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: YOUTUBE_READONLY_SCOPE,
    access_type: "offline",
    prompt: "consent select_account",
    include_granted_scopes: "true",
    state,
  });

  return `${GOOGLE_OAUTH_AUTH_URL}?${params.toString()}`;
}

async function exchangeCodeForTokens(req, code) {
  const { clientId, clientSecret, redirectUri, isConfigured } =
    getGoogleOAuthConfig(req);
  if (!isConfigured) {
    throw new Error("Google OAuth is not configured on the server.");
  }

  const response = await fetch(GOOGLE_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }).toString(),
  });

  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.access_token) {
    throw new Error(
      data?.error_description ||
        data?.error ||
        "Failed to exchange Google authorization code."
    );
  }

  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token || "",
    expiresIn: Number(data.expires_in) || 3500,
  };
}

async function refreshAccessTokenForChannel(channelTokenDoc) {
  const { clientId, clientSecret, isConfigured } = getGoogleOAuthConfig();
  if (!isConfigured) {
    throw new Error(
      "Google OAuth is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in backend/.env."
    );
  }

  if (
    channelTokenDoc.accessToken &&
    channelTokenDoc.accessTokenExpiresAt &&
    new Date(channelTokenDoc.accessTokenExpiresAt).getTime() >
      Date.now() + 60 * 1000
  ) {
    return channelTokenDoc.accessToken;
  }

  const response = await fetch(GOOGLE_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: channelTokenDoc.refreshToken,
      grant_type: "refresh_token",
    }).toString(),
  });

  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.access_token) {
    throw new Error(
      data?.error_description ||
        data?.error ||
        `Failed to refresh token for YouTube channel "${channelTokenDoc.channelTitle}". Please reconnect this channel.`
    );
  }

  const expiresIn = Number(data.expires_in) || 3500;
  channelTokenDoc.accessToken = data.access_token;
  channelTokenDoc.accessTokenExpiresAt = new Date(
    Date.now() + expiresIn * 1000
  );
  await channelTokenDoc.save();

  return data.access_token;
}

async function fetchMyYouTubeChannelProfile(accessToken) {
  const url = `${YOUTUBE_API_BASE_URL}/channels?part=snippet&mine=true`;
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(
      data?.error?.message ||
        "Failed to read YouTube channel profile from Google."
    );
  }

  const item = Array.isArray(data?.items) ? data.items[0] : null;
  if (!item?.id) {
    throw new Error(
      "No YouTube channel was found on the selected Google account."
    );
  }

  const snippet = item.snippet || {};
  const thumbnail =
    snippet.thumbnails?.default?.url ||
    snippet.thumbnails?.medium?.url ||
    snippet.thumbnails?.high?.url ||
    "";

  return {
    youtubeChannelId: item.id,
    channelTitle: snippet.title || "YouTube Channel",
    customUrl: snippet.customUrl || "",
    channelThumbnail: thumbnail,
  };
}

function extractYouTubeVideoId(input) {
  if (typeof input !== "string") {
    return null;
  }

  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }

  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) {
    return trimmed;
  }

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.replace(/^www\./i, "").toLowerCase();

    if (host === "youtu.be") {
      const id = parsed.pathname.split("/").filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }

    if (
      host === "youtube.com" ||
      host === "m.youtube.com" ||
      host === "music.youtube.com" ||
      host === "youtube-nocookie.com"
    ) {
      const vParam = parsed.searchParams.get("v");
      if (vParam && /^[a-zA-Z0-9_-]{11}$/.test(vParam)) {
        return vParam;
      }

      const pathParts = parsed.pathname.split("/").filter(Boolean);
      if (
        pathParts.length >= 2 &&
        ["embed", "shorts", "live", "v"].includes(pathParts[0]) &&
        /^[a-zA-Z0-9_-]{11}$/.test(pathParts[1])
      ) {
        return pathParts[1];
      }
    }
  } catch {
    // Fall through to regex match
  }

  const regexMatch = trimmed.match(
    /(?:youtube\.com\/(?:watch\?.*v=|embed\/|shorts\/|live\/|v\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/
  );
  return regexMatch ? regexMatch[1] : null;
}

async function getConnectedYouTubeAccessToken() {
  const connectedChannels = await YoutubeChannelToken.find({})
    .select("+refreshToken +accessToken +accessTokenExpiresAt")
    .sort({ updatedAt: -1 });

  if (connectedChannels.length === 0) {
    throw new Error(
      'No YouTube channel is connected yet. Click "Connect YouTube" in the Channels tab first.'
    );
  }

  let lastTokenError = null;
  for (const channelDoc of connectedChannels) {
    try {
      return await refreshAccessTokenForChannel(channelDoc);
    } catch (error) {
      lastTokenError = error;
    }
  }

  throw (
    lastTokenError ||
    new Error("Failed to authenticate with any connected YouTube channel.")
  );
}

async function getAccessTokenForYouTubeChannel(youtubeChannelId) {
  const channelDoc = youtubeChannelId
    ? await YoutubeChannelToken.findOne({ youtubeChannelId }).select(
        "+refreshToken +accessToken +accessTokenExpiresAt"
      )
    : null;
  if (!channelDoc) {
    throw new Error(
      'This YouTube channel is not connected. Click "Connect YouTube" first.'
    );
  }
  return refreshAccessTokenForChannel(channelDoc);
}

async function listMyPlaylists(accessToken) {
  const playlists = [];
  let pageToken = "";

  do {
    const params = new URLSearchParams({
      part: "snippet,status,contentDetails",
      mine: "true",
      maxResults: "50",
    });
    if (pageToken) params.set("pageToken", pageToken);

    const response = await fetch(
      `${YOUTUBE_API_BASE_URL}/playlists?${params}`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      }
    );
    const data = await readYouTubeResponse(response);

    for (const item of data?.items || []) {
      playlists.push({
        youtubePlaylistId: item.id,
        title: item.snippet?.title || "",
        description: item.snippet?.description || "",
        thumbnailUrls: collectYouTubeThumbnailUrls(item.snippet?.thumbnails),
        privacyStatus: item.status?.privacyStatus || "private",
        youtubePublishedAt: Date.parse(item.snippet?.publishedAt) || 0,
      });
    }

    pageToken = data?.nextPageToken || "";
  } while (pageToken);

  return playlists;
}

async function readYouTubeResponse(response) {
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(data?.error?.message || "YouTube Data API request failed.");
  }
  return data;
}

function getYouTubeApiKey() {
  const apiKey = (process.env.YOUTUBE_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error("YOUTUBE_API_KEY is not configured in backend/.env.");
  }
  return apiKey;
}

function channelTabPlaylistId(channelId, prefix) {
  if (
    typeof channelId !== "string" ||
    !channelId.startsWith("UC") ||
    channelId.length < 3
  ) {
    return "";
  }
  return `${prefix}${channelId.slice(2)}`;
}

function channelShortsPlaylistId(channelId) {
  return channelTabPlaylistId(channelId, "UUSH");
}

function channelLongFormPlaylistId(channelId) {
  return channelTabPlaylistId(channelId, "UULF");
}

function playlistEntryThumbnail(thumbnails) {
  const orderedKeys = ["medium", "high", "default", "standard", "maxres"];
  for (const key of orderedKeys) {
    const url = thumbnails?.[key]?.url;
    if (typeof url === "string" && url.startsWith("https://")) {
      return url;
    }
  }
  return "";
}

async function listPlaylistEntries(
  playlistId,
  { allowMissing = false, accessToken = "" } = {}
) {
  const entries = [];
  let pageToken = "";

  do {
    const params = new URLSearchParams({
      part: "snippet,contentDetails,status",
      maxResults: "50",
      playlistId,
    });
    if (pageToken) {
      params.set("pageToken", pageToken);
    }

    if (!accessToken) params.set("key", getYouTubeApiKey());

    const pageResponse = await fetch(
      `${YOUTUBE_API_BASE_URL}/playlistItems?${params}`,
      accessToken ? { headers: { Authorization: `Bearer ${accessToken}` } } : {}
    );

    const pageData = await pageResponse.json().catch(() => null);
    if (!pageResponse.ok) {
      const message =
        pageData?.error?.message || "YouTube Data API request failed.";
      if (
        allowMissing &&
        (pageResponse.status === 404 || /not found/i.test(message))
      ) {
        return [];
      }
      throw new Error(message);
    }

    const items = Array.isArray(pageData?.items) ? pageData.items : [];
    items.forEach((item) => {
      const videoId =
        item?.contentDetails?.videoId || item?.snippet?.resourceId?.videoId;
      if (typeof videoId !== "string" || !videoId.trim()) {
        return;
      }
      const snippet = item?.snippet || {};
      const publishedAt =
        item?.contentDetails?.videoPublishedAt || snippet.publishedAt || null;
      entries.push({
        videoId: videoId.trim(),
        title: typeof snippet.title === "string" ? snippet.title.trim() : "",
        publishedAt: typeof publishedAt === "string" ? publishedAt : null,
        thumbnailUrl: playlistEntryThumbnail(snippet.thumbnails),
        position: Number(snippet.position) || 0,
        ownerChannelId: snippet.videoOwnerChannelId || "",
        addedAt: Date.parse(snippet.publishedAt) || 0,
        privacyStatus: item?.status?.privacyStatus || "",
      });
    });

    pageToken =
      typeof pageData?.nextPageToken === "string" ? pageData.nextPageToken : "";
  } while (pageToken);

  return entries;
}

async function listPlaylistVideoIds(playlistId, options) {
  const entries = await listPlaylistEntries(playlistId, options);
  return entries.map((entry) => entry.videoId);
}

function selectChannelEntriesToAdd(
  uploadEntries,
  longFormEntries,
  shortIds,
  { trustLongForm = true } = {}
) {
  const uploads = Array.isArray(uploadEntries) ? uploadEntries : [];
  const longForm = Array.isArray(longFormEntries) ? longFormEntries : [];
  const shorts = shortIds instanceof Set ? shortIds : new Set(shortIds || []);
  const longFormIds = new Set(
    longForm
      .map((entry) =>
        typeof entry?.videoId === "string" ? entry.videoId.trim() : ""
      )
      .filter(Boolean)
  );
  const selected = [];
  const seen = new Set();

  const push = (entry) => {
    const videoId =
      typeof entry?.videoId === "string" ? entry.videoId.trim() : "";
    if (!videoId || seen.has(videoId)) {
      return;
    }
    const shortOnly =
      trustLongForm && shorts.has(videoId) && !longFormIds.has(videoId);
    if (shortOnly) {
      return;
    }
    seen.add(videoId);
    selected.push({
      videoId,
      title: typeof entry.title === "string" ? entry.title : "",
      publishedAt:
        typeof entry.publishedAt === "string" ? entry.publishedAt : null,
      thumbnailUrl:
        typeof entry.thumbnailUrl === "string" ? entry.thumbnailUrl : "",
    });
  };

  uploads.forEach(push);
  longForm.forEach(push);
  return selected;
}

function orderEntriesOldestFirst(entries, uploadEntries) {
  const list = Array.isArray(entries) ? entries : [];
  const uploads = Array.isArray(uploadEntries) ? uploadEntries : [];
  const newestIndex = new Map();
  uploads.forEach((entry, index) => {
    const videoId =
      typeof entry?.videoId === "string" ? entry.videoId.trim() : "";
    if (videoId && !newestIndex.has(videoId)) {
      newestIndex.set(videoId, index);
    }
  });
  const total = uploads.length;

  return list
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const aTime = Date.parse(a.entry?.publishedAt || "");
      const bTime = Date.parse(b.entry?.publishedAt || "");
      const aHasTime = !Number.isNaN(aTime);
      const bHasTime = !Number.isNaN(bTime);
      if (aHasTime && bHasTime && aTime !== bTime) {
        return aTime - bTime;
      }

      const aRank = newestIndex.has(a.entry?.videoId)
        ? total - newestIndex.get(a.entry.videoId)
        : Number.MAX_SAFE_INTEGER;
      const bRank = newestIndex.has(b.entry?.videoId)
        ? total - newestIndex.get(b.entry.videoId)
        : Number.MAX_SAFE_INTEGER;
      if (aRank !== bRank) {
        return aRank - bRank;
      }
      return a.index - b.index;
    })
    .map((item) => item.entry);
}

async function listChannelUploadVideoIds(channelId) {
  const entries = await listChannelUploadEntries(channelId);
  return entries.map((entry) => entry.videoId);
}

async function listChannelUploadEntries(channelId) {
  const params = new URLSearchParams({
    part: "contentDetails",
    id: channelId,
    key: getYouTubeApiKey(),
  });
  const channelResponse = await fetch(
    `${YOUTUBE_API_BASE_URL}/channels?${params.toString()}`
  );
  const channelData = await readYouTubeResponse(channelResponse);
  const uploadsPlaylistId =
    channelData?.items?.[0]?.contentDetails?.relatedPlaylists?.uploads || "";

  if (!uploadsPlaylistId) {
    throw new Error(
      "YouTube did not return an uploads playlist for this channel."
    );
  }

  return listPlaylistEntries(uploadsPlaylistId);
}

async function listChannelLongFormEntries(channelId) {
  const playlistId = channelLongFormPlaylistId(channelId);
  if (!playlistId) {
    return [];
  }
  return listPlaylistEntries(playlistId, { allowMissing: true });
}

async function listChannelShortVideoIds(channelId) {
  const playlistId = channelShortsPlaylistId(channelId);
  if (!playlistId) {
    return [];
  }
  return listPlaylistVideoIds(playlistId, { allowMissing: true });
}

async function fetchYouTubeVideosByIds(videoIds) {
  const apiKey = getYouTubeApiKey();
  const uniqueIds = [
    ...new Set(
      videoIds.filter(
        (videoId) => typeof videoId === "string" && videoId.trim()
      )
    ),
  ];
  const details = [];

  for (let index = 0; index < uniqueIds.length; index += 50) {
    const chunk = uniqueIds.slice(index, index + 50);
    const params = new URLSearchParams({
      part: "snippet,statistics,contentDetails",
      id: chunk.join(","),
      maxResults: "50",
      key: apiKey,
    });
    const response = await fetch(
      `${YOUTUBE_API_BASE_URL}/videos?${params.toString()}`
    );
    const data = await readYouTubeResponse(response);
    const items = Array.isArray(data?.items) ? data.items : [];
    items.forEach((item) => {
      if (item?.id) {
        details.push(formatYouTubeVideoItem(item, true));
      }
    });
  }

  return details;
}

async function callYouTubeVideosList(videoId) {
  const params = new URLSearchParams({
    part: "snippet,statistics,contentDetails",
    id: videoId,
    key: getYouTubeApiKey(),
  });
  const response = await fetch(
    `${YOUTUBE_API_BASE_URL}/videos?${params.toString()}`
  );

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(data?.error?.message || "YouTube Data API request failed.");
  }

  const item = Array.isArray(data?.items) ? data.items[0] : null;
  return item || null;
}

function collectYouTubeThumbnailUrls(thumbnails) {
  const orderedKeys = ["maxres", "standard", "high", "medium", "default"];
  const urls = [];

  orderedKeys.forEach((key) => {
    const url = thumbnails?.[key]?.url;
    if (
      typeof url === "string" &&
      url.startsWith("https://") &&
      !urls.includes(url)
    ) {
      urls.push(url);
    }
  });

  return urls;
}

function parseYouTubeDuration(value) {
  if (typeof value !== "string") {
    return 0;
  }

  const match = value
    .trim()
    .match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i);

  if (!match) {
    return 0;
  }

  const days = Number(match[1] || 0);
  const hours = Number(match[2] || 0);
  const minutes = Number(match[3] || 0);
  const seconds = Number(match[4] || 0);

  return Math.max(
    0,
    Math.round(days * 86400 + hours * 3600 + minutes * 60 + seconds)
  );
}

function formatYouTubeVideoItem(item, matchedOwnerChannel) {
  const snippet = item?.snippet || {};
  const statistics = item?.statistics || {};
  const thumbnails = snippet.thumbnails || {};
  const thumbnailUrls = collectYouTubeThumbnailUrls(thumbnails);
  const bestThumbnail = thumbnailUrls[0] || "";

  return {
    youtubeVideoId: item?.id || "",
    youtubeChannelId: snippet.channelId || "",
    youtubeChannelTitle: snippet.channelTitle || "",
    title: snippet.title || "",
    description: snippet.description || "",
    tags: Array.isArray(snippet.tags)
      ? snippet.tags.map((tag) => String(tag).trim()).filter(Boolean)
      : [],
    viewCount: Math.max(0, Number(statistics.viewCount) || 0),
    likeCount: Math.max(0, Number(statistics.likeCount) || 0),
    commentCount: Math.max(0, Number(statistics.commentCount) || 0),
    duration: parseYouTubeDuration(item?.contentDetails?.duration),
    thumbnailUrl: bestThumbnail,
    thumbnailUrls,
    publishedAt: snippet.publishedAt || null,
    matchedOwnerChannel: Boolean(matchedOwnerChannel),
  };
}

async function fetchYouTubeVideoDetailsByUrlOrId(videoUrlOrId) {
  const videoId = extractYouTubeVideoId(videoUrlOrId);
  if (!videoId) {
    throw new Error(
      "Could not extract a valid 11-character YouTube video ID from the URL."
    );
  }

  const item = await callYouTubeVideosList(videoId);
  if (!item) {
    throw new Error("Video was not found on YouTube (or is set to Private).");
  }

  return formatYouTubeVideoItem(item, true);
}

module.exports = {
  getGoogleOAuthConfig,
  buildGoogleAuthUrl,
  verifyOAuthStateToken,
  exchangeCodeForTokens,
  fetchMyYouTubeChannelProfile,
  extractYouTubeVideoId,
  fetchYouTubeVideoDetailsByUrlOrId,
  getConnectedYouTubeAccessToken,
  listChannelUploadVideoIds,
  listChannelUploadEntries,
  listChannelLongFormEntries,
  listChannelShortVideoIds,
  selectChannelEntriesToAdd,
  orderEntriesOldestFirst,
  fetchYouTubeVideosByIds,
  getAccessTokenForYouTubeChannel,
  listMyPlaylists,
  listPlaylistEntries,
};
