// Search-result title and description for a deal page. Shared by the server (src/seo.js, full
// page loads) and the app (app.js, in-app navigation) so both always say the same thing.
//
// Title:       "<Product, cut at a word to 52 characters> | ShareDeals".
// Description: the admin-written details (first ~150 characters) or "<Product> on <Store>. Check the
//              current price and vote on ShareDeals.", 155 characters at most.

const TITLE_MIN = 30;
const TITLE_MAX = 65;
const DESC_MIN = 120;
const DESC_MAX = 320;

const rupees = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const words = (s) => String(s).split(/\s+/).filter(Boolean);

/** Fit `text` into `max` characters at a word boundary. */
function clip(text, max) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max + 1).replace(/\s+\S*$/, '');
  return (cut || text.slice(0, max)).replace(/[\s,;:|(–-]+$/, '');
}

function offer(d) {
  if (d.discountPct) return `at ${d.discountPct}% off`;
  if (d.price === 0) return 'free';
  if (d.price != null) return `at ${rupees(d.price)}`;
  return '';
}

export function dealMetaTitle(d, { disambiguate = false } = {}) {
  // Full product name cut at a word boundary to 52 characters, then " | ShareDeals". When another
  // deal would get the same title, " (#<id>)" is added and the name is cut shorter to make room.
  const tag = disambiguate && d.id ? ` (#${d.id})` : '';
  const name = clip(words(String(d.title)).join(' '), 52 - tag.length);
  return `${name}${tag} | ShareDeals`;
}

export function dealMetaDescription(d) {
  // An admin-written description wins: its first ~150 characters, cut at a sentence end when one
  // falls late enough, otherwise at a word boundary.
  const written = String(d.details || '').replace(/\s+/g, ' ').trim();
  if (written) {
    if (written.length <= 150) return written;
    const head = written.slice(0, 150);
    const stop = Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? '));
    return stop >= 80 ? head.slice(0, stop + 1) : clip(written, 150);
  }
  // Generated: product name (70 characters at most, with an ellipsis if cut) + store + a call to
  // action. Never longer than 155 characters.
  const tail = `${d.store ? ` on ${d.store}` : ''}. Check the current price and vote on ShareDeals.`;
  const name = String(d.title).replace(/\s+/g, ' ').trim();
  const room = Math.min(70, 155 - tail.length);
  const shown = name.length <= room ? name : `${clip(name, room - 1)}\u2026`;
  return `${shown}${tail}`.slice(0, 155);
}

/**
 * Product photos are linked from the stores' CDNs, usually at 1500px. Ask the CDN for one sized
 * to where it's shown (and WebP where the CDN offers it): Amazon, Flipkart and Myntra. Other
 * hosts are left as they are.
 */
export function sizedImage(url, width) {
  if (!url) return url;
  const amazon = url.match(/^(https:\/\/m\.media-amazon\.com\/images\/I\/[\w+-]+?)(\.[^/]*)?\.(jpe?g|png)$/i);
  if (amazon) return `${amazon[1]}._SL${width}_FMwebp_.jpg`;
  if (/^https:\/\/rukmini\w*\.flixcart\.com\/image\/\d+\/\d+\//.test(url)) return url.replace(/\/image\/\d+\/\d+\//, `/image/${width}/${width}/`);
  if (/^https:\/\/assets\.myntassets\.com\/[^/]*\/v1\//.test(url)) {
    return url.replace(/^(https:\/\/assets\.myntassets\.com\/)[^/]*\/v1\//, `$1f_webp,h_${Math.round((width * 4) / 3)},q_80,w_${width}/v1/`);
  }
  return url;
}
