const path = require("path");
const mongoose = require("mongoose");
const { ADMIN_ROLES } = require("../../adminPermissions");
const Project = require("../../models/project.model");
const Video = require("../../models/video.model");
const ProjectBreakDown = require("../../models/projectBreakDown.model");
const Catalogue = require("../../models/catalogue.model");
const YoutubeChannelToken = require("../../models/youtubeChannelToken.model");
const { getAdminPermission } = require("../../middleware/adminAuth");
const { deleteStoredUpload } = require("../../lib/uploads");
const {
  normalizeCatalogueImagePath,
  normalizeProjectAsset,
  normalizeProjectThumbnailPath,
  normalizePublicProjectThumbnailPath,
} = require("../../lib/mediaPaths");
const {
  isVideoPublished,
  publishedVideoQuery,
  normalizeAdminChannelVideo,
} = require("../../lib/videos");
const {
  getGoogleOAuthConfig,
  buildGoogleAuthUrl,
  verifyOAuthStateToken,
  exchangeCodeForTokens,
  fetchMyYouTubeChannelProfile,
  extractYouTubeVideoId,
  fetchYouTubeVideoDetailsByUrlOrId,
  fetchYouTubeVideosByIds,
  listChannelLongFormEntries,
  listChannelShortVideoIds,
  listChannelUploadEntries,
  listChannelUploadVideoIds,
  orderEntriesOldestFirst,
  selectChannelEntriesToAdd,
} = require("../../lib/youtube");
const {
  buildYouTubePosterFilename,
  convertUploadedPosterFile,
  resolveDeletableVideoThumbnail,
  resolveStoredVideoPoster,
  saveYouTubePosterAsWebp,
} = require("../../lib/posterImage");
const { fail } = require("../../lib/httpError");
const { parseTagsInput } = require("./channel.validation");

async function removePosterIfUnused(posterPath, keepPath = "") {
  const resolved = resolveDeletableVideoThumbnail(posterPath);
  const resolvedKeepPath = resolveDeletableVideoThumbnail(keepPath);
  if (!resolved || resolved === resolvedKeepPath) {
    return;
  }

  const inUse = await Video.exists({ thumbnail: resolved });
  if (!inUse) {
    deleteStoredUpload(resolved);
  }
}

async function storeIncomingVideoPoster(req) {
  if (req.file) {
    await convertUploadedPosterFile(req.file);
    return `/uploads/video-thumbnails/${req.file.filename}`;
  }

  return resolveStoredVideoPoster(req.body?.thumbnail);
}

function duplicateEpisodeMessage(season, episode) {
  return `Season ${season}, episode ${episode} already exists for this project.`;
}

async function listConnectedYouTubeChannels(req) {
  const config = getGoogleOAuthConfig(req);
  const channels = await YoutubeChannelToken.find({}).sort({
    channelTitle: 1,
    updatedAt: -1,
  });

  return {
    oauthConfigured: config.isConfigured,
    redirectUri: config.redirectUri,
    channels: channels.map((doc) => ({
      _id: doc._id.toString(),
      youtubeChannelId: doc.youtubeChannelId,
      channelTitle: doc.channelTitle,
      channelThumbnail: doc.channelThumbnail || "",
      customUrl: doc.customUrl || "",
      updatedAt: doc.updatedAt,
    })),
  };
}

async function startYouTubeOAuth(req) {
  try {
    return { authUrl: buildGoogleAuthUrl(req, req.admin?._id) };
  } catch (error) {
    throw fail(400, error.message || "Failed to start YouTube OAuth.");
  }
}

async function connectYouTubeChannel(req, query = {}) {
  const { code, state, error: oauthError } = query;

  if (oauthError) {
    throw fail(400, `Google sign-in was cancelled or denied (${oauthError}).`);
  }

  const statePayload = verifyOAuthStateToken(state);
  if (!statePayload) {
    throw fail(
      400,
      'The OAuth state token is invalid or expired. Please click "Connect YouTube" again from the Admin panel.'
    );
  }

  if (typeof code !== "string" || !code.trim()) {
    throw fail(400, "Missing authorization code from Google.");
  }

  try {
    const tokenResult = await exchangeCodeForTokens(req, code.trim());
    const channelProfile = await fetchMyYouTubeChannelProfile(
      tokenResult.accessToken
    );
    const existingChannel = await YoutubeChannelToken.findOne({
      youtubeChannelId: channelProfile.youtubeChannelId,
    }).select("+refreshToken");
    const refreshTokenToStore =
      tokenResult.refreshToken || existingChannel?.refreshToken || "";

    if (!refreshTokenToStore) {
      throw fail(
        400,
        "Google did not return a refresh token. Please try connecting again and ensure you click Allow."
      );
    }

    const updatedDoc = await YoutubeChannelToken.findOneAndUpdate(
      { youtubeChannelId: channelProfile.youtubeChannelId },
      {
        $set: {
          channelTitle: channelProfile.channelTitle,
          channelThumbnail: channelProfile.channelThumbnail,
          customUrl: channelProfile.customUrl,
          refreshToken: refreshTokenToStore,
          accessToken: tokenResult.accessToken,
          accessTokenExpiresAt: new Date(
            Date.now() + tokenResult.expiresIn * 1000
          ),
          connectedByAdminId: mongoose.Types.ObjectId.isValid(
            statePayload.adminId
          )
            ? statePayload.adminId
            : null,
        },
      },
      { upsert: true, new: true }
    );

    return {
      title: updatedDoc.channelTitle,
      message: `Connected "${updatedDoc.channelTitle}" successfully. This window will close automatically.`,
      channel: {
        _id: updatedDoc._id.toString(),
        youtubeChannelId: updatedDoc.youtubeChannelId,
        channelTitle: updatedDoc.channelTitle,
        channelThumbnail: updatedDoc.channelThumbnail,
        customUrl: updatedDoc.customUrl,
        updatedAt: updatedDoc.updatedAt,
      },
    };
  } catch (error) {
    if (error.statusCode) {
      throw error;
    }
    throw fail(400, error.message || "Failed to connect YouTube channel.");
  }
}

