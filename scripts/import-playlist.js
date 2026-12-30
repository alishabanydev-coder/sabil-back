require("dotenv").config();
const mongoose = require("mongoose");
const { connectDatabase } = require("../config/database");
const Project = require("../models/project.model");
const Video = require("../models/video.model");
const Playlist = require("../models/playlist.model");
const {
  importPlaylists,
  listChannelYouTubePlaylists,
} = require("../modules/playlists/playlist.service");

async function main() {
  const [channelName, playlistTitle] = process.argv.slice(2);
  const connection = await connectDatabase(process.env.MONGO_URI);
  if (connection.name !== "kidsContent_test") {
    throw new Error(`Use the test database, not "${connection.name}".`);
  }

  const project = await Project.findOne({ name: channelName });
  if (!project) throw new Error(`No channel named "${channelName}".`);

  const playlists = await listChannelYouTubePlaylists(project._id);
  const match = playlists.find((p) => p.title === playlistTitle);
  if (!match) {
    throw new Error(`Titles: ${playlists.map((p) => p.title).join(" | ")}`);
  }

  const before = await Video.countDocuments();
  console.log(await importPlaylists(project._id, [match.youtubePlaylistId]));
  console.log(
    `Videos in database: ${before} -> ${await Video.countDocuments()}`
  );

  const saved = await Playlist.findOne({
    youtubePlaylistId: match.youtubePlaylistId,
  }).populate("videoIds", "title");
  saved?.videoIds.forEach((v, i) => console.log(`${i + 1}. ${v.title}`));
}

main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
