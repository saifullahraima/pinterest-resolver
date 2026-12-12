/**
 * Pinterest resolver core (Vercel, Node 18+).
 * PARALLEL + SMART AUTO-RETRY:
 *  - Round 1: Fire 5 strategies in parallel
 *  - If carousel markers detected but not extracted → Round 2 after 1.5s delay
 *  - PinDown-style: recursive JSON search, script tag targeting, escaped JSON
 */

const DESKTOP_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

const MOBILE_UA =
  "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";

const SCRIPT_IDS = ["__PWS_DATA__", "__PWS_INITIAL_PROPS__", "initial-state", "__NEXT_DATA__"];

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
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.5",
      "Connection": "keep-alive",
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
  const qualities = ["V_720P", "V_HLSV4", "V_EXP7", "V_EXP4", "V_1080P"];
  for (const q of qualities) {
    if (videoList[q] && videoList[q].url) return videoList[q].url;
  }
  for (const key of Object.keys(videoList)) {
    if (videoList[key] && videoList[key].url) return videoList[key].url;
  }
  return null;
}

function pickImageUrl(images) {
  if (!images || typeof images !== "object") return null;
  const sizes = ["orig", "736x", "564x", "474x"];
  for (const s of sizes) {
    if (images[s] && images[s].url) return images[s].url;
  }
  for (const key of Object.keys(images)) {
    if (images[key] && images[key].url) return images[key].url;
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

// Extract carousel items from any pin data object
function extractCarouselFromPinData(pinData) {
  if (!pinData || typeof pinData !== "object") return null;

  // Try carousel_data.carousel_slots or carousel_data.slots
  if (pinData.carousel_data && typeof pinData.carousel_data === "object") {
    const slots = pinData.carousel_data.carousel_slots || pinData.carousel_data.slots;
    if (Array.isArray(slots) && slots.length > 1) {
      const items = slots.map(buildCarouselItem).filter(Boolean);
      if (items.length > 1) return items;
    }
  }

  // Try carousel_slots at top level
  if (Array.isArray(pinData.carousel_slots) && pinData.carousel_slots.length > 1) {
    const items = pinData.carousel_slots.map(buildCarouselItem).filter(Boolean);
    if (items.length > 1) return items;
  }

  // Try story_pin_data.pages
  if (pinData.story_pin_data && typeof pinData.story_pin_data === "object") {
    const pages = pinData.story_pin_data.pages;
    if (Array.isArray(pages) && pages.length > 1) {
      const items = pages.map(buildCarouselItem).filter(Boolean);
      if (items.length > 1) return items;
    }
  }

  return null;
}

// Recursively search through any JSON for carousel data
function findCarouselInJson(data, depth = 0) {
  if (depth > 15 || !data) return null;

  if (Array.isArray(data)) {
    for (const item of data) {
      const found = findCarouselInJson(item, depth + 1);
      if (found) return found;
    }
    return null;
  }

  if (typeof data !== "object") return null;

  // Check if THIS object has carousel data
  const carousel = extractCarouselFromPinData(data);
  if (carousel) return carousel;

  // Recursively check all values
  for (const key of Object.keys(data)) {
    const found = findCarouselInJson(data[key], depth + 1);
    if (found) return found;
  }

  return null;
}

// Extract JSON content from a specific <script> tag by ID
function extractScriptJson(html, scriptId) {
  const regex = new RegExp(
    `<script[^>]*id=["']${scriptId}["'][^>]*>([\\s\\S]*?)</script>`,
    "i"
  );
  const match = html.match(regex);
  if (!match || !match[1]) return null;
  try {
    return JSON.parse(match[1].trim());
  } catch (e) {
    return null;
  }
}

// MAIN HTML extractor: search multiple sources
function extractCarouselFromHtml(html) {
  // Strategy 1: Parse specific script tags by ID
  for (const scriptId of SCRIPT_IDS) {
    const data = extractScriptJson(html, scriptId);
    if (data) {
      const carousel = findCarouselInJson(data);
      if (carousel) {
        console.log(`  [html] carousel found in <script id="${scriptId}">`);
        return carousel;
      }
    }
  }

  // Strategy 2: Scan ALL <script> tags for carousel_data/carousel_slots text
  const scriptRegex = /<script[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = scriptRegex.exec(html)) !== null) {
    const content = m[1];
    if (!content.includes("carousel") && !content.includes("story_pin_data")) continue;
    try {
      const data = JSON.parse(content.trim());
      const carousel = findCarouselInJson(data);
      if (carousel) {
        console.log(`  [html] carousel found in script scan`);
        return carousel;
      }
    } catch (e) {
      // Try extracting carousel_data as embedded JSON string with unescape
      const unescaped = content
        .replace(/\\"/g, '"')
        .replace(/\\\//g, "/")
        .replace(/\\u002F/gi, "/");
      const carouselMatch = unescaped.match(/"carousel_data"\s*:\s*({[\s\S]*?})\s*[,}]/);
      if (carouselMatch) {
        try {
          const carData = JSON.parse(carouselMatch[1]);
          const slots = carData.carousel_slots || carData.slots;
          if (Array.isArray(slots) && slots.length > 1) {
            const items = slots.map(buildCarouselItem).filter(Boolean);
            if (items.length > 1) {
              console.log(`  [html] carousel found via unescape`);
              return items;
            }
          }
        } catch (e2) {}
      }
    }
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
  // Upgrade og:image to originals if possible
  if (image && /\/(236x|474x|564x|736x)\//.test(image)) {
    image = image.replace(/\/(236x|474x|564x|736x)\//, "/originals/");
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

// -------- Individual fetchers --------

async function tryHtml(inputUrl, ua, label) {
  try {
    const { finalUrl, html } = await fetchPage(inputUrl, ua);
    const media = resolveFromHtml(html);
    const carousel = extractCarouselFromHtml(html);
    return { label, finalUrl, media, carousel, html };
  } catch (e) {
    console.log(`[${label}] error:`, e.message);
    return { label, error: true };
  }
}

async function tryResourceApi(pinId, fieldSetKey, label) {
  try {
    const sourceUrl = `/pin/${pinId}/`;
    const dataParam = encodeURIComponent(JSON.stringify({
      options: {
        id: pinId,
        field_set_key: fieldSetKey,
        noCache: true,
      },
      context: {}
    }));
    const url = `https://www.pinterest.com/resource/PinResource/get/?source_url=${encodeURIComponent(sourceUrl)}&data=${dataParam}`;

    const res = await fetch(url, {
      headers: {
        "User-Agent": DESKTOP_UA,
        "Accept": "application/json, text/javascript, */*; q=0.01",
        "Accept-Language": "en-US,en;q=0.5",
        "Referer": `https://www.pinterest.com${sourceUrl}`,
        "X-Pinterest-AppState": "active",
        "X-Pinterest-Source-Url": sourceUrl,
        "X-Requested-With": "XMLHttpRequest",
      }
    });

    if (!res.ok) {
      console.log(`[${label}] HTTP ${res.status}`);
      return { label, error: true };
    }

    const json = await res.json();
    const pinData = json && json.resource_response && json.resource_response.data;
    if (!pinData) {
      console.log(`[${label}] no data`);
      return { label, error: true };
    }

    const carousel = extractCarouselFromPinData(pinData);
    const media = resolveFromPinData(pinData);
    return {
      label,
      finalUrl: `https://www.pinterest.com/pin/${pinId}/`,
      media,
      carousel,
    };
  } catch (e) {
    console.log(`[${label}] error:`, e.message);
    return { label, error: true };
  }
}

function buildResponse(result, fallbackUrl) {
  if (!result || result.error) return { code: "404", source: fallbackUrl || "" };
  const { finalUrl, media, carousel } = result;
  const ok = (media && (media.video || media.image || media.gif)) || (carousel && carousel.length > 0);
  const response = { code: ok ? "200" : "404", source: finalUrl, ...(media || {}) };
  if (carousel && carousel.length > 0) response.carousel = carousel;
  return response;
}

// Detect if HTML has carousel markers even when extraction failed
function htmlHasCarouselSignal(results) {
  for (const r of results) {
    if (r.error || !r.html) continue;
    const html = r.html;
    if (/"carousel_data"\s*:\s*{/.test(html)) return true;
    if (/"carousel_slots"\s*:\s*\[/.test(html)) return true;
    if (/"story_pin_data"[\s\S]{0,300}"pages"\s*:\s*\[\s*{/.test(html)) return true;
  }
  return false;
}

async function runParallelRound(inputUrl, pinId, roundLabel) {
  const promises = [
    tryHtml(inputUrl, DESKTOP_UA, `${roundLabel}-html-desktop`),
    tryHtml(inputUrl, MOBILE_UA, `${roundLabel}-html-mobile`),
  ];

  if (pinId) {
    promises.push(
      tryResourceApi(pinId, "detailed", `${roundLabel}-api-detailed`),
      tryResourceApi(pinId, "unauth_react_main_pin", `${roundLabel}-api-unauth`),
      tryResourceApi(pinId, "auth_web_main_pin", `${roundLabel}-api-auth`)
    );
  }

  return await Promise.all(promises);
}

function findCarouselInResults(results) {
  for (const r of results) {
    if (!r.error && r.carousel && r.carousel.length > 0) {
      return r;
    }
  }
  return null;
}

function pickBestFallback(results) {
  let best = null;
  let bestScore = -1;
  for (const r of results) {
    if (r.error || !r.media) continue;
    let score = 0;
    if (r.media.video) score += 2;
    if (r.media.image) score += 1;
    if (r.media.gif) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = r;
    }
  }
  return best;
}

// -------- Main: parallel + smart auto-retry --------

async function resolvePin(inputUrl) {
  const pinId = extractPinId(inputUrl);
  console.log(`[parallel] round 1 firing for pin ${pinId || "(no id)"}`);
  const startTime = Date.now();

  // ROUND 1: Parallel fetch all strategies
  const round1 = await runParallelRound(inputUrl, pinId, "r1");
  const round1Time = Date.now() - startTime;
  console.log(`[parallel] round 1 completed in ${round1Time}ms`);

  // Found carousel in round 1? Return immediately
  const carouselResult = findCarouselInResults(round1);
  if (carouselResult) {
    console.log(`[${carouselResult.label}] ✓ CAROUSEL (${carouselResult.carousel.length} items)`);
    return buildResponse(carouselResult);
  }

  // Check if HTML has carousel markers (even if extraction failed)
  const likelyCarousel = htmlHasCarouselSignal(round1);

  if (likelyCarousel) {
    console.log("[retry] HTML shows carousel markers - running round 2 after 1.5s delay...");
    await sleep(1500);

    // ROUND 2: Fire everything again
    const round2 = await runParallelRound(inputUrl, pinId, "r2");
    const round2Time = Date.now() - startTime;
    console.log(`[parallel] round 2 completed at ${round2Time}ms total`);

    const retryCarousel = findCarouselInResults(round2);
    if (retryCarousel) {
      console.log(`[${retryCarousel.label}] ✓ CAROUSEL on retry (${retryCarousel.carousel.length} items)`);
      return buildResponse(retryCarousel);
    }

    // Still no carousel - pick best fallback from both rounds
    const best = pickBestFallback([...round1, ...round2]);
    if (best) {
      console.log(`[${best.label}] ✓ single pin (fallback after retry)`);
      return buildResponse(best);
    }
  } else {
    console.log("[parallel] no carousel markers - treating as single pin");
  }

  // Return best single pin fallback from round 1
  const best = pickBestFallback(round1);
  if (best) {
    console.log(`[${best.label}] ✓ single pin`);
    return buildResponse(best);
  }

  console.log("All strategies failed");
  return { code: "404", source: inputUrl };
}

module.exports = { resolvePin };
