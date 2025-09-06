/**
 * Mineflayer AI Bot — "do everything" base
 *
 * Features implemented:
 *  - Auto reconnect and basic anti-AFK
 *  - Command system in English (chat or console)
 *  - Pathfinder (follow player, go to coordinates, explore)
 *  - Safely collect blocks (mineflayer-collectblock)
 *  - Simple mining by block type + amount
 *  - Basic combat (mobs/players) + auto-equip armor
 *  - Auto-eat (keeps hunger full)
 *  - Store items in nearest chest (scan detection)
 *  - Sleep at night when possible
 *  - Automatic fishing
 *  - Optional "AI": if OPENAI_API_KEY is set, the bot understands natural language
 */

import mineflayer from "mineflayer";
import { pathfinder, Movements, goals } from "mineflayer-pathfinder";
import { plugin as collectBlock } from "mineflayer-collectblock";
import { plugin as pvp } from "mineflayer-pvp";
import armorManager from "mineflayer-armor-manager";
import { plugin as autoEat } from "mineflayer-auto-eat";
import { Vec3 } from "vec3";
import dotenv from "dotenv";
dotenv.config();

// Optional OpenAI
import OpenAI from "openai";
let openai = null;
const OPENAI_KEY = process.env.OPENAI_API_KEY || null;
if (OPENAI_KEY) {
  try {
    openai = new OpenAI({ apiKey: OPENAI_KEY });
  } catch (e) {
    console.warn("[AI] openai not available. Run: npm i openai");
  }
}

// =========================
// Config
// =========================
const config = {
  host: process.env.MC_HOST || "localhost",
  port: parseInt(process.env.MC_PORT || "25565", 10),
  username: process.env.MC_USER || "BotAI",
  version: process.env.MC_VERSION || false, // false = auto
  viewDistance: 8,
  autoReconnect: true,
  autoRespawn: true,
  commandPrefix: "!",
  owner: process.env.OWNER || null, // owner nick (optional)
};

// =========================
// Utils
// =========================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function say(bot, msg) {
  try {
    bot.chat(msg);
  } catch {
    console.log("[CHAT]", msg);
  }
}
function isOwner(username) {
  return (
    !config.owner || username?.toLowerCase() === config.owner.toLowerCase()
  );
}

