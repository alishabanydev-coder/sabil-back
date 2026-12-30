require("dotenv").config();
const mongoose = require("mongoose");
const { connectDatabase } = require("../config/database");

const APPLY = process.argv.includes("--apply");

const activity = (v) =>
  (v.appViewCount || 0) +
  (v.localLikeCount || 0) +
  (v.saveCount || 0) +
  (v.showInHomepage ? 1 : 0);

async function main() {
  const connection = await connectDatabase(process.env.MONGO_URI);
  const db = connection.db;
  console.log(`Database: ${connection.name}`);

  const videos = db.collection("videos");
  const all = await videos.find({}).toArray();
  const projects = await db.collection("projects").find({}).toArray();
  const names = new Map(projects.map((p) => [String(p._id), p.name]));

  // How many videos from this YouTube channel the copy's app channel holds
  const homeScore = (video) =>
    all.filter(
      (other) =>
        String(other.projectId) === String(video.projectId) &&
        other.youtubeChannelId === video.youtubeChannelId
    ).length;

  const groups = new Map();
  for (const video of all) {
    if (!video.youtubeVideoId) continue;
    if (!groups.has(video.youtubeVideoId)) groups.set(video.youtubeVideoId, []);
    groups.get(video.youtubeVideoId).push(video);
  }

  let removed = 0;
  for (const copies of groups.values()) {
    if (copies.length < 2) continue;
    copies.sort(
      (a, b) =>
        homeScore(b) - homeScore(a) ||
        activity(b) - activity(a) ||
        a.createdAt - b.createdAt
    );
    const [keep, ...extras] = copies;
    console.log(`keep in ${names.get(String(keep.projectId))}: ${keep.title}`);

    for (const extra of extras) {
      console.log(`  remove from ${names.get(String(extra.projectId))}`);
      removed += 1;
      if (!APPLY) continue;

      const update = {
        $inc: {
          appViewCount: extra.appViewCount || 0,
          localLikeCount: extra.localLikeCount || 0,
          saveCount: extra.saveCount || 0,
        },
      };
      if (extra.showInHomepage) {
        update.$set = {
          showInHomepage: true,
          homepageOrder: extra.homepageOrder,
        };
      }
      await videos.updateOne({ _id: keep._id }, update);
      await db
        .collection("videoreactions")
        .updateMany({ videoId: extra._id }, { $set: { videoId: keep._id } });
      await db
        .collection("comments")
        .updateMany(
          { targetType: "video", targetId: extra._id },
          { $set: { targetId: keep._id } }
        );
      await db
        .collection("projects")
        .updateMany(
          { featuredVideoIds: extra._id },
          { $set: { "featuredVideoIds.$": keep._id } }
        );
      for (const field of ["manualHomeVideoIds", "suggestedVideoIds"]) {
        await db
          .collection("appcatalogueconfigs")
          .updateMany(
            { [field]: extra._id },
            { $set: { [`${field}.$`]: keep._id } }
          );
      }
      await videos.deleteOne({ _id: extra._id });
    }
  }
  console.log(
    `${removed} extra copies ${APPLY ? "removed" : "found, nothing changed"}`
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
