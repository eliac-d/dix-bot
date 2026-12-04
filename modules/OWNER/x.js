import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const execFileAsync = promisify(execFile);
const BAILEYS_PACKAGES = ['@whiskeysockets/baileys', 'baileys'];
const MAX_SECONDS = 25;
const CACHE_LIMIT = 300;

if (!globalThis.__audioStickerExtractorById) globalThis.__audioStickerExtractorById = new Map();
if (!globalThis.__audioStickerExtractorBySha) globalThis.__audioStickerExtractorBySha = new Map();

const cacheById = globalThis.__audioStickerExtractorById;
const cacheBySha = globalThis.__audioStickerExtractorBySha;
let baileysCache = null;

function trimMap(map) {
  while (map.size > CACHE_LIMIT) map.delete(map.keys().next().value);
}

function shaKey(value) {
  if (!value) return null;
  try {
    if (typeof value === 'string') return value;
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
      return value.length ? Buffer.from(value).toString('base64') : null;
    }
  } catch {}
  return null;
}

async function getBaileys() {
  if (baileysCache) return baileysCache;
  for (const pkg of BAILEYS_PACKAGES) {
    try {
      const mod = await import(pkg);
      const target = mod?.proto ? mod : mod?.default?.proto ? mod.default : mod;
      if (target?.proto && target?.downloadContentFromMessage) {
        baileysCache = target;
        return target;
      }
    } catch {}
  }
  throw new Error('No se encontró Baileys instalado.');
}

function getFfmpegBin() {
  const candidates = [
    path.join(process.cwd(), 'node_modules', '@ffmpeg-installer', 'linux-x64', 'ffmpeg'),
    path.join(process.cwd(), 'node_modules', '@ffmpeg-installer', 'ffmpeg', 'ffmpeg')
  ];
  return candidates.find(existsSync) || 'ffmpeg';
}

function getFfprobeBin() {
  const ffmpeg = getFfmpegBin();
  if (ffmpeg !== 'ffmpeg') {
    const sibling = path.join(path.dirname(ffmpeg), 'ffprobe');
    if (existsSync(sibling)) return sibling;
  }
  return 'ffprobe';
}

function tempFile(prefix, ext) {
  return path.join(os.tmpdir(), prefix + '_' + randomBytes(8).toString('hex') + '.' + ext);
}

async function safeUnlink(...files) {
  await Promise.all(files.filter(Boolean).map((file) => fs.unlink(file).catch(() => {})));
}

function readVarint(buf, start) {
  let result = 0;
  let shift = 0;
  let i = start;
  let byte = 0;
  do {
    if (i >= buf.length) throw new Error('varint truncado');
    byte = buf[i++];
    result += (byte & 0x7f) * 2 ** shift;
    shift += 7;
    if (shift > 56) throw new Error('varint inválido');
  } while (byte & 0x80);
  return [result, i];
}

function* iterFields(buf) {
  let i = 0;
  while (i < buf.length) {
    let tag;
    [tag, i] = readVarint(buf, i);
    const wireType = tag & 7;
    const field = Math.floor(tag / 8);
    if (wireType === 0) {
      [, i] = readVarint(buf, i);
    } else if (wireType === 1) {
      i += 8;
    } else if (wireType === 5) {
      i += 4;
    } else if (wireType === 2) {
      let len;
      [len, i] = readVarint(buf, i);
      if (len < 0 || i + len > buf.length) throw new Error('campo truncado');
      yield [field, buf.subarray(i, i + len)];
      i += len;
    } else {
      return;
    }
  }
}

function scanField(buf, fieldNo) {
  try {
    for (const [field, bytes] of iterFields(buf)) {
      if (field === fieldNo) return bytes;
    }
  } catch {}
  return null;
}

