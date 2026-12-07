import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { briefingMediaUrl } from "./briefing-contract.ts";
import { BriefingMediaStore } from "./briefing-media.ts";

async function withTempDirs(
  run: (dirs: { filesDir: string; srcDir: string }) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "sages-briefing-media-"));
  const filesDir = join(root, "files");
  const srcDir = join(root, "src");
  try {
    await run({ filesDir, srcDir });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("BriefingMediaStore ingests, serves byte ranges, and deletes media", async () => {
  await withTempDirs(async ({ filesDir, srcDir }) => {
    const store = new BriefingMediaStore(() => filesDir);
    const pngPath = join(srcDir, "home.png");
    const mp4Path = join(srcDir, "flow.mp4");
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const mp4Bytes = Buffer.from("0123456789abcdefghij", "utf8");

    await mkdir(srcDir, { recursive: true });
    await writeFile(pngPath, pngBytes);
    await writeFile(mp4Path, mp4Bytes);

    const ingested = await store.ingest("sage-1", [
      { path: pngPath, caption: "Wallet home" },
      { path: mp4Path, caption: "Swap transition" },
    ]);
    assert.equal(ingested.length, 2);
    assert.equal(ingested[0]!.kind, "image");
    assert.equal(ingested[0]!.mimeType, "image/png");
    assert.equal(ingested[0]!.filename, "home.png");
    assert.equal(ingested[0]!.caption, "Wallet home");
    assert.equal(ingested[1]!.kind, "video");
    assert.equal(ingested[1]!.mimeType, "video/mp4");

    // Source files can disappear after ingest and stored copies still serve.
    await rm(pngPath);
    const reused = await store.ingest(
      "sage-1",
      [{ path: pngPath, caption: "Updated caption" }],
      ingested,
    );
    assert.equal(reused[0]!.id, ingested[0]!.id);
    assert.equal(reused[0]!.caption, "Updated caption");

    const imageUrl = `http://localhost${briefingMediaUrl("sages", "sage-1", ingested[0]!.id)}`;
    const imageRes = await store.serve(new Request(imageUrl));
    assert.equal(imageRes.status, 200);
    assert.equal(imageRes.headers.get("content-type"), "image/png");
    assert.equal(imageRes.headers.get("accept-ranges"), "bytes");
    assert.deepEqual(Buffer.from(await imageRes.arrayBuffer()), pngBytes);

    // Byte range for video seeking.
    const videoUrl = `http://localhost${briefingMediaUrl("sages", "sage-1", ingested[1]!.id)}`;
    const rangeRes = await store.serve(
      new Request(videoUrl, { headers: { Range: "bytes=4-9" } }),
    );
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("content-range"), "bytes 4-9/20");
    assert.equal(rangeRes.headers.get("content-length"), "6");
    assert.equal(await rangeRes.text(), "456789");

    const headRes = await store.serve(new Request(videoUrl, { method: "HEAD" }));
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get("content-length"), "20");
    assert.equal((await headRes.arrayBuffer()).byteLength, 0);

    // Unsatisfiable range returns 416.
    const badRange = await store.serve(
      new Request(videoUrl, { headers: { Range: "bytes=99-120" } }),
    );
    assert.equal(badRange.status, 416);

    // Traversal / invalid ids are rejected with 404.
    const traversal = await store.serve(
      new Request("http://localhost/api/v1/plugins/sages/http/briefing-media?sageId=../etc&id=passwd"),
    );
    assert.equal(traversal.status, 404);

    // Deleting a sage removes its media directory.
    await store.deleteForSage("sage-1");
    const afterDelete = await store.serve(new Request(imageUrl));
    assert.equal(afterDelete.status, 404);
  });
});

test("BriefingMediaStore rejects relative paths, unsupported extensions, and mismatched kinds", async () => {
  await withTempDirs(async ({ filesDir, srcDir }) => {
    const store = new BriefingMediaStore(() => filesDir);
    await mkdir(srcDir, { recursive: true });
    const txtPath = join(srcDir, "notes.txt");
    const pngPath = join(srcDir, "shot.png");
    await writeFile(txtPath, "hello");
    await writeFile(pngPath, Buffer.from([1, 2, 3]));

    await assert.rejects(
      () => store.ingest("sage-1", [{ path: "relative/shot.png" }]),
      /absolute local path/u,
    );
    await assert.rejects(
      () => store.ingest("sage-1", [{ path: txtPath }]),
      /Unsupported briefing media/u,
    );
    await assert.rejects(
      () => store.ingest("sage-1", [{ path: pngPath, kind: "video" }]),
      /is image, not video/u,
    );
  });
});