async function disconnectYouTubeChannel(youtubeChannelId) {
  const deleted = await YoutubeChannelToken.findOneAndDelete({
    youtubeChannelId,
  });
  if (!deleted) {
    throw fail(404, "Connected YouTube channel not found.");
  }

  return `Disconnected YouTube channel "${deleted.channelTitle}".`;
}

async function fetchYouTubeVideoDetails(targetUrl, previousPoster) {
  try {
    const details = await fetchYouTubeVideoDetailsByUrlOrId(targetUrl);
    let posterError = "";

    try {
      const storedPoster = await saveYouTubePosterAsWebp(
        details.thumbnailUrls,
        buildYouTubePosterFilename(details.youtubeVideoId)
      );
      details.thumbnail = storedPoster;
    } catch (error) {
      posterError = error.message || "Failed to save the YouTube poster.";
    }

    if (details.thumbnail && path.basename(previousPoster).startsWith("yt-")) {
      await removePosterIfUnused(previousPoster, details.thumbnail);
    }

    delete details.thumbnailUrls;

    return {
      ...details,
      posterError,
    };
  } catch (error) {
    if (error.statusCode) {
      throw error;
    }
    throw fail(
      400,
      error.message || "Failed to fetch video details from YouTube."
    );
  }
}

function projectChannelId(videos) {
  const counts = new Map();

  videos.forEach((video) => {
    const channelId = typeof video.youtubeChannelId === "string" ? video.youtubeChannelId.trim() : "";
    if (!channelId) {
      return;
    }
    counts.set(channelId, (counts.get(channelId) || 0) + 1);
  });

  let chosen = "";
  let highestCount = 0;
  counts.forEach((count, channelId) => {
    if (count > highestCount) {
      chosen = channelId;
      highestCount = count;
    }
  });

  return chosen;
}

function youTubePublishedAtMs(value) {
  const time = Date.parse(typeof value === "string" ? value : "");
  return Number.isFinite(time) && time > 0 ? time : 0;
}

function videoYouTubeId(video) {
  const storedId = typeof video.youtubeVideoId === "string" ? video.youtubeVideoId.trim() : "";
  if (storedId) {
    return storedId;
  }
  return extractYouTubeVideoId(video.url) || "";
}

function nextImportSlot(videos) {
  let season = 1;
  let episode = 0;

  videos.forEach((video) => {
    const videoSeason = Number(video.season) || 1;
    const videoEpisode = Number(video.episode) || 0;
    if (videoSeason > season || (videoSeason === season && videoEpisode > episode)) {
      season = videoSeason;
      episode = videoEpisode;
    }
  });

  const usedPairs = new Set(
    videos.map((video) => `${Number(video.season) || 1}:${Number(video.episode) || 0}`)
  );

  return () => {
    episode += 1;
    while (usedPairs.has(`${season}:${episode}`)) {
      episode += 1;
    }
    usedPairs.add(`${season}:${episode}`);
    return { season, episode };
  };
}

async function updateExistingVideoFromYouTube(video, details, overwriteText) {
  const videoId = details.youtubeVideoId || videoYouTubeId(video);
  const previousThumbnail = video.thumbnail;
  let storedPoster = "";
  let posterWasSaved = false;
  let posterError = "";

  if (overwriteText && details.title) {
    video.title = details.title.slice(0, 180);
  }
  if (overwriteText && details.description) {
    video.description = details.description;
  }
  if (Array.isArray(details.tags) && details.tags.length > 0) {
    video.tags = details.tags;
  }
  video.viewCount = details.viewCount;
  video.likeCount = details.likeCount;
  video.commentCount = details.commentCount;
  video.duration = Math.max(0, Math.round(Number(details.duration) || 0));
  video.youtubeVideoId = videoId;
  if (details.youtubeChannelId) {
    video.youtubeChannelId = details.youtubeChannelId;
  }
  const publishedAt = youTubePublishedAtMs(details.publishedAt);
  if (publishedAt) {
    video.youtubePublishedAt = publishedAt;
  }

  const hasExistingLocalPoster = Boolean(
    resolveStoredVideoPoster(video.thumbnail)
  );

  if (
    (!hasExistingLocalPoster || overwriteText) &&
    Array.isArray(details.thumbnailUrls) &&
    details.thumbnailUrls.length > 0
  ) {
    try {
      storedPoster = await saveYouTubePosterAsWebp(
        details.thumbnailUrls,
        buildYouTubePosterFilename(videoId)
      );
      video.thumbnail = storedPoster;
      posterWasSaved = true;
    } catch (error) {
      posterError = error.message || "Failed to save the poster.";
    }
  }

  try {
    await video.save();
  } catch (error) {
    if (storedPoster) {
      await removePosterIfUnused(storedPoster);
    }
    throw error;
  }

  if (storedPoster && previousThumbnail !== storedPoster) {
    await removePosterIfUnused(previousThumbnail, storedPoster);
  }

  return { posterWasSaved, posterError };
}