function rawOf(reader, length) {
  const hasBuf = Boolean(reader?.buf);
  const buf = hasBuf ? reader.buf : reader;
  const start = hasBuf ? reader.pos : 0;
  const end = length === undefined ? (hasBuf ? reader.len : buf.length) : start + length;
  return buf.subarray(start, end);
}

function tryDecodeAudio(M, bytes, strict = false) {
  if (!M.AudioMessage || !bytes || bytes.length < 20) return null;
  try {
    const audio = M.AudioMessage.decode(Buffer.from(bytes));
    const hasMedia = Boolean(audio?.mediaKey?.length || audio?.directPath || audio?.url);
    if (!hasMedia) return null;
    if (strict && !/audio|ogg|opus/i.test(String(audio.mimetype || ''))) return null;
    return audio;
  } catch {
    return null;
  }
}

function extractAudioFromStickerRaw(M, raw) {
  const preferred = scanField(raw, 26);
  const direct = preferred ? tryDecodeAudio(M, preferred, false) : null;
  if (direct) return direct;
  try {
    for (const [field, bytes] of iterFields(raw)) {
      if (field <= 23 || field === 26) continue;
      const audio = tryDecodeAudio(M, bytes, true);
      if (audio) return audio;
    }
  } catch {}
  return null;
}

function extractWrappedMessage(M, raw) {
  const decodeWrapper = (bytes) => {
    const innerBytes = bytes ? scanField(bytes, 1) : null;
    if (!innerBytes || innerBytes.length < 20) return null;
    try {
      const inner = M.decode(Buffer.from(innerBytes));
      return inner?.stickerMessage ? inner : null;
    } catch {
      return null;
    }
  };
  const preferred = decodeWrapper(scanField(raw, 134));
  if (preferred) return preferred;
  try {
    for (const [field, bytes] of iterFields(raw)) {
      if (field < 100 || field === 134) continue;
      const inner = decodeWrapper(bytes);
      if (inner) return inner;
    }
  } catch {}
  return null;
}

function patchProto(proto) {
  const M = proto?.Message;
  if (!M || M.__extractAudioStickerPatched) return;
  if (M.StickerMessage && M.AudioMessage && typeof M.StickerMessage.decode === 'function') {
    const previousStickerDecode = M.StickerMessage.decode;
    M.StickerMessage.decode = function (reader, length) {
      const raw = rawOf(reader, length);
      const message = previousStickerDecode.call(this, reader, length);
      try {
        if (!message.audioMessage) message.audioMessage = extractAudioFromStickerRaw(M, raw);
        const sha = shaKey(message.fileSha256);
        if (sha && message.audioMessage) {
          cacheBySha.set(sha, message.audioMessage);
          trimMap(cacheBySha);
        }
      } catch {}
      return message;
    };
  }
  if (typeof M.decode === 'function') {
    const previousMessageDecode = M.decode;
    M.decode = function (reader, length) {
      const raw = rawOf(reader, length);
      const message = previousMessageDecode.call(this, reader, length);
      try {
        if (!message.audioStickerMessage) {
          const inner = extractWrappedMessage(M, raw);
          if (inner) message.audioStickerMessage = { message: inner };
        }
      } catch {}
      return message;
    };
  }
  M.__extractAudioStickerPatched = true;
}

async function ensurePatched() {
  const baileys = await getBaileys();
  patchProto(baileys.proto);
  for (const pkg of BAILEYS_PACKAGES) {
    try {
      const mod = await import(pkg);
      if (mod?.proto) patchProto(mod.proto);
      if (mod?.default?.proto) patchProto(mod.default.proto);
    } catch {}
  }
  return baileys;
}

function unwrapMessageContainer(raw) {
  let current = raw;
  for (let i = 0; i < 8 && current; i++) {
    const next =
      current.ephemeralMessage?.message ||
      current.viewOnceMessageV2?.message ||
      current.viewOnceMessageV2Extension?.message ||
      current.viewOnceMessage?.message ||
      current.documentWithCaptionMessage?.message ||
      current.editedMessage?.message;
    if (!next) break;
    current = next;
  }
  return current || {};
}

