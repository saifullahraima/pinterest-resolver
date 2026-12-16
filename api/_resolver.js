/**
 * Pinterest resolver (Vercel, Node 18+)
 * PRIMARY: Pinterest Widget API (fast, reliable, free)
 * FALLBACK: HTML scraping (when Pinterest unblocks it)
 */

const DESKTOP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const MOBILE_UA = "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36";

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

// Upgrade to largest safe size (736x almost always exists, originals doesn't)
function upgradeImageQuality(url) {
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

    // Handle login redirect (Pinterest gates pin.it URLs behind login)
    if (finalUrl.includes("/login/") && finalUrl.includes("next=")) {
      const nextMatch = finalUrl.match(/[?&]next=([^&]+)/);
      if (nextMatch) {
        const decodedNext = decodeURIComponent(nextMatch[1]);
        const pinIdMatch = decodedNext.match(/\/pin\/(\d+)/);
        if (pinIdMatch) {
          const cleanUrl = `https://www.pinterest.com/pin/${pinIdMatch[1]}/`;
          console.log(`[pin.it] ✓ extracted pin URL: ${cleanUrl}`);
          return cleanUrl;
        }
      }
    }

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

// -------- Pinterest Widget API (PRIMARY) --------

async function tryWidgetApi(pinId) {
  try {
    const url = `https://widgets.pinterest.com/v3/pidgets/pins/info/?pin_ids=${pinId}`;
    const res = await fetch(url, {
      headers: {
        "User-Agent": DESKTOP_UA,
        "Accept": "application/json"
      }
    });
    if (!res.ok) {
      console.log(`[widget-api] HTTP ${res.status}`);
      return null;
    }
    const json = await res.json();
    if (json.status !== "success" || !json.data || !json.data[0]) {
      console.log(`[widget-api] no data returned`);
      return null;
    }
    return json.data[0];
  } catch (e) {
    console.log(`[widget-api] error: ${e.message}`);
    return null;
  }
}

function extractMediaFromWidget(pinData) {
  let video = null;
  let image = null;
  let carousel = null;

  // Extract from story_pin_data (single video pins, story pins)
  if (pinData.story_pin_data && Array.isArray(pinData.story_pin_data.pages)) {
    const pages = pinData.story_pin_data.pages;

    if (pages.length > 1) {
      // Multi-page story pin = carousel
      const items = pages.map(page => {
        let v = null, i = null;
        // Video from blocks
        if (Array.isArray(page.blocks)) {
          for (const block of page.blocks) {
            if (block.video && block.video.video_list) {
              const vl = block.video.video_list;
              v = (vl.V_720P && vl.V_720P.url) || (vl.V_HLSV4 && vl.V_HLSV4.url) || null;
              if (v) break;
            }
          }
        }
        // Image from page
        if (page.image && page.image.images) {
          const imgs = page.image.images;
          i = (imgs.originals && imgs.originals.url) ||
              (imgs["736x"] && imgs["736x"].url) ||
              (imgs["564x"] && imgs["564x"].url) || null;
        }
        if (v) return { video: v, image: i, thumbnail: i || v };
        if (i) return { image: i, thumbnail: i };
        return null;
      }).filter(Boolean);
      if (items.length > 1) carousel = items;
    }

    // Also extract primary video/image from first page
    const firstPage = pages[0];
    if (firstPage) {
      if (!video && Array.isArray(firstPage.blocks)) {
        for (const block of firstPage.blocks) {
          if (block.video && block.video.video_list) {
            const vl = block.video.video_list;
            video = (vl.V_720P && vl.V_720P.url) || (vl.V_HLSV4 && vl.V_HLSV4.url) || null;
            if (video) break;
          }
        }
      }
      if (!image && firstPage.image && firstPage.image.images) {
        const imgs = firstPage.image.images;
        image = (imgs.originals && imgs.originals.url) ||
                (imgs["736x"] && imgs["736x"].url) || null;
      }
    }
  }

  // Fallback: top-level videos field (traditional video pins)
  if (!video && pinData.videos && pinData.videos.video_list) {
    const vl = pinData.videos.video_list;
    video = (vl.V_720P && vl.V_720P.url) || (vl.V_HLSV4 && vl.V_HLSV4.url) || null;
  }

  // Fallback: top-level images field
  if (!image && pinData.images) {
    const best = (pinData.images["564x"] && pinData.images["564x"].url) ||
                 (pinData.images["237x"] && pinData.images["237x"].url) ||
                 (pinData.images["236x"] && pinData.images["236x"].url);
    if (best) image = upgradeToOriginals(best);
  }

  const title = pinData.description || pinData.pin_title || null;
  const thumbnail = image || video;

  return { video, image, gif: null, thumbnail, title, carousel };
}

// -------- HTML Scraping (FALLBACK) --------

async function fetchRaw(url, ua) {
  const res = await fetch(url, {
    method: "GET",
    redirect: "follow",
    headers: {
      "User-Agent": ua,
      "Accept": "text/html,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9"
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

async function tryHtmlScraping(pinUrl) {
  try {
    const { html } = await fetchRaw(pinUrl, DESKTOP_UA);
    const ogImage = meta(html, "og:image");
    const ogVideo = meta(html, "og:video") || meta(html, "og:video:url");

    const videoMatches = html.match(/https:\/\/v1\.pinimg\.com\/[^"'\\\s)]+\.mp4/gi) || [];
    const video = ogVideo || videoMatches[0] || null;

    let image = ogImage;
    if (image) image = upgradeToOriginals(image);

    return { video, image, gif: null, thumbnail: image || video, title: null };
  } catch (e) {
    return null;
  }
}

function buildResponse(media, source) {
  if (!media) return { code: "404", source };
  const { video, image, gif, thumbnail, title, carousel } = media;
  const ok = video || image || gif || (carousel && carousel.length > 0);
  if (!ok) return { code: "404", source };

  // Reject placeholder images
  if (isGenericPinterestImage(image) && !video && !carousel) {
    return { code: "404", source, error: "Pin not found or expired" };
  }

  const response = { code: "200", source, video, image, gif, thumbnail, title };
  if (carousel && carousel.length > 0) response.carousel = carousel;
  return response;
}

// -------- Main Resolver --------

async function resolvePin(inputUrl) {
  // Resolve pin.it short URLs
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

  // STRATEGY 1: Pinterest Widget API (primary)
  console.log(`[widget-api] trying for pin ${pinId}...`);
  const widgetData = await tryWidgetApi(pinId);
  if (widgetData) {
    const media = extractMediaFromWidget(widgetData);
    if (media.video || media.image || (media.carousel && media.carousel.length > 0)) {
      console.log(`[widget-api] ✓ success (${Date.now() - startTime}ms) - ${media.carousel ? `carousel: ${media.carousel.length}` : (media.video ? "video" : "image")}`);
      return buildResponse(media, targetUrl);
    }
  }

  // STRATEGY 2: HTML scraping (fallback - works when Pinterest unblocks it)
  console.log(`[html-scrape] widget failed, trying HTML fallback...`);
  const htmlMedia = await tryHtmlScraping(targetUrl);
  if (htmlMedia && (htmlMedia.video || htmlMedia.image)) {
    // Skip if we got placeholder
    if (!isGenericPinterestImage(htmlMedia.image) || htmlMedia.video) {
      console.log(`[html-scrape] ✓ success (${Date.now() - startTime}ms)`);
      return buildResponse(htmlMedia, targetUrl);
    }
  }

  console.log(`[all strategies] failed after ${Date.now() - startTime}ms`);
  return { code: "404", source: inputUrl, error: "Could not resolve pin" };
}

module.exports = { resolvePin };
