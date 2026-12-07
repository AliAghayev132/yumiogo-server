import dns from "node:dns/promises";
import net from "node:net";
import { Restaurant, MenuItem } from "#models";
import { uploadPaths } from "#constants";
import { FileService } from "./FileService.js";

/**
 * RemoteImageService — copies restaurant images that are still remote URLs
 * (JSON import, pasted links) into our own uploads/ storage, so the app no
 * longer depends on the third-party hosts (WhatsApp request: "şəkilləri öz
 * storage-imizdə saxlayaq").
 *
 *   localizeRestaurant(restaurantId) → { copied, failed: [{ url, error }] }
 *       coverImages / logo / menuPhotos and the restaurant's menu item images
 *   localizeAll({ ids? }) → { restaurants, copied, failed }
 *
 * Every download is checked like an upload (real JPG / PNG / WebP / GIF by
 * magic bytes, at most FileService.maxFileSize), stored under
 * uploads/restaurants (menu item photos under uploads/menus) and the URL is
 * replaced by the relative path. A URL that fails keeps its value. Only
 * public http(s) hosts are fetched (no loopback / private network address).
 */

const TIMEOUT_MS = 15000;
const CONCURRENCY = 4;

const isRemote = (value) => typeof value === "string" && /^https?:\/\//i.test(value);

const PRIVATE_V4 = [
  [0x00000000, 8], // 0.0.0.0/8
  [0x0a000000, 8], // 10/8
  [0x7f000000, 8], // 127/8
  [0xa9fe0000, 16], // 169.254/16
  [0xac100000, 12], // 172.16/12
  [0xc0a80000, 16], // 192.168/16
  [0x64400000, 10], // 100.64/10
];
const v4ToInt = (ip) => ip.split(".").reduce((n, part) => (n << 8) + Number(part), 0) >>> 0;
const isPrivateAddress = (ip) => {
  if (net.isIPv4(ip)) {
    const n = v4ToInt(ip);
    return PRIVATE_V4.some(([base, bits]) => n >>> (32 - bits) === base >>> (32 - bits));
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith("::ffff:")) return isPrivateAddress(v6.slice(7));
  return v6 === "::1" || v6 === "::" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80");
};

const assertPublicHost = async (url) => {
  const { hostname, protocol } = new URL(url);
  if (!/^https?:$/.test(protocol)) throw new Error("Only http(s) URLs are downloaded");
  const addresses = net.isIP(hostname) ? [{ address: hostname }] : await dns.lookup(hostname, { all: true });
  if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) {
    throw new Error("Host is not a public address");
  }
};

/** Download one image URL into uploads/<subDir> → the stored relative path. */
const download = async (url, subDir) => {
  await assertPublicHost(url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: "follow", headers: { Accept: "image/*" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length") || 0);
    if (declared > FileService.maxFileSize) throw new Error("File size exceeds limit (10MB)");
    const buffer = Buffer.from(await res.arrayBuffer());
    // The express-fileupload shape FileService.saveFile validates and stores.
    const file = {
      data: buffer,
      size: buffer.length,
      truncated: buffer.length > FileService.maxFileSize,
      mv: (target) => import("node:fs/promises").then((fs) => fs.writeFile(target, buffer)),
    };
    const saved = await FileService.saveFile(file, subDir);
    return saved.path;
  } finally {
    clearTimeout(timer);
  }
};

/** Run `fn` over `items` with at most CONCURRENCY at a time. */
const pool = async (items, fn) => {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift());
  });
  await Promise.all(workers);
};

const sub = (root) => String(root).replace(/^uploads\//, "");

export class RemoteImageService {
  static isRemote = isRemote;

  /** Copy one restaurant's remote images (and its menu item photos). */
  static async localizeRestaurant(restaurantId) {
    const restaurant = await Restaurant.findById(restaurantId);
    if (!restaurant) return { copied: 0, failed: [] };
    const failed = [];
    let copied = 0;
    const cache = new Map(); // url → stored path (the same photo used twice)

    const localize = async (url, dir) => {
      if (!isRemote(url)) return url;
      if (cache.has(url)) return cache.get(url);
      try {
        const stored = await download(url, dir);
        cache.set(url, stored);
        copied += 1;
        return stored;
      } catch (error) {
        failed.push({ url, error: error?.name === "AbortError" ? "Timed out" : error?.message || "Download failed" });
        cache.set(url, url);
        return url;
      }
    };

    const restaurantsDir = sub(uploadPaths.restaurants);
    const covers = [...(restaurant.coverImages || [])];
    const menuPhotos = [...(restaurant.menuPhotos || [])];
    const urls = [...covers, ...menuPhotos, restaurant.logo].filter(isRemote);
    await pool([...new Set(urls)], (url) => localize(url, restaurantsDir));

    const swap = (value) => (cache.has(value) ? cache.get(value) : value);
    const nextCovers = covers.map(swap);
    const nextMenuPhotos = menuPhotos.map(swap);
    const nextLogo = swap(restaurant.logo);
    if (urls.length) {
      restaurant.coverImages = nextCovers;
      restaurant.menuPhotos = nextMenuPhotos;
      restaurant.logo = nextLogo;
      await restaurant.save();
    }

    const menusDir = sub(uploadPaths.menus || `${uploadPaths.root}/menus`);
    const items = await MenuItem.find({ restaurant: restaurant._id, image: { $regex: /^https?:\/\//i } }, "image");
    await pool(items, async (item) => {
      const stored = await localize(item.image, menusDir);
      if (stored !== item.image) await MenuItem.updateOne({ _id: item._id }, { $set: { image: stored } });
    });

    return { copied, failed };
  }

  /** Copy the remote images of every (or the given) non-deleted restaurant. */
  static async localizeAll({ ids = null } = {}) {
    const remote = { $regex: /^https?:\/\//i };
    const filter = {
      isDeleted: { $ne: true },
      ...(ids?.length ? { _id: { $in: ids } } : {}),
      $or: [{ coverImages: remote }, { menuPhotos: remote }, { logo: remote }],
    };
    const withRemote = await Restaurant.find(filter, "_id").lean();
    const withMenu = await MenuItem.distinct("restaurant", {
      image: remote,
      ...(ids?.length ? { restaurant: { $in: ids } } : {}),
    });
    const targets = [...new Set([...withRemote.map((r) => String(r._id)), ...withMenu.map(String)])];

    let copied = 0;
    const failed = [];
    for (const id of targets) {
      const result = await this.localizeRestaurant(id);
      copied += result.copied;
      result.failed.forEach((f) => failed.push({ restaurant: id, ...f }));
    }
    return { restaurants: targets.length, copied, failed };
  }
}

export default RemoteImageService;
