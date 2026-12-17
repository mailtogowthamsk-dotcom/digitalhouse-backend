# Post share links

The mobile Share menu copies `https://konguvettuvagounder.com/p/<code>`. New links for Community posts with a supported CDN image or video poster have **Show post thumbnail in link preview** enabled by default. The original author can change it, and **Copy post link** saves their choice. Links with thumbnails include `?preview=2` and a caption excerpt when the post has a caption. Connections-only posts always use branding. Share links do not grant post access, and messaging apps may retain previously fetched previews.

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

## Smoke test

- Copy the same post from two approved accounts with access. Verify both receive the same short link. Open it in a browser and inspect the returned HTML for generic Open Graph metadata and the short canonical URL.
- Paste the link into WhatsApp and inspect the preview. Tap it on the signed preview APK and the Play build, with the app foregrounded, closed, and signed out. After sign-in, the link should resolve to the post. Test **Open in Digital House** with and without the app in Android Chrome. If a browser does not handle Android intents, **Get the app** links directly to Google Play. On iOS, test the configured store link and the app handoff in Safari.
- Check an account in the wrong community, a disconnected viewer of a connections-only post, and a blocked viewer. Test hidden/deleted posts and a revoked link. None should resolve to protected post content. A previously cached WhatsApp card may remain visible.
