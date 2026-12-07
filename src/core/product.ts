import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import type { PlugStyle, Product } from "./types.js";
import { workspaceRoot } from "./paths.js";
import { loadSettings, saveSettings, settingsPath, type Settings } from "./settings.js";
import { readJson, type ProjectStore } from "./store.js";

export const PRODUCT_IMAGE_EXT = [".png", ".jpg", ".jpeg", ".webp"];
export const PLUG_STYLES: PlugStyle[] = ["card", "corner", "poster"];

export interface ProductInput {
  title?: string | null;
  url?: string | null;
  /** Any image path on disk; it is copied, never referenced in place. */
  image?: string | null;
  style?: string | null;
  always?: boolean | null;
}

/** Why a plug URL can't go on a QR code, or null when it looks real. */
export function productUrlProblem(url: string | null | undefined): string | null {
  if (url == null || !url.trim()) return null;
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return `"${url}" is not a full URL; it needs https://`;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return `"${url}" is not a web address`;
  const host = u.hostname.toLowerCase();
  if (/(^|\.)example\.(com|org|net)$/.test(host) || host === "localhost" || /^127\.|^0\.0\.0\.0$/.test(host) || /(^|\.)(test|invalid|example)$/.test(host)) {
    return `"${url}" is a placeholder; give the real product page`;
  }
  return null;
}

function checkImage(file: string): string {
  const abs = resolve(file);
  if (!existsSync(abs)) throw new Error(`no file ${abs}`);
  if (!PRODUCT_IMAGE_EXT.includes(extname(abs).toLowerCase())) throw new Error(`the product picture must be ${PRODUCT_IMAGE_EXT.join(", ")}`);
  return abs;
}

function checkStyle(style: string | null | undefined): PlugStyle | undefined {
  if (style == null) return undefined;
  if (!(PLUG_STYLES as string[]).includes(style)) throw new Error(`--style must be ${PLUG_STYLES.join(", ")}`);
  return style as PlugStyle;
}

/** Copy `abs` into `dir` as product.<ext>, removing an older product picture with another extension. */
function copyProductImage(abs: string, dir: string): string {
  mkdirSync(dir, { recursive: true });
  const name = `product${extname(abs).toLowerCase()}`;
  const dest = join(dir, name);
  if (resolve(dest) !== abs) {
    for (const f of readdirSync(dir)) if (/^product\.(png|jpe?g|webp)$/i.test(f) && f !== name) rmSync(join(dir, f), { force: true });
    copyFileSync(abs, dest);
  }
  return name;
}

export const defaultsDir = () => join(workspaceRoot(), "defaults");

/** Save the product every new project gets. Fields left out keep their saved value. */
export function saveDefaultProduct(input: ProductInput): NonNullable<Settings["defaults"]["product"]> {
  const old = loadSettings().defaults.product;
  const title = input.title?.trim() || old?.title;
  if (!title) throw new Error("the default product needs --title");
  const url = input.url !== undefined ? input.url?.trim() || null : (old?.url ?? null);
  const problem = productUrlProblem(url);
  if (problem) throw new Error(problem);
  let imagePath = old?.imagePath ?? null;
  if (input.image) imagePath = join(defaultsDir(), copyProductImage(checkImage(input.image), defaultsDir()));
  const product = {
    title,
    url,
    imagePath,
    plugStyle: checkStyle(input.style) ?? old?.plugStyle,
    plugAlways: input.always ?? old?.plugAlways,
  };
  // write the saved file, not loadSettings(): that one carries env keys that must stay out of settings.json
  const raw = readJson<Record<string, any>>(settingsPath(), {});
  saveSettings({ ...raw, defaults: { ...(raw.defaults ?? {}), product } });
  return product;
}

export function clearDefaultProduct(): void {
  const raw = readJson<Record<string, any>>(settingsPath(), {});
  saveSettings({ ...raw, defaults: { ...(raw.defaults ?? {}), product: null } });
}

/**
 * Set a project's product. The picture is copied into the project as product.<ext> and stored relative, because
 * the Lambda upload refuses absolute paths. Fields left out keep the project's current value.
 */
export function setProjectProduct(store: ProjectStore, input: ProductInput): Product {
  const old = store.project().product ?? null;
  const title = input.title?.trim() || old?.title;
  if (!title) throw new Error("the product needs --title");
  const url = input.url !== undefined ? input.url?.trim() || null : (old?.url ?? null);
  const problem = productUrlProblem(url);
  if (problem) throw new Error(problem);
  let imagePath = old?.imagePath ?? null;
  if (input.image) imagePath = copyProductImage(checkImage(input.image), store.dir);
  else if (imagePath && (/^[a-z]:|^[\\/]/i.test(imagePath) || imagePath.includes(".."))) {
    // an older project kept the picture outside the project folder; bring it in
    imagePath = existsSync(imagePath) ? copyProductImage(resolve(imagePath), store.dir) : null;
  }
  const product: Product = {
    title,
    url,
    imagePath,
    plugStyle: checkStyle(input.style) ?? old?.plugStyle,
    plugAlways: input.always ?? old?.plugAlways,
  };
  store.updateProject({ product });
  return product;
}

/** Give a new project the saved default product, unless it already has one. Returns the product, if any. */
export function applyDefaultProduct(store: ProjectStore, settings: Settings): Product | null {
  const d = settings.defaults.product;
  if (!d || store.project().product) return store.project().product ?? null;
  return setProjectProduct(store, {
    title: d.title,
    url: d.url,
    image: d.imagePath && existsSync(d.imagePath) ? d.imagePath : null,
    style: d.plugStyle ?? null,
    always: d.plugAlways ?? null,
  });
}
