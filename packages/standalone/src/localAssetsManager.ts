// Copyright (C) 2024-2025 Guyutongxue
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { AssetsManager, type GetImageOptions } from "@gi-tcg/assets-manager";

const LOCAL_CARD_IMAGES_BASE = "/card_images";

/**
 * AssetsManager that serves card images **only** from the local
 * `packages/card_images` directory, via the Vite middleware mounted at
 * `/card_images/:id` (see `cardImagesPlugin.ts`).
 *
 * The remote image API is never contacted: it is an external service that may be
 * slow or down, and a dead upstream used to leave every card face in the UI
 * waiting ~17s and then falling back anyway. Here a missing image fails fast, so
 * `Image` renders its local fallback immediately instead of looking like it is
 * still loading.
 */
export class LocalAssetsManager extends AssetsManager {
  /** Ids already confirmed to exist locally. */
  private readonly availableIds = new Set<number>();
  /** Ids already confirmed to be absent locally (negative cache). */
  private readonly missingIds = new Set<number>();

  getImageUrlSync(id: number, _options: GetImageOptions = {}): string {
    return `${LOCAL_CARD_IMAGES_BASE}/${id}`;
  }

  async getImageUrl(
    id: number,
    _options: GetImageOptions = {},
  ): Promise<string> {
    const url = `${LOCAL_CARD_IMAGES_BASE}/${id}`;
    // Image with imageId 0 never renders an <img>; skip the probe.
    if (id === 0 || this.availableIds.has(id)) return url;
    if (this.missingIds.has(id)) {
      throw new Error(`card image ${id} is missing from packages/card_images`);
    }
    const resp = await fetch(url);
    if (!resp.ok) {
      this.missingIds.add(id);
      throw new Error(`card image ${id} is missing from packages/card_images`);
    }
    this.availableIds.add(id);
    return url;
  }
}

export const LOCAL_ASSETS_MANAGER = new LocalAssetsManager();
