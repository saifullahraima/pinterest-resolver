/**
 * Pinterest resolver (Vercel, Node 18+)
 * PRIMARY: HTML scraping with retry (full carousel + video support)
 * FALLBACK: Widget API (safety net when Pinterest blocks scraping)
 */

const DESKTOP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

function extractPinId(url) {
  const m = url.match(/\/pin\/(\d+)/);
  return m ? m[1] : null;
}

function cleanPinUrl(finalUrl) {
  const m = finalUrl.match(/(https:\/\/[^/]*pinterest\.[^/]+\/pin\/\d+)/i);
  return m ? m[1] + "/" : finalUrl;
}

function isValidPinUrl(url) {
  return url && /\/pin\/\d+/.test(url);
}

function isGenericPinterestImage(url) {
  if (!url) return false;
  return url.includes("facebook_share_image") ||
         url.includes("pinterest_share") ||
         url.includes("d53b014d86a6b6761bf649a0ed813c2b") ||
         (url.includes("s.pinimg.com/images/") && !url.includes("pin_image"));
}

function upgradeToOriginals(url) {
  if (!url) return null;
  return url.replace(/\/(236x|237x|474x|564x)\//, "/736x/");
}

// -------- Pin.it URL Resolution --------

async function resolvePinItUrl(shortUrl) {
  try {
    const res = await fetch(shortUrl, {
      method: "GET",
      redirect: "follow",
      headers: { "User-Agent": DESKTOP_UA }
    });
    const finalUrl = res.url;
    console.log(`[pin.it] resolved to: ${finalUrl}`);

    if (finalUrl.includes("/login/") && finalUrl.includes("next=")) {
      const nextMatch = finalUrl.match(/[?&]next=([^&]+)/);
      if (nextMatch) {
        const decoded = decodeURIComponent(nextMatch[1]);
        const pinMatch = decoded.match(/\/pin\/(\d+)/);
        if (pinMatch) return `https://www.pinterest.com/pin/${pinMatch[1]}/`;
      }
    }

    if (!isValidPinUrl(finalUrl)) return null;
    return cleanPinUrl(finalUrl);
  } catch (e) {
    console.log(`[pin.it] error: ${e.message}`);
    return null;
  }
}

// -------- HTML Scraping with Carousel + Video Support (PRIMARY) --------

async function fetchRaw(url, ua) {
  const res = await fetch(url, {
    method: "GET",
    redirect: "follow",
    headers: {
      "User-Agent": ua,
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
      "Accept-Encoding": "gzip, deflate, br",
      "Sec-Fetch-Dest": "document",
      "Sec-Fetch-Mode": "navigate",
      "Sec-Fetch-Site": "none",
      "Sec-Fetch-User": "?1",
      "Upgrade-Insecure-Requests": "1",
      "Cache-Control": "max-age=0"
    }
  });
  return { finalUrl: res.url, status: res.status, html: await res.text() };
}

function meta(html, name) {
  let m = html.match(new RegExp(`<meta[^>]*property=["']${name}["'][^>]*content=["']([^"']+)["']`, "i"));
  if (m) return m[1];
  m = html.match(new RegExp(`<meta[^>]*content=["']([^"']+)["'][^>]*property=["']${name}["']`, "i"));
  return m ? m[1] : null;
}

function extractPinJson(html, pinId) {
  const patterns = [
    /<script[^>]*id=["']__PWS_INITIAL_PROPS__["'][^>]*>([\s\S]*?)<\/script>/,
    /<script[^>]*id=["']__PWS_DATA__["'][^>]*>([\s\S]*?)<\/script>/,
    /<script[^>]*data-relay-response=["']true["'][^>]*>([\s\S]*?)<\/script>/
  ];
  for (const pattern of patterns) {
    const m = html.match(pattern);
    if (m) {
      try {
        const parsed = JSON.parse(m[1].trim());
        if (findPinData(parsed, pinId)) return parsed;
      } catch (e) {}
    }
  }
  return null;
}

function findPinData(obj, pinId, depth = 0) {
  if (!obj || typeof obj !== "object") return null;

  // Fast path: Pinterest's standard redux location
  if (depth === 0) {
    const direct = obj.initialReduxState && obj.initialReduxState.pins && obj.initialReduxState.pins[pinId];
    if (direct && (direct.images || direct.videos || direct.carousel_data || direct.story_pin_data)) {
      return direct;
    }
  }

  if (depth > 15) return null;
  if (obj.id === pinId && (obj.images || obj.videos || obj.carousel_data || obj.story_pin_data)) {
    return obj;
  }
  const values = Array.isArray(obj) ? obj : Object.values(obj);
  for (const val of values) {
    const found = findPinData(val, pinId, depth + 1);
    if (found) return found;
  }
  return null;
}

// Helper: extract MP4 video URL from a video_list object (ignores HLS - app can't handle)
function extractVideoUrl(videoList) {
  if (!videoList) return null;
  // Prefer MP4 formats in quality order
  const mp4Keys = ["V_1080P", "V_720P", "V_480P", "V_360P", "V_240P"];
  for (const key of mp4Keys) {
    const item = videoList[key];
    if (item && item.url && !item.url.includes(".m3u8")) {
      return item.url;
    }
  }
  // Scan any remaining keys for .mp4
  for (const key of Object.keys(videoList)) {
    const item = videoList[key];
    if (item && item.url && item.url.includes(".mp4")) {
      return item.url;
    }
  }
  // No MP4 available — return null (don't give app broken HLS URL)
  return null;
}

// Helper: extract video from a page/block structure
function extractVideoFromPage(page) {
  if (!page) return null;
  // Try blocks
  if (Array.isArray(page.blocks)) {
    for (const block of page.blocks) {
      if (block.video && block.video.video_list) {
        const v = extractVideoUrl(block.video.video_list);
        if (v) return v;
      }
    }
  }
  // Try page-level video
  if (page.video && page.video.video_list) {
    return extractVideoUrl(page.video.video_list);
  }
  return null;
}

function extractFromPinData(pinData) {
  let video = null, image = null, carousel = null;

  // Traditional carousel (multi-image)
  if (pinData.carousel_data && Array.isArray(pinData.carousel_data.carousel_slots)) {
    const slots = pinData.carousel_data.carousel_slots;
    if (slots.length > 1) {
      const items = slots.map(slot => {
        if (!slot) return null;
        let v = null, i = null;

        if (slot.videos && slot.videos.video_list) {
          v = extractVideoUrl(slot.videos.video_list);
        }
        if (slot.images) {
          i = (slot.images["736x"] && slot.images["736x"].url) ||
              (slot.images["564x"] && slot.images["564x"].url) ||
              (slot.images["474x"] && slot.images["474x"].url);
        }

        if (v) return { video: v, image: i, thumbnail: i || v };
        if (i) return { image: i, thumbnail: i };
        return null;
      }).filter(Boolean);
      if (items.length > 1) carousel = items;
    }
  }

  // Story pin data (multi-page = carousel, single-page = extract single video)
  if (pinData.story_pin_data && Array.isArray(pinData.story_pin_data.pages)) {
    const pages = pinData.story_pin_data.pages;

    // Multi-page: build carousel
    if (!carousel && pages.length > 1) {
      const items = pages.map(page => {
        let v = extractVideoFromPage(page);
        let i = null;
        if (page.image && page.image.images) {
          const imgs = page.image.images;
          i = (imgs.originals && imgs.originals.url) || (imgs["736x"] && imgs["736x"].url);
        }
        if (v) return { video: v, image: i, thumbnail: i || v };
        if (i) return { image: i, thumbnail: i };
        return null;
      }).filter(Boolean);
      if (items.length > 1) carousel = items;
    }

    // Single-page: get video from first page if we don't have one yet
    if (!video && pages.length > 0) {
      video = extractVideoFromPage(pages[0]);
    }
  }

  // Traditional video pin
  if (!video && pinData.videos && pinData.videos.video_list) {
    video = extractVideoUrl(pinData.videos.video_list);
  }

  // Single image
  if (pinData.images) {
    image = (pinData.images.orig && pinData.images.orig.url) ||
            (pinData.images["736x"] && pinData.images["736x"].url) ||
            (pinData.images["564x"] && pinData.images["564x"].url);
    if (image) image = upgradeToOriginals(image);
  }

  const title = pinData.title || pinData.description || null;
  return {
    video,
    image,
    gif: null,
    thumbnail: image || video,
    title,
    carousel,
    _isVideo: pinData.is_video === true  // internal hint for retry logic
  };
}

async function tryHtmlScraping(pinUrl, pinId) {
  try {
    const { html } = await fetchRaw(pinUrl, DESKTOP_UA);

    let media = null;
    const json = extractPinJson(html, pinId);
    if (json) {
      const pinData = findPinData(json, pinId);
      if (pinData) {
        media = extractFromPinData(pinData);
      }
    }

    // If video pin but JSON gave no MP4, hunt in raw HTML (Pinterest often embeds MP4 there)
    if (media && media._isVideo && !media.video) {
      const ogVideo = meta(html, "og:video") || meta(html, "og:video:url");
      const mp4Matches = html.match(/https:\/\/v1\.pinimg\.com\/videos\/[^"'\\\s)]+\.mp4/gi) || [];
      const mp4FromHtml = ogVideo || mp4Matches[0] || null;
      if (mp4FromHtml) {
        media.video = mp4FromHtml;
        console.log(`[html-scrape] recovered MP4 from raw HTML scan`);
      }
    }

    if (media && (media.video || media.image || (media.carousel && media.carousel.length > 0))) {
      return media;
    }

    // Last resort: pure og-tag extraction (no JSON found at all)
    const ogImage = meta(html, "og:image");
    const ogVideo = meta(html, "og:video") || meta(html, "og:video:url");
    const videoMatches = html.match(/https:\/\/v1\.pinimg\.com\/videos\/[^"'\\\s)]+\.mp4/gi) || [];
    const video = ogVideo || videoMatches[0] || null;
    let image = ogImage ? upgradeToOriginals(ogImage) : null;

    return { video, image, gif: null, thumbnail: image || video, title: null, _isVideo: false };
  } catch (e) {
    console.log(`[html-scrape] error: ${e.message}`);
    return null;
  }
}

// -------- Widget API (FALLBACK) --------

async function tryWidgetApi(pinId) {
  try {
    const res = await fetch(`https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=${pinId}`, {
      headers: { "User-Agent": DESKTOP_UA, "Accept": "application/json" }
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (json.status !== "success" || !json.data || !json.data[0]) return null;
    return json.data[0];
  } catch (e) {
    return null;
  }
}

function extractFromWidget(pinData) {
  let video = null, image = null;

  if (pinData.story_pin_data && Array.isArray(pinData.story_pin_data.pages)) {
    video = extractVideoFromPage(pinData.story_pin_data.pages[0]);
    const page = pinData.story_pin_data.pages[0];
    if (page && page.image && page.image.images) {
      const imgs = page.image.images;
      image = (imgs.originals && imgs.originals.url) || (imgs["736x"] && imgs["736x"].url);
    }
  }

  if (!video && pinData.videos && pinData.videos.video_list) {
    video = extractVideoUrl(pinData.videos.video_list);
  }

  if (!image && pinData.images) {
    const best = (pinData.images["564x"] && pinData.images["564x"].url) ||
                 (pinData.images["237x"] && pinData.images["237x"].url);
    if (best) image = upgradeToOriginals(best);
  }

  return { video, image, gif: null, thumbnail: image || video, title: pinData.description || null, carousel: null };
}

// -------- Response Builder --------

function buildResponse(media, source) {
  if (!media) return { code: "404", source };
  // Strip internal hints
  const { video, image, gif, thumbnail, title, carousel } = media;
  if (!video && !image && !gif && !(carousel && carousel.length > 0)) {
    return { code: "404", source };
  }
  if (isGenericPinterestImage(image) && !video && !carousel) {
    return { code: "404", source, error: "Pin not found or expired" };
  }
  const response = { code: "200", source, video, image, gif, thumbnail, title };
  if (carousel && carousel.length > 0) response.carousel = carousel;
  return response;
}

// -------- Main Resolver --------

async function resolvePin(inputUrl) {
  let targetUrl = inputUrl;
  if (/pin\.it/i.test(inputUrl)) {
    const resolved = await resolvePinItUrl(inputUrl);
    if (!resolved) {
      return { code: "404", source: inputUrl, error: "Invalid or expired Pinterest URL" };
    }
    targetUrl = resolved;
  }

  const pinId = extractPinId(targetUrl);
  if (!pinId) {
    return { code: "404", source: inputUrl, error: "Not a valid Pinterest pin URL" };
  }

  const startTime = Date.now();

  // STRATEGY 1: HTML scraping with retry (primary)
  let htmlMedia = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    console.log(`[html-scrape] attempt ${attempt} for pin ${pinId}...`);
    htmlMedia = await tryHtmlScraping(targetUrl, pinId);

    if (htmlMedia && (htmlMedia.carousel || htmlMedia.title || (htmlMedia.image && htmlMedia.image.includes("/originals/")))) {
     
      const type = htmlMedia.carousel ? `carousel:${htmlMedia.carousel.length}` : (htmlMedia.video ? "video" : "image");
      console.log(`[html-scrape] ✓ ${type} (attempt ${attempt}, ${Date.now() - startTime}ms)`);
      return buildResponse(htmlMedia, targetUrl);
    }
    if (attempt < 3) await new Promise(r => setTimeout(r, 300));
  }
  console.log(`[html-scrape] exhausted 3 attempts, falling back to widget API`);

  // STRATEGY 2: Widget API (fallback)
  const widgetData = await tryWidgetApi(pinId);
  if (widgetData) {
    const media = extractFromWidget(widgetData);
    if (media.video || media.image) {
      console.log(`[widget-api] ✓ success (${Date.now() - startTime}ms)`);
      return buildResponse(media, targetUrl);
    }
  }

  console.log(`[all strategies] failed (${Date.now() - startTime}ms)`);
  return { code: "404", source: inputUrl, error: "Could not resolve pin" };
}

module.exports = { resolvePin };
