require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder
} = require('discord.js');
const WebSocket = require('ws');
const mineflayer = require('mineflayer');
const { SocksClient } = require('socks');

const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const SERVER_PORT = Number(process.env.PORT || process.env.WS_PORT || 8080);
const WS_AUTH_TOKEN = process.env.WS_AUTH_TOKEN;
const DEFAULT_MC_SERVER = (process.env.DEFAULT_MC_SERVER || '').trim();

if (!DISCORD_TOKEN || !CLIENT_ID || !WS_AUTH_TOKEN) {
  console.error('BŁĄD: Uzupełnij DISCORD_TOKEN, CLIENT_ID oraz WS_AUTH_TOKEN.');
  process.exit(1);
}

const PROXIES_PATH = path.join(__dirname, 'proxies.txt');
const sessionsByOwner = new Map();
const clientServerByNick = new Map();
  if (!fs.existsSync(PROXIES_PATH)) {
    return [];
  }
  const raw = fs.readFileSync(PROXIES_PATH, 'utf8');
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith('#'));

  const proxies = [];
  for (const line of lines) {
    const parts = line.split(':');
    if (parts.length === 2) {
      const [host, portStr] = parts;
      const port = Number(portStr);
      if (host && Number.isInteger(port) && port > 0 && port <= 65535) {
        proxies.push({ host, port, userId: undefined, password: undefined, raw: line });
      }
    } else if (parts.length >= 4) {
      const host = parts[0];
      const port = Number(parts[1]);
      const userId = parts[2];
      const password = parts.slice(3).join(':');
      if (host && Number.isInteger(port) && port > 0 && port <= 65535) {
        proxies.push({ host, port, userId, password, raw: line });
      }
    }
  }
  return proxies;
}

function parseServerAddress(input) {
  const trimmed = input.trim();
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon > 0 && !trimmed.includes(']')) {
    const hostPart = trimmed.slice(0, lastColon);
    const portPart = Number(trimmed.slice(lastColon + 1));
    if (hostPart && Number.isInteger(portPart) && portPart > 0 && portPart <= 65535) {
      return { host: hostPart, port: portPart };
    }
  }
  return { host: trimmed, port: 25565 };
}

function stopSession(ownerNickLower) {
  const session = sessionsByOwner.get(ownerNickLower);
  if (!session) return 0;

  let count = 0;
  for (const entry of session.bots) {
    count++;
    try {
      entry.bot.removeAllListeners();
      entry.bot.quit('Zatrzymano przez kontroler.');
    } catch (_) {}
  }
  sessionsByOwner.delete(ownerNickLower);
  return count;
}

function generateBotName(ownerNick, index) {
  const cleanBase = ownerNick.replace(/[^a-zA-Z0-9_]/g, '').slice(0, 10) || 'Bot';
  const suffix = `_${index + 1}_${Math.floor(100 + Math.random() * 900)}`;
  return `${cleanBase}${suffix}`.slice(0, 16);
}

function createMineflayerBot({ username, host, port, proxy }) {
  const botOptions = {
    host,
    port,
    username,
    version: '1.21.4',
    auth: 'offline',
    skipValidation: true,
    hideErrors: false
  };

  if (proxy) {
    botOptions.connect = (client) => {
      SocksClient.createConnection({
        proxy: {
          host: proxy.host,
          port: proxy.port,
          type: 5,
          userId: proxy.userId,
          password: proxy.password
        },
        command: 'connect',
        destination: {
          host,
          port
        }
      })
        .then((info) => {
          client.setSocket(info.socket);
          client.emit('connect');
        })
        .catch((err) => {
          client.emit('error', new Error(`SOCKS5 error (${proxy.raw}): ${err.message}`));
        });
    };
  }

  const bot = mineflayer.createBot(botOptions);

  bot.on('error', (err) => {
    console.warn(`[Bot ${username}] Błąd: ${err.message}`);
  });

  bot.on('kicked', (reason) => {
    console.warn(`[Bot ${username}] Wyrzucony: ${JSON.stringify(reason)}`);
  });

  return bot;
}