function hasMediaRef(value) {
  return Boolean(value && typeof value === 'object' && (value.mediaKey || value.directPath || value.url));
}

function findAudioSticker(root) {
  const seen = new WeakSet();
  const walk = (value, depth) => {
    if (!value || typeof value !== 'object' || depth > 10 || seen.has(value)) return null;
    seen.add(value);
    if (value.stickerMessage && value.stickerMessage.audioMessage && hasMediaRef(value.stickerMessage.audioMessage)) {
      return { stickerObj: value.stickerMessage, audioObj: value.stickerMessage.audioMessage };
    }
    if (value.audioStickerMessage?.message?.stickerMessage) {
      const sticker = value.audioStickerMessage.message.stickerMessage;
      if (sticker.audioMessage && hasMediaRef(sticker.audioMessage)) {
        return { stickerObj: sticker, audioObj: sticker.audioMessage };
      }
    }
    if (value.audioMessage && hasMediaRef(value.audioMessage)) {
      const isSticker = /webp/i.test(String(value.mimetype || '')) || value.isAnimated !== undefined || hasMediaRef(value);
      if (isSticker) return { stickerObj: value, audioObj: value.audioMessage };
    }
    for (const key of Object.keys(value)) {
      if (['conn', 'sock', 'client', 'store', 'reply', 'download'].includes(key)) continue;
      let result = null;
      try {
        result = walk(value[key], depth + 1);
      } catch {}
      if (result) return result;
    }
    return null;
  };
  return walk(root, 0);
}

function findStickerObject(node) {
  const container = unwrapMessageContainer(node?.message || node?.fakeObj?.message || {});
  return container.stickerMessage || container.audioStickerMessage?.message?.stickerMessage || null;
}

function rememberMessage(message) {
  try {
    const roots = [message?.message, message?.fakeObj?.message, message?.msg, message];
    let found = null;
    for (const root of roots) {
      found = findAudioSticker(root);
      if (found) break;
    }
    if (!found) return;
    const id = message?.key?.id || message?.id;
    if (id) {
      cacheById.set(id, found);
      trimMap(cacheById);
    }
    const sha = shaKey(found.stickerObj?.fileSha256);
    if (sha) {
      cacheBySha.set(sha, found.audioObj);
      trimMap(cacheBySha);
    }
  } catch {}
}

function hookSocket(sock) {
  if (!sock?.ev?.on || sock.__extractAudioStickerHooked) return;
  sock.__extractAudioStickerHooked = true;
  sock.ev.on('messages.upsert', ({ messages }) => {
    for (const message of messages || []) rememberMessage(message);
  });
}

async function locateAudioSticker(sock, msg, quoted) {
  const roots = [quoted?.message, quoted?.fakeObj?.message, quoted?.msg, quoted?.fakeObj, quoted];
  for (const root of roots) {
    const found = findAudioSticker(root);
    if (found) return found;
  }
  const ids = [
    quoted?.id,
    quoted?.key?.id,
    quoted?.fakeObj?.key?.id,
    msg?.msg?.contextInfo?.stanzaId,
    msg?.message?.extendedTextMessage?.contextInfo?.stanzaId
  ].filter(Boolean);
  for (const id of ids) {
    const found = cacheById.get(id);
    if (found) return found;
  }
  const stickerObj = findStickerObject(quoted);
  const sha = shaKey(stickerObj?.fileSha256);
  if (sha && cacheBySha.has(sha)) return { stickerObj, audioObj: cacheBySha.get(sha) };
  const loaders = [
    [sock?.loadMessage, sock],
    [sock?.store?.loadMessage, sock?.store],
    [globalThis.store?.loadMessage, globalThis.store]
  ].filter(([fn]) => typeof fn === 'function');
  for (const id of ids) {
    for (const [loader, owner] of loaders) {
      try {
        const loaded = await loader.call(owner, msg.chat, id);
        const found = findAudioSticker(loaded);
        if (found) return found;
      } catch {}
    }
  }
  return null;
}

