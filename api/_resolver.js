/**
 * Pinterest resolver core (Vercel, Node 18+).
 * PARALLEL + ALWAYS-RETRY:
 *  - Round 1: Fire 5 strategies in parallel
 *  - If no carousel → Round 2 after 1.5s delay (always)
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

function extractCarouselFromPinData(pinData) {
  if (!pinData || typeof pinData !== "object") return null;

  if (pinData.carousel_data && typeof pinData.carousel_data === "object") {
    const slots = pinData.carousel_data.carousel_slots || pinData.carousel_data.slots;
    if (Array.isArray(slots) && slots.length > 1) {
      const items = slots.map(buildCarouselItem).filter(Boolean);
      if (items.length > 1) return items;
    }
  }

  if (Array.isArray(pinData.carousel_slots) && pinData.carousel_slots.length > 1) {
    const items = pinData.carousel_slots.map(buildCarouselItem).filter(Boolean);
    if (items.length > 1) return items;
  }

  if (pinData.story_pin_data && typeof pinData.story_pin_data === "object") {
    const pages = pinData.story_pin_data.pages;
    if (Array.isArray(pages) && pages.length > 1) {
      const items = pages.map(buildCarouselItem).filter(Boolean);
      if (items.length > 1) return items;
    }
  }

  return null;
}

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

  const carousel = extractCarouselFromPinData(data);
  if (carousel) return carousel;

  for (const key of Object.keys(data)) {
    const found = findCarouselInJson(data[key], depth + 1);
    if (found) return found;
  }

  return null;
}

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

function extractCarouselFromHtml(html) {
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
  // Pick the strategy that extracted the MOST carousel items (not just first match)
  const candidates = results
    .filter(r => !r.error && Array.isArray(r.carousel) && r.carousel.length > 0)
    .sort((a, b) => b.carousel.length - a.carousel.length);

  if (candidates.length > 0) {
    console.log(
      "[carousel] candidate counts:",
      candidates.map(r => `${r.label}=${r.carousel.length}`).join(", ")
    );
    return candidates[0];  // highest count wins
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

function isValidPinUrl(url) {
  return url && /\/pin\/\d+/.test(url);
}

function isGenericPinterestImage(url) {
  if (!url) return false;
  // Pinterest's generic placeholder/share images (not real pin content)
  return url.includes("facebook_share_image") ||
         url.includes("pinterest_share") ||
         url.includes("d53b014d86a6b6761bf649a0ed813c2b") ||  // Login gate placeholder (gradient)
         (url.includes("s.pinimg.com/images/") && !url.includes("pin_image"));
}

async function resolvePinItUrl(shortUrl) {
  try {
    const res = await fetch(shortUrl, {
      method: "GET",
      redirect: "follow",
      headers: { "User-Agent": DESKTOP_UA }
    });
    const finalUrl = res.url;
    console.log(`[pin.it] resolved to: ${finalUrl}`);

    // NEW: Handle login redirect (Pinterest now gates pin.it URLs behind login)
    if (finalUrl.includes('/login/') && finalUrl.includes('next=')) {
      const nextMatch = finalUrl.match(/[?&]next=([^&]+)/);
      if (nextMatch) {
        const decodedNext = decodeURIComponent(nextMatch[1]);
        console.log(`[pin.it] login gate detected, extracting from: ${decodedNext}`);
        const pinIdMatch = decodedNext.match(/\/pin\/(\d+)/);
        if (pinIdMatch) {
          const cleanUrl = `https://www.pinterest.com/pin/${pinIdMatch[1]}/`;
          console.log(`[pin.it] ✓ extracted pin URL: ${cleanUrl}`);
          return cleanUrl;
        }
      }
    }

    // Original validation
    if (!isValidPinUrl(finalUrl)) {
      console.log(`[pin.it] ✗ not a valid pin URL`);
      return null;
    }
    return cleanPinUrl(finalUrl);
  } catch (e) {
    console.log(`[pin.it] error: ${e.message}`);
    return null;
  }
}

async function resolvePin(inputUrl) {
  // Pre-resolve pin.it short URLs first
  let targetUrl = inputUrl;
  if (/pin\.it/i.test(inputUrl)) {
    const resolved = await resolvePinItUrl(inputUrl);
    if (!resolved) {
      console.log("[error] pin.it URL invalid or expired");
      return { code: "404", source: inputUrl, error: "Invalid or expired Pinterest URL" };
    }
    targetUrl = resolved;
  }

  const pinId = extractPinId(targetUrl);
  if (!pinId) {
    console.log("[error] No pin ID in URL");
    return { code: "404", source: inputUrl, error: "Not a valid Pinterest pin URL" };
  }

  const startTime = Date.now();

  // ROUND 1
  console.log(`[parallel] round 1 firing for pin ${pinId}`);
  const round1 = await runParallelRound(targetUrl, pinId, "r1");
  console.log(`[parallel] round 1 completed in ${Date.now() - startTime}ms`);

  const round1Best = findCarouselInResults(round1);
  if (round1Best) {
    console.log(`[retry] round 1 found ${round1Best.carousel.length} carousel items`);
  } else {
    console.log("[retry] no carousel found in round 1");
  }

  // ROUND 2: ALWAYS run and compare (don't exit early - may find more items)
  console.log("[retry] running round 2 after 1.5s delay...");
  await sleep(1500);
  const round2 = await runParallelRound(targetUrl, pinId, "r2");
  console.log(`[parallel] round 2 completed in ${Date.now() - startTime}ms total`);

  // Compare ALL successful carousel results from BOTH rounds, pick best
  const bestCarousel = findCarouselInResults([...round1, ...round2]);
  if (bestCarousel) {
    console.log(`[${bestCarousel.label}] ✓ BEST CAROUSEL (${bestCarousel.carousel.length} items)`);
    return buildValidatedResponse(bestCarousel, inputUrl);
  }

  // Single pin fallback
  const best = pickBestFallback([...round1, ...round2]);
  if (best) {
    console.log(`[${best.label}] ✓ single pin (after both rounds)`);
    return buildValidatedResponse(best, inputUrl);
  }

  console.log("All strategies failed");
  return { code: "404", source: inputUrl, error: "Could not resolve pin" };
}

// Build response and validate - reject if we got Pinterest homepage garbage
function buildValidatedResponse(result, originalUrl) {
  const response = buildResponse(result, originalUrl);

  // Validate: source must be a valid pin URL
  if (!isValidPinUrl(response.source)) {
    console.log(`[validate] ✗ invalid source URL: ${response.source}`);
    return { code: "404", source: originalUrl, error: "Pin not found or expired" };
  }

  // Validate: image shouldn't be Pinterest's generic share image
  if (isGenericPinterestImage(response.image)) {
    console.log(`[validate] ✗ got generic Pinterest share image`);
    return { code: "404", source: originalUrl, error: "Pin not found or expired" };
  }

  return response;
}
module.exports = { resolvePin };
