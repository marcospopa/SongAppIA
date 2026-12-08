const express = require('express');
const cors = require('cors');
const crypto = require('crypto');

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '10kb' }));
app.use(cors({ origin: process.env.WEB_ORIGIN || '*' }));

const TTL = (+process.env.SONG_TTL_MIN || 60) * 60000; // expiración del link
const SECONDS = Math.max(10, +process.env.SONG_SECONDS || 30); // duración (mín. 10s)
const MAX_SONGS = 40;      // tope en memoria (plan gratuito)
const MAX_PER_HOUR = 5;    // por IP, protege tus créditos
const songs = new Map();   // id -> {status, audio, mime, expires, error}
const hits = new Map();

const clean = (s, n = 60) => String(s || '').replace(/[\r\n<>]/g, ' ').trim().slice(0, n);

setInterval(() => {
  const now = Date.now();
  for (const [id, s] of songs) if (s.expires < now) songs.delete(id);
  for (const [ip, t] of hits) { const r = t.filter(x => now - x < 3600000); r.length ? hits.set(ip, r) : hits.delete(ip); }
}, 60000);

async function makeLyrics({ occasion, name, genre }) {
  const fallback = `${name}, hoy es tu día,\n${occasion} lleno de alegría.\nUna canción de ${genre} para ti,\n${name}, ¡qué felicidad verte así!`;
  if (!process.env.ANTHROPIC_API_KEY) return fallback;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6', max_tokens: 400,
        messages: [{ role: 'user', content: `Escribe la letra en español de una canción corta (unas 8 líneas, ~${SECONDS} segundos) de género ${genre}, dedicada a ${name}, por el motivo: ${occasion}. Original, cálida y con gracia. Devuelve SOLO la letra, sin títulos ni explicaciones.` }]
      })
    });
    const j = await r.json();
    return j.content?.[0]?.text?.trim() || fallback;
  } catch { return fallback; }
}

// Tono de prueba para poder probar el flujo sin API key de música.
function mockWav() {
  const rate = 8000, n = rate * 3, buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.sin(2 * Math.PI * 440 * i / rate) * 6000, 44 + i * 2);
  return { audio: buf, mime: 'audio/wav' };
}

// Proveedor de música (ElevenLabs Music). Para cambiar de proveedor, solo edita esta función.
async function makeMusic({ genre, voice, lyrics }) {
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) return mockWav();
  const prompt = `Canción de ${genre}, voz principal ${voice === 'female' ? 'femenina' : 'masculina'}, cantada en español. Letra:\n${lyrics}`;
  const r = await fetch('https://api.elevenlabs.io/v1/music?output_format=mp3_44100_128', {
    method: 'POST',
    headers: { 'xi-api-key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, music_length_ms: SECONDS * 1000 })
  });
  if (!r.ok) throw new Error(`Proveedor de música: ${r.status} ${(await r.text()).slice(0, 200)}`);
  return { audio: Buffer.from(await r.arrayBuffer()), mime: 'audio/mpeg' };
}

app.post('/api/songs', (req, res) => {
  const ip = req.ip, now = Date.now();
  const recent = (hits.get(ip) || []).filter(t => now - t < 3600000);
  if (recent.length >= MAX_PER_HOUR) return res.status(429).json({ error: 'Límite de canciones por hora alcanzado. Inicia sesión o intenta más tarde.' });
  recent.push(now); hits.set(ip, recent);
  if (songs.size >= MAX_SONGS) return res.status(503).json({ error: 'Servidor ocupado, intenta en unos minutos.' });

  const b = { occasion: clean(req.body.occasion), name: clean(req.body.name, 40), genre: clean(req.body.genre, 40) };
  const voice = req.body.voice === 'female' ? 'female' : 'male';
  if (!b.occasion || !b.name || !b.genre) return res.status(400).json({ error: 'Faltan datos.' });

  const id = crypto.randomBytes(9).toString('base64url');
  songs.set(id, { status: 'pending', expires: now + TTL });
  (async () => {
    try {
      const lyrics = await makeLyrics(b);
      const { audio, mime } = await makeMusic({ genre: b.genre, voice, lyrics });
      songs.set(id, { status: 'ready', audio, mime, lyrics, title: `Para ${b.name}`, expires: Date.now() + TTL });
    } catch (e) {
      console.error(e); songs.set(id, { status: 'error', error: 'No se pudo crear la canción.', expires: Date.now() + 300000 });
    }
  })();
  res.status(202).json({ id });
});

app.get('/api/songs/:id', (req, res) => {
  const s = songs.get(req.params.id);
  if (!s || s.expires < Date.now()) return res.status(404).json({ error: 'expired' });
  res.json({ status: s.status, title: s.title, lyrics: s.lyrics, error: s.error, expiresAt: s.expires });
});

app.get('/api/songs/:id/audio', (req, res) => {
  const s = songs.get(req.params.id);
  if (!s || s.status !== 'ready' || s.expires < Date.now()) return res.sendStatus(404);
  const total = s.audio.length, range = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  res.set({ 'Content-Type': s.mime, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' });
  if (!range) return res.set('Content-Length', total).end(s.audio);
  const start = range[1] ? +range[1] : 0, end = range[2] ? Math.min(+range[2], total - 1) : total - 1;
  res.status(206).set({ 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': end - start + 1 }).end(s.audio.subarray(start, end + 1));
});

app.get('/health', (_, res) => res.send('ok'));
app.listen(process.env.PORT || 3000, () => console.log('API lista'));