async function syncProjectYouTubeVideos(projectId, overwriteText) {
  const videos = await Video.find({ projectId }).sort({
    season: 1,
    episode: 1,
    createdAt: -1,
  });

  if (videos.length === 0) {
    return {
      syncedCount: 0,
      failedCount: 0,
      addedCount: 0,
      videos: [],
      message: "No videos found in this project to sync.",
    };
  }

  let syncedCount = 0;
  let addedCount = 0;
  let failedCount = 0;
  let posterSavedCount = 0;
  let posterFailedCount = 0;
  const errors = [];
  const existingById = new Map();

  videos.forEach((video) => {
    const videoId = videoYouTubeId(video);
    if (videoId && !existingById.has(videoId)) {
      existingById.set(videoId, video);
    }
  });

  const channelId = projectChannelId(videos);

  let detailsById = null;
  let uploadIds = [];
  let shortIds = new Set();
  let discoveryError = "";
  let droppedShortCount = 0;

  if (!channelId) {
    discoveryError = "This project has no YouTube channel id yet, so new uploads were not added.";
  } else {
    try {
      shortIds = new Set(await listChannelShortVideoIds(channelId));
      uploadIds = (await listChannelUploadVideoIds(channelId)).filter(
        (videoId) => !shortIds.has(videoId)
      );
      const details = await fetchYouTubeVideosByIds(
        [...existingById.keys()].filter((videoId) => !shortIds.has(videoId)).concat(uploadIds)
      );
      detailsById = new Map(
        details.filter((item) => item.youtubeVideoId).map((item) => [item.youtubeVideoId, item])
      );
    } catch (error) {
      discoveryError = error.message || "Failed to read this channel's uploads from YouTube.";
    }
  }

  if (discoveryError) {
    errors.push(discoveryError);
  } else if (shortIds.size > 0) {
    const keptVideos = [];
    for (const video of videos) {
      const videoId = videoYouTubeId(video);
      if (video.isPublished === false && shortIds.has(videoId)) {
        await Video.deleteOne({ _id: video._id });
        await removePosterIfUnused(video.thumbnail);
        existingById.delete(videoId);
        droppedShortCount += 1;
        continue;
      }
      keptVideos.push(video);
    }
    videos.splice(0, videos.length, ...keptVideos);
  }

  for (const video of videos) {
    const videoId = videoYouTubeId(video);
    if (!videoId) {
      failedCount += 1;
      errors.push(`"${video.title}": URL is not a recognizable YouTube link.`);
      continue;
    }

    try {
      let details = detailsById ? detailsById.get(videoId) : null;
      if (!details) {
        details = await fetchYouTubeVideoDetailsByUrlOrId(videoId);
      }

      const posterResult = await updateExistingVideoFromYouTube(video, details, overwriteText);
      syncedCount += 1;
      if (posterResult.posterWasSaved) {
        posterSavedCount += 1;
      }
      if (posterResult.posterError) {
        posterFailedCount += 1;
        errors.push(`"${video.title}" poster: ${posterResult.posterError}`);
      }
    } catch (error) {
      failedCount += 1;
      errors.push(`"${video.title}": ${error.message}`);
    }
  }

  if (detailsById) {
    const takeSlot = nextImportSlot(videos);
    const missingIds = uploadIds.filter((videoId) => !existingById.has(videoId)).reverse();
    const POSTER_BATCH_SIZE = 6;
    let posterHostUnreachable = false;
    let posterHostErrorMessage = "";

    for (let index = 0; index < missingIds.length; index += POSTER_BATCH_SIZE) {
      const batchIds = missingIds.slice(index, index + POSTER_BATCH_SIZE);

      if (posterHostUnreachable) {
        failedCount += batchIds.length;
        continue;
      }

      const posterResults = await Promise.all(
        batchIds.map(async (videoId) => {
          const details = detailsById.get(videoId);
          const title = typeof details?.title === "string" ? details.title.trim() : "";
          if (!details || !title) {
            return {
              videoId,
              details: null,
              title: "",
              storedPoster: "",
              error: new Error("YouTube did not return details for this new video."),
            };
          }

          try {
            const storedPoster = await saveYouTubePosterAsWebp(
              details.thumbnailUrls,
              buildYouTubePosterFilename(videoId)
            );
            return { videoId, details, title, storedPoster, error: null };
          } catch (error) {
            return { videoId, details, title, storedPoster: "", error };
          }
        })
      );

      for (const item of posterResults) {
        if (item.error) {
          failedCount += 1;
          const label = item.title || item.videoId;
          errors.push(`"${label}": ${item.error.message || "Failed to add this video."}`);
          if (item.error.isNetworkUnreachable && !posterHostUnreachable) {
            posterHostUnreachable = true;
            posterHostErrorMessage = item.error.message;
          }
          continue;
        }

        const { season, episode } = takeSlot();
        try {
          await Video.create({
            title: item.title.slice(0, 180),
            description: (item.details.description || "").trim() || item.title,
            url: `https://www.youtube.com/watch?v=${item.videoId}`,
            thumbnail: item.storedPoster,
            projectId,
            season,
            episode,
            isPublished: true,
            tags: Array.isArray(item.details.tags) ? item.details.tags : [],
            viewCount: item.details.viewCount,
            likeCount: item.details.likeCount,
            commentCount: item.details.commentCount,
            appViewCount: 0,
            localLikeCount: 0,
            saveCount: 0,
            duration: Math.max(0, Math.round(Number(item.details.duration) || 0)),
            youtubeVideoId: item.videoId,
            youtubeChannelId: item.details.youtubeChannelId || "",
          });
          addedCount += 1;
          posterSavedCount += 1;
        } catch (error) {
          if (item.storedPoster) {
            await removePosterIfUnused(item.storedPoster);
          }
          failedCount += 1;
          errors.push(`"${item.title}": ${error.message || "Failed to add this video."}`);
        }
      }

      if (posterHostUnreachable && posterHostErrorMessage) {
        errors.unshift(posterHostErrorMessage);
      }
    }
  }

  const updatedVideos = await Video.find({ projectId }).sort({
    season: 1,
    episode: 1,
    createdAt: -1,
  });
  const messageParts = [
    failedCount === 0
      ? `Synced ${syncedCount} video(s) from YouTube.`
      : `Synced ${syncedCount} video(s), ${failedCount} skipped.`,
  ];
  if (addedCount > 0) {
    messageParts.push(`Added ${addedCount} new video(s).`);
  } else if (!discoveryError && detailsById && failedCount === 0) {
    messageParts.push(
      shortIds.size > 0
        ? `No new full-length videos found (${shortIds.size} Short(s) skipped).`
        : "No new videos found on this channel."
    );
  }
  if (droppedShortCount > 0) {
    messageParts.push(`Removed ${droppedShortCount} short(s).`);
  }
  if (discoveryError) {
    messageParts.push(discoveryError);
  } else if (failedCount > 0 && errors.length > 0) {
    messageParts.push(errors[0]);
  }
  if (posterSavedCount > 0) {
    messageParts.push(`Saved ${posterSavedCount} poster(s) as WebP.`);
  }
  if (posterFailedCount > 0) {
    messageParts.push(`${posterFailedCount} poster(s) could not be saved.`);
  }

  return {
    syncedCount,
    addedCount,
    failedCount,
    posterSavedCount,
    posterFailedCount,
    errors,
    videos: updatedVideos.map((video) => normalizeAdminChannelVideo(video)),
    message: messageParts.join(" "),
  };
}