async function downloadMediaObject(mediaObj, type, sock) {
  const { downloadContentFromMessage } = await getBaileys();
  if (!mediaObj || !type) throw new Error('Referencia multimedia inválida.');
  const stream = await downloadContentFromMessage(mediaObj, type);
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const output = Buffer.concat(chunks);
  if (!output.length) throw new Error('La descarga multimedia quedó vacía.');
  return output;
}

function isAnimatedWebp(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) return false;
  if (buffer.toString('ascii', 12, 16) === 'VP8X' && (buffer[20] & 0x02) !== 0) return true;
  return buffer.includes(Buffer.from('ANIM')) || buffer.includes(Buffer.from('ANMF'));
}

async function probeDuration(file) {
  try {
    const { stdout } = await execFileAsync(getFfprobeBin(), [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      file
    ]);
    const duration = Number(String(stdout).trim());
    return Number.isFinite(duration) && duration > 0 ? Math.min(duration, MAX_SECONDS) : 0;
  } catch {
    return 0;
  }
}

async function normalizeAudio(audioBuffer) {
  const input = tempFile('aus_extract_audio_in', 'bin');
  const output = tempFile('aus_extract_audio', 'ogg');
  try {
    await fs.writeFile(input, audioBuffer);
    await execFileAsync(getFfmpegBin(), [
      '-y',
      '-i', input,
      '-vn',
      '-map', '0:a:0',
      '-t', String(MAX_SECONDS),
      '-af', 'aresample=48000:async=1:first_pts=0',
      '-c:a', 'libopus',
      '-b:a', '64k',
      '-vbr', 'on',
      '-compression_level', '10',
      '-ac', '2',
      '-ar', '48000',
      '-f', 'ogg',
      output
    ]);
    const duration = await probeDuration(output);
    const data = await fs.readFile(output);
    if (data.length < 100) throw new Error('El audio extraído no es válido.');
    return { data, duration: duration || 5 };
  } finally {
    await safeUnlink(input, output);
  }
}

async function getPixcore() {
  const mod = await import('pixcore');
  return mod.default || mod;
}

function concatEscape(file) {
  return String(file).replace(/'/g, "'\\''");
}

async function decodeStickerWithPixcore(stickerBuffer) {
  const pix = await getPixcore();
  const image = await pix.read(stickerBuffer);
  const metadata = image.metadata();
  const animated = Boolean(image.isAnimated?.() || metadata?.animated);
  if (!animated) {
    const png = await image.png().toBuffer();
    return { animated: false, png, duration: 0 };
  }
  const frames = image.frames();
  if (!frames?.length) throw new Error('PixCore no devolvió fotogramas del WebP animado.');
  const output = [];
  for (const frame of frames) {
    const png = await frame.png().toBuffer();
    const duration = Math.max(10, Number(frame.duration) || 100);
    output.push({ png, duration });
  }
  return {
    animated: true,
    frames: output,
    duration: output.reduce((sum, frame) => sum + frame.duration, 0) / 1000
  };
}

async function writeAnimationConcat(decoded, prefix) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix + '_'));
  const concatPath = path.join(directory, 'frames.txt');
  const lines = [];
  for (let i = 0; i < decoded.frames.length; i++) {
    const framePath = path.join(directory, 'frame_' + String(i).padStart(6, '0') + '.png');
    await fs.writeFile(framePath, decoded.frames[i].png);
    lines.push("file '" + concatEscape(framePath) + "'");
    lines.push('duration ' + (decoded.frames[i].duration / 1000).toFixed(6));
  }
  const lastPath = path.join(directory, 'frame_' + String(decoded.frames.length - 1).padStart(6, '0') + '.png');
  lines.push("file '" + concatEscape(lastPath) + "'");
  await fs.writeFile(concatPath, lines.join('\n'));
  return { directory, concatPath };
}

