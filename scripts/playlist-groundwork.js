require("dotenv").config();
const mongoose = require("mongoose");
const { connectDatabase } = require("../config/database");
const Project = require("../models/project.model");
const Video = require("../models/video.model");
const Playlist = require("../models/playlist.model");
const { extractYouTubeVideoId } = require("../lib/youtube");

const APPLY = process.argv.includes("--apply");

async function main() {
  const connection = await connectDatabase(process.env.MONGO_URI);
  console.log(`Database: ${connection.name}`);

  const missing = await Video.find({
    youtubeVideoId: { $in: ["", null] },
  }).select("title url");
  console.log(`${missing.length} video(s) without a YouTube ID`);
  for (const video of missing) {
    const id = extractYouTubeVideoId(video.url);
    if (!id) console.log(`  cannot read an ID: ${video.title}`);
    else if (APPLY)
      await Video.updateOne({ _id: video._id }, { youtubeVideoId: id });
  }

  for (const project of await Project.find({})) {
    if (project.youtubeChannelId) continue;
    const ids = await Video.distinct("youtubeChannelId", {
      projectId: project._id,
      youtubeChannelId: { $gt: "" },
    });
    if (ids.length !== 1)
      console.log(`${project.name}: ${ids.length} channel IDs, set by hand`);
    else if (APPLY)
      await Project.updateOne(
        { _id: project._id },
        { youtubeChannelId: ids[0] }
      );
  }

  const duplicates = await Video.aggregate([
    { $match: { youtubeVideoId: { $gt: "" } } },
    {
      $group: {
        _id: "$youtubeVideoId",
        count: { $sum: 1 },
        titles: { $push: "$title" },
      },
    },
    { $match: { count: { $gt: 1 } } },
  ]);
  console.log("Duplicates:", duplicates);

  if (APPLY && duplicates.length === 0) {
    const names = (await Video.collection.indexes()).map((index) => index.name);
    for (const name of ["projectId_1_season_1_episode_1", "youtubeVideoId_1"]) {
      if (names.includes(name)) await Video.collection.dropIndex(name);
    }
    await Video.collection.createIndex({ projectId: 1, season: 1, episode: 1 });
    await Video.collection.createIndex(
      { youtubeVideoId: 1 },
      { unique: true, partialFilterExpression: { youtubeVideoId: { $gt: "" } } }
    );
    await Playlist.createIndexes();
    console.log("Indexes updated");
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
