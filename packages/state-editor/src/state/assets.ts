import { DEFAULT_ASSETS_MANAGER, type AssetsManager } from "@gi-tcg/assets-manager";
import type { AssetOption } from "../types";

/**
 * Manager used for names / card images / deck share codes inside the editor.
 * Hosts that serve card images from somewhere else (e.g. the standalone
 * simulator, which has a local `card_images` directory) override it with
 * `configureAssetsManager`.
 */
let assetsManager: AssetsManager = DEFAULT_ASSETS_MANAGER;

export function configureAssetsManager(manager: AssetsManager) {
  assetsManager = manager;
}

export function getSafeName(id: number) {
  return assetsManager.getNameSync(id) ?? `未命名 #${id}`;
}

export function buildSearch(name: string, id: number) {
  return `${name} ${id}`.toLowerCase();
}

export function matchesSearch(option: AssetOption<unknown>, query: string) {
  return option.search.includes(query.trim().toLowerCase());
}

export function getImageUrl(
  definition: { id: number },
  mode: "card" | "icon" = "card",
) {
  return assetsManager.getImageUrlSync(definition.id, {
    type: mode === "card" ? "cardFace" : "icon",
    thumbnail: mode === "icon",
  });
}

export function decodeDeckShareCode(code: string) {
  return assetsManager.decode(code.trim());
}
