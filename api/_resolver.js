/**
 * Pinterest resolver core (Vercel, no dependencies, Node 18+).
 * Strategy:
 *  1. HTML fast (desktop UA) - usually works
 *  2. Resource API with 3 field_set_keys - fallback when HTML incomplete
 *  3. HTML retry (mobile UA + delay) - final attempt
 */

const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 13; Redmi Note 12) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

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

function extractCarousel(html) {
  const carousel = extractCarouselSlots(html);
  if (carousel) return carousel;
  const storyPin = extractStoryPinPages(html);
  if (storyPin) return storyPin;
  return null;
}

// Extract carousel from Resource API JSON data directly (no HTML parsing)
function extractCarouselFromJson(pinData) {
  // Traditional carousel
  if (pinData.carousel_data && Array.isArray(pinData.carousel_data.carousel_slots)) {
    const items = pinData.carousel_data.carousel_slots.map(buildCarouselItem).filter(Boolean);
    if (items.length > 1) return items;
  }
  // Story/idea pins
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

// Build media response from Resource API JSON pin data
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

// Pinterest Resource API with multiple field_set_keys for reliability
async function tryResourceApi(pinId, fieldSetKey) {
  try {
    const dataParam = encodeURIComponent(JSON.stringify({
      options: {
        id: pinId,
        field_set_key: fieldSetKey || "detailed",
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
      console.log(`[resource-api:${fieldSetKey}] HTTP ${res.status}`);
      return null;
    }

    const json = await res.json();
    const pinData = json && json.resource_response && json.resource_response.data;
    if (!pinData) {
      console.log(`[resource-api:${fieldSetKey}] no data`);
      return null;
    }

    return pinData;
  } catch (e) {
    console.log(`[resource-api:${fieldSetKey}] error:`, e.message);
    return null;
  }
}

async function tryHtml(inputUrl, ua) {
  try {
    const { finalUrl, html } = await fetchPage(inputUrl, ua);
    const media = resolveFromHtml(html);
    const carousel = extractCarousel(html);
    return { finalUrl, media, carousel, html };
  } catch (e) {
    console.log("HTML fetch error:", e.message);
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
  const pinId = extractPinId(inputUrl);
  let bestResult = null;

  // Strategy 1: HTML scraping fast (desktop UA)
  console.log("[html-fast] fetching...");
  const htmlResult = await tryHtml(inputUrl, DESKTOP_UA);
  if (htmlResult) {
    if (htmlResult.carousel) {
      console.log(`[html-fast] ✓ carousel found (${htmlResult.carousel.length} items)`);
      return buildResponse(htmlResult);
    }
    bestResult = htmlResult;
  }

  // Strategy 2: Resource API with multiple field_set_keys
  if (pinId) {
    const fieldSets = ["detailed", "unauth_react_main_pin", "auth_web_main_pin"];
    for (const fs of fieldSets) {
      console.log(`[resource-api:${fs}] trying...`);
      const pinData = await tryResourceApi(pinId, fs);
      if (pinData) {
        const apiCarousel = extractCarouselFromJson(pinData);
        if (apiCarousel) {
          console.log(`[resource-api:${fs}] ✓ carousel found (${apiCarousel.length} items)`);
          const media = resolveFromPinData(pinData);
          return buildResponse({
            finalUrl: `https://www.pinterest.com/pin/${pinId}/`,
            media,
            carousel: apiCarousel
          });
        }
        // Save as fallback
        if (!bestResult) {
          const media = resolveFromPinData(pinData);
          bestResult = {
            finalUrl: `https://www.pinterest.com/pin/${pinId}/`,
            media,
            carousel: null
          };
        }
      }
      // Small delay between field_set attempts
      await sleep(300);
    }
  }

  // Strategy 3: Final HTML retry with mobile UA + delay
  console.log("[html-retry] waiting 1500ms...");
  await sleep(1500);
  console.log("[html-retry] fetching with mobile UA...");
  const retryResult = await tryHtml(inputUrl, MOBILE_UA);
  if (retryResult) {
    if (retryResult.carousel) {
      console.log(`[html-retry] ✓ carousel found (${retryResult.carousel.length} items)`);
      return buildResponse(retryResult);
    }
    if (!bestResult) bestResult = retryResult;
  }

  console.log("All strategies exhausted - returning best available");
  return buildResponse(bestResult, inputUrl);
}

module.exports = { resolvePin };
