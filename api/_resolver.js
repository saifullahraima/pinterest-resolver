/**
 * Pinterest resolver core (Vercel, no dependencies, Node 18+).
 * Supports: single pins, traditional carousels (image/video/mixed),
 * story/idea pins (video + image).
 * 
 * Layered retry strategy (from PinDown):
 *   1. Desktop UA, no delay (fastest path)
 *   2. Mobile UA, no delay (alt fast path)
 *   3. Desktop UA, 1.5s delay (CDN warm-up)
 *   4. Mobile UA, 2s delay (CDN warm-up alt)
 *   5. iOS UA, 2.5s delay (final attempt)
 *   6. Accept best partial result (last resort)
 */

const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 13; Redmi Note 12) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";

const IOS_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function cleanPinUrl(finalUrl) {
  const m = finalUrl.match(/(https:\/\/[^/]*pinterest\.[^/]+\/pin\/\d+)\//i)
        || finalUrl.match(/(https:\/\/[^/]*pinterest\.[^/]+\/pin\/\d+)/i);
  return m ? m[1] + "/" : finalUrl;
}

async function fetchRaw(url, ua) {
  const res = await fetch(url, {
    method: "GET", redirect: "follow",
    headers: { "User-Agent": ua, "Accept": "text/html,*/*;q=0.8", "Accept-Language": "en-US,en;q=0.9" },
  });
  return { finalUrl: res.url, status: res.status, html: await res.text() };
}

async function fetchPage(inputUrl, ua) {
  const first = await fetchRaw(inputUrl, ua);
  const clean = cleanPinUrl(first.finalUrl);
  if (clean !== first.finalUrl) {
    const second = await fetchRaw(clean, ua);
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

function pickVideoUrl(videoList) {
  if (!videoList || typeof videoList !== "object") return null;
  if (videoList.V_720P && videoList.V_720P.url) return videoList.V_720P.url;
  if (videoList.V_1080P && videoList.V_1080P.url) return videoList.V_1080P.url;
  if (videoList.V_HLSV4 && videoList.V_HLSV4.url) return videoList.V_HLSV4.url;
  for (const key of Object.keys(videoList)) {
    if (videoList[key] && videoList[key].url) return videoList[key].url;
  }
  return null;
}

function pickImageUrl(images) {
  if (!images || typeof images !== "object") return null;
  if (images.orig && images.orig.url) return images.orig.url;
  if (images["736x"] && images["736x"].url) return images["736x"].url;
  if (images["564x"] && images["564x"].url) return images["564x"].url;
  for (const key of Object.keys(images)) {
    if (images[key] && images[key].url) return images[key].url;
  }
  return null;
}

function walkJsonBlock(html, markerIdx, openChar, closeChar) {
  let start = markerIdx;
  while (start < html.length && html[start] !== openChar) start++;
  if (start >= html.length) return null;

  let depth = 0;
  let end = start;
  let inString = false;
  let escape = false;
  while (end < html.length) {
    const c = html[end];
    if (escape) { escape = false; end++; continue; }
    if (c === "\\") { escape = true; end++; continue; }
    if (c === '"') { inString = !inString; end++; continue; }
    if (!inString) {
      if (c === openChar) depth++;
      else if (c === closeChar) {
        depth--;
        if (depth === 0) return html.substring(start, end + 1);
      }
    }
    end++;
  }
  return null;
}

function buildCarouselItem(obj) {
  if (!obj || typeof obj !== "object") return null;

  let videoUrl = null;
  if (obj.videos && obj.videos.video_list) videoUrl = pickVideoUrl(obj.videos.video_list);
  if (!videoUrl && obj.video && obj.video.video_list) videoUrl = pickVideoUrl(obj.video.video_list);
  if (!videoUrl && obj.video_list) videoUrl = pickVideoUrl(obj.video_list);

  let imageUrl = null;
  if (obj.images) imageUrl = pickImageUrl(obj.images);
  if (!imageUrl && obj.image && obj.image.images) imageUrl = pickImageUrl(obj.image.images);
  if (!imageUrl && obj.image && obj.image.url) imageUrl = obj.image.url;

  if ((!videoUrl || !imageUrl) && Array.isArray(obj.blocks)) {
    for (const block of obj.blocks) {
      if (!videoUrl && block.video && block.video.video_list) videoUrl = pickVideoUrl(block.video.video_list);
      if (!imageUrl && block.image && block.image.images) imageUrl = pickImageUrl(block.image.images);
    }
  }

  if (videoUrl) return { video: videoUrl, image: imageUrl, thumbnail: imageUrl || videoUrl };
  if (imageUrl) return { image: imageUrl, thumbnail: imageUrl };
  return null;
}

function extractCarouselSlots(html) {
  const marker = '"carousel_slots":';
  const idx = html.indexOf(marker);
  if (idx === -1) return null;
  const json = walkJsonBlock(html, idx + marker.length, "[", "]");
  if (!json) return null;
  try {
    const slots = JSON.parse(json);
    if (!Array.isArray(slots) || slots.length === 0) return null;
    const items = slots.map(buildCarouselItem).filter(Boolean);
    return items.length > 1 ? items : null;
  } catch (e) {
    return null;
  }
}

function extractStoryPinPages(html) {
  const marker = '"story_pin_data":';
  const idx = html.indexOf(marker);
  if (idx === -1) return null;
  const json = walkJsonBlock(html, idx + marker.length, "{", "}");
  if (!json) return null;
  try {
    const data = JSON.parse(json);
    const pages = data.pages;
    if (!Array.isArray(pages) || pages.length === 0) return null;
    const items = pages.map(buildCarouselItem).filter(Boolean);
    return items.length > 1 ? items : null;
  } catch (e) {
    return null;
  }
}

function extractCarousel(html) {
  const carousel = extractCarouselSlots(html);
  if (carousel) return carousel;
  const storyPin = extractStoryPinPages(html);
  if (storyPin) return storyPin;
  return null;
}

// Check if HTML suggests this is a multi-pin page (even if extraction failed)
function mightBeCarouselPage(html) {
  if (html.includes('"carousel_data":{')) return true;
  if (html.includes('"carousel_slots":[')) return true;
  if (html.includes('"story_pin_data":{')) return true;
  if (/"pageCount":\s*"?([2-9]|\d{2,})/.test(html)) return true;
  // Suspiciously small HTML = likely lightweight shell, retry to be safe
  if (html.length < 80000) return true;
  return false;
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

async function tryOneAttempt(inputUrl, ua) {
  try {
    const { finalUrl, html } = await fetchPage(inputUrl, ua);
    const media = resolveFromHtml(html);
    const carousel = extractCarousel(html);
    return { finalUrl, media, carousel, html };
  } catch (e) {
    console.log("Fetch error:", e.message);
    return null;
  }
}

function buildResponse(result, fallbackUrl) {
  if (!result) return { code: "404", source: fallbackUrl || "" };
  const { finalUrl, media, carousel } = result;
  const ok = media.video || media.image || media.gif || (carousel && carousel.length > 0);
  const response = { code: ok ? "200" : "404", source: finalUrl, ...media };
  if (carousel && carousel.length > 0) response.carousel = carousel;
  return response;
}

async function resolvePin(inputUrl) {
  let bestResult = null;

  // Layered retry strategy (PinDown approach)
  // Each attempt escalates: different UA, added delay for CDN warm-up
  const attempts = [
    { ua: DESKTOP_UA, delay: 0,    label: "desktop-fast" },
    { ua: MOBILE_UA,  delay: 0,    label: "mobile-fast" },
    { ua: DESKTOP_UA, delay: 1500, label: "desktop-retry" },
    { ua: MOBILE_UA,  delay: 2000, label: "mobile-retry" },
    { ua: IOS_UA,     delay: 2500, label: "ios-final" },
  ];

  for (const attempt of attempts) {
    if (attempt.delay > 0) {
      console.log(`[${attempt.label}] waiting ${attempt.delay}ms for CDN...`);
      await sleep(attempt.delay);
    }

    console.log(`[${attempt.label}] fetching...`);
    const result = await tryOneAttempt(inputUrl, attempt.ua);
    if (!result) continue;

    // Found carousel - done!
    if (result.carousel) {
      console.log(`[${attempt.label}] ✓ carousel found (${result.carousel.length} items)`);
      return buildResponse(result);
    }

    // Save first successful result as fallback
    if (!bestResult) bestResult = result;

    // Definitely a single pin - stop early (saves latency)
    if (!mightBeCarouselPage(result.html)) {
      console.log(`[${attempt.label}] ✓ single pin confirmed`);
      return buildResponse(result);
    }

    console.log(`[${attempt.label}] no carousel yet, retrying...`);
  }

  // All attempts exhausted - return best result (single image as last resort)
  console.log("All retries exhausted - returning best available result");
  return buildResponse(bestResult, inputUrl);
}

module.exports = { resolvePin };