async function removeDirectory(directory) {
  if (directory) await fs.rm(directory, { recursive: true, force: true }).catch(() => {});
}

async function stickerToPng(stickerBuffer) {
  const decoded = await decodeStickerWithPixcore(stickerBuffer);
  return decoded.animated ? decoded.frames[0].png : decoded.png;
}

async function createAnimationLoopVideo(decoded) {
  const output = tempFile('aus_pixcore_loop', 'mp4');
  let sequence;
  try {
    sequence = await writeAnimationConcat(decoded, 'aus_pixcore_frames');
    await execFileAsync(getFfmpegBin(), [
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', sequence.concatPath,
      '-vsync', 'vfr',
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
      '-an',
      '-c:v', 'libx264',
      '-preset', 'medium',
      '-crf', '20',
      '-movflags', '+faststart',
      output
    ]);
    const stat = await fs.stat(output);
    if (stat.size < 100) throw new Error('No se pudo crear el ciclo de video.');
    return output;
  } catch (error) {
    await safeUnlink(output);
    throw error;
  } finally {
    await removeDirectory(sequence?.directory);
  }
}

async function animatedStickerToVideo(stickerBuffer, maxSeconds) {
  const decoded = await decodeStickerWithPixcore(stickerBuffer);
  if (!decoded.animated) throw new Error('El sticker no es animado.');
  const loopVideo = await createAnimationLoopVideo(decoded);
  const output = tempFile('aus_extract_video', 'mp4');
  try {
    await execFileAsync(getFfmpegBin(), [
      '-y',
      '-stream_loop', '-1',
      '-i', loopVideo,
      '-t', String(Math.max(1, Math.min(maxSeconds || MAX_SECONDS, MAX_SECONDS))),
      '-map', '0:v:0',
      '-an',
      '-c:v', 'copy',
      '-movflags', '+faststart',
      output
    ]);
    const data = await fs.readFile(output);
    if (data.length < 100) throw new Error('No se pudo convertir el sticker animado.');
    return data;
  } finally {
    await safeUnlink(loopVideo, output);
  }
}

async function combineStickerAndAudio(stickerBuffer, audioBuffer, animated, seconds) {
  const decoded = await decodeStickerWithPixcore(stickerBuffer);
  const audioInput = tempFile('aus_merge_audio', 'ogg');
  const output = tempFile('aus_merge_result', 'mp4');
  const duration = Math.max(1, Math.min(seconds || MAX_SECONDS, MAX_SECONDS));
  let visualInput;
  try {
    await fs.writeFile(audioInput, audioBuffer);
    if (animated && decoded.animated) {
      visualInput = await createAnimationLoopVideo(decoded);
      await execFileAsync(getFfmpegBin(), [
        '-y',
        '-stream_loop', '-1',
        '-i', visualInput,
        '-i', audioInput,
        '-t', String(duration),
        '-map', '0:v:0',
        '-map', '1:a:0',
        '-c:v', 'copy',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-shortest',
        '-movflags', '+faststart',
        output
      ]);
    } else {
      visualInput = tempFile('aus_merge_image', 'png');
      await fs.writeFile(visualInput, decoded.animated ? decoded.frames[0].png : decoded.png);
      await execFileAsync(getFfmpegBin(), [
        '-y',
        '-loop', '1',
        '-i', visualInput,
        '-i', audioInput,
        '-t', String(duration),
        '-map', '0:v:0',
        '-map', '1:a:0',
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p',
        '-r', '25',
        '-c:v', 'libx264',
        '-preset', 'medium',
        '-crf', '20',
        '-c:a', 'aac',
        '-b:a', '128k',
        '-shortest',
        '-movflags', '+faststart',
        output
      ]);
    }
    const data = await fs.readFile(output);
    if (data.length < 100) throw new Error('No se pudo crear el video combinado.');
    return data;
  } finally {
    await safeUnlink(visualInput, audioInput, output);
  }
}

