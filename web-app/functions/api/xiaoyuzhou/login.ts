import { errorResponse, jsonResponse } from "../../../shared/http";
import { loginWithSms } from "../../../shared/xiaoyuzhou";

export const onRequestPost: PagesFunction = async ({ request }) => {
  try {
    const body = (await request.json()) as {
      phone?: string;
      verifyCode?: string;
      areaCode?: string;
    };
    const session = await loginWithSms(
      body.phone || "",
      body.verifyCode || "",
      body.areaCode || "+86",
    );
    return jsonResponse(session);
  } catch (err) {
    return errorResponse(err);
  }
};
