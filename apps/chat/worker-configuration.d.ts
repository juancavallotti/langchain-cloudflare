// Worker bindings. Keep in sync with wrangler.toml.

interface Env {
  ASSETS: Fetcher;
  DB: D1Database;
  CHECKPOINT_BUCKET: R2Bucket;
  OPENAI_API_KEY: string;
}