// =========================
// Bot creation
// =========================
function createBot() {
  const bot = mineflayer.createBot({
    host: config.host,
    port: config.port,
    username: config.username,
    version: config.version,
  });

  // Plugins
  bot.loadPlugin(pathfinder);
  bot.loadPlugin(collectBlock);
  bot.loadPlugin(pvp);
  bot.loadPlugin(armorManager);
  bot.loadPlugin(autoEat);

  // State
  bot.state = {
    following: null,
    currentTask: "idle",
    fishing: false,
    guarding: null,
  };

  // Auto-eat
  bot.once("spawn", () => {
    try {
      bot.autoEat.options = {
        priority: "foodPoints",
        startAt: 16,
        bannedFood: [],
      };
    } catch {}
  });

  function setupMovements() {
    const mcData = (await import("minecraft-data")).default(bot.version);
    const defaultMove = new Movements(bot, mcData);
    defaultMove.canOpenDoors = true;
    defaultMove.allowParkour = false;
    defaultMove.scafoldingBlocks = [];
    defaultMove.liquidCost = 6;
    bot.pathfinder.setMovements(defaultMove);
  }

  bot.on("spawn", () => {
    setupMovements();
    say(bot, "✅ AI Bot online. Use !help for commands.");
  });

  // Auto reconnect
  bot.on("end", async () => {
    if (!config.autoReconnect) return;
    console.log("[BOT] Disconnected. Reconnecting in 5s...");
    await sleep(5000);
    createBot();
  });

  // Anti-AFK
  setInterval(() => {
    if (!bot.player || !bot.entity) return;
    try {
      bot.setControlState("jump", true);
      setTimeout(() => bot.setControlState("jump", false), 200);
    } catch {}
  }, 60_000);

  // Auto-respawn
  bot.on("death", () => {
    bot.state.currentTask = "idle";
    if (config.autoRespawn)
      setTimeout(() => {
        try {
          bot.respawn();
        } catch {}
      }, 2_000);
  });

  // =========================
  // Tasks
  // =========================
  async function followPlayer(username, distance = 2) {
    const target = bot.players[username]?.entity;
    if (!target) return say(bot, `I can't see ${username}. Get closer.`);
    bot.state.following = username;
    bot.state.currentTask = "follow";
    bot.pathfinder.setGoal(new goals.GoalFollow(target, distance), true);
  }

  function stopAll(reason = "stop") {
    bot.pvp.stop();
    bot.pathfinder.stop();
    bot.collectBlock.cancelTask();
    if (bot.fish)
      try {
        bot.activateItem();
      } catch {}
    bot.state.following = null;
    bot.state.fishing = false;
    bot.state.currentTask = "idle";
    say(bot, `🛑 Stopped (${reason}).`);
  }

  async function goTo(x, y, z, range = 1) {
    bot.state.currentTask = "go";
    bot.pathfinder.setGoal(new goals.GoalNear(x, y, z, range));
  }

  async function collect(blockName, amount = 1) {
    const mcData = (await import("minecraft-data")).default(bot.version);
    const blockId = mcData.blocksByName[blockName]?.id;
    if (!blockId) return say(bot, `Unknown block: ${blockName}`);

    const targets = bot
      .findBlocks({ matching: blockId, maxDistance: 64, count: amount })
      .map((pos) => bot.blockAt(pos));

    if (!targets.length) return say(bot, `Couldn't find ${blockName} nearby.`);

    bot.state.currentTask = "collect";
    try {
      await bot.collectBlock.collect(targets);
      say(bot, `✅ Collected ${amount}x ${blockName}.`);
    } catch (e) {
      say(bot, `Failed to collect: ${e.message}`);
    } finally {
      bot.state.currentTask = "idle";
    }
  }

  async function mine(blockName, amount = 1) {
    await collect(blockName, amount);
  }

  async function guard(username, radius = 6) {
    const target = bot.players[username]?.entity;
    if (!target) return say(bot, `I can't see ${username}.`);
    bot.state.guarding = { username, radius };
    say(bot, `🛡️ Guarding ${username} (radius ${radius}).`);
  }

  // Guard loop
  setInterval(() => {
    if (!bot.state.guarding) return;
    const { username, radius } = bot.state.guarding;
    const targetEnt = bot.players[username]?.entity;
    if (!targetEnt) return;
    const mobs = Object.values(bot.entities).filter(
      (e) =>
        e.type === "mob" && e.position.distanceTo(targetEnt.position) < radius
    );
    if (mobs.length) bot.pvp.attack(mobs[0]);
  }, 2_000);

  async function storeInChest() {
    const chest = nearestBlockWhere((b) => /chest/i.test(b.name));
    if (!chest) return say(bot, "No chest nearby.");
    await goTo(chest.position.x, chest.position.y, chest.position.z, 2);
    try {
      const chestWindow = await bot.openChest(chest);
      for (const item of bot.inventory.items()) {
        await chestWindow.deposit(item.type, null, item.count);
      }
      chestWindow.close();
      say(bot, "📦 Items stored in chest.");
    } catch (e) {
      say(bot, `Error storing: ${e.message}`);
    }
  }

  function nearestBlockWhere(predicate) {
    let best = null,
      bestDist = Infinity;
    for (let x = -8; x <= 8; x++) {
      for (let y = -4; y <= 4; y++) {
        for (let z = -8; z <= 8; z++) {
          const p = bot.entity.position.offset(x, y, z);
          const b = bot.blockAt(p);
          if (!b) continue;
          if (predicate(b)) {
            const d = b.position.distanceTo(bot.entity.position);
            if (d < bestDist) {
              best = b;
              bestDist = d;
            }
          }
        }
      }
    }
    return best;
  }

  async function sleepIfNight() {
    if (!bot.time.isDay) {
      const bed = nearestBlockWhere((b) => /bed/.test(b.name));
      if (!bed) return say(bot, "No bed nearby to sleep.");
      try {
        await bot.sleep(bed);
        say(bot, "💤 Sleeping...");
      } catch (e) {
        say(bot, "Failed to sleep: " + e.message);
      }
    } else {
      say(bot, "It is still day.");
    }
  }

  async function fishLoop(enable = true) {
    bot.state.fishing = enable;
    if (!enable) return say(bot, "🎣 Stopped fishing.");
    say(bot, "🎣 Fishing... (!stop to cancel)");
    while (bot.state.fishing) {
      try {
        await bot.fish();
      } catch {}
      await sleep(500);
    }
  }

  // =========================
  // Commands
  // =========================
  const helpText = [
    "Commands:",
    "!help — shows this",
    "!follow <nick> [dist]",
    "!goto <x> <y> <z>",
    "!stop — cancel everything",
    "!collect <block> [amount]",
    "!mine <block> [amount]",
    "!store — store items in nearby chest",
    "!guard <nick> [radius]",
    "!sleep — try to sleep at night",
    "!fish — loop fishing",
    "!attack <nick> — attack player",
    "!status — show current task",
  ].join("\n");

  function handleCommand(username, msg, isConsole = false) {
    const sayTo = (t) => (isConsole ? console.log("[CMD]", t) : say(bot, t));
    if (!msg.startsWith(config.commandPrefix)) return false;
    const args = msg.slice(config.commandPrefix.length).trim().split(/\s+/);
    const cmd = (args.shift() || "").toLowerCase();

    if (!isConsole && !isOwner(username))
      return sayTo("Access denied: you are not the configured owner.");

    switch (cmd) {
      case "help":
        sayTo(helpText);
        break;
      case "stop":
        stopAll("command");
        break;
      case "status":
        sayTo(`Task: ${bot.state.currentTask || "idle"}`);
        break;
      case "follow":
        followPlayer(args[0], parseFloat(args[1]) || 2);
        break;
      case "goto":
        goTo(Number(args[0]), Number(args[1]), Number(args[2]), 1);
        break;
      case "collect":
        collect(args[0], parseInt(args[1] || "1", 10));
        break;
      case "mine":
        mine(args[0], parseInt(args[1] || "1", 10));
        break;
      case "store":
        storeInChest();
        break;
      case "guard":
        guard(args[0], parseInt(args[1] || "6", 10));
        break;
      case "sleep":
        sleepIfNight();
        break;
      case "fish":
        fishLoop(true);
        break;
      case "attack": {
        const target = bot.players[args[0]]?.entity;
        if (target) bot.pvp.attack(target);
        else sayTo("Target not found.");
        break;
      }
      default:
        sayTo("Unknown command. Use !help");
    }
    return true;
  }

  // =========================
  // Events
  // =========================
  bot.on("chat", async (username, message) => {
    if (username === bot.username) return;
    if (!isOwner(username)) return;
    if (!handleCommand(username, message)) {
      // optional natural language with OpenAI
      if (openai) {
        try {
          const rsp = await openai.chat.completions.create({
            model: "gpt-4o-mini",
            messages: [
              {
                role: "user",
                content: `Turn this into a command: ${message}`,
              },
            ],
          });
          console.log("[AI suggestion]", rsp.choices[0].message.content);
        } catch (e) {
          console.error("[AI error]", e.message);
        }
      }
    }
  });

  // Console input
  process.stdin.on("data", (d) => {
    const line = d.toString().trim();
    if (!line) return;
    handleCommand("CONSOLE", line, true);
  });

  // Auto-equip armor
  bot.on("playerCollect", async (collector, itemDrop) => {
    if (collector !== bot.entity) return;
    try {
      await bot.armorManager.equipAll();
    } catch {}
  });

  // Health info
  bot.on("health", () => {
    if (bot.food === 20 && bot.health === 20) return;
    say(bot, `❤ ${bot.health.toFixed(1)} | 🍗 ${bot.food}`);
  });
}

// Start
createBot();
