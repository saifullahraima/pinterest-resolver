const DESKTOP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

module.exports = async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: "url required" });

  try {
    const response = await fetch(url, {
      redirect: "follow",
      headers: {
        "User-Agent": DESKTOP_UA,
        "Accept": "text/html,application/xhtml+xml,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9"
      }
    });
    const html = await response.text();
    const pinId = url.match(/\/pin\/(\d+)/)?.[1];

    const mp4Urls = [...new Set(html.match(/https:\/\/v1\.pinimg\.com\/[^"'\\\s)]+\.mp4/gi) || [])];
    const hlsUrls = [...new Set(html.match(/https:\/\/v1\.pinimg\.com\/[^"'\\\s)]+\.m3u8/gi) || [])];

    const ogVideoMatch = html.match(/<meta[^>]*property=["']og:video[^"']*["'][^>]*content=["']([^"']+)["']/i)
                     || html.match(/<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:video[^"']*["']/i);
    const ogVideo = ogVideoMatch ? ogVideoMatch[1] : null;

    const propsMatch = html.match(/<script[^>]*id=["']__PWS_INITIAL_PROPS__["'][^>]*>([\s\S]*?)<\/script>/);
    let isVideo = null, videoListKeys = null, hasStoryPinData = false, pinType = null;
    if (propsMatch) {
      try {
        const json = JSON.parse(propsMatch[1].trim());
        const pin = json.initialReduxState && json.initialReduxState.pins && json.initialReduxState.pins[pinId];
        if (pin) {
          isVideo = pin.is_video;
          pinType = pin.type;
          hasStoryPinData = !!pin.story_pin_data;
          videoListKeys = pin.videos && pin.videos.video_list ? Object.keys(pin.videos.video_list) : null;
        }
      } catch (e) {}
    }

    res.status(200).json({
      pinId,
      htmlLength: html.length,
      isVideo,
      pinType,
      hasStoryPinData,
      videoListKeys,
      mp4Count: mp4Urls.length,
      mp4Urls: mp4Urls.slice(0, 5),
      hlsCount: hlsUrls.length,
      hlsUrls: hlsUrls.slice(0, 3),
      ogVideo
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
