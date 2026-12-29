import { errorResponse, jsonResponse } from "../../../shared/http";
import { fetchYouTubeTranscript } from "../../../shared/youtube";

export const onRequestPost: PagesFunction = async ({ request }) => {
  try {
    const body = (await request.json()) as { url?: string; lang?: string };
    const transcript = await fetchYouTubeTranscript(body.url || "", body.lang || "auto");
    return jsonResponse({ transcript });
  } catch (err) {
    return errorResponse(err);
  }
};
