import { errorResponse, jsonResponse } from "../../../shared/http";
import { sendSmsCode } from "../../../shared/xiaoyuzhou";

export const onRequestPost: PagesFunction = async ({ request }) => {
  try {
    const body = (await request.json()) as { phone?: string; areaCode?: string };
    const result = await sendSmsCode(body.phone || "", body.areaCode || "+86");
    return jsonResponse(result);
  } catch (err) {
    return errorResponse(err);
  }
};
