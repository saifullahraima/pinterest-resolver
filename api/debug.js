const DESKTOP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

module.exports = async (req, res) => {
  const url = req.query.url;
  if (!url) return res.status(400).json({ error: "url required" });

  try {
    const response = await fetch(url, {
      redirect: "follow",
      headers: { "User-Agent": DESKTOP_UA, "Accept": "text/html,*/*;q=0.8" }
    });
    const html = await response.text();

    // Find all script tags
    const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];

    const result = {
      status: response.status,
      finalUrl: response.url,
      htmlLength: html.length,
      scriptsTotal: scripts.length,
      patterns: {
        hasPWS_DATA_id: /id=["']__PWS_DATA__["']/.test(html),
        hasPWS_DATA_window: /window\.__PWS_DATA__\s*=/.test(html),
        hasPWS_INITIAL_PROPS: /__PWS_INITIAL_PROPS__/.test(html),
        hasRelayResponse: /data-relay-response/.test(html),
        hasCarouselData: /carousel_data/.test(html),
        hasStoryPinData: /story_pin_data/.test(html),
        hasInitialState: /id=["']initial-state["']/.test(html)
      },
      scriptsWithPinData: []
    };

    scripts.forEach((match, i) => {
      const [, attrs, content] = match;
      if (content.includes("carousel_data") || content.includes("story_pin_data") || content.includes("__PWS_")) {
        result.scriptsWithPinData.push({
          index: i,
          attributes: attrs.substring(0, 200),
          length: content.length,
          preview: content.substring(0, 300)
        });
      }
    });

    res.status(200).json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
