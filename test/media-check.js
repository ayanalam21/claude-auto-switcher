'use strict';
// Offline check for the chat-API media pipeline: progress photos and image
// previews become data URLs, delivered files come back as bytes, and file
// artifacts carry the org/file ids the app needs to fetch them.
// Run: node test/media-check.js

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cdp = require('../src/cdp');
const claude = require('../src/claude');

const TEST_PORT = 8902;
const DEBUG_PORT = 9458;
const tmpProfile = path.join(os.tmpdir(), 'switcher-media-profile-' + Date.now());
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG_2_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const ORG = 'f3d008c9-7744-4aa3-a85d-f97eb007f099';
const CHAT = 'ca91a535-a0cc-3a53-9f5e-2e4cfa3e309a';
const READ_IMG = '5b8b0e6c-c94f-511d-ba71-9eb23dd86617';
const PNG_IMG = '1b977776-13f9-487f-93a8-af1de4902fc9';
const ZIP_ID = '74b99991-f94d-427d-a556-1e2aac97690f';
const ZIP_BYTES = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('flipside-neon-payload-0123456789')]);
const REPLY_TEXT = 'I made a neon build and attached the preview.';
const CREATED = '2027-01-01T01:33:29.643354Z';

const conv = {
  uuid: CHAT,
  chat_messages: [
    { uuid: 'h1', sender: 'human', created_at: '2027-01-01T01:30:27.454512Z', content: [{ type: 'text', text: 'make it neon' }] },
    {
      uuid: 'a1', sender: 'assistant', created_at: CREATED, text: '',
      files: [
        {
          file_kind: 'image', file_uuid: PNG_IMG, file_name: 'Neon drive preview.png', size_bytes: 1981586, media_type: 'image/png',
          preview_url: `/api/${ORG}/files/${PNG_IMG}/preview`,
          thumbnail_url: `/api/${ORG}/files/${PNG_IMG}/thumbnail`,
          preview_asset: { url: `/api/${ORG}/files/${PNG_IMG}/preview` },
          original_asset: { url: `/api/organizations/${ORG}/files/${PNG_IMG}/contents` },
        },
        {
          file_kind: 'blob', file_uuid: ZIP_ID, file_name: 'Flipside-neon.zip', size_bytes: ZIP_BYTES.length,
          download_source: 'files-api',
        },
      ],
      content: [
        { type: 'text', text: REPLY_TEXT },
        { type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image', file_uuid: READ_IMG, preview_url: `/api/${ORG}/files/${READ_IMG}/preview` }] },
      ],
    },
  ],
};

function startServer() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (u.pathname === '/api/organizations') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify([{ uuid: ORG }]));
      }
      if (u.pathname.startsWith(`/api/organizations/${ORG}/chat_conversations/${CHAT}`)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(conv));
      }
      if (/\/preview$/.test(u.pathname)) {
        const isRead = u.pathname.includes(READ_IMG);
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return res.end(Buffer.from(isRead ? PNG_2_B64 : PNG_B64, 'base64'));
      }
      if (u.pathname === `/api/organizations/${ORG}/files/${ZIP_ID}/contents`) {
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': String(ZIP_BYTES.length) });
        return res.end(ZIP_BYTES);
      }
      if (/\/contents$/.test(u.pathname)) {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return res.end(Buffer.from(PNG_B64, 'base64'));
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><meta charset="utf-8"><title>Media Mock</title></head><body>chat</body></html>');
    });
    srv.listen(TEST_PORT, '127.0.0.1', () => resolve(srv));
  });
}

const assert = (cond, msg) => {
  if (!cond) { console.error('  FAIL: ' + msg); process.exitCode = 1; throw new Error(msg); }
  console.log('  ok: ' + msg);
};

(async () => {
  const srv = await startServer();
  let port = null;
  try {
    port = await cdp.launchProfile(tmpProfile, DEBUG_PORT, `http://127.0.0.1:${TEST_PORT}/chat/${CHAT}`, { hidden: true });
    await cdp.sleep(1500);
    const target = (await cdp.listPages(port)).find((p) => p.url.startsWith(`http://127.0.0.1:${TEST_PORT}/chat/`));
    assert(!!target, 'mock chat target found');

    const media = await claude.fetchReplyMedia(port, target);
    console.log('  media:', JSON.stringify({
      images: (media.images || []).map((i) => ({ key: i.key, alt: i.alt, prefix: String(i.data || '').slice(0, 22) })),
      files: (media.files || []).map((f) => ({ name: f.name, mime: f.mime, size: f.size, b64len: (f.b64 || '').length })),
      text: media.text, createdAt: media.createdAt,
    }));
    assert(Array.isArray(media.images) && media.images.length === 2, 'both previews returned (tool_result + delivered image)');
    assert(media.images.every((i) => /^data:image\/png;base64,/.test(i.data || '')), 'previews are png data URLs');
    assert(media.images.every((i) => /^[a-f0-9]{16}$/.test(i.key || '')), 'image keys are stable 16-hex hashes');
    assert(media.images.some((i) => i.alt === 'Neon drive preview.png'), 'delivered image keeps its file name as alt');
    assert(media.files.length === 1 && media.files[0].name === 'Flipside-neon.zip', 'delivered zip captured');
    assert(media.files[0].mime === 'application/zip', 'zip mime derived');
    assert(Buffer.from(media.files[0].b64, 'base64').equals(ZIP_BYTES), 'zip bytes survive base64 transport intact');
    assert(media.text === REPLY_TEXT, 'assistant text returned for matching');
    assert(media.createdAt === CREATED, 'createdAt returned for matching');

    const noFiles = await claude.fetchReplyMedia(port, target, { maxFiles: 0 });
    assert(noFiles.files.length === 0, 'maxFiles: 0 skips delivered file downloads');
    assert(noFiles.images.length === 2, 'maxFiles: 0 still returns preview images');

    const arts = await claude.fetchArtifacts(port, target);
    assert(arts.chatId === CHAT && arts.groups.length === 1, 'one artifact group for the reply');
    const g = arts.groups[0];
    assert(g.head === REPLY_TEXT, 'group head carries reply text');
    const zip = g.artifacts.find((a) => a.name === 'Flipside-neon.zip');
    assert(!!zip && zip.delivery && zip.delivery.orgId === ORG && zip.delivery.fileUuid === ZIP_ID, 'zip artifact carries org + file ids');
    assert(!g.artifacts.some((a) => /\.png$/i.test(a.name)), 'delivered images are not listed as file artifacts');

    const dl = await claude.fetchDelivery(port, target, ORG, ZIP_ID);
    assert(dl.ok && Buffer.isBuffer(dl.buf) && dl.buf.equals(ZIP_BYTES), 'fetchDelivery returns exact bytes');

    const tooBig = await claude.fetchDelivery(port, target, ORG, ZIP_ID, 4);
    assert(!tooBig.ok, 'fetchDelivery rejects files over the byte cap');

    console.log('MEDIA CHECK OK');
  } finally {
    if (port) { try { await cdp.closeBrowser(port); } catch (e) { /* ignore */ } }
    try { srv.close(); } catch (e) { /* ignore */ }
    try { fs.rmSync(tmpProfile, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 }); } catch (e) { /* ignore */ }
  }
  process.exit(process.exitCode || 0);
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