function emptyAddCounts() {
  return {
    total: 0,
    pending: 0,
    waiting: 0,
    downloading: 0,
    added: 0,
    failed: 0,
  };
}

function recountAddRun(run) {
  const counts = emptyAddCounts();
  counts.total = run.videos.length;
  run.videos.forEach((video) => {
    if (Object.prototype.hasOwnProperty.call(counts, video.state)) {
      counts[video.state] += 1;
    }
  });
  run.counts = counts;
}

function snapshotAddRun(run) {
  if (!run) {
    return {
      status: "idle",
      message: "",
      counts: emptyAddCounts(),
      videos: [],
    };
  }

  return {
    status: run.status,
    message: run.message || "",
    counts: { ...run.counts },
    videos: run.videos.map((video) => ({
      videoId: video.videoId,
      title: video.title,
      thumbnailUrl: video.thumbnailUrl,
      publishedAt: video.publishedAt,
      state: video.state,
      error: video.error || "",
    })),
  };
}

const projectYouTubeAddRuns = new Map();

async function loadProjectYouTubeContext(projectId) {
  const videos = await Video.find({ projectId }).sort({
    season: 1,
    episode: 1,
    createdAt: -1,
  });
  const existingIds = new Set();
  videos.forEach((video) => {
    const videoId = videoYouTubeId(video);
    if (videoId) {
      existingIds.add(videoId);
    }
  });
  return {
    videos,
    existingIds,
    channelId: projectChannelId(videos),
  };
}

async function listProjectChannelEntriesOldestFirst(channelId) {
  const uploadEntries = await listChannelUploadEntries(channelId);
  let longFormEntries = [];
  let trustLongForm = true;
  try {
    longFormEntries = await listChannelLongFormEntries(channelId);
  } catch {
    trustLongForm = false;
    longFormEntries = [];
  }

  let shortIds = [];
  if (trustLongForm) {
    try {
      shortIds = await listChannelShortVideoIds(channelId);
    } catch {
      shortIds = [];
    }
  }

  const selected = selectChannelEntriesToAdd(uploadEntries, longFormEntries, shortIds, {
    trustLongForm,
  });
  return orderEntriesOldestFirst(selected, uploadEntries);
}

async function discoverProjectAdditions(channelId, existingIds) {
  const ordered = await listProjectChannelEntriesOldestFirst(channelId);
  return ordered.filter((entry) => !existingIds.has(entry.videoId));
}

