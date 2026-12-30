require("dotenv").config();
const mongoose = require("mongoose");
const { connectDatabase } = require("../config/database");
const Project = require("../models/project.model");
const Video = require("../models/video.model");
const {
  getAccessTokenForYouTubeChannel,
  listMyPlaylists,
  listPlaylistEntries,
} = require("../lib/youtube");

async function main() {
  await connectDatabase(process.env.MONGO_URI);

  for (const project of await Project.find({})) {
    console.log(`\n== ${project.name}`);
    try {
      const accessToken = await getAccessTokenForYouTubeChannel(
        project.youtubeChannelId
      );
      const playlists = await listMyPlaylists(accessToken);
      const inPlaylists = new Set();
      console.log(`${playlists.length} playlist(s)`);

      for (const playlist of playlists) {
        const items = await listPlaylistEntries(playlist.youtubePlaylistId, {
          accessToken,
        });
        items.forEach((item) => inPlaylists.add(item.videoId));
        const others = items.filter(
          (item) =>
            item.ownerChannelId &&
            item.ownerChannelId !== project.youtubeChannelId
        ).length;
        console.log(
          `  [${playlist.privacyStatus}] ${playlist.title}: ${items.length} video(s), ${others} from other channels`
        );
      }

      const videos = await Video.find({ projectId: project._id }).select(
        "youtubeVideoId"
      );
      const loose = videos.filter(
        (video) => !inPlaylists.has(video.youtubeVideoId)
      ).length;
      console.log(`${loose} of ${videos.length} app videos are in no playlist`);
    } catch (error) {
      console.log(`  ${error.message}`);
    }
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
