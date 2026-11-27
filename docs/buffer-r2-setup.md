# Buffer + Cloudflare R2 setup

This project no longer calls the X API directly. It publishes through Buffer's GraphQL API, and stores Telegram images/videos in a public Cloudflare R2 bucket so Buffer can fetch them by HTTPS URL.

## 1. Buffer

1. In Buffer, open **Settings → API** and create an API key.
2. Put it in `.env`:

   ```env
   BUFFER_API_KEY=buf_...
   ```

3. Find your X/Twitter channel id:

   ```bash
   pnpm buffer:channels
   ```

4. Copy the channel with `service = twitter` into `.env`:

   ```env
   BUFFER_CHANNEL_ID=...
   BUFFER_POST_MODE=addToQueue
   ```

Use `BUFFER_POST_MODE=shareNow` if you want the service to ask Buffer to publish immediately instead of adding to the queue.

## 2. Cloudflare R2 public bucket

1. Create an R2 bucket in Cloudflare.
2. Create an R2 API token with **Object Read & Write** permission scoped to that bucket.
3. Copy the token's **Access Key ID** and **Secret Access Key** into `.env`.
4. Enable public access for the bucket:
   - production: connect a custom domain, for example `https://assets.example.com`;
   - development: enable the Cloudflare-managed `r2.dev` public development URL.
5. Configure `.env`:

   ```env
   R2_ACCOUNT_ID=...
   R2_BUCKET_NAME=telegram-to-x-media
   R2_ACCESS_KEY_ID=...
   R2_SECRET_ACCESS_KEY=...
   R2_PUBLIC_BASE_URL=https://assets.example.com
   R2_KEY_PREFIX=telegram-to-x
   ```

For EU/FedRAMP jurisdiction buckets, set `R2_ENDPOINT` explicitly, for example:

```env
R2_ENDPOINT=https://<account_id>.eu.r2.cloudflarestorage.com
```

## 3. Runtime behavior

- Text-only Telegram messages become Buffer posts.
- Long text is split with the existing X/Twitter weighted-length logic and sent as a Buffer-managed Twitter thread via `metadata.twitter.thread`.
- Photos/videos are uploaded to R2 first, then attached to the first Buffer post/thread item as public URL assets.
- If a message fails with a retryable error, local media is copied into `data/retry-media`; on retry, media is uploaded to R2 and the resulting public URL is stored in the retry payload before the Buffer publish attempt.
- If a retry succeeds or is abandoned, local retry media is cleaned up. R2 objects are deleted automatically after Buffer finishes publishing the post (or once a failed/abandoned post is finalized).

## 4. Verify

```bash
pnpm typecheck
pnpm buffer:channels
pnpm start
```

Start with `BUFFER_POST_MODE=addToQueue` and confirm the post appears in your Buffer queue. After that, switch to `shareNow` if immediate publishing is desired.