async function reorderProjectVideosToYouTube(projectId) {
  const videos = await Video.find({ projectId });
  const channelId = projectChannelId(videos);
  if (!channelId || videos.length === 0) {
    return false;
  }

  const orderedEntries = await listProjectChannelEntriesOldestFirst(channelId);
  const rank = new Map(orderedEntries.map((entry, index) => [entry.videoId, index]));
  const publishedAtById = new Map(
    orderedEntries.map((entry) => [entry.videoId, youTubePublishedAtMs(entry.publishedAt)])
  );
  const bySeason = new Map();

  videos.forEach((video) => {
    const season = Number(video.season) || 1;
    if (!bySeason.has(season)) {
      bySeason.set(season, []);
    }
    bySeason.get(season).push(video);
  });

  let changed = false;
  for (const seasonVideos of bySeason.values()) {
    const ranked = [];
    const unranked = [];
    seasonVideos.forEach((video) => {
      const videoId = videoYouTubeId(video);
      if (videoId && rank.has(videoId)) {
        const publishedAt = publishedAtById.get(videoId) || 0;
        if (publishedAt) {
          video.youtubePublishedAt = publishedAt;
        }
        video.youtubeListOrder = rank.get(videoId) + 1;
        ranked.push(video);
      } else {
        unranked.push(video);
      }
    });
    ranked.sort(
      (a, b) => rank.get(videoYouTubeId(a)) - rank.get(videoYouTubeId(b))
    );
    unranked.sort((a, b) => (Number(a.episode) || 0) - (Number(b.episode) || 0));
    const ordered = [...ranked, ...unranked];
    const alreadyOrdered = ordered.every(
      (video, index) => Number(video.episode) === index + 1
    );
    if (alreadyOrdered) {
      for (const video of ordered) {
        if (
          !video.isModified("youtubePublishedAt") &&
          !video.isModified("youtubeListOrder")
        ) {
          continue;
        }
        changed = true;
        await video.save();
      }
      continue;
    }

    changed = true;
    for (let index = 0; index < ordered.length; index += 1) {
      ordered[index].episode = 1000000 + index + 1;
      await ordered[index].save();
    }
    for (let index = 0; index < ordered.length; index += 1) {
      ordered[index].episode = index + 1;
      await ordered[index].save();
    }
  }

  return changed;
}

async function updateProjectFromYouTube(projectId) {
  const { videos, existingIds } = await loadProjectYouTubeContext(projectId);

  if (videos.length === 0) {
    return {
      syncedCount: 0,
      failedCount: 0,
      videos: [],
      message: "No videos found in this project to update.",
    };
  }

  let detailsById = new Map();
  try {
    const details = await fetchYouTubeVideosByIds([...existingIds]);
    detailsById = new Map(
      details.filter((item) => item.youtubeVideoId).map((item) => [item.youtubeVideoId, item])
    );
  } catch (error) {
    detailsById = new Map();
  }

  let syncedCount = 0;
  let failedCount = 0;
  const errors = [];

  for (const video of videos) {
    const videoId = videoYouTubeId(video);
    if (!videoId) {
      failedCount += 1;
      errors.push(`"${video.title}": URL is not a recognizable YouTube link.`);
      continue;
    }

    try {
      const details = detailsById.get(videoId) || (await fetchYouTubeVideoDetailsByUrlOrId(videoId));
      await updateExistingVideoFromYouTube(video, details, false);
      syncedCount += 1;
    } catch (error) {
      failedCount += 1;
      errors.push(`"${video.title}": ${error.message}`);
    }
  }

  let orderNote = "";
  try {
    const sorted = await reorderProjectVideosToYouTube(projectId);
    if (sorted) {
      orderNote = " Sorted oldest to newest to match YouTube.";
    }
  } catch (error) {
    orderNote = ` Order was not changed (${error.message || "failed to read YouTube order"}).`;
  }

  const updatedVideos = await Video.find({ projectId }).sort({
    season: 1,
    episode: 1,
    createdAt: -1,
  });
  const message = `${
    failedCount === 0
      ? `Updated ${syncedCount} video(s) from YouTube.`
      : `Updated ${syncedCount} video(s), ${failedCount} skipped. ${errors[0] || ""}`.trim()
  }${orderNote}`;

  return {
    syncedCount,
    failedCount,
    errors,
    videos: updatedVideos.map((video) => normalizeAdminChannelVideo(video)),
    message,
  };
}

