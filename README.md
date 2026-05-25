# Pinterest Resolver (Vercel)

Turns a Pinterest pin URL into direct media URLs (video / image / gif).
Deploys to Vercel as a free serverless function. No dependencies, no API keys.

## What your app will call

After deploy you get a URL like:

```
https://YOUR-PROJECT.vercel.app/api/resolve
```

The app sends a Pinterest URL and gets back:

```json
{
  "code": "200",
  "video": "https://v1.pinimg.com/videos/.../720p.mp4",
  "image": "https://i.pinimg.com/originals/....jpg",
  "gif": null,
  "thumbnail": "https://i.pinimg.com/....jpg",
  "title": "the pin description"
}
```

## Deploy to Vercel (step by step)

### 1. Put this folder on GitHub
- Create a new repository on github.com (e.g. `pinterest-resolver`).
- Upload these files (keep the folder structure exactly):
  - `package.json`
  - `vercel.json`
  - `api/resolve.js`
  - `api/_resolver.js`

### 2. Connect to Vercel
- Go to vercel.com and sign in with GitHub (free).
- Click **Add New > Project**.
- Select your `pinterest-resolver` repo.
- Leave all settings as default. Click **Deploy**.
- Wait ~1 minute. Vercel gives you a URL like
  `https://pinterest-resolver.vercel.app`.

### 3. Test it (in your browser)
Paste this, replacing with a REAL pin URL:

```
https://pinterest-resolver.vercel.app/api/resolve?url=https://www.pinterest.com/pin/REAL_PIN_ID/
```

If you see `"code":"200"` with a `video` or `image` URL — it works.

## How downloads stay unlimited
This service only finds the media URL (a tiny text lookup). The actual file
downloads directly from Pinterest's servers to the user's phone, never through
this service. So users can download unlimited media; your backend stays light.

## If results come back empty
Pinterest occasionally changes their page HTML. The parsing lives in
`api/_resolver.js` (functions `extractEmbeddedJson` and `findMedia`). That is
the only place to adjust — fix it once on the server and every app keeps working.