function applyMovementState(bot, movePayload) {
  if (!bot || !bot.entity) return;

  const {
    yaw,
    pitch,
    forward = false,
    back = false,
    left = false,
    right = false,
    jump = false,
    sprint = false,
    sneak = false
  } = movePayload;

  if (typeof yaw === 'number' && typeof pitch === 'number' && Number.isFinite(yaw) && Number.isFinite(pitch)) {
    bot.look(yaw, pitch, true).catch(() => {});
  }

  bot.setControlState('forward', Boolean(forward));
  bot.setControlState('back', Boolean(back));
  bot.setControlState('left', Boolean(left));
  bot.setControlState('right', Boolean(right));
  bot.setControlState('jump', Boolean(jump));
  bot.setControlState('sprint', Boolean(sprint));
  bot.setControlState('sneak', Boolean(sneak));
}

function resetBotControls(bot) {
  if (!bot) return;
  for (const ctrl of ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']) {
    try {
      bot.setControlState(ctrl, false);
    } catch (_) {}
  }
}

function forwardMovementToBots(ownerNickLower, movePayload) {
  const session = sessionsByOwner.get(ownerNickLower);
  if (!session) return;

  for (const entry of session.bots) {
    try {
      applyMovementState(entry.bot, movePayload);
    } catch (err) {
      console.warn(`[Bot ${entry.name}] Błąd ruchu: ${err.message}`);
    }
  }
}

function stopMovementForBots(ownerNickLower) {
  const session = sessionsByOwner.get(ownerNickLower);
  if (!session) return;

  for (const entry of session.bots) {
    resetBotControls(entry.bot);
  }
}

function forwardCommandToBots(ownerNickLower, rawCommand) {
  const session = sessionsByOwner.get(ownerNickLower);
  if (!session) return;

  const normalized = rawCommand.startsWith('/') ? rawCommand : `/${rawCommand}`;
  for (const entry of session.bots) {
    try {
      if (entry.bot && typeof entry.bot.chat === 'function') {
        entry.bot.chat(normalized);
      }
    } catch (err) {
      console.warn(`[Bot ${entry.name}] Błąd komendy: ${err.message}`);
    }
  }
}

const httpServer = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        status: 'ok',
        service: 'mc-bot-controller',
        activeSessions: sessionsByOwner.size
      })
    );
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

const wss = new WebSocket.Server({ server: httpServer });

wss.on('connection', (ws) => {
  ws.authenticated = false;
  ws.ownerNickLower = null;

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data.toString('utf8'));
    } catch (_) {
      return;
    }

    if (!ws.authenticated) {
      if (msg.type === 'auth' && msg.token === WS_AUTH_TOKEN && typeof msg.nick === 'string' && msg.nick.trim()) {
        ws.authenticated = true;
        ws.ownerNickLower = msg.nick.trim().toLowerCase();
        if (typeof msg.server === 'string' && msg.server.trim()) {
          clientServerByNick.set(ws.ownerNickLower, msg.server.trim());
        }
        ws.send(JSON.stringify({ type: 'auth_ok', nick: msg.nick.trim() }));
        console.log(`[WS] Uwierzytelniono moda dla gracza: ${msg.nick.trim()}`);
      } else {
        ws.send(JSON.stringify({ type: 'auth_fail', message: 'Nieprawidłowy token lub nick.' }));
        ws.close(4001, 'Unauthorized');
      }
      return;
    }

    if (!ws.ownerNickLower) return;

    if (msg.type === 'server_info' && typeof msg.server === 'string' && msg.server.trim()) {
      clientServerByNick.set(ws.ownerNickLower, msg.server.trim());
    } else if (msg.type === 'move' && msg.payload) {
      forwardMovementToBots(ws.ownerNickLower, msg.payload);
    } else if (msg.type === 'stop_move') {
      stopMovementForBots(ws.ownerNickLower);
    } else if (msg.type === 'stop_bots') {
      stopSession(ws.ownerNickLower);
    } else if (msg.type === 'command' && typeof msg.command === 'string') {
      forwardCommandToBots(ws.ownerNickLower, msg.command);
    }
  });

  ws.on('close', () => {
    if (ws.ownerNickLower) {
      stopMovementForBots(ws.ownerNickLower);
    }
  });
});

