const { syncAllYouTubeProjects } = require("../../modules/channels/channel.service");

const DEFAULT_HOUR = 3;
const DEFAULT_TIME_ZONE = "Asia/Tehran";

let schedulerTimer = null;
let running = false;
let lastRunKey = "";

function syncHour() {
  const hour = Number(process.env.CHANNEL_SYNC_HOUR);
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : DEFAULT_HOUR;
}

function syncTimeZone() {
  const timeZone = (process.env.CHANNEL_SYNC_TIME_ZONE || "").trim();
  return timeZone || DEFAULT_TIME_ZONE;
}

function currentClock(timeZone) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const read = (type) => parts.find((part) => part.type === type)?.value || "";

  return {
    key: `${read("year")}-${read("month")}-${read("day")}`,
    hour: Number(read("hour")),
  };
}

async function runScheduledChannelSync() {
  if (running) {
    return;
  }

  let clock;
  try {
    clock = currentClock(syncTimeZone());
  } catch (error) {
    console.error("[channel sync] Invalid CHANNEL_SYNC_TIME_ZONE:", error.message);
    return;
  }

  if (clock.hour !== syncHour() || lastRunKey === clock.key) {
    return;
  }

  lastRunKey = clock.key;
  running = true;
  console.log(`[channel sync] Starting daily run for ${clock.key}`);

  try {
    const count = await syncAllYouTubeProjects();
    console.log(`[channel sync] Finished ${count} channel(s).`);
  } catch (error) {
    console.error("[channel sync] Daily run failed:", error.message || error);
  } finally {
    running = false;
  }
}

function startChannelSyncScheduler() {
  if (schedulerTimer) {
    return;
  }

  setTimeout(() => {
    void runScheduledChannelSync();
  }, 60 * 1000);
  schedulerTimer = setInterval(() => {
    void runScheduledChannelSync();
  }, 60 * 1000);
}

module.exports = {
  startChannelSyncScheduler,
};