async function sendResultFiles(sock, chat, quoted, stickerBuffer, audioBuffer, audioDuration, animated) {
  const base = 'audio-sticker-' + Date.now();
  await sock.sendMessage(
    chat,
    {
      audio: audioBuffer,
      mimetype: 'audio/ogg; codecs=opus',
      ptt: false,
      fileName: base + '-audio.ogg'
    },
    { quoted }
  );
  if (animated) {
    const silentVideo = await animatedStickerToVideo(stickerBuffer, audioDuration);
    await sock.sendMessage(
      chat,
      {
        video: silentVideo,
        mimetype: 'video/mp4',
        fileName: base + '-video-sin-audio.mp4',
        caption: 'Video extraído del sticker'
      },
      { quoted }
    );
  } else {
    const image = await stickerToPng(stickerBuffer);
    await sock.sendMessage(
      chat,
      {
        image,
        mimetype: 'image/png',
        fileName: base + '-imagen.png',
        caption: 'Imagen extraída del sticker'
      },
      { quoted }
    );
  }
  const combined = await combineStickerAndAudio(stickerBuffer, audioBuffer, animated, audioDuration);
  await sock.sendMessage(
    chat,
    {
      video: combined,
      mimetype: 'video/mp4',
      fileName: base + '-video-con-audio.mp4',
      caption: 'Sticker convertido a video con su audio'
    },
    { quoted }
  );
}

async function runExtractAudioSticker(m, extra = {}) {
  const msg = m || extra.msg;
  const sock = extra.sock || extra.conn || msg?.conn || globalThis.conn || globalThis.sock;
  const send = extra.reply || ((text) => msg.reply(text));
  const react = async (emoji) => {
    await sock?.sendMessage(msg.chat, { react: { text: emoji, key: msg.key } }).catch(() => {});
  };
  if (!sock) return send('No se encontró la conexión de WhatsApp.');
  await ensurePatched();
  hookSocket(sock);
  rememberMessage(msg);
  const quoted = msg.quoted;
  if (!quoted) return send('Responde a un Audio Sticker con este comando.');
  await react('⏳');
  try {
    const found = await locateAudioSticker(sock, msg, quoted);
    if (!found?.stickerObj || !found?.audioObj) {
      throw new Error('No se detectó un Audio Sticker. Reenvíalo al chat y vuelve a responderlo.');
    }
    const [stickerRaw, audioRaw] = await Promise.all([
      downloadMediaObject(found.stickerObj, 'sticker', sock),
      downloadMediaObject(found.audioObj, 'audio', sock)
    ]);
    const normalized = await normalizeAudio(audioRaw);
    const declaredSeconds = Number(found.audioObj.seconds) || 0;
    const duration = Math.max(1, Math.min(declaredSeconds || normalized.duration || 5, MAX_SECONDS));
    const animated = Boolean(found.stickerObj.isAnimated) || isAnimatedWebp(stickerRaw);
    await sendResultFiles(sock, msg.chat, msg, stickerRaw, normalized.data, duration, animated);
    await react('✅');
  } catch (error) {
    await react('❌');
    await send('Error al extraer el Audio Sticker: ' + (error?.message || String(error)));
  }
}

export const extractAudioStickerCommand = {
  category: 'stickers',
  commands: {
    ausx: {
      name: 'ausx',
      rowner: true,
      run: async (m, extra = {}) => runExtractAudioSticker(m, { ...extra, command: extra.command || 'ausx' })
    }
  }
};

ensurePatched().catch(() => {});

for (const delay of [0, 5000, 15000, 30000]) {
  setTimeout(() => hookSocket(globalThis.conn || globalThis.sock), delay).unref?.();
}
