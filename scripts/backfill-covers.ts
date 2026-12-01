/**
 * One-off: copy every book's Open Library cover into R2 and point
 * `books.cover_path` at it. Replaces stale Supabase-era paths (*.jpg).
 *
 * Usage (needs DATABASE_URL, R2_* in the env):
 *   bun --env-file=.env.local scripts/backfill-covers.ts [--dry-run]
 */
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { eq } from "drizzle-orm";
import sharp from "sharp";
import { db } from "../src/lib/db";
import { books } from "../src/lib/db/schema";
import { getCoverUrl } from "../src/lib/open-library.shared";
import { extractSpineColorsFromImage } from "../src/lib/spine-colors.server";

const dryRun = process.argv.includes("--dry-run");
const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY } = process.env;
const bucket = process.env.R2_BUCKET || "albuc-covers";

if (!R2_ACCOUNT_ID || !R2_ACCESS_KEY_ID || !R2_SECRET_ACCESS_KEY) {
  throw new Error("Missing R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY");
}

const s3 = new S3Client({
  region: "auto",
  endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: R2_ACCESS_KEY_ID,
    secretAccessKey: R2_SECRET_ACCESS_KEY,
  },
});

const rows = await db.select().from(books);
const todo = rows.filter(
  (b) => b.coverId && !(b.coverPath && b.coverPath.endsWith(".webp")),
);
console.log(`${rows.length} books, ${todo.length} to migrate${dryRun ? " (dry run)" : ""}`);

let ok = 0;
let failed = 0;
for (const book of todo) {
  const url = getCoverUrl(book.coverId ?? undefined, "M");
  if (!url) continue;
  try {
    const res = await fetch(url, { headers: { "User-Agent": "Albuc cover backfill" } });
    if (!res.ok) throw new Error(`Open Library ${res.status}`);
    const webp = await sharp(Buffer.from(await res.arrayBuffer()))
      .rotate()
      .resize(480, 720, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
    const key = `${book.userId}/${book.id}.webp`;
    if (!dryRun) {
      const palette = await extractSpineColorsFromImage(webp);
      await s3.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: webp,
          ContentType: "image/webp",
          CacheControl: "public, max-age=31536000",
        }),
      );
      await db
        .update(books)
        .set({ coverPath: key, ...(palette ? { spineColors: [...palette] } : {}) })
        .where(eq(books.id, book.id));
    }
    ok++;
    console.log(`ok   ${book.title}`);
  } catch (error) {
    failed++;
    console.error(`FAIL ${book.title}:`, error instanceof Error ? error.message : error);
  }
  await new Promise((r) => setTimeout(r, 400)); // be gentle with Open Library
}
console.log(`done: ${ok} ok, ${failed} failed`);
process.exit(failed ? 1 : 0);
