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
    const pinId = url.match(/\/pin\/(\d+)/)?.[1];

    const result = { pinId, htmlLength: html.length, stages: {} };

    // Stage 1: Extract __PWS_INITIAL_PROPS__ script tag
    const match = html.match(/<script[^>]*id=["']__PWS_INITIAL_PROPS__["'][^>]*>([\s\S]*?)<\/script>/);
    result.stages.scriptMatched = !!match;

    if (match) {
      result.stages.scriptLength = match[1].length;

      // Stage 2: Parse JSON
      try {
        const json = JSON.parse(match[1].trim());
        result.stages.jsonParsed = true;
        result.stages.topKeys = Object.keys(json);

        // Stage 3: Find pin in redux state
        if (json.initialReduxState) {
          result.stages.reduxKeys = Object.keys(json.initialReduxState);
          
          // Try direct lookup: initialReduxState.pins[pinId]
          if (json.initialReduxState.pins) {
            result.stages.pinsCount = Object.keys(json.initialReduxState.pins).length;
            result.stages.pinsKeys = Object.keys(json.initialReduxState.pins).slice(0, 5);
            
            const pin = json.initialReduxState.pins[pinId];
            if (pin) {
              result.stages.pinFoundDirect = true;
              result.stages.pinKeys = Object.keys(pin);
              result.stages.hasCarouselData = !!pin.carousel_data;
              result.stages.hasStoryPinData = !!pin.story_pin_data;
              result.stages.hasImages = !!pin.images;
              result.stages.hasVideos = !!pin.videos;
              
              if (pin.carousel_data) {
                result.stages.carouselKeys = Object.keys(pin.carousel_data);
                if (pin.carousel_data.carousel_slots) {
                  result.stages.carouselSlotsCount = pin.carousel_data.carousel_slots.length;
                  const firstSlot = pin.carousel_data.carousel_slots[0];
                  if (firstSlot) {
                    result.stages.firstSlotKeys = Object.keys(firstSlot);
                    if (firstSlot.images) {
                      result.stages.firstSlotImageKeys = Object.keys(firstSlot.images);
                    }
                  }
                }
              }
            } else {
              result.stages.pinFoundDirect = false;
            }
          }
          
          // Also check pinnable/pinReducer/etc
          result.stages.hasPinnable = !!json.initialReduxState.pinnable;
          result.stages.hasPinnableResource = !!json.initialReduxState.pinnableResource;
        }
      } catch (e) {
        result.stages.jsonParsed = false;
        result.stages.parseError = e.message;
        result.stages.firstChars = match[1].substring(0, 200);
      }
    }

    res.status(200).json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