httpServer.listen(SERVER_PORT, '0.0.0.0', () => {
  console.log(`[HTTP/WS] Nasłuchuje na porcie ${SERVER_PORT}`);
});

const discordClient = new Client({
  intents: [GatewayIntentBits.Guilds]
});

const commands = [
  new SlashCommandBuilder()
    .setName('boty')
    .setDescription('Uruchamia boty Minecraft 1.21.4 przypisane do wskazanego nicku')
    .addStringOption((opt) =>
      opt
        .setName('nick')
        .setDescription('Twój nick w grze Minecraft')
        .setRequired(true)
    )
    .addIntegerOption((opt) =>
      opt
        .setName('ilosc')
        .setDescription('Liczba botów do uruchomienia (1-200)')
        .setRequired(true)
        .setMinValue(1)
        .setMaxValue(200)
    )
    .addStringOption((opt) =>
      opt
        .setName('serwer')
        .setDescription('Opcjonalny adres serwera MC (jeśli puste, użyje domyślnego / z moda)')
        .setRequired(false)
    )
    .toJSON()
];

async function registerSlashCommands() {
  const rest = new REST({ version: '10' }).setToken(DISCORD_TOKEN);
  await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
  console.log('[Discord] Zarejestrowano komendę /boty');
}

discordClient.once('ready', async () => {
  console.log(`[Discord] Zalogowano jako ${discordClient.user.tag}`);
  try {
    await registerSlashCommands();
  } catch (err) {
    console.error('[Discord] Błąd rejestracji komend:', err);
  }
});

discordClient.on('interactionCreate', async (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  if (interaction.commandName !== 'boty') return;

  const nick = interaction.options.getString('nick', true).trim();
  const ilosc = interaction.options.getInteger('ilosc', true);
  const serwerOption = interaction.options.getString('serwer', false);

  if (!/^[a-zA-Z0-9_]{3,16}$/.test(nick)) {
    await interaction.reply({
      content: 'Nieprawidłowy nick Minecraft (dozwolone litery, cyfry i `_`, długość 3-16 znaków).',
      ephemeral: true
    });
    return;
  }

  await interaction.deferReply({ ephemeral: false });

  const ownerNickLower = nick.toLowerCase();
  const autoServerFromClient = clientServerByNick.get(ownerNickLower);
  const serwerRaw = (serwerOption && serwerOption.trim()) || DEFAULT_MC_SERVER || autoServerFromClient || '';

  if (!serwerRaw) {
    await interaction.editReply(
      'Nie podano adresu serwera, a w środowisku nie ustawiono `DEFAULT_MC_SERVER` ani nie wykryto serwera z połączonego moda. Podaj `serwer:` lub ustaw `DEFAULT_MC_SERVER`.'
    );
    return;
  }

  stopSession(ownerNickLower);

  const { host, port } = parseServerAddress(serwerRaw);
  const proxies = loadProxies();

  if (proxies.length === 0) {
    await interaction.editReply(
      'Brak poprawnych proxy SOCKS5 w `proxies.txt`! Dodaj przynajmniej jedno proxy w formacie `ip:port` lub `ip:port:login:haslo`.'
    );
    return;
  }

  const botsList = [];
  for (let i = 0; i < ilosc; i++) {
    const proxy = proxies[i % proxies.length];
    const botName = generateBotName(nick, i);
    const bot = createMineflayerBot({
      username: botName,
      host,
      port,
      proxy
    });
    botsList.push({ bot, name: botName, proxy });
  }

  sessionsByOwner.set(ownerNickLower, {
    ownerNick: nick,
    serverAddress: `${host}:${port}`,
    bots: botsList
  });

  await interaction.editReply(
    `Uruchomiono **${ilosc}** botów dla gracza **${nick}** na serwerze \`${host}:${port}\` (wersja **1.21.4**, proxy SOCKS5 z \`proxies.txt\`).`
  );
});

discordClient.login(DISCORD_TOKEN);