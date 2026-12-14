module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  
  // Pre-warm Pinterest TCP/TLS connection (runs in background, doesn't block response)
  fetch("https://www.pinterest.com/", {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    },
    signal: AbortSignal.timeout(3000)
  }).catch(() => {});
  
  res.status(200).json({ 
    status: "warm", 
    timestamp: Date.now() 
  });
};
