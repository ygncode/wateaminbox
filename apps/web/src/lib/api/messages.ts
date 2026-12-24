/**
 * Messages API
 * Message related API functions
 */

import { fetchFormDataWithAuth } from "./client.js";
import type { UploadMediaResponse } from "./types.js";

export async function uploadMedia(file: File): Promise<UploadMediaResponse> {
  const formData = new FormData();
  formData.append("file", file);
  return fetchFormDataWithAuth<UploadMediaResponse>("/media/upload", formData);
}