async function continueProjectYouTubeAdd(run) {
  if (run.workerStarted) {
    return;
  }
  run.workerStarted = true;

  try {
    const { videos, existingIds } = await loadProjectYouTubeContext(run.projectId);
    const takeSlot = nextImportSlot(videos);
    const queue = run.videos;

    for (const item of queue) {
      if (existingIds.has(item.videoId)) {
        item.state = "added";
        item.error = "";
        recountAddRun(run);
        continue;
      }

      try {
        item.state = "waiting";
        item.error = "";
        recountAddRun(run);

        const details = await fetchYouTubeVideoDetailsByUrlOrId(item.videoId);
        const title = (details.title || item.title || item.videoId).trim();
        if (!title) {
          throw new Error("YouTube did not return details for this video.");
        }
        item.title = title;
        if (details.thumbnailUrl) {
          item.thumbnailUrl = details.thumbnailUrl;
        }

        item.state = "downloading";
        recountAddRun(run);

        let storedPoster = "";
        try {
          storedPoster = await saveYouTubePosterAsWebp(
            details.thumbnailUrls,
            buildYouTubePosterFilename(item.videoId)
          );
        } catch (error) {
          item.state = "failed";
          item.error = error.message || "Failed to download the poster.";
          recountAddRun(run);
          continue;
        }

        const { season, episode } = takeSlot();
        try {
          await Video.create({
            title: title.slice(0, 180),
            description: (details.description || "").trim() || title,
            url: `https://www.youtube.com/watch?v=${item.videoId}`,
            thumbnail: storedPoster,
            projectId: run.projectId,
            season,
            episode,
            isPublished: true,
            tags: Array.isArray(details.tags) ? details.tags : [],
            viewCount: details.viewCount,
            likeCount: details.likeCount,
            commentCount: details.commentCount,
            appViewCount: 0,
            localLikeCount: 0,
            saveCount: 0,
            duration: Math.max(0, Math.round(Number(details.duration) || 0)),
            youtubeVideoId: item.videoId,
            youtubeChannelId: details.youtubeChannelId || run.channelId || "",
            youtubePublishedAt: youTubePublishedAtMs(
              details.publishedAt || item.publishedAt
            ),
          });
          existingIds.add(item.videoId);
          item.state = "added";
          item.error = "";
        } catch (error) {
          if (storedPoster) {
            await removePosterIfUnused(storedPoster);
          }
          item.state = "failed";
          item.error = error.message || "Failed to add this video.";
        }
        recountAddRun(run);
      } catch (error) {
        item.state = "failed";
        item.error = error.message || "Failed to add this video.";
        recountAddRun(run);
      }
    }

    recountAddRun(run);
    try {
      await reorderProjectVideosToYouTube(run.projectId);
    } catch (error) {
      run.orderError = error.message || "failed to apply YouTube order";
    }
    run.status = "finished";
    run.message = `YouTube add finished. ${run.counts.added} succeeded, ${run.counts.failed} failed.${
      run.orderError ? ` Order was not changed (${run.orderError}).` : ""
    }`;
  } catch (error) {
    run.status = "failed";
    run.message = error.message || "Failed to add videos from YouTube.";
  }
}

