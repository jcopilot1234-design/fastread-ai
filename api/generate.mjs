import https from "node:https";
import { createClient } from "@supabase/supabase-js";

function getSupabaseClient() {
  const supabaseUrl = (process.env.SUPABASE_URL || "").trim();
  const serviceRoleKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

  if (!supabaseUrl || !serviceRoleKey) {
    throw new Error("Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in environment variables");
  }

  return createClient(supabaseUrl, serviceRoleKey);
}

function normalizePoints(rawList = [], fallbackTitle = "") {
  if (!Array.isArray(rawList)) return [];
  return rawList.map((item, idx) => {
    const title = item?.title || item?.titleZh || item?.titleEn || `${idx + 1}. 核心重點`;
    const concept = item?.concept || item?.conceptZh || item?.conceptEn || "";
    const example = item?.example || item?.exampleZh || item?.exampleEn || "";
    return {
      id: item?.id ?? idx + 1,
      title,
      concept,
      example,
      titleZh: item?.titleZh || title,
      titleEn: item?.titleEn || title,
      conceptZh: item?.conceptZh || concept,
      conceptEn: item?.conceptEn || concept,
      exampleZh: item?.exampleZh || example,
      exampleEn: item?.exampleEn || example,
      bookTitle: fallbackTitle
    };
  });
}

function parseJsonSafely(rawContent) {
  const cleaned = String(rawContent || "{}")
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "")
    .trim();
  return JSON.parse(cleaned);
}

function postDeepSeekJson(apiKey, payloadObj) {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(payloadObj);
    const req = https.request(
      {
        hostname: "api.deepseek.com",
        port: 443,
        path: "/chat/completions",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(bodyStr),
          Authorization: `Bearer ${apiKey}`
        }
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode || 500, rawText: data });
        });
      }
    );

    req.on("error", (err) => reject(err));
    req.write(bodyStr);
    req.end();
  });
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const {
      bookTitle,
      inviteCode,
      lang = "zh",
      mode = "summary",
      selectedPoints = []
    } = req.body || {};

    const cleanTitle = String(bookTitle || "").trim();
    const cleanCode = String(inviteCode || "").trim().toUpperCase();

    if (!cleanTitle || !cleanCode) {
      return res.status(400).json({ error: "請填寫書籍名稱及邀請碼" });
    }

    const deepseekApiKey = String(process.env.DEEPSEEK_API_KEY || "")
      .replace(/[^\x21-\x7E]/g, "")
      .trim();
    if (!deepseekApiKey) {
      return res.status(500).json({ error: "Missing DEEPSEEK_API_KEY in environment variables" });
    }

    const supabase = getSupabaseClient();

    const { data: inviteRow, error: fetchError } = await supabase
      .from("invite_codes")
      .select("*")
      .eq("code", cleanCode)
      .single();

    if (fetchError || !inviteRow) {
      return res.status(404).json({ error: "無效的邀請碼" });
    }

    const currentQuota = Number(inviteRow.remaining_quota ?? 0);
    const currentUsed = Number(inviteRow.total_used ?? 0);
    const totalQuota = Number(inviteRow.total_quota ?? 100);

    if (currentQuota < 1) {
      return res.status(403).json({
        error: "邀請碼額度已用完",
        remaining_quota: 0,
        total_used: currentUsed,
        total_quota: totalQuota
      });
    }

    const isChinese = ["zh", "zh-tw", "zh-hk", "cn"].includes(String(lang).toLowerCase());

    const systemPrompt =
      mode === "quotes"
        ? isChinese
          ? "請用繁體中文提煉 3 句手機鎖屏金句，只回傳合法 JSON：{\"quotes\": [\"金句1\", \"金句2\", \"金句3\"]}"
          : "Distill 3 lockscreen quotes in English. Return valid JSON only: {\"quotes\": [\"Quote 1\", \"Quote 2\", \"Quote 3\"]}"
        : isChinese
          ? "請針對指定書籍用繁體中文提煉 10 個核心觀點與實例，不要英文翻譯。只回傳合法 JSON：{\"bookTitle\": \"書名\", \"takeaways\": [{\"id\": 1, \"title\": \"觀點標題\", \"concept\": \"核心概念\", \"example\": \"實例\"}]}"
          : "Distill 10 core takeaways with practical examples in English only. Return valid JSON only: {\"bookTitle\": \"Book Title\", \"takeaways\": [{\"id\": 1, \"title\": \"Takeaway Title\", \"concept\": \"Core concept\", \"example\": \"Practical example\"}]}";

    const userPrompt =
      mode === "quotes"
        ? `書籍：${cleanTitle}\n已選重點：${JSON.stringify(selectedPoints)}`
        : `書籍名稱：${cleanTitle}`;

    const dsRes = await postDeepSeekJson(deepseekApiKey, {
      model: "deepseek-chat",
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt }
      ],
      response_format: { type: "json_object" },
      temperature: 0.7
    });

    let dsRaw = {};
    try {
      dsRaw = JSON.parse(dsRes.rawText || "{}");
    } catch {
      dsRaw = { rawText: dsRes.rawText };
    }

    if (dsRes.status < 200 || dsRes.status >= 300) {
      return res.status(dsRes.status).json({
        error: `AI 生成失敗：${JSON.stringify(dsRaw)}`,
        remaining_quota: currentQuota,
        total_used: currentUsed,
        total_quota: totalQuota
      });
    }

    const rawContent = dsRaw?.choices?.[0]?.message?.content || "{}";
    const parsedResult = parseJsonSafely(rawContent);

    if (mode === "quotes") {
      const quotes = Array.isArray(parsedResult?.quotes) ? parsedResult.quotes : [];
      if (quotes.length === 0) {
        return res.status(502).json({
          error: "未收到金句內容，請稍後再試。",
          remaining_quota: currentQuota,
          total_used: currentUsed,
          total_quota: totalQuota
        });
      }
    } else {
      const rawList =
        parsedResult?.takeaways ||
        parsedResult?.points ||
        parsedResult?.items ||
        parsedResult?.summaries ||
        [];
      const normalizedPoints = normalizePoints(rawList, parsedResult?.bookTitle || cleanTitle);

      if (normalizedPoints.length === 0) {
        return res.status(502).json({
          error: "未收到摘要內容，請稍後再試。",
          remaining_quota: currentQuota,
          total_used: currentUsed,
          total_quota: totalQuota
        });
      }

      parsedResult.takeaways = normalizedPoints;
      parsedResult.points = normalizedPoints;
      parsedResult.bookTitleZh = parsedResult.bookTitleZh || parsedResult.bookTitle || cleanTitle;
      parsedResult.bookTitleEn = parsedResult.bookTitleEn || parsedResult.bookTitle || cleanTitle;
    }

    const updatedQuota = Math.max(0, currentQuota - 1);
    const updatedUsed = currentUsed + 1;

    await supabase
      .from("invite_codes")
      .update({
        remaining_quota: updatedQuota,
        total_used: updatedUsed
      })
      .eq("code", cleanCode);

    await supabase.from("extraction_logs").insert({
      code: cleanCode,
      book_title: cleanTitle
    });

    return res.status(200).json({
      ...parsedResult,
      remaining_quota: updatedQuota,
      total_used: updatedUsed,
      total_quota: totalQuota
    });
  } catch (err) {
    return res.status(500).json({ error: err?.message || "Server error" });
  }
}
