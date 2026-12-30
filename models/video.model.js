const mongoose = require("mongoose");

const { Schema } = mongoose;

const schemaOptions = {
  timestamps: true,
};

const videoSchema = new Schema(
  {
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 180,
    },
    description: {
      type: String,
      required: true,
      trim: true,
    },
    url: {
      type: String,
      required: true,
      trim: true,
    },
    thumbnail: {
      type: String,
      required: true,
      trim: true,
    },
    projectId: {
      type: Schema.Types.ObjectId,
      ref: "Project",
      required: true,
      index: true,
    },
    season: {
      type: Number,
      min: 1,
    },
    episode: {
      type: Number,
      min: 1,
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
    isPublished: {
      type: Boolean,
      default: true,
      index: true,
    },
    tags: {
      type: [String],
      default: [],
      index: true,
    },
    viewCount: {
      type: Number,
      default: 0,
      min: 0,
      index: true,
    },
    appViewCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    likeCount: {
      type: Number,
      default: 0,
      min: 0,
      index: true,
    },
    commentCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    localLikeCount: {
      type: Number,
      default: 0,
      min: 0,
      index: true,
    },
    saveCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    duration: {
      type: Number,
      default: 0,
      min: 0,
    },
    youtubeVideoId: {
      type: String,
      default: "",
      trim: true,
      index: false,
    },
    youtubeChannelId: {
      type: String,
      default: "",
      trim: true,
      index: true,
    },
    youtubePublishedAt: {
      type: Number,
      default: 0,
      min: 0,
      index: true,
    },
    youtubeListOrder: {
      type: Number,
      default: 0,
      min: 0,
      index: true,
    },
  },
  schemaOptions
);

videoSchema.index({ title: 1 });
videoSchema.index({ showInHomepage: 1, homepageOrder: 1, createdAt: -1 });
videoSchema.index({ projectId: 1, season: 1, episode: 1 });
videoSchema.index(
  { youtubeVideoId: 1 },
  { unique: true, partialFilterExpression: { youtubeVideoId: { $gt: "" } } }
);

module.exports = mongoose.model("Video", videoSchema);