async function beginProjectYouTubeAdd(projectId, { wait = false } = {}) {
  const key = String(projectId);
  const current = projectYouTubeAddRuns.get(key);
  if (current && (current.status === "preparing" || current.status === "running")) {
    if (wait) {
      while (
        projectYouTubeAddRuns.get(key) &&
        (projectYouTubeAddRuns.get(key).status === "preparing" ||
          projectYouTubeAddRuns.get(key).status === "running")
      ) {
        const active = projectYouTubeAddRuns.get(key);
        if (active.done) {
          await active.done;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    return snapshotAddRun(projectYouTubeAddRuns.get(key));
  }

  const run = {
    projectId: key,
    channelId: "",
    status: "preparing",
    message: "",
    videos: [],
    counts: emptyAddCounts(),
    workerStarted: false,
  };
  projectYouTubeAddRuns.set(key, run);

  try {
    const { existingIds, channelId } = await loadProjectYouTubeContext(key);
    if (!channelId) {
      projectYouTubeAddRuns.delete(key);
      throw fail(
        400,
        "This project has no YouTube channel id yet. Add one video from that channel first."
      );
    }

    run.channelId = channelId;
    const missing = await discoverProjectAdditions(channelId, existingIds);
    if (missing.length === 0) {
      run.status = "finished";
      run.message = "No new videos found on this channel.";
      recountAddRun(run);
      return snapshotAddRun(run);
    }

    run.videos = missing.map((entry) => ({
      videoId: entry.videoId,
      title: entry.title || entry.videoId,
      thumbnailUrl: entry.thumbnailUrl || "",
      publishedAt: entry.publishedAt,
      state: "pending",
      error: "",
    }));
    run.status = "running";
    recountAddRun(run);
    run.done = continueProjectYouTubeAdd(run);
    if (wait) {
      await run.done;
    } else {
      void run.done;
    }
    return snapshotAddRun(run);
  } catch (error) {
    if (projectYouTubeAddRuns.get(key) === run) {
      projectYouTubeAddRuns.delete(key);
    }
    throw error;
  }
}

async function syncAllYouTubeProjects() {
  const projectIds = await Video.distinct("projectId", {
    youtubeChannelId: { $nin: [null, ""] },
  });
  const projects = await Project.find({
    _id: { $in: projectIds },
    youtubeAutoSync: true,
  })
    .sort({ name: 1 })
    .select("name youtubeAutoSync youtubeAutoSyncMode");

  for (const project of projects) {
    const projectId = project._id.toString();
    const name = project.name || projectId;
    const mode = resolveYouTubeAutoSyncMode(project);
    try {
      if (mode === "update" || mode === "both") {
        console.log(`[channel sync] Updating "${name}"`);
        const updated = await updateProjectFromYouTube(projectId);
        console.log(`[channel sync] ${updated.message}`);
      }
      if (mode === "add" || mode === "both") {
        console.log(`[channel sync] Adding "${name}"`);
        const added = await beginProjectYouTubeAdd(projectId, { wait: true });
        console.log(`[channel sync] ${added.message || "Add finished."}`);
      }
    } catch (error) {
      console.error(`[channel sync] Failed "${name}":`, error.message || error);
    }
  }

  return projects.length;
}

function resolveYouTubeAutoSyncMode(project) {
  const mode = project?.youtubeAutoSyncMode;
  if (mode === "off" || mode === "add" || mode === "update" || mode === "both") {
    return mode;
  }

  return project?.youtubeAutoSync ? "both" : "off";
}

async function setProjectYouTubeAutoSync(projectId, mode) {
  const project = await Project.findById(projectId);
  if (!project) {
    throw fail(404, "Project not found.");
  }

  project.youtubeAutoSync = mode !== "off";
  project.youtubeAutoSyncMode = mode;
  await project.save();

  return normalizeProjectAsset(project.toObject());
}

function getProjectYouTubeAddRun(projectId) {
  return snapshotAddRun(projectYouTubeAddRuns.get(String(projectId)));
}

async function listChannelProjects(admin) {
  const permission = getAdminPermission(admin, "channels");
  const projectIds = permission?.projectIds || [];
  const filter =
    admin.role === ADMIN_ROLES.SUPER_ADMIN ? {} : { _id: { $in: projectIds } };
  const projects = await Project.find(filter).sort({ createdAt: -1 });
  return projects.map((project) => normalizeProjectAsset(project.toObject()));
}

async function listProjectVideos(projectId) {
  const videos = await Video.find({ projectId }).sort({
    season: 1,
    episode: 1,
    createdAt: -1,
  });
  return videos.map((video) => normalizeAdminChannelVideo(video));
}

async function listProjectBreakdowns(projectId) {
  return ProjectBreakDown.find({ projectId }).sort({ createdAt: -1 });
}

async function listProjectCatalogues(projectId) {
  return Catalogue.find({ projectId }).sort({ order: 1, createdAt: -1 });
}

async function createProjectVideo(projectId, input) {
  const project = await Project.findById(projectId);
  if (!project) {
    throw fail(404, "Project not found.");
  }

  const existingVideo = await Video.findOne({
    projectId,
    season: input.season,
    episode: input.episode,
  });
  if (existingVideo) {
    throw fail(409, duplicateEpisodeMessage(input.season, input.episode));
  }

  try {
    const video = await Video.create({
      title: input.title,
      description: input.description,
      url: input.videoUrlValue,
      thumbnail: input.storedThumbnail,
      projectId,
      season: input.season,
      episode: input.episode,
      isPublished: input.isPublished,
      tags: parseTagsInput(input.tags),
      viewCount: Math.max(0, Number(input.viewCount) || 0),
      likeCount: Math.max(0, Number(input.likeCount) || 0),
      commentCount: Math.max(0, Number(input.commentCount) || 0),
      duration: Math.max(0, Math.round(Number(input.duration) || 0)),
      youtubeVideoId:
        typeof input.youtubeVideoId === "string" && input.youtubeVideoId.trim()
          ? input.youtubeVideoId.trim()
          : extractYouTubeVideoId(input.videoUrlValue) || "",
      youtubeChannelId:
        typeof input.youtubeChannelId === "string"
          ? input.youtubeChannelId.trim()
          : "",
    });
    return normalizeAdminChannelVideo(video);
  } catch (error) {
    if (error.code === 11000) {
      throw fail(409, duplicateEpisodeMessage(input.season, input.episode));
    }
    throw error;
  }
}

async function updateProjectVideo(
  projectId,
  videoId,
  input,
  uploadedThumbnail
) {
  const video = await Video.findOne({ _id: videoId, projectId });
  if (!video) {
    throw fail(404, "Video not found.");
  }

  const existingVideo = await Video.findOne({
    _id: { $ne: videoId },
    projectId,
    season: input.season,
    episode: input.episode,
  });
  if (existingVideo) {
    throw fail(409, duplicateEpisodeMessage(input.season, input.episode));
  }

  const providedThumbnail = uploadedThumbnail
    ? ""
    : resolveStoredVideoPoster(input.thumbnail);
  const nextThumbnail =
    uploadedThumbnail || providedThumbnail || video.thumbnail;
  const previousThumbnail = video.thumbnail;

  video.title = input.title;
  video.description = input.description;
  video.url = input.videoUrlValue;
  video.thumbnail = nextThumbnail;
  video.season = input.season;
  video.episode = input.episode;
  video.isPublished = input.isPublished;

  if (input.tags !== undefined) {
    video.tags = parseTagsInput(input.tags);
  }
  if (input.viewCount !== undefined && input.viewCount !== "") {
    video.viewCount = Math.max(0, Number(input.viewCount) || 0);
  }
  if (input.likeCount !== undefined && input.likeCount !== "") {
    video.likeCount = Math.max(0, Number(input.likeCount) || 0);
  }
  if (input.commentCount !== undefined && input.commentCount !== "") {
    video.commentCount = Math.max(0, Number(input.commentCount) || 0);
  }
  if (input.duration !== undefined && input.duration !== "") {
    video.duration = Math.max(0, Math.round(Number(input.duration) || 0));
  }
  if (typeof input.youtubeVideoId === "string" && input.youtubeVideoId.trim()) {
    video.youtubeVideoId = input.youtubeVideoId.trim();
  } else {
    const extractedId = extractYouTubeVideoId(input.videoUrlValue);
    if (extractedId) {
      video.youtubeVideoId = extractedId;
    }
  }
  if (
    typeof input.youtubeChannelId === "string" &&
    input.youtubeChannelId.trim()
  ) {
    video.youtubeChannelId = input.youtubeChannelId.trim();
  }

  try {
    await video.save();
  } catch (error) {
    if (error.code === 11000) {
      throw fail(409, duplicateEpisodeMessage(input.season, input.episode));
    }
    throw error;
  }

  if (previousThumbnail !== nextThumbnail) {
    await removePosterIfUnused(previousThumbnail, nextThumbnail);
  }

  return normalizeAdminChannelVideo(video);
}

async function createProjectCatalogue(projectId, input) {
  const normalizedImage =
    input.uploadedImagePath || normalizeCatalogueImagePath(input.image);
  if (!normalizedImage || !input.header || !input.body) {
    throw fail(400, "Image, header, and body are required.");
  }

  const project = await Project.findById(projectId);
  if (!project) {
    throw fail(404, "Project not found.");
  }

  const catalogue = await Catalogue.create({
    projectId,
    image: normalizedImage,
    header: input.header,
    body: input.body,
  });

  return catalogue;
}

async function updateProjectCatalogue(
  projectId,
  catalogueId,
  body,
  uploadedImagePath
) {
  const catalogue = await Catalogue.findOne({ _id: catalogueId, projectId });
  if (!catalogue) {
    throw fail(404, "Catalogue not found.");
  }

  const updates = {};
  if (uploadedImagePath) {
    updates.image = uploadedImagePath;
  } else if (Object.prototype.hasOwnProperty.call(body, "image")) {
    const normalizedImage = normalizeCatalogueImagePath(body.image);
    if (!normalizedImage) {
      throw fail(400, "image must be a valid URL, data URI, or /uploads path.");
    }
    updates.image = normalizedImage;
  }

  if (Object.prototype.hasOwnProperty.call(body, "header")) {
    if (typeof body.header !== "string" || !body.header.trim()) {
      throw fail(400, "header cannot be empty.");
    }
    updates.header = body.header.trim();
  }

  if (Object.prototype.hasOwnProperty.call(body, "body")) {
    if (typeof body.body !== "string" || !body.body.trim()) {
      throw fail(400, "body cannot be empty.");
    }
    updates.body = body.body.trim();
  }

  if (Object.keys(updates).length === 0) {
    throw fail(400, "Nothing to update.");
  }

  const previousImage = catalogue.image;
  Object.assign(catalogue, updates);
  await catalogue.save();
  if (uploadedImagePath && previousImage !== catalogue.image) {
    deleteStoredUpload(previousImage);
  }

  return catalogue;
}

async function deleteProjectVideo(projectId, videoId) {
  const video = await Video.findOneAndDelete({ _id: videoId, projectId });
  if (!video) {
    throw fail(404, "Video not found.");
  }

  await removePosterIfUnused(video.thumbnail);
}

async function deleteProjectCatalogue(projectId, catalogueId) {
  const catalogue = await Catalogue.findOneAndDelete({
    _id: catalogueId,
    projectId,
  });
  if (!catalogue) {
    throw fail(404, "Catalogue not found.");
  }

  deleteStoredUpload(catalogue.image);
}

async function listPublicVideos(showInHomepage) {
  const filter = publishedVideoQuery(
    showInHomepage ? { showInHomepage: true } : {}
  );
  const videos = await Video.find(filter)
    .populate("projectId", "name thumbnail")
    .sort({
      season: 1,
      episode: 1,
      createdAt: -1,
    });

  return videos.map((video) => {
    const videoObject = video.toObject();
    const projectObject =
      typeof videoObject.projectId === "object" && videoObject.projectId
        ? videoObject.projectId
        : null;

    return {
      ...videoObject,
      thumbnail: normalizeProjectThumbnailPath(videoObject.thumbnail),
      projectId: projectObject
        ? projectObject._id.toString()
        : typeof videoObject.projectId === "string"
          ? videoObject.projectId
          : videoObject.projectId?.toString?.() || "",
      projectTitle: projectObject?.name || "",
      projectThumbnail: projectObject
        ? normalizePublicProjectThumbnailPath(projectObject.thumbnail)
        : "",
    };
  });
}

async function getPublicVideo(videoId) {
  const video = await Video.findById(videoId).populate(
    "projectId",
    "name thumbnail description"
  );
  if (!video || !isVideoPublished(video)) {
    throw fail(404, "Video not found.");
  }

  const videoObject = video.toObject();
  const projectObject =
    typeof videoObject.projectId === "object" && videoObject.projectId
      ? videoObject.projectId
      : null;
  const normalizedProject = projectObject
    ? normalizeProjectAsset({
        ...projectObject,
        title: projectObject.name,
      })
    : null;

  return {
    video: {
      ...videoObject,
      thumbnail: normalizeProjectThumbnailPath(videoObject.thumbnail),
      projectId: projectObject
        ? projectObject._id.toString()
        : videoObject.projectId,
    },
    project: normalizedProject,
  };
}

async function listPublicProjectCatalogues(projectId) {
  return Catalogue.find({
    projectId,
    isActive: true,
  }).sort({
    order: 1,
    createdAt: -1,
  });
}

module.exports = {
  storeIncomingVideoPoster,
  listConnectedYouTubeChannels,
  startYouTubeOAuth,
  connectYouTubeChannel,
  disconnectYouTubeChannel,
  fetchYouTubeVideoDetails,
  syncProjectYouTubeVideos,
  updateProjectFromYouTube,
  beginProjectYouTubeAdd,
  syncAllYouTubeProjects,
  setProjectYouTubeAutoSync,
  getProjectYouTubeAddRun,
  listChannelProjects,
  listProjectVideos,
  listProjectBreakdowns,
  listProjectCatalogues,
  createProjectVideo,
  updateProjectVideo,
  createProjectCatalogue,
  updateProjectCatalogue,
  deleteProjectVideo,
  deleteProjectCatalogue,
  listPublicVideos,
  getPublicVideo,
  listPublicProjectCatalogues,
};
