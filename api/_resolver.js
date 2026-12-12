/**
 * Pinterest resolver core (Vercel, no dependencies, Node 18+).
 * Handles short pin.it links, strips /sent/ share pages, prefers og:image.
 * Supports carousel pins (multiple images in one pin).
 */

const UA =
  "Mozilla/5.0 (Linux; Android 13; Redmi Note 12) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";

function cleanPinUrl(finalUrl) {
  const m = finalUrl.match(/(https:\/\/[^/]*pinterest\.[^/]+\/pin\/\d+)\//i)
        || finalUrl.match(/(https:\/\/[^/]*pinterest\.[^/]+\/pin\/\d+)/i);
  return m ? m[1] + "/" : finalUrl;
}

async function fetchRaw(url) {
  const res = await fetch(url, {
    method: "GET", redirect: "follow",
    headers: { "User-Agent": UA, "Accept": "text/html,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.9" },
  });
  return { finalUrl: res.url, status: res.status, html: await res.text() };
}

async function fetchPage(inputUrl) {
  const first = await fetchRaw(inputUrl);
  const clean = cleanPinUrl(first.finalUrl);
  if (clean !== first.finalUrl) {
    const second = await fetchRaw(clean);
    return { finalUrl: clean, status: second.status, html: second.html };
  }
  return first;
}

function meta(html, name) {
  let m = html.match(new RegExp(`<meta[^>]*property=["']${name}["'][^>]*content=["']([^"']+)["']`, "i"));
  if (m) return m[1];
  m = html.match(new RegExp(`<meta[^>]*content=["']([^"']+)["'][^>]*property=["']${name}["']`, "i"));
  if (m) return m[1];
  m = html.match(new RegExp(`<meta[^>]*name=["']${name}["'][^>]*content=["']([^"']+)["']`, "i"));
  if (m) return m[1];
  return null;
}

function bestImageFallback(urls) {
  if (!urls.length) return null;
  const orig = urls.find((u) => u.includes("/originals/"));
  if (orig) return orig;
  const sized = urls.map((u) => {
    const m = u.match(/i\.pinimg\.com\/(\d+)x/);
    return { u, size: m ? parseInt(m[1], 10) : 0 };
  }).sort((a, b) => b.size - a.size);
  return sized[0].u;
}

function bestVideo(html) {
  const vids = [...new Set((html.match(/https:\/\/v1\.pinimg\.com\/[^"'\\\s)]+\.mp4/gi) || [])
    .concat(html.match(/https:\/\/[^"'\\\s)]+\.mp4/gi) || []))];
  if (!vids.length) return null;
  const p720 = vids.find((u) => /720|1080|HD/i.test(u));
  return p720 || vids[0];
}

function extractCarousel(html) {
  // Pinterest embeds carousel data in initial state JSON
  const marker = '"carousel_slots":';
  const idx = html.indexOf(marker);
  if (idx === -1) return null;

  // Find opening [ after marker
  let start = idx + marker.length;
  while (start < html.length && html[start] !== '[') start++;
  if (start >= html.length) return null;

  // Walk to matching close ]
  let depth = 0;
  let end = start;
  while (end < html.length) {
    const c = html[end];
    if (c === '[') depth++;
    else if (c === ']') {
      depth--;
      if (depth === 0) break;
    }
    end++;
  }
  if (end >= html.length) return null;

  try {
    const slots = JSON.parse(html.substring(start, end + 1));
    if (!Array.isArray(slots) || slots.length === 0) return null;

    const items = slots.map((slot) => {
      const images = slot.images || {};
      const imageUrl =
        (images.orig && images.orig.url) ||
        (images["736x"] && images["736x"].url) ||
        (images["564x"] && images["564x"].url) ||
        null;
      return imageUrl ? { image: imageUrl, thumbnail: imageUrl } : null;
    }).filter(Boolean);

    return items.length > 1 ? items : null;
  } catch (e) {
    return null;
  }
}

function resolveFromHtml(html) {
  const ogImage = meta(html, "og:image");
  const ogVideo = meta(html, "og:video") || meta(html, "og:video:url");
  const title = meta(html, "og:title") || meta(html, "twitter:title")
    || (html.match(/<title>([^<]+)<\/title>/i) || [])[1] || null;

  const video = bestVideo(html) || ogVideo || null;

  let image = ogImage;
  let gif = null;
  if (!image) {
    const imgUrls = [...new Set((html.match(/https:\/\/i\.pinimg\.com\/[^"'\\\s)]+\.(?:jpg|jpeg|png|gif|webp)/gi) || []))];
    const gifs = imgUrls.filter((u) => /\.gif(\?|$)/i.test(u));
    gif = gifs.length ? bestImageFallback(gifs) : null;
    image = bestImageFallback(imgUrls.filter((u) => !/\.gif(\?|$)/i.test(u)));
  }
  const thumbnail = ogImage || image;
  return { video, image: image || null, gif, thumbnail: thumbnail || null, title };
}

async function resolvePin(inputUrl) {
  const { finalUrl, html } = await fetchPage(inputUrl);
  const media = resolveFromHtml(html);
  const carousel = extractCarousel(html);

  const ok = media.video || media.image || media.gif || (carousel && carousel.length > 0);

  const response = { code: ok ? "200" : "404", source: finalUrl, ...media };
  if (carousel && carousel.length > 0) {
    response.carousel = carousel;
  }
  return response;
}

module.exports = { resolvePin };
