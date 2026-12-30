const Playlist = require("../../models/playlist.model");
const Project = require("../../models/project.model");
const Video = require("../../models/video.model");
const {
  fetchYouTubeVideosByIds,
  getAccessTokenForYouTubeChannel,
  listMyPlaylists,
  listPlaylistEntries,
} = require("../../lib/youtube");
const {
  buildYouTubePosterFilename,
  resolveStoredVideoPoster,
  saveYouTubePosterAsWebp,
} = require("../../lib/posterImage");
const { deleteStoredUpload } = require("../../lib/uploads");
const { fail } = require("../../lib/httpError");

const PLAYABLE = new Set(["public", "unlisted"]);
const BATCH_SIZE = 6;

async function loadChannel(projectId) {
  const project = await Project.findById(projectId);
  if (!project) throw fail(404, "Channel not found.");
  const accessToken = await getAccessTokenForYouTubeChannel(
    project.youtubeChannelId
  );
  const youtubePlaylists = await listMyPlaylists(accessToken);
  return { project, accessToken, youtubePlaylists };
}

async function listChannelYouTubePlaylists(projectId) {
  const { youtubePlaylists } = await loadChannel(projectId);
  const added = new Set(
    await Playlist.distinct("youtubePlaylistId", { projectId })
  );
  return youtubePlaylists.map((item) => ({
    ...item,
    added: added.has(item.youtubePlaylistId),
  }));
}

async function createVideo(project, details) {
  const title = details.title.trim() || details.youtubeVideoId;
  let thumbnail = "";
  try {
    thumbnail = await saveYouTubePosterAsWebp(
      details.thumbnailUrls,
      buildYouTubePosterFilename(details.youtubeVideoId)
    );
    return await Video.create({
      projectId: project._id,
      title: title.slice(0, 180),
      description: details.description.trim() || title,
      url: `https://www.youtube.com/watch?v=${details.youtubeVideoId}`,
      thumbnail,
      tags: details.tags,
      viewCount: details.viewCount,
      likeCount: details.likeCount,
      commentCount: details.commentCount,
      duration: details.duration,
      youtubeVideoId: details.youtubeVideoId,
      youtubeChannelId: details.youtubeChannelId,
      youtubePublishedAt: Date.parse(details.publishedAt) || 0,
    });
  } catch (error) {
    if (thumbnail) deleteStoredUpload(thumbnail);
    throw error;
  }
}

async function createMissingVideos(project, missingIds, errors) {
  const details = await fetchYouTubeVideosByIds(missingIds);
  const created = [];

  for (let index = 0; index < details.length; index += BATCH_SIZE) {
    await Promise.all(
      details.slice(index, index + BATCH_SIZE).map(async (item) => {
        try {
          created.push(await createVideo(project, item));
        } catch (error) {
          if (error.isNetworkUnreachable) throw error;
          errors.push(`"${item.title}": ${error.message}`);
        }
      })
    );
  }
  return created;
}

async function playlistThumbnail(info) {
  const saved = await Playlist.findOne({
    youtubePlaylistId: info.youtubePlaylistId,
  }).select("thumbnail");
  const current = saved ? resolveStoredVideoPoster(saved.thumbnail) : "";
  if (current) return current;

  try {
    return await saveYouTubePosterAsWebp(
      info.thumbnailUrls,
      buildYouTubePosterFilename(info.youtubePlaylistId)
    );
  } catch {
    return "";
  }
}

async function syncPlaylist(project, info, accessToken) {
  const entries = await listPlaylistEntries(info.youtubePlaylistId, {
    accessToken,
  });
  entries.sort((a, b) => a.position - b.position);

  const usable = entries.filter(
    (entry) =>
      entry.ownerChannelId === project.youtubeChannelId &&
      PLAYABLE.has(entry.privacyStatus)
  );
  const ids = [...new Set(usable.map((entry) => entry.videoId))];

  const existing = await Video.find({ youtubeVideoId: { $in: ids } }).select(
    "youtubeVideoId"
  );
  const videoByYouTubeId = new Map(
    existing.map((v) => [v.youtubeVideoId, v._id])
  );

  const errors = [];
  const missingIds = ids.filter((id) => !videoByYouTubeId.has(id));
  const created = await createMissingVideos(project, missingIds, errors);
  created.forEach((v) => videoByYouTubeId.set(v.youtubeVideoId, v._id));

  const videoIds = ids.map((id) => videoByYouTubeId.get(id)).filter(Boolean);

  // Only YouTube fields here, so app settings are never overwritten
  await Playlist.findOneAndUpdate(
    { youtubePlaylistId: info.youtubePlaylistId },
    {
      $set: {
        projectId: project._id,
        title: info.title,
        description: info.description,
        thumbnail: await playlistThumbnail(info),
        privacyStatus: info.privacyStatus,
        youtubePublishedAt: info.youtubePublishedAt,
        videoIds,
        lastVideoAddedAt: Math.max(0, ...usable.map((entry) => entry.addedAt)),
        lastSyncedAt: new Date(),
        lastSyncError: errors[0] || "",
      },
    },
    { upsert: true, returnDocument: "after", runValidators: true }
  );

  return {
    title: info.title,
    inList: videoIds.length,
    created: created.length,
    skipped: entries.length - videoIds.length,
    errors,
  };
}

async function importPlaylists(projectId, youtubePlaylistIds) {
  const { project, accessToken, youtubePlaylists } =
    await loadChannel(projectId);
  const results = [];

  for (const youtubePlaylistId of youtubePlaylistIds) {
    const info = youtubePlaylists.find(
      (p) => p.youtubePlaylistId === youtubePlaylistId
    );
    if (!info) {
      results.push({
        title: youtubePlaylistId,
        errors: ["Not a playlist of this channel."],
      });
      continue;
    }
    try {
      results.push(await syncPlaylist(project, info, accessToken));
    } catch (error) {
      await Playlist.updateOne(
        { youtubePlaylistId },
        { lastSyncError: error.message }
      );
      results.push({ title: info.title, errors: [error.message] });
    }
  }
  return results;
}

module.exports = {
  importPlaylists,
  listChannelYouTubePlaylists,
};
