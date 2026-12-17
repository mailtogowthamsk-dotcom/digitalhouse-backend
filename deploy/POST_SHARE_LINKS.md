# Post share links

The mobile Share menu copies `https://konguvettuvagounder.com/p/<code>`. New eligible Community links default to **Show post thumbnail in link preview**. The original author can change it, and **Copy post link** saves their choice. Earlier links with `?preview=1` or `?preview=2` still open the same post. The first response includes the canonical URL and server-rendered Open Graph and Twitter Card tags. Connections-only posts use branding. Share links do not grant post access, and messaging apps may retain previously fetched previews.

The image route checks current visibility, author preference and moderation state before serving bytes. It uses the first supported attachment, adds a play icon to video posters and uses an excerpt with the official logo for text posts. A public MP4 without a stored poster uses the existing FFmpeg frame extractor. Copying a link starts image preparation asynchronously. The image route can also prepare the asset on a cold cache. Rendering is bounded and deduplicated within each process. Configure `REDIS_URL` to share cached images across API processes.

## Deploy

1. From the backend, run `npm run db:migrate:status`, then `npm run db:migrate` and `npm run db:migrate:validate` against the intended database. The migrations are `20261216120000_post_share_links` and `20261216130000_post_share_thumbnail`. Run both before deploying the updated API.
2. Build and deploy the API. Set `POST_LINK_ANDROID_SHA256` to the colon-separated SHA-256 fingerprint of the Android app signing certificate. Use a comma-separated list if serving both a signed preview APK and the Play-distributed build. Use the Play **app signing** fingerprint for Play distribution. Set `POST_LINK_APPLE_TEAM_ID` to the Apple team ID for `com.anonymous.digital-house` when distributing iOS. Set `POST_LINK_IOS_APP_STORE_URL` to its live `https://apps.apple.com/…/id…` listing to enable the iOS store fallback. The download button defaults to Google Play until an iOS listing is configured.
3. On the HTTPS website virtual host, proxy the three paths below to the API. Keep the existing static site and its `/assets/images/og-image.jpg` and `/app.html` paths available. Serve the association files as JSON with a 200 response and no redirects. If the website redirects its apex hostname to `www`, exempt these paths on the apex host or update both the app and API to use the same canonical hostname.

   Example Nginx locations when the API listens locally on port 4000:

   ```nginx
   location ^~ /p/ {
       proxy_pass http://127.0.0.1:4000/api/post-links/preview/;
       proxy_set_header X-Forwarded-For $remote_addr;
       proxy_set_header X-Forwarded-Proto $scheme;
       proxy_cache off;
   }

   location = /.well-known/assetlinks.json {
       proxy_pass http://127.0.0.1:4000/api/post-links/associations/assetlinks.json;
   }

   location = /.well-known/apple-app-site-association {
       proxy_pass http://127.0.0.1:4000/api/post-links/associations/apple-app-site-association;
   }
   ```

   For Apache, map the same paths with `ProxyPass` in the site virtual host. If the site and API use different servers, use the API upstream reachable from that site. Exclude `/p/*` from CDN HTML caching so moderation and revocation take effect on the next fetch.

4. Build and distribute the mobile app with the new Android intent filter and iOS associated-domains entitlement. These settings require a native build. Expo Go cannot verify the installed app's domain association.

For an API that already serves post links, build and reload the backend using the normal deployment command, for example `npm run pm2:deploy` from the production backend directory. This preview update adds no migrations and takes effect in the existing mobile app. The updated switch description ships with the next mobile build.

- Install FFmpeg on the API host if it needs to produce frames from older MP4s that lack posters. Install a Tamil font available to fontconfig, such as Noto Sans Tamil, for Tamil text inside generated images.
- Optional durable R2 caching uses `POST_LINK_PRIVATE_R2_CACHE=true` and the current R2 credentials. Enable it after confirming anonymous requests to `/digital-house/private/social-previews/*` are blocked on every bucket hostname, including any `r2.dev` hostname. Configure an R2 lifecycle rule for this prefix to expire unused versions. Public preview images go through the visibility-checked website route.
- Keep Cloudflare and the reverse proxy from caching `/p/*` at the edge. If the actual scraper receives a challenge, inspect Cloudflare Security Events for the request and scope any verified preview-bot exception to the public post paths. Preserve protections on other paths and the application visibility checks.

## Smoke test

- Copy the same post from two approved accounts with access. Verify both receive the same short link. Fetch the initial HTML with a browser user agent and the WhatsApp, Facebook and Telegram crawler user agents. Inspect the post title, excerpt, canonical URL, image dimensions and card tags. Fetch the declared image and confirm a JPEG response. Repeat with an image, video and text-only post.
- Use Meta Sharing Debugger to inspect the deployed canonical URL, then paste a newly copied link into WhatsApp on available clients. Verify the published card visually. Crawler-style HTTP checks verify the response from your network but cannot confirm what the platform received or cached.
- Paste the link into WhatsApp and inspect the preview. Tap it on the signed preview APK and the Play build, with the app foregrounded, closed, and signed out. After sign-in, the link should resolve to the post. Test **Open in Digital House** with and without the app in Android Chrome. If a browser does not handle Android intents, **Get the app** links directly to Google Play. On iOS, test the configured store link and the app handoff in Safari.
- Check an account in the wrong community, a disconnected viewer of a connections-only post, and a blocked viewer. Test hidden/deleted posts and a revoked link. None should resolve to protected post content. A previously cached WhatsApp card may remain visible.

## Trace an intermittent WhatsApp preview

Set `SHARE_PREVIEW_DEBUG=true` in the backend environment and deploy or reload the API using the production process configuration. The logger runs before the database readiness gate and request rate limits. It records page and image requests separately, with UTC time, request ID, available Cloudflare Ray ID, HTTP status, elapsed time, cache source and visibility result. It keeps only recognized preview query parameters and client identifiers. It omits IP addresses, raw query strings, cookies, tokens, post text, and raw error messages. A chunked response can legitimately have no Content-Length.

On the production host, start both monitors before pasting the link into the WhatsApp composer. Replace the code and the access-log path if needed.

```sh
code=mSLRjDKdhMeiF-X3
pm2 logs digitalhouse-api --lines 0 --raw | grep --line-buffered -F '[share-preview]' | grep --line-buffered -F "/p/$code"
```

```sh
code=mSLRjDKdhMeiF-X3
sudo tail -n 0 -F /var/log/nginx/access.log | grep --line-buffered -F "/p/$code"
```

Record the paste time in UTC and whether the card appeared. Compare a known Instagram link in the same composer, then compare a freshly shared public post and a previously shared one. Check **Settings → Privacy → Advanced → Disable link previews** on the phone. Sending the message is unnecessary to inspect the composer card.

In Cloudflare Security Events and HTTP request logs where available, use the same UTC window, host and exact page or thumbnail path. Match on Ray ID when available. A cache hit can return from Cloudflare without reaching Nginx or Express. The absence of an Express event alone cannot establish a block or a cache hit. For each request that reaches the origin, compare proxy status with application status, content type, duration, thumbnail result and cache source. A database stage failure on the page request and a renderer failure on the image request are separate signals. Correlate scheduler errors by timestamp only after verifying a matching API database error.

Record the result on Android, iOS and Web where available for single-image, multi-image, video, mixed-media and text posts, plus fresh, previously shared, edited, preview-disabled and deleted or private posts. Turn `SHARE_PREVIEW_DEBUG` off and reload the API when the trace is complete.
