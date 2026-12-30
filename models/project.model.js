const mongoose = require("mongoose");

const { Schema } = mongoose;

const schemaOptions = {
  timestamps: true,
};

const projectCharacterSchema = new Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    image: {
      type: String,
      required: true,
      trim: true,
    },
  },
  { _id: false }
);

const projectSchema = new Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 180,
    },
    thumbnail: {
      type: String,
      required: true,
      trim: true,
    },
    description: {
      type: String,
      required: true,
      trim: true,
    },
    showInHomepage: {
      type: Boolean,
      default: false,
      index: true,
    },
    homepageOrder: {
      type: Number,
      default: null,
      min: 1,
    },
    characters: {
      type: [projectCharacterSchema],
      default: [],
    },
    featuredVideoIds: {
      type: [{ type: Schema.Types.ObjectId, ref: "Video" }],
      default: [],
    },
    youtubeAutoSync: {
      type: Boolean,
      default: false,
      index: true,
    },
    youtubeAutoSyncMode: {
      type: String,
      enum: ["off", "add", "update", "both"],
    },
    youtubeChannelId: { type: String, default: "", trim: true },
    displayMode: {
      type: String,
      enum: ["videos", "playlists"],
      default: "videos",
    },
  },
  schemaOptions
);

projectSchema.index({ name: 1 });
projectSchema.index({ showInHomepage: 1, homepageOrder: 1, createdAt: -1 });

module.exports = mongoose.model("Project", projectSchema);
