import { errorResponse, jsonResponse } from "../../../shared/http";
import { fetchXiaoyuzhouTranscript } from "../../../shared/xiaoyuzhou";

export const onRequestPost: PagesFunction = async ({ request }) => {
  try {
    const body = (await request.json()) as { url?: string };
    const accessToken = request.headers.get("x-xyz-access-token") || "";
    const refreshToken = request.headers.get("x-xyz-refresh-token") || "";
    const deviceId = request.headers.get("x-xyz-device-id") || "";
    const result = await fetchXiaoyuzhouTranscript(body.url || "", {
      accessToken,
      refreshToken,
      deviceId,
    });
    return jsonResponse(result);
  } catch (err) {
    return errorResponse(err);
  }
};
