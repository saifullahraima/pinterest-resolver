/**
 * Vercel serverless function.
 * Live URL after deploy:  https://YOUR-PROJECT.vercel.app/api/resolve
 *
 * Usage:
 *   GET  /api/resolve?url=<pinterest url>
 *   POST /api/resolve   body: { "url": "<pinterest url>" }
 */

const { resolvePin } = require("./_resolver");

module.exports = async (req, res) => {
  // Allow the app (and browser testing) to call this from anywhere.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    res.status(200).end();
    return;
  }

  // Get url from query (GET) or body (POST)
  let url = req.query && req.query.url;
  if (!url && req.body) {
    if (typeof req.body === "string") {
      try {
        url = JSON.parse(req.body).url;
      } catch (_) {}
    } else {
      url = req.body.url;
    }
  }

  if (!url || !/pinterest\.|pin\.it/i.test(url)) {
    res.status(400).json({ code: "400", error: "Provide a Pinterest pin URL in 'url'." });
    return;
  }

  try {
    const result = await resolvePin(url);
    res.status(200).json(result);
  } catch (err) {
    res.status(500).json({
      code: "500",
      error: String(err && err.message ? err.message : err),
    });
  }
};
