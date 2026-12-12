/**
 * Pinterest resolver core (Vercel, Node 18+).
 * PARALLEL STRATEGY: Fire all 5 fetchers simultaneously, use first with carousel.
 * 
 * Sources tried in parallel:
 *  1. HTML with Desktop UA
 *  2. HTML with Mobile UA
 *  3. Resource API field_set "detailed"
 *  4. Resource API field_set "unauth_react_main_pin"
 *  5. Resource API field_set "auth_web_main_pin"
 * 
 * Total latency = slowest request (~1-2s), not sum.
 */

const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 13; Redmi Note 12) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";

function extractPinId(url) {
  const m = url.match(/\/pin\/(\d+)/);
  return m ? m[1] : null;
}

function cleanPinUrl(finalUrl) {
  const m = finalUrl.match(/(https:\/\/[^/]*pinterest\.[^/]+\/pin\/\d+)\//i)
        || finalUrl.match(/(https:\/\/[^/]*pinterest\.[^/]+\/pin\/\d+)/i);
  return m ? m[1] + "/" : finalUrl;
}

async function fetchRaw(url, ua) {
  const res = await fetch(url, {
    method: "GET",
    redirect: "follow",
    headers: {
      "User-Agent": ua,
      "Accept": "text/html,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9"
    },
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

  let depth = 0, end = start, inString = false, escape = false;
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
  } catch (e) { return null; }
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
  } catch (e) { return null; }
}

function extractCarouselFromHtml(html) {
  const carousel = extractCarouselSlots(html);
  if (carousel) return carousel;
  const storyPin = extractStoryPinPages(html);
  if (storyPin) return storyPin;
  return null;
}

function extractCarouselFromJson(pinData) {
  if (pinData.carousel_data && Array.isArray(pinData.carousel_data.carousel_slots)) {
    const items = pinData.carousel_data.carousel_slots.map(buildCarouselItem).filter(Boolean);
    if (items.length > 1) return items;
  }
  if (pinData.story_pin_data && Array.isArray(pinData.story_pin_data.pages)) {
    const items = pinData.story_pin_data.pages.map(buildCarouselItem).filter(Boolean);
    if (items.length > 1) return items;
  }
  return null;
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

function resolveFromPinData(pinData) {
  let video = null;
  if (pinData.videos && pinData.videos.video_list) {
    video = pickVideoUrl(pinData.videos.video_list);
  }
  let image = null;
  if (pinData.images) {
    image = pickImageUrl(pinData.images);
  }
  const title = pinData.title || pinData.grid_title || pinData.description || null;
  const thumbnail = image || video;
  return { video, image, gif: null, thumbnail, title };
}

// -------- Individual fetchers (all run in parallel) --------

async function tryHtml(inputUrl, ua, label) {
  try {
    const { finalUrl, html } = await fetchPage(inputUrl, ua);
    const media = resolveFromHtml(html);
    const carousel = extractCarouselFromHtml(html);
    return { label, type: "html", finalUrl, media, carousel };
  } catch (e) {
    console.log(`[${label}] error:`, e.message);
    return { label, type: "html", error: true };
  }
}

async function tryResourceApi(pinId, fieldSetKey, label) {
  try {
    const dataParam = encodeURIComponent(JSON.stringify({
      options: {
        id: pinId,
        field_set_key: fieldSetKey,
        noCache: true,
        fetch_visual_search_objects: false
      }
    }));
    const sourceUrl = encodeURIComponent(`/pin/${pinId}/`);
    const url = `https://www.pinterest.com/resource/PinResource/get/?source_url=${sourceUrl}&data=${dataParam}`;

    const res = await fetch(url, {
      headers: {
        "User-Agent": DESKTOP_UA,
        "Accept": "application/json, text/javascript, */*; q=0.01",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": `https://www.pinterest.com/pin/${pinId}/`,
        "Origin": "https://www.pinterest.com",
        "X-Pinterest-AppState": "active",
        "X-Pinterest-PWS-Handler": "www/pin/[id].js",
        "X-Requested-With": "XMLHttpRequest",
      }
    });

    if (!res.ok) {
      console.log(`[${label}] HTTP ${res.status}`);
      return { label, type: "api", error: true };
    }

    const json = await res.json();
    const pinData = json && json.resource_response && json.resource_response.data;
    if (!pinData) {
      console.log(`[${label}] no data`);
      return { label, type: "api", error: true };
    }

    const carousel = extractCarouselFromJson(pinData);
    const media = resolveFromPinData(pinData);
    return {
      label,
      type: "api",
      finalUrl: `https://www.pinterest.com/pin/${pinId}/`,
      media,
      carousel,
      pinData
    };
  } catch (e) {
    console.log(`[${label}] error:`, e.message);
    return { label, type: "api", error: true };
  }
}

function buildResponse(result, fallbackUrl) {
  if (!result || result.error) return { code: "404", source: fallbackUrl || "" };
  const { finalUrl, media, carousel } = result;
  const ok = media && (media.video || media.image || media.gif) || (carousel && carousel.length > 0);
  const response = { code: ok ? "200" : "404", source: finalUrl, ...(media || {}) };
  if (carousel && carousel.length > 0) response.carousel = carousel;
  return response;
}

// -------- Main resolver: fire everything in parallel --------

async function resolvePin(inputUrl) {
  const pinId = extractPinId(inputUrl);

  console.log(`[parallel] firing ${pinId ? 5 : 2} strategies for pin ${pinId || "(no id)"}`);
  const startTime = Date.now();

  // Build list of promises - all fire simultaneously
  const promises = [
    tryHtml(inputUrl, DESKTOP_UA, "html-desktop"),
    tryHtml(inputUrl, MOBILE_UA, "html-mobile"),
  ];

  if (pinId) {
    promises.push(
      tryResourceApi(pinId, "detailed", "api-detailed"),
      tryResourceApi(pinId, "unauth_react_main_pin", "api-unauth"),
      tryResourceApi(pinId, "auth_web_main_pin", "api-auth")
    );
  }

  // Wait for ALL to complete (parallel, so total time = slowest)
  const results = await Promise.all(promises);
  const elapsed = Date.now() - startTime;
  console.log(`[parallel] all 5 completed in ${elapsed}ms`);

  // Pass 1: Find ANY result with carousel data
  for (const r of results) {
    if (r.error || !r.carousel) continue;
    console.log(`[${r.label}] ✓ CAROUSEL FOUND (${r.carousel.length} items) - using this`);
    return buildResponse(r);
  }

  // Pass 2: No carousel found anywhere - pick best single-pin fallback
  // Prefer results with both video+image, then video, then image
  let bestFallback = null;
  let bestScore = -1;

  for (const r of results) {
    if (r.error || !r.media) continue;
    let score = 0;
    if (r.media.video) score += 2;
    if (r.media.image) score += 1;
    if (r.media.gif) score += 1;
    if (score > bestScore) {
      bestScore = score;
      bestFallback = r;
    }
  }

  if (bestFallback) {
    console.log(`[${bestFallback.label}] ✓ single pin (fallback)`);
    return buildResponse(bestFallback);
  }

  console.log("All strategies failed");
  return { code: "404", source: inputUrl };
}

module.exports = { resolvePin };
