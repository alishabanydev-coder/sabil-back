const mongoose = require("mongoose");

const { Schema } = mongoose;

const playlistSchema = new Schema(
  {
    projectId: { type: Schema.Types.ObjectId, ref: "Project", required: true },

    // From YouTube (sync overwrites these)
    youtubePlaylistId: { type: String, required: true, trim: true },
    title: { type: String, required: true, trim: true },
    description: { type: String, default: "", trim: true },
    thumbnail: { type: String, default: "", trim: true },
    privacyStatus: {
      type: String,
      enum: ["public", "unlisted", "private"],
      default: "public",
    },
    youtubePublishedAt: { type: Number, default: 0 },
    videoIds: {
      type: [{ type: Schema.Types.ObjectId, ref: "Video" }],
      default: [],
    },
    lastVideoAddedAt: { type: Number, default: 0 },

    // App only (sync never touches these)
    isPublished: { type: Boolean, default: true },
    seriesId: { type: Schema.Types.ObjectId, default: null },
    seasonNumber: { type: Number, default: null, min: 1 },
    autoSyncMode: {
      type: String,
      enum: ["off", "add", "update", "both"],
      default: "off",
    },

    // Sync report
    lastSyncedAt: { type: Date, default: null },
    lastSyncError: { type: String, default: "" },
  },
  { timestamps: true }
);

playlistSchema.index({ youtubePlaylistId: 1 }, { unique: true });
playlistSchema.index({ projectId: 1 });
playlistSchema.index({ videoIds: 1 });
playlistSchema.index({ seriesId: 1, seasonNumber: 1 });

module.exports = mongoose.model("Playlist", playlistSchema);
