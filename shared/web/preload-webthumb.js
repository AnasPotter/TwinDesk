// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// The hidden window that makes TwinDesk Web's small pictures (shared/web/webthumb.js): a photo's bytes in, a small
// JPEG out, turned as its EXIF says. null: it doesn't decode, or is see-through (a JPEG would show black there).
'use strict';

const { ipcRenderer } = require('electron');

async function small(bytes, side) {
  const pic = await createImageBitmap(new Blob([bytes]));
  // A long screenshot or a panorama keeps enough of its short side: the lists cut it to a box (web/app.css .photo, .ext).
  const k = Math.min(1, Math.max(side / Math.max(pic.width, pic.height), 320 / pic.width, 108 / pic.height));
  if (Math.max(pic.width, pic.height) * k > 4096) return null; // so long and thin that a small one is none
  const c = new OffscreenCanvas(Math.max(1, Math.round(pic.width * k)), Math.max(1, Math.round(pic.height * k)));
  const g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  g.drawImage(pic, 0, 0, c.width, c.height);
  pic.close();
  if (bytes[0] !== 0xff) { // a JPEG has no see-through parts
    const d = g.getImageData(0, 0, c.width, c.height).data;
    for (let i = 3; i < d.length; i += 4) if (d[i] < 255) return null;
  }
  return new Uint8Array(await (await c.convertToBlob({ type: 'image/jpeg', quality: 0.78 })).arrayBuffer());
}

ipcRenderer.on('webthumb', async (_e, id, bytes, side) => {
  let out = null;
  try { out = await small(bytes, side); } catch (_) {}
  ipcRenderer.send('webthumb', id, out);
});
