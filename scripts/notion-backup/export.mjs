/**
 * 把 Notion 中「想法项目」页面树导出为 markdown 文件。
 *
 * 目录结构镜像 Notion 层级：
 *   notion-backup/
 *     想法项目.md            <- 根页面正文
 *     想法项目/              <- 根页面的子页面
 *       entries.md
 *       entries/
 *         2026.md
 *         ...
 *
 * 需要的环境变量：
 *   NOTION_TOKEN         - Notion internal integration token（需已把根页面共享给该 integration）
 *   NOTION_ROOT_PAGE_ID  - 根页面 ID（435d921e-c9e8-810f-b7b8-f71071d71098）
 */
import { Client } from "@notionhq/client";
import { NotionToMarkdown } from "notion-to-md";
import fs from "node:fs/promises";
import path from "node:path";

const ROOT_PAGE_ID = process.env.NOTION_ROOT_PAGE_ID;
const OUT_DIR = process.env.BACKUP_OUT_DIR || "notion-backup";
// Notion API 平均限速约 3 req/s，留点余量
const REQUEST_DELAY_MS = 400;

if (!process.env.NOTION_TOKEN || !ROOT_PAGE_ID) {
  console.error("缺少环境变量 NOTION_TOKEN 或 NOTION_ROOT_PAGE_ID");
  process.exit(1);
}

const notion = new Client({ auth: process.env.NOTION_TOKEN });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pageCount = 0;
let apiCalls = 0;
let retryCount = 0;

/** 遇到 429 限速时按 Retry-After 等待并重试 */
async function withRetry(fn, maxRetries = 8) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (err.code === "rate_limited" && attempt < maxRetries) {
        retryCount++;
        const retryAfterSec =
          Number(err.headers?.get?.("retry-after")) ||
          Math.min(2 ** attempt * 5, 60);
        console.log(`  被 API 限速，等待 ${retryAfterSec}s 后重试（第 ${attempt + 1} 次）...`);
        await sleep(retryAfterSec * 1000);
        continue;
      }
      throw err;
    }
  }
}

async function throttled(fn) {
  apiCalls++;
  const result = await withRetry(fn);
  await sleep(REQUEST_DELAY_MS);
  return result;
}

// notion-to-md 内部会直接调用 client 且不带限速/重试，
// 给 client 的方法打补丁，让它内部的调用也能自动重试。
const origChildrenList = notion.blocks.children.list.bind(notion.blocks.children);
notion.blocks.children.list = (...args) => withRetry(() => origChildrenList(...args));
if (notion.blocks.retrieve) {
  const origBlockRetrieve = notion.blocks.retrieve.bind(notion.blocks);
  notion.blocks.retrieve = (...args) => withRetry(() => origBlockRetrieve(...args));
}

const n2m = new NotionToMarkdown({ notionClient: notion });

/** Windows 文件名安全化 */
function sanitize(name) {
  const cleaned = name.replace(/[\\/:*?"<>|]/g, "_").replace(/\s+$/g, "").trim();
  return cleaned || "untitled";
}

async function getPageTitle(pageId) {
  const page = await throttled(() => notion.pages.retrieve({ page_id: pageId }));
  for (const prop of Object.values(page.properties)) {
    if (prop.type === "title") {
      return prop.title.map((t) => t.plain_text).join("");
    }
  }
  return "untitled";
}

async function listAllChildren(blockId) {
  const results = [];
  let cursor;
  do {
    const res = await throttled(() =>
      notion.blocks.children.list({
        block_id: blockId,
        start_cursor: cursor,
        page_size: 100,
      })
    );
    results.push(...res.results);
    cursor = res.has_more ? res.next_cursor : undefined;
  } while (cursor);
  return results;
}

async function exportPage(pageId, parentDir, depth = 0) {
  const title = sanitize(await getPageTitle(pageId));
  const indent = "  ".repeat(depth);
  console.log(`${indent}导出: ${title}`);

  // 1. 导出本页正文为 markdown
  const mdBlocks = await n2m.pageToMarkdown(pageId);
  await sleep(REQUEST_DELAY_MS);
  const mdString = n2m.toMarkdownString(mdBlocks).parent || "";
  await fs.mkdir(parentDir, { recursive: true });
  await fs.writeFile(path.join(parentDir, `${title}.md`), mdString, "utf8");
  pageCount++;

  // 2. 递归处理子页面（放在同名子目录里）
  const children = await listAllChildren(pageId);
  const childPages = children.filter((b) => b.type === "child_page");
  if (childPages.length > 0) {
    const subDir = path.join(parentDir, title);
    for (const child of childPages) {
      await exportPage(child.id, subDir, depth + 1);
    }
  }
}

async function main() {
  await fs.rm(OUT_DIR, { recursive: true, force: true });
  await fs.mkdir(OUT_DIR, { recursive: true });
  await exportPage(ROOT_PAGE_ID, OUT_DIR);
  console.log(`\n完成：共导出 ${pageCount} 个页面，${apiCalls} 次 API 调用，${retryCount} 次限速重试`);
}

main().catch((err) => {
  console.error("备份失败:", err);
  process.exit(1);
});
