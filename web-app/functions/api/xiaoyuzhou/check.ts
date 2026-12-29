import { errorResponse, jsonResponse } from "../../../shared/http";
import { checkXiaoyuzhouConnection } from "../../../shared/xiaoyuzhou";

export const onRequestPost: PagesFunction = async ({ request }) => {
  try {
    const accessToken = request.headers.get("x-xyz-access-token") || "";
    const refreshToken = request.headers.get("x-xyz-refresh-token") || "";
    const deviceId = request.headers.get("x-xyz-device-id") || "";
    const result = await checkXiaoyuzhouConnection({
      accessToken,
      refreshToken,
      deviceId,
    });
    return jsonResponse(result);
  } catch (err) {
    return errorResponse(err);
  }
};
